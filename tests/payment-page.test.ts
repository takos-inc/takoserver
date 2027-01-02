import { expect, test } from "bun:test";
import { createAccountApi, createAccountPage } from "../src/index.ts";
import { problemHtml } from "../src/problem-pages.ts";
import { org, rig, who } from "./threshold-raise-rig.ts";

const baseUrl = "https://account.example/v1";
const pageUrl = "https://account.example/account";
const csrfToken = "test-csrf-0123456789-0123456789-012345";
const card1 = { id: "card_1", label: "Card 1" };
const card2 = { id: "card_2", label: "Card 2" };

/** One customer with a paid agreement, whose newest registered card is `newest`. */
async function site(services: ("management" | "runtime")[] = ["management", "runtime"]) {
  const f = rig();
  const person = { ...who };
  const session = { newest: card1 };
  const faults = { review: false, lostReply: false, unsent: false };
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
            paymentChange: {
              review: async (_request, card) => {
                if (faults.review) throw new Error("Host unavailable");
                return f.checkout.reviewThresholdPayment(person, org, card);
              },
              apply: async (_request, review) => {
                if (faults.unsent) throw new Error("Host unavailable");
                await f.checkout.applyThresholdPayment(person, org, review);
                if (faults.lostReply) throw new Error("Lost reply");
              },
              cards: async () => [card1, card2].filter(({ id }) => !f.processor.removed.has(id)),
            },
          }
        : {}),
      authenticate: async () => ({
        audience: "web",
        organizationLabel: "Example",
        csrfToken,
        paymentMethod: session.newest,
        paymentMethodPath: "/account/payment-method",
      }),
      apiFetch: async (request) => {
        request.headers.set("Cookie", "test=fixture");
        return api(request);
      },
    });
  const page = pageFor(true);
  const get = async (query = "", target = page) => {
    const response = await target(new Request(pageUrl + query));
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("<script");
    return text;
  };
  const post = (fields: Record<string, string>, target = page) =>
    target(
      new Request(pageUrl, {
        method: "POST",
        headers: { Origin: "https://account.example" },
        body: new URLSearchParams({ csrf: csrfToken, ...fields }),
      }),
    );
  /** What the buttons of the payment card say, and what each of them sends. */
  const buttons = (text: string) =>
    [...section(text).matchAll(/<form.*?<\/form>/g)].map(([form]) => ({
      label: /<button[^>]*>([^<]*)</.exec(form)?.[1] ?? "",
      fields: {
        action: /name="action" value="([^"]+)"/.exec(form)?.[1] ?? "",
        review: /name="review" value="([^"]+)"/.exec(form)?.[1] ?? "",
      },
    }));
  const fields = (label: string, text: string) => {
    const button = buttons(text).find((found) => found.label === label);
    if (!button) throw new Error(`No button ${label}`);
    return button.fields;
  };
  const press = async (label: string, text?: string) => post(fields(label, text ?? (await get())));
  return {
    ...f,
    person,
    session,
    faults,
    get,
    post,
    labels: (text: string) => buttons(text).map(({ label }) => label),
    fields,
    press,
    without: pageFor(false),
    buy: () => f.buy(services, 50_000_000),
    buyAgain: (card: string) => f.buy(services, 50_000_000, card),
    /** Usage reaches ten dollars, and the card is refused. */
    async refuse() {
      await f.spend(await f.resource(), "1000000000");
      f.processor.outcome = "failed";
      await f.advance();
      expect((await f.checkout.current(person, org)).collection?.state).toBe("failed");
    },
    card: async () => (await f.checkout.current(who, org)).consent?.paymentMethodId,
    state: async () => (await f.checkout.current(who, org)).collection?.state,
  };
}
/** The card of the page that is about a payment. */
const section = (text: string) =>
  /<section id="payment-action".*?<\/section>/.exec(text)?.[0] ?? "";
const same = "Card 1 で $10.00 をもう一度支払う";
const other = "Card 2 で $10.00 を支払う";

