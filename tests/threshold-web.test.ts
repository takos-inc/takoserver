import { test, expect } from "bun:test";
import { createAccountApi, createAccountPage, type CollectionRail } from "../src/index.ts";
import { fixture, first } from "./threshold-contract.ts";
import { memoryStore } from "./memory.ts";

test("direct Web checkout reads real partial, failed, recovered and collected ledger entries", async () => {
  const f = fixture(memoryStore());
  const baseUrl = "https://account.example/v1",
    pageUrl = "https://account.example/account";
  const csrfToken = "test-csrf-0123456789-0123456789-012345";
  const account = createAccountApi({
    baseUrl,
    checkout: f.checkout,
    ledger: f.ledger,
    now: () => f.clock.at,
    authenticate: async () => ({
      principal: f.who,
      audience: "web",
      credential: "cookie",
      csrfToken,
    }),
  });
  const page = createAccountPage({
    pageUrl,
    apiBaseUrl: baseUrl,
    authenticate: async () => ({
      audience: "web",
      organizationLabel: "Example",
      csrfToken,
      paymentMethod: { id: "mock", label: "test card" },
    }),
    apiFetch: async (request) => {
      request.headers.set("Cookie", "test=fixture");
      return account(request);
    },
  });
  const get = async (url = pageUrl) => {
    const response = await page(new Request(url));
    const content = await response.text();
    expect(response.status, content.slice(-320)).toBe(200);
    return content;
  };
  const post = async (fields: Record<string, string>) => {
    const res = await page(
      new Request(pageUrl, {
        method: "POST",
        headers: {
          Origin: "https://account.example",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ ...fields, csrf: csrfToken }),
      }),
    );
    expect(res.status, (await res.text()).slice(-250)).toBe(303);
    const location = res.headers.get("Location");
    if (!location) throw new Error("Missing redirect");
    return new URL(location, pageUrl);
  };
  expect(await get()).toContain("$2");
  const url = await post({
    action: "quote",
    service: "management",
    requestId: "sub-0123456789-12345678",
    maximum: "25.40",
  });
  const review = await get(url.href);
  expect(review).toContain("$10");
  expect(review).not.toContain("最低月額");
  const id = url.searchParams.get("order");
  if (!id) throw new Error("Missing order");
  await post({ action: "approve", orderId: id, confirm: "yes" });
  expect(await get()).toContain("$2");
  let success = false;
  const rail: CollectionRail = {
    async lookup() {
      return null;
    },
    async collect(q) {
      return { ...q, eventId: crypto.randomUUID(), outcome: success ? "paid" : "failed" };
    },
  };
  await f.advance(rail);
  const failed = await get(url.href);
  expect(failed).toContain("支払い");
  expect(failed).not.toContain("最低月額");
  expect(await f.funded()).toBe(false);
  success = true;
  await f.checkout.retryCollection("org", 1);
  await f.advance(rail);
  expect(await f.funded()).toBe(true);
  expect(await get(url.href)).not.toContain("最低月額");
  await f.reserve("ticket", 10_000_001);
  await f.store.transact("org", () =>
    f.ledger.settleTransaction(f.who, "org", "ticket", 10_000_000, first, 53),
  );
  await f.advance(rail);
  const content = await get();
  expect(content).toContain("$0.00000053");
  expect(content).toContain("$12.00000053");
  expect(content).toContain("$13.39999947");
  expect(content).not.toContain("collect_");
});
