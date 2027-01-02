import { expect, test } from "bun:test";
import { createAccountApi, createAccountPage } from "../src/index.ts";
import { org, rig, who } from "./threshold-raise-rig.ts";

const baseUrl = "https://account.example/v1";
const pageUrl = "https://account.example/account";
const csrfToken = "test-csrf-0123456789-0123456789-012345";

async function site(
  services: ("management" | "runtime")[] = ["management", "runtime"],
  maximumMicros = 3_000_000,
) {
  const f = rig();
  await f.buy(services, maximumMicros);
  const person = { ...who, actor: "owner" };
  const faults = { range: false, lostReply: false };
  const api = createAccountApi({
    baseUrl,
    checkout: f.checkout,
    ledger: f.ledger,
    now: () => f.clock.at,
    authenticate: async () => ({
      principal: person,
      audience: "web",
      credential: "cookie",
      csrfToken,
    }),
  });
  const pageFor = (offered: boolean) =>
    createAccountPage({
      pageUrl,
      apiBaseUrl: baseUrl,
      ...(offered
        ? {
            limitRaise: {
              range: async (_request, current) => {
                if (faults.range) throw new Error("Host unavailable");
                const minimumMicros = current.maximumMicros + 1_000_000;
                const maximumMicros = current.monthlyBaseMicros + 1_000_000_000;
                return minimumMicros > maximumMicros ||
                  (await f.checkout.inspectThresholdCap(person, org, minimumMicros))
                  ? { minimumMicros, maximumMicros }
                  : null;
              },
              review: async (_request, maximumMicros) => {
                const review = await f.checkout.reviewThresholdCap(person, org, maximumMicros);
                return (
                  review && {
                    id: review.reviewId,
                    previousMaximumMicros: review.previousMaximumMicros,
                  }
                );
              },
              apply: async (_request, id, maximumMicros) => {
                const review = await f.checkout.readThresholdCapReview(person, org, maximumMicros);
                if (review?.reviewId !== id) return false;
                await f.checkout.applyThresholdCap(person, org, review);
                if (faults.lostReply) throw new Error("Lost reply");
                return true;
              },
            },
          }
        : {}),
      authenticate: async () => ({
        audience: "web",
        organizationLabel: "Example",
        csrfToken,
        paymentMethod: { id: "card_1", label: "test card" },
        paymentMethodPath: "/account/payment-method",
      }),
      apiFetch: async (request) => {
        request.headers.set("Cookie", "test=fixture");
        return api(request);
      },
    });
  const page = pageFor(true);
  const get = async (target = page) => {
    const response = await target(new Request(pageUrl));
    expect(response.status).toBe(200);
    return response.text();
  };
  const post = (fields: Record<string, string>, target = page) =>
    target(
      new Request(pageUrl, {
        method: "POST",
        headers: { Origin: "https://account.example" },
        body: new URLSearchParams({ csrf: csrfToken, ...fields }),
      }),
    );
  /** The fields of the confirmation, as a browser would send them. */
  const confirmation = async (maximum: string) => {
    const response = await post({ action: "raise-limit", maximum });
    expect(response.status).toBe(200);
    const text = await response.text();
    const field = (name: string) =>
      new RegExp(`name="${name}" value="([^"]+)"`).exec(text)?.[1] ?? "";
    return {
      text,
      fields: {
        action: field("action"),
        maximumMicros: field("maximumMicros"),
        review: field("review"),
      },
    };
  };
  return { ...f, faults, get, post, confirmation, without: pageFor(false) };
}