test("a running agreement uses a newly registered card after one press, without a charge", async () => {
  const f = await site();
  await f.buy();
  expect(section(await f.get())).toBe(""); // Nothing to do, nothing to read.
  f.session.newest = card2;
  const page = await f.get();
  expect(section(page)).toContain("<span>今の支払いに使うカード</span><span>Card 1</span>");
  expect(section(page)).toContain("<span>新しいカード</span><span>Card 2</span>");
  expect(section(page)).toContain("この操作では引き落としません。");
  expect(page).toContain('<a href="#payment-action">新しいカードは、まだ使っていません</a>');
  expect(f.labels(page)).toEqual(["このカードを今後の支払いに使う"]);

  const old = f.fields("このカードを今後の支払いに使う", page);
  for (const answer of [await f.post(old), await f.post(old)]) {
    expect(answer.status).toBe(200);
    const text = await answer.text();
    expect(text).toContain(
      "今後の支払いに Card 2 を使います。この変更による引き落としはありません。",
    );
    expect(text).toContain("利用可能 · Card 2");
    expect(section(text)).toBe("");
  }
  expect(await f.card()).toBe("card_2");
  expect(f.payments).toEqual(["2"]);
  // Later the first card is the new one. The approval from before does not count.
  f.session.newest = card1;
  await f.press("このカードを今後の支払いに使う");
  expect(await f.card()).toBe("card_1");
  f.session.newest = card2;
  const stale = await (await f.post(old)).text();
  expect(stale).toContain("カードを変更していません。");
  expect(await f.card()).toBe("card_1");
  // It waits while a payment is open.
  await f.spend(await f.resource(), "1000000000");
  const waiting = await f.get();
  expect(section(waiting)).toBe("");
  expect(waiting).toContain("支払いの確認が終わると変更できます");
});

test("a failed bill is paid once with the same card", async () => {
  const f = await site();
  await f.buy();
  await f.refuse();
  const page = await f.get();
  expect(section(page)).toContain("従量料金の自動精算");
  expect(section(page)).toContain("Card 1 · 2026-01-14 00:00:10 UTC");
  // The page must not say that apps stopped. They go on while the bill is open.
  expect(page).toContain("稼働中のアプリはまだ動きますが、未払いが増えると停止します。");
  expect(page).not.toContain("停止しています");
  await f.spend(await f.resource(), "1");
  expect(section(page)).toContain('<a href="/account/payment-method">別のカードを登録する</a>');
  expect(f.labels(page)).toEqual([same]);
  expect(page).toContain("上の「お支払い」を確認してください。");
  const fields = f.fields(same, page);

  // A double click, a second tab and the form that the browser sends again.
  f.processor.outcome = "paid";
  const answers = [...(await Promise.all([f.post(fields), f.post(fields)])), await f.post(fields)];
  for (const answer of answers) {
    expect(answer.status).toBe(303);
    expect(answer.headers.get("location")).toBe(`${pageUrl}?refresh=1`);
  }
  const paying = await f.get("?refresh=1");
  expect(paying).toContain("決済中");
  expect(paying).toContain('http-equiv="refresh" content="5;url=https://account.example/account?');
  expect(section(paying)).toBe("");
  expect(f.payments).toEqual(["2", "10"]);
  await f.advance();
  await f.advance();
  expect(f.payments).toEqual(["2", "10", "10"]);
  expect(f.cards).toEqual(["card_1", "card_1", "card_1"]);
  const paid = await f.get("?refresh=2");
  expect(paid).toContain("$10.00 の支払いが済みました（従量料金の自動精算）。");
  expect(paid).not.toContain("http-equiv");
  expect(section(paid)).toBe("");

  expect((await f.post(fields)).status).toBe(303);
  await f.advance();
  expect(f.payments).toHaveLength(3);
});

