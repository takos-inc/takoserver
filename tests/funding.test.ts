import { describe, expect, test } from "bun:test";
import { Problem } from "../src/core/problem.ts";
import { applyFundingDecision, beginOpen, confirmFunding } from "../src/settlement/funding.ts";
import { get } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";
import { probeApi } from "./probe-api.ts";
import { checkoutMethod, method as postpaidMethod, probeProfile } from "./probe-profile.ts";

const origin = "http://127.0.0.1:9876";
const path = `${origin}/takoform/v1`;
const tokens = { token: "writer", secondaryToken: "secondary", readOnlyToken: "reader" };
type Body = Record<string, unknown>;

async function fixture(
  options: { method?: string; profile?: ReturnType<typeof probeProfile> } = {},
) {
  const store = memoryStore();
  const profile = options.profile ?? probeProfile();
  const api = await probeApi(origin, store, tokens, store, true, profile);
  const domain = profile.domain;
  let serial = 0;
  const request = async (
    suffix: string,
    method = "GET",
    body?: Body,
    token = tokens.token,
    key?: string,
  ) => {
    const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
    if (body) headers["Content-Type"] = "application/json";
    if (method === "POST") headers["Idempotency-Key"] = key ?? `funding-test-key-${++serial}`;
    const response = await api(
      new Request(path + suffix, {
        method,
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
    return {
      status: response.status,
      headers: response.headers,
      body: (await response.json()) as Body,
    };
  };
  const open = (key?: string) =>
    request(
      "/allowances",
      "POST",
      {
        method: options.method ?? checkoutMethod,
        asset: "USD",
        maxAmount: "5.00",
        windowSeconds: 3600,
      },
      tokens.token,
      key,
    );
  return { store, domain, request, open };
}

function attemptId(body: Body): string {
  const action = body.nextAction as { url: string };
  return action.url.split("/").at(-1) as string;
}

describe("correlated async funding", () => {
  test("postpaid top-up rechecks the cap after a concurrent funding change", async () => {
    const profile = probeProfile();
    let nested: (() => Promise<void>) | null = null;
    const checkedCaps: string[] = [];
    profile.verifyPostpaid = async (...args: unknown[]) => {
      checkedCaps.push(args[3] as string);
      if (nested) {
        const run = nested;
        nested = null;
        await run();
      }
      return true;
    };
    const f = await fixture({ method: postpaidMethod, profile });
    const opened = await f.open();
    expect(opened.status).toBe(200);
    const allowanceId = opened.body.id as string;
    nested = async () => {
      const second = await f.request(
        `/allowances/${allowanceId}/fund`,
        "POST",
        { addAmount: "1.00" },
        tokens.token,
        "nested-postpaid-topup",
      );
      expect(second.status).toBe(200);
    };
    const first = await f.request(
      `/allowances/${allowanceId}/fund`,
      "POST",
      { addAmount: "1.00" },
      tokens.token,
      "initial-postpaid-topup",
    );
    expect(first.status).toBe(200);
    expect(checkedCaps).toEqual(["5.00", "6", "6", "7"]);
    const current = await f.request(`/allowances/${allowanceId}`);
    expect(current.body.maxAmount).toBe("7");
  });
  test("open is pending, redacted, replayable, and confirms from durable evidence", async () => {
    const f = await fixture();
    const key = "funding-open-replay-01";
    const first = await f.open(key);
    expect(first.status).toBe(202);
    expect(first.headers.get("Retry-After")).toBe("1");
    expect(first.body.status).toBe("pending");
    expect(first.body.maxAmount).toBe("0");
    expect(first.body.windowStartedAt).toBeNull();
    const id = first.body.id as string;
    const attempt = attemptId(first.body);
    const read = await f.request(`/allowances/${id}`, "GET", undefined, tokens.readOnlyToken);
    expect(read.body.nextAction).toBeNull();
    const listed = await f.request("/allowances", "GET", undefined, tokens.readOnlyToken);
    expect((listed.body.items as Body[])[0]?.nextAction).toBeNull();
    const replay = await f.open(key);
    expect(replay.status).toBe(202);
    expect(replay.body.id).toBe(id);
    expect(replay.body.nextAction).toEqual(first.body.nextAction);
    await expect(
      confirmFunding(f.domain, f.store, "primary", {
        principal: "primary",
        allowanceId: id,
        attemptId: attempt,
        amount: "6.00",
        asset: "USD",
        outcome: "confirmed",
        at: "2026-12-12T00:00:00.000Z",
      }),
    ).rejects.toMatchObject({ status: 409 });
    const confirmed = await confirmFunding(f.domain, f.store, "primary", {
      principal: "primary",
      allowanceId: id,
      attemptId: attempt,
      amount: "5.00",
      asset: "USD",
      outcome: "confirmed",
      at: "2026-12-12T00:00:00.000Z",
    });
    expect(confirmed?.status).toBe("active");
    expect(confirmed?.maxAmount).toBe("5.00");
    expect(confirmed?.windowStartedAt).toBe("2026-12-12T00:00:00.000Z");
    expect(confirmed?.nextAction).toBeNull();
    expect((await f.open(key)).status).toBe(200);
    expect(
      await confirmFunding(f.domain, f.store, "primary", {
        principal: "primary",
        allowanceId: id,
        attemptId: attempt,
        amount: "5.00",
        asset: "USD",
        outcome: "confirmed",
        at: "2026-12-12T00:00:01.000Z",
      }),
    ).toBeNull();
  });

  test("top-up failure remains tied to its attempt and a later attempt can confirm", async () => {
    const f = await fixture();
    const opened = await f.open();
    const id = opened.body.id as string;
    await confirmFunding(f.domain, f.store, "primary", {
      principal: "primary",
      allowanceId: id,
      attemptId: attemptId(opened.body),
      amount: "5.00",
      asset: "USD",
      outcome: "confirmed",
      at: new Date().toISOString(),
    });
    const fundKey = "funding-topup-failed-01";
    const first = await f.request(
      `/allowances/${id}/fund`,
      "POST",
      { addAmount: "1.00" },
      tokens.token,
      fundKey,
    );
    expect(first.status).toBe(202);
    expect(first.body.status).toBe("active");
    expect(first.body.maxAmount).toBe("5.00");
    expect((await f.request(`/allowances/${id}/fund`, "POST", { addAmount: "1.00" })).status).toBe(
      409,
    );
    await confirmFunding(f.domain, f.store, "primary", {
      principal: "primary",
      allowanceId: id,
      attemptId: attemptId(first.body),
      amount: "1.00",
      asset: "USD",
      outcome: "failed",
      detail: "Card declined",
      at: "2026-12-12T00:00:01.000Z",
    });
    const failed = await f.request(
      `/allowances/${id}/fund`,
      "POST",
      { addAmount: "1.00" },
      tokens.token,
      fundKey,
    );
    expect(failed.status).toBe(402);
    expect(failed.body.detail).toBe("Card declined");
    const fresh = await f.request(`/allowances/${id}/fund`, "POST", { addAmount: "1.00" });
    expect(fresh.status).toBe(202);
    await confirmFunding(f.domain, f.store, "primary", {
      principal: "primary",
      allowanceId: id,
      attemptId: attemptId(fresh.body),
      amount: "1.00",
      asset: "USD",
      outcome: "confirmed",
      at: "2026-12-12T00:00:02.000Z",
    });
    expect((await f.request(`/allowances/${id}`)).body.maxAmount).toBe("6");
    expect((await f.request(`/allowances/${id}`)).body.nextAction).toBeNull();
    expect(
      (
        await f.request(
          `/allowances/${id}/fund`,
          "POST",
          { addAmount: "1.00" },
          tokens.token,
          fundKey,
        )
      ).status,
    ).toBe(402);
  });

  test("close cancels pending open and late confirmations cannot resurrect it", async () => {
    const f = await fixture();
    const opened = await f.open();
    const id = opened.body.id as string;
    const closed = await f.request(
      `/allowances/${id}/close`,
      "POST",
      undefined,
      tokens.token,
      "funding-close-pending-01",
    );
    expect(closed.status).toBe(200);
    expect(closed.body.status).toBe("closed");
    expect(closed.body.settlement).toMatchObject({ closeReason: "client_requested" });
    expect(
      await confirmFunding(f.domain, f.store, "primary", {
        principal: "primary",
        allowanceId: id,
        attemptId: attemptId(opened.body),
        amount: "5.00",
        asset: "USD",
        outcome: "confirmed",
        at: "2026-12-12T00:00:00.000Z",
      }),
    ).toBeNull();
    expect((await f.request(`/allowances/${id}`)).body.status).toBe("closed");
    expect((await f.open("funding-close-pending-01")).status).toBe(409);
  });

  test("close cancels an active top-up without changing its cap", async () => {
    const f = await fixture();
    const opened = await f.open();
    const id = opened.body.id as string;
    await confirmFunding(f.domain, f.store, "primary", {
      principal: "primary",
      allowanceId: id,
      attemptId: attemptId(opened.body),
      amount: "5.00",
      asset: "USD",
      outcome: "confirmed",
      at: new Date().toISOString(),
    });
    const topup = await f.request(
      `/allowances/${id}/fund`,
      "POST",
      { addAmount: "1.00" },
      tokens.token,
      "funding-cancel-topup-01",
    );
    expect(topup.status).toBe(202);
    const close = await f.request(
      `/allowances/${id}/close`,
      "POST",
      undefined,
      tokens.token,
      "funding-cancel-close-01",
    );
    expect(close.status).toBe(202);
    expect(close.headers.get("Retry-After")).toBe("1");
    expect(close.body.nextAction).toBeNull();
    expect(
      await confirmFunding(f.domain, f.store, "primary", {
        principal: "primary",
        allowanceId: id,
        attemptId: attemptId(topup.body),
        amount: "1.00",
        asset: "USD",
        outcome: "confirmed",
        at: new Date().toISOString(),
      }),
    ).toBeNull();
    const current = await f.request(`/allowances/${id}`);
    expect(current.body.maxAmount).toBe("5.00");
    expect(current.body.status).toBe("closing");
    expect(
      (
        await f.request(
          `/allowances/${id}/fund`,
          "POST",
          { addAmount: "1.00" },
          tokens.token,
          "funding-cancel-topup-01",
        )
      ).status,
    ).toBe(402);
  });

  test("invalid checkout URL cannot be published and leaves intent pending", async () => {
    const f = await fixture();
    const request = {
      organization: "primary",
      allowanceId: "alw_invalid",
      attemptId: "fat_invalid",
      method: checkoutMethod,
      asset: "USD",
      amount: "5.00",
      kind: "open" as const,
    };
    await f.store.transact("primary", () =>
      beginOpen(
        f.domain.methods,
        request,
        "funding-invalid-url-01",
        "digest",
        "5.00",
        null,
        null,
        "2026-12-12T00:00:00.000Z",
      ),
    );
    await expect(
      f.store.transact("primary", () =>
        applyFundingDecision(
          f.domain,
          request.attemptId,
          {
            status: "pending",
            nextAction: { kind: "redirect", url: "https://checkout.example.test/a/%2e%2e/b" },
          },
          "2026-12-12T00:00:00.000Z",
        ),
      ),
    ).rejects.toBeInstanceOf(Problem);
    const stored = await f.store.transact("primary", () =>
      get<Body>("allowance", request.allowanceId),
    );
    expect(stored?.nextAction).toBeNull();
    expect(stored?.status).toBe("pending");
  });

  test("immediate decline clears the key so the payer can retry", async () => {
    const f = await fixture();
    const request = {
      organization: "primary",
      allowanceId: "alw_declined",
      attemptId: "fat_declined",
      method: checkoutMethod,
      asset: "USD",
      amount: "5.00",
      kind: "open" as const,
    };
    await f.store.transact("primary", () =>
      beginOpen(
        f.domain.methods,
        request,
        "funding-decline-key-01",
        "digest",
        "5.00",
        null,
        null,
        "2026-12-12T00:00:00.000Z",
      ),
    );
    const result = await f.store.transact("primary", () =>
      applyFundingDecision(
        f.domain,
        request.attemptId,
        { status: "declined", detail: "Credit declined" },
        "2026-12-12T00:00:00.000Z",
      ),
    );
    expect(result).toEqual({ status: 402, detail: "Credit declined" });
    expect(
      await f.store.transact("primary", () => get("replay", "funding-decline-key-01")),
    ).toBeNull();
    expect(
      await f.store.transact("primary", () => get("allowance", request.allowanceId)),
    ).toBeNull();
    await f.store.transact("primary", () =>
      beginOpen(
        f.domain.methods,
        { ...request, attemptId: "fat_declined_retry" },
        "funding-decline-key-01",
        "digest",
        "5.00",
        null,
        null,
        "2026-12-12T00:00:01.000Z",
      ),
    );
  });
});

test("funding lookup loss and restart preserve one durable attempt and one checkout", async () => {
  const { createApi, HostKeys } = await import("../src/index.ts");
  const { probeForms, probeTarget } = await import("./probe-fixtures.ts");
  const store = memoryStore();
  const keys = await HostKeys.fromBytes(new Uint8Array(32).fill(1), new Uint8Array(32).fill(2));
  const seen: string[] = [];
  const api = () =>
    createApi({
      baseUrl: path,
      keys,
      store,
      forms: probeForms,
      capacity: 5,
      target: probeTarget(),
      authenticate: async () => ({ organization: "primary", actor: "payer", sessionId: null }),
      authorize: function* () {
        yield* get("test", "permission");
        return { write: true, billing: true };
      },
      settlement: {
        ...probeProfile(),
        funding: async (req) => {
          seen.push(req.attemptId);
          if (seen.length === 1) throw new Error("lookup interrupted");
          return {
            status: "pending",
            nextAction: { kind: "redirect", url: "https://checkout.example.test/" + req.attemptId },
          };
        },
      },
    });
  const open = () =>
    api().fetch(
      new Request(path + "/allowances", {
        method: "POST",
        headers: {
          Authorization: "Bearer local-fixture",
          "Content-Type": "application/json",
          "Idempotency-Key": "test-funding-interruption",
        },
        body: JSON.stringify({ method: checkoutMethod, asset: "USD", maxAmount: "5.00" }),
      }),
    );
  expect((await open()).status).toBeGreaterThanOrEqual(500);
  const resumed = await open();
  expect(resumed.status).toBe(202);
  const item = (await resumed.json()) as Body;
  expect(attemptId(item)).toBe(seen[0] as string);
  expect(((await (await open()).json()) as Body).id).toBe(item.id);
  expect(seen).toEqual([seen[0] as string, seen[0] as string]);
  expect(
    await store.transact("primary", () => probeProfile().domain.allowances(true)),
  ).toHaveLength(1);
});