test("a customer raises the monthly limit on the account page while the apps run", async () => {
  const f = await site();
  const app = await f.resource();
  await f.spend(app, "99999999");
  const before = await f.get();
  expect(before).toContain('<h2 id="limit-title">月間上限を上げる</h2>');
  expect(before).toContain("今の月間上限は $3.00 です。$4.00 から $1,002.00 まで");
  expect(before).toContain('href="#limit-title">上限を上げる</a>');
  expect(before).not.toContain("<script");

  const { text, fields } = await f.confirmation("5.00");
  expect(text).toContain("<span>今の月間上限</span><span>$3.00</span>");
  expect(text).toContain("<span>新しい月間上限</span><span>$5.00</span>");
  expect(text).toContain("月間上限を $5.00 に上げる</button>");
  expect(text).toContain('href="https://account.example/account">変更しないで戻る</a>');
  expect(text).not.toContain("<script");
  // Nothing changes before the confirmation.
  expect(await f.limit()).toBe(3_000_000);

  const done = await f.post(fields);
  expect(done.status).toBe(200);
  expect(done.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(done.headers.get("cache-control")).toContain("no-store");
  const result = await done.text();
  expect(result).toContain("月間上限を $5.00 に上げました。上限で止まっていたアプリは、自動で");
  expect(result).toContain("<span>月間総額上限</span><span>$5.00");
  expect(result).toContain("今の月間上限は $5.00 です。$6.00 から");
  expect(await f.limit()).toBe(5_000_000);
  await f.spend(app, "200000001");
  expect(f.payments).toEqual(["2"]);

  // A reload of the result sends the same form again. It neither fails nor raises twice.
  const repeated = await (await f.post(fields)).text();
  expect(repeated).toContain("月間上限を $5.00 に上げました。");
  expect(await f.limit()).toBe(5_000_000);
});

test("a lost answer of the apply still shows the stored limit", async () => {
  const f = await site();
  const { fields } = await f.confirmation("5");
  f.faults.lostReply = true;
  const text = await (await f.post(fields)).text();
  expect(text).toContain("月間上限を $5.00 に上げました。");
  expect(await f.limit()).toBe(5_000_000);
});

test("stale, replaced and forged confirmations change nothing and say so", async () => {
  const f = await site();
  const first = await f.confirmation("5");
  const second = await f.confirmation("6");
  for (const fields of [
    first.fields,
    { ...second.fields, maximumMicros: "9000000" },
    { ...second.fields, review: crypto.randomUUID() },
  ]) {
    const text = await (await f.post(fields)).text();
    expect(text).toContain("変更していません。今の月間上限は $3.00 です。");
  }
  f.later(300_000);
  expect(await (await f.post(second.fields)).text()).toContain("変更していません。");
  expect(await f.limit()).toBe(3_000_000);
  for (const fields of [
    { ...second.fields, csrf: "wrong-csrf-0123456789-0123456789-01234" },
    { action: "raise-limit", maximum: "5", csrf: "wrong-csrf-0123456789-0123456789-01234" },
  ] as Record<string, string>[])
    expect((await f.post(fields)).status).toBe(403);
  for (const fields of [
    { action: "raise-limit" },
    { action: "raise-limit", maximum: "5", extra: "1" },
    { ...second.fields, maximumMicros: "5000001" },
    { ...second.fields, maximumMicros: "abc" },
    { ...second.fields, review: "" },
  ] as Record<string, string>[])
    expect((await f.post(fields)).status).toBe(400);
  expect(await f.limit()).toBe(3_000_000);
});

test("an amount out of range is explained without a review", async () => {
  const f = await site();
  for (const maximum of ["3.99", "2", "4.001", "1002.01", "-5", "abc", ""]) {
    const text = await (await f.post({ action: "raise-limit", maximum })).text();
    expect(text, maximum).toContain(
      "新しい月間上限は $4.00 から $1,002.00 まで、セント単位で入力してください。",
    );
    expect(text).not.toContain('value="confirm-limit"');
  }
  await f.raise(1_002_000_000);
  const text = await f.get();
  expect(text).toContain("今の月間上限 $1,002.00 は、設定できる最大の額です。");
  expect(text).not.toContain('value="raise-limit"');
});

test("the page says what holds a change back, and hides it where there is none", async () => {
  const f = await site();
  f.faults.range = true;
  const closed = await f.get();
  expect(closed).toContain("今は変更できません。時間をおいて、この画面をもう一度開いてください。");
  expect(closed).not.toContain('value="raise-limit"');
  expect(await (await f.post({ action: "raise-limit", maximum: "5" })).text()).toContain(
    "今は月間上限を変更できません。",
  );
  f.faults.range = false;
  expect(await f.raise(20_000_000)).not.toBeNull();
  await f.spend(await f.resource(), "1000000000");
  expect(await f.get()).toContain("支払いの確認が終わると変更できます。");

  expect(await f.get(f.without)).not.toContain("月間上限を上げる");
  expect((await f.post({ action: "raise-limit", maximum: "5" }, f.without)).status).toBe(400);
  // An ended agreement has no apps to keep running; its limit changes with the next sign-up.
  const g = await site(["runtime"]);
  g.later(1000);
  await g.checkout.cancel(who, org, { operationId: "stop", service: "runtime" });
  expect(await g.get()).not.toContain("月間上限を上げる");
});

test("a customer who returns in a later month signs up with the old limit and raises it", async () => {
  const later = "月間上限は、契約したあとにこの画面で上げられます。";
  const baseOnly = "契約したあとに、この画面で上限を上げると追加できます。";
  for (const [services, maximumMicros] of [
    [["management", "runtime"], 3_000_000],
    [["management"], 2_000_000],
  ] as [("management" | "runtime")[], number][]) {
    const f = await site(services, maximumMicros);
    f.later(1000);
    const running = "利用中。上に表示した契約条件に基づく精算状況です。";
    const over =
      "契約は終了しています。まだ精算していない利用額があれば、請求期間の終わりに精算します。";
    expect(await f.get()).toContain(running);
    for (const service of services)
      await f.checkout.cancel(who, org, { operationId: `stop-${service}`, service });
    const ended = await f.get();
    expect(ended).toContain(over);
    expect(ended).not.toContain(running);
    f.clock.at = "2026-03-14T00:00:00.000Z";
    await f.advance();
    await f.advance();
    f.later(1000);
    const returned = await f.get();
    expect(returned).toContain(later);
    expect(returned.includes(baseOnly)).toBe(maximumMicros === 2_000_000);
    expect(returned).not.toContain("再契約しても上限は変わりません");
    expect(returned).not.toContain('id="limit-title"');
    expect(await f.get(f.without)).not.toContain(later);

    await f.buy(services, maximumMicros);
    f.later(1000);
    expect(await f.get()).toContain('<h2 id="limit-title">月間上限を上げる</h2>');
    const { fields } = await f.confirmation("20.00");
    expect((await f.post(fields)).status).toBe(200);
    expect(await f.limit()).toBe(20_000_000);
    if (!services.includes("runtime")) await f.buy(["runtime"], 20_000_000);
    expect((await f.checkout.current(who, org)).active.runtime).toBe(true);
    // The month is paid once.
    expect(f.payments).toEqual(["2", "2"]);
  }
});