test("a failed bill is paid with a new card, which the agreement then keeps", async () => {
  const f = await site();
  await f.buy();
  await f.refuse();
  f.session.newest = card2;
  const page = await f.get();
  expect(f.labels(page)).toEqual([other, same]);
  expect(section(page)).toContain("このカードを今後の支払いにも使います。");
  expect(page).toContain("新しいカードは、まだ使っていません");
  f.processor.outcome = "paid";
  // Two different buttons of the same bill. Only the first counts.
  const [first, second] = await Promise.all([f.press(other, page), f.press(same, page)]);
  expect([first.status, second.status]).toEqual([303, 303]);
  await f.advance();
  await f.advance();
  expect(f.payments).toEqual(["2", "10", "10"]);
  expect(f.cards.at(-1)).toBe("card_2");
  expect(await f.card()).toBe("card_2");
  expect(await f.get()).toContain("利用可能 · Card 2");
});

test("apps that are used while the customer reads the page do not stop the payment", async () => {
  const f = await site();
  await f.buy();
  const settle = async () => f.hold(await f.resource(), "1");
  const [first, second, third] = [await settle(), await settle(), await settle()];
  // A new card for later payments, with nothing to pay now.
  f.session.newest = card2;
  const change = await f.get();
  await first();
  expect(await (await f.press("このカードを今後の支払いに使う", change)).text()).toContain(
    "今後の支払いに Card 2 を使います。",
  );
  expect(await f.card()).toBe("card_2");

  await f.refuse();
  const failed = await f.get();
  await second();
  f.processor.outcome = "paid";
  const pressed = await f.press("Card 2 で $10.00 をもう一度支払う", failed);
  expect(pressed.status).toBe(303);
  await third();
  await f.advance();
  expect(f.payments).toEqual(["2", "10", "10"]);
  expect(await f.state()).toBe("current");
});

test("a second refusal is a new bill, and the approval of the first does not count for it", async () => {
  const f = await site();
  await f.buy();
  await f.refuse();
  const before = await f.get();
  f.later(60_000);
  await f.press(same);
  await f.advance();
  expect(f.payments).toEqual(["2", "10", "10"]);
  const again = await f.get("?refresh=1");
  expect(section(again)).toContain("2026-01-14 00:01:10 UTC");
  expect(again).not.toContain("支払いが済みました");
  f.processor.outcome = "paid";
  const stale = await f.press(same, before);
  expect(stale.status).toBe(200);
  const text = await stale.text();
  expect(text).toContain("前の画面から状態が変わりました。この操作では支払っていません。");
  expect(f.labels(text)).toEqual([same]);
  await f.advance();
  expect(f.payments).toHaveLength(3);
});

test("the first payment of an order is paid again in the same place", async () => {
  const f = await site();
  const quoted = await f.post({
    action: "quote",
    requestId: "test-request-0123456789",
    service: "management",
    maximum: "5",
  });
  const orderId = new URL(quoted.headers.get("location") ?? "").searchParams.get("order") ?? "";
  await f.post({ action: "approve", orderId, confirm: "yes" });
  f.processor.outcome = "failed";
  await f.advance();
  const page = await f.get();
  expect(section(page)).toContain("利用開始");
  expect(page).toContain("上の「お支払い」で支払うと、利用を開始します。");
  expect(page).toContain('<a class="fund" href="#payment-action">支払いを確認する</a>');
  f.processor.outcome = "paid";
  await f.press("Card 1 で $2.00 をもう一度支払う");
  await f.advance();
  expect((await f.checkout.current(who, org)).active).toEqual({ management: true, runtime: false });
  expect(await f.get("?refresh=1")).toContain("$2.00 の支払いが済みました（利用開始）。");
});

test("an ended agreement pays its last bill, and never another month", async () => {
  const f = await site(["management"]);
  await f.buy();
  await f.ledger.reserve(who, org, {
    id: "use",
    service: "management",
    meter: "hosted-runner",
    appId: null,
    at: f.clock.at,
    priceVersion: "usd-v1",
    amountMicros: 3_000_000,
  });
  await f.ledger.settle(who, org, "use", 3_000_000, f.clock.at);
  f.clock.at = "2026-02-14T00:00:00.000Z";
  f.processor.outcome = "failed";
  await f.advance();
  const running = await f.get();
  expect(f.labels(running)).toEqual(["Card 1 で $5.00 をもう一度支払う"]);
  await f.checkout.cancel(who, org, { operationId: "stop", service: "management" });
  f.processor.outcome = "paid";
  expect(await (await f.press("Card 1 で $5.00 をもう一度支払う", running)).text()).toContain(
    "この操作では支払っていません。",
  );
  f.session.newest = card2;
  const ended = await f.get();
  expect(section(ended)).toContain("次の月の基本料を除いた額だけを支払います。");
  expect(f.labels(ended)).toEqual(["Card 2 で $3.00 を支払う", "Card 1 で $3.00 をもう一度支払う"]);
  await f.press("Card 2 で $3.00 を支払う");
  await f.advance();
  await f.advance();
  expect(f.payments).toEqual(["2", "5", "3"]);
  expect(f.cards.at(-1)).toBe("card_2");
  expect(await f.get("?refresh=1")).toContain("$3.00 の支払いが済みました（終了時の精算）。");
});

test("a customer whose agreement ended returns with another card", async () => {
  for (const settled of [false, true]) {
    const f = await site(["management"]);
    await f.buy();
    f.clock.at = "2026-01-20T00:00:00.000Z";
    await f.checkout.cancel(who, org, { operationId: "stop", service: "management" });
    f.clock.at = "2026-01-21T00:00:00.000Z";
    if (settled) {
      f.clock.at = "2026-02-14T00:00:00.000Z";
      await f.advance();
      await f.advance();
    }
    f.processor.removed.add("card_1");
    f.session.newest = card2;
    const ended = await f.get();
    expect(ended).toContain("前の支払い方法を現在利用できません。");
    expect(f.labels(ended)).toEqual(["このカードを今後の支払いに使う"]);
    const answer = await (await f.press("このカードを今後の支払いに使う", ended)).text();
    expect(answer).toContain("今後の支払いに Card 2 を使います。");
    expect(answer).not.toContain("前の支払い方法を現在利用できません。");
    expect(answer).toContain('name="service" value="management"');
    expect(f.payments).toEqual(["2"]);
    await f.buyAgain("card_2");
    expect((await f.checkout.current(who, org)).active.management).toBe(true);
    // The month that is already paid is not paid twice.
    expect(f.payments).toEqual(settled ? ["2", "2"] : ["2"]);
    expect(f.cards.at(-1)).toBe(settled ? "card_2" : "card_1");
  }
});

test("a card that is gone is not offered, and its old form pays nothing", async () => {
  const f = await site();
  await f.buy();
  await f.refuse();
  const before = await f.get();
  f.processor.removed.add("card_1");
  const gone = await f.get();
  expect(f.labels(gone)).toEqual([]);
  expect(section(gone)).toContain("登録済みのカードでは、今は支払えません。");
  expect(section(gone)).toContain("別のカードを登録する");
  expect(await (await f.press(same, before)).text()).toContain("この操作では支払っていません。");
  f.session.newest = card2;
  const page = await f.get();
  expect(f.labels(page)).toEqual([other]);
  expect(section(page)).toContain("現在使えないカード · ");
  await f.advance();
  expect(f.payments).toEqual(["2", "10"]);
});

test("a refusal that the processor has not closed yet offers nothing until it has", async () => {
  for (const late of ["paid", "failed"] as const) {
    const f = await site();
    await f.buy();
    await f.spend(await f.resource(), "1000000000");
    f.processor.outcome = "action-required";
    await f.advance();
    f.session.newest = card2;
    const open = await f.get();
    expect(section(open)).toContain("カード会社がこの支払いを承認していません。");
    expect(section(open)).not.toContain("payment-method");
    expect(f.labels(open)).toEqual([]);
    // The payment of that attempt arrives late, or never.
    for (const [key, receipt] of f.receipts)
      if (receipt.outcome !== "paid")
        f.receipts.set(key, { ...receipt, eventId: "late", outcome: late });
    f.later(60_000);
    await f.advance();
    const closed = await f.get();
    expect(f.labels(closed)).toEqual(
      late === "paid" ? ["このカードを今後の支払いに使う"] : [other, same],
    );
    expect(f.payments).toEqual(["2", "10"]);
  }
});

test("only a person who may pay sees a button or can press one", async () => {
  const f = await site();
  await f.buy();
  await f.refuse();
  const sent = f.fields(same, await f.get());
  f.processor.outcome = "paid";
  f.person.actor = "viewer";
  const page = await f.get();
  expect(section(page)).toBe("");
  expect(page).not.toContain("もう一度支払う");
  expect((await f.post(sent)).status).toBe(403);
  f.person.actor = "owner";
  for (const fields of [
    { ...sent, csrf: "wrong-csrf-0123456789-0123456789-01234" },
    { action: "use-card", review: sent.review, csrf: "" },
  ])
    expect((await f.post(fields)).status).toBe(403);
  for (const fields of [
    { action: "pay" },
    { action: "pay", review: "1" },
    { ...sent, amount: "1" },
  ] as Record<string, string>[])
    expect((await f.post(fields)).status).toBe(400);
  // The form of a payment never changes a card, and a made-up approval pays nothing.
  expect((await f.post({ ...sent, action: "use-card" })).status).toBe(200);
  expect(await (await f.post({ ...sent, review: "0".repeat(64) })).text()).toContain(
    "この操作では支払っていません。",
  );
  await f.advance();
  expect(f.payments).toEqual(["2", "10"]);
});

test("an answer that is lost is reported by the stored state, and a second press is safe", async () => {
  const f = await site();
  await f.buy();
  await f.refuse();
  f.faults.review = true;
  const closed = await f.get();
  expect(section(closed)).toContain("今は支払いの手続きを確認できません。");
  expect(f.labels(closed)).toEqual([]);
  f.faults.review = false;
  f.processor.outcome = "paid";
  f.faults.unsent = true;
  const unsent = await (await f.press(same)).text();
  expect(unsent).toContain("支払いを始められたか、まだ確認できません。");
  f.faults.review = true;
  expect(await (await f.press(same, unsent)).text()).toContain(
    "今は支払いの手続きを確認できません。この操作では支払っていません。",
  );
  f.faults.review = false;
  f.faults.unsent = false;
  f.faults.lostReply = true;
  expect((await f.press(same, unsent)).status).toBe(303);
  await f.advance();
  await f.advance();
  expect(f.payments).toEqual(["2", "10", "10"]);
});

test("an older host keeps the page with the link only", async () => {
  const f = await site();
  await f.buy();
  f.session.newest = card2;
  const running = await f.get("", f.without);
  expect(section(running)).toBe("");
  expect(running).toContain("確認が必要");
  f.session.newest = card1;
  await f.refuse();
  const { review } = f.fields(same, await f.get());
  const page = await f.get("", f.without);
  expect(section(page)).toContain(
    '<a class="fund" href="/account/payment-method">支払いを確認する</a>',
  );
  expect(f.labels(page)).toEqual([]);
  expect(page).toContain("支払いに失敗しました。支払い方法を確認してください。");
  expect((await f.post({ action: "pay", review }, f.without)).status).toBe(400);
  await f.advance();
  expect(f.payments).toEqual(["2", "10"]);
});

test("the public page about a failed payment names the parts of this page", async () => {
  const f = await site();
  await f.buy();
  await f.refuse();
  const page = section(await f.get());
  for (const locale of ["en", "ja"] as const) {
    const problem = problemHtml("payment-failed", locale, {
      apiOrigin: "https://api.example",
      accountOrigin: "https://account.example",
      siteAssets: false,
    });
    for (const name of ["お支払い", "もう一度支払う", "別のカードを登録する"]) {
      expect(page).toContain(name);
      expect(problem).toContain(`「${name}」`);
    }
  }
});
