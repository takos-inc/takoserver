import { expect, test } from "bun:test";
import { BillingLedger, type Consent, type Reservation } from "../src/billing/ledger.ts";
import {
  createManagementApi,
  type ManagementMeter,
  type ManagementPriceCatalog,
} from "../src/billing/management.ts";
import type { Authorize, Principal } from "../src/core/access.ts";
import type { CollectionRail } from "../src/index.ts";
import { get } from "../src/storage/transaction.ts";
import { memoryStore } from "./memory.ts";
import { first, fixture as thresholdFixture, next } from "./threshold-contract.ts";

const start = "2026-01-01T00:00:00.000Z";
const baseUrl = "https://billing.example/api/v1";
const route = `${baseUrl}/management/metering/quotes`;
const consent: Consent = {
  currency: "USD",
  taxMode: "inclusive",
  minimumMicros: 100_000,
  maximumMicros: 1_000_000,
  priceVersion: "v1",
  paymentMethodId: "test-method",
};
const account: Principal = { organization: "org", actor: "owner", sessionId: null };
const authorize: Authorize = function* (principal) {
  yield* get("test", "authorization");
  return { write: ["source-a", "source-b", "owner"].includes(principal.actor), billing: true };
};

async function fixture(runtime = false) {
  const owners = new Map<string, { sourceId: string; appId: string; meter: ManagementMeter }>();
  const measured = new Map<string, number>();
  const store = memoryStore();
  const ledger = new BillingLedger(store, authorize);
  await ledger.consent(account, "org", "consent-1", consent);
  await ledger.start(account, "org", "start-management", "management", start);
  if (runtime) await ledger.start(account, "org", "start-runtime", "runtime", start);
  let now = "2026-01-01T00:00:01.000Z";
  let version = "v1";
  let runnerUnitMicros = 100_000;
  let nextId = 0;
  const api = createManagementApi({
    baseUrl,
    store,
    ledger,
    now: () => now,
    newQuoteId: () => `quote_${++nextId}`,
    verifyMachineCredential: async (request) => {
      const bearer = request.headers.get("Authorization");
      if (bearer !== "Bearer machine-a" && bearer !== "Bearer machine-b") return null;
      const sourceId = bearer === "Bearer machine-a" ? "source-a" : "source-b";
      return {
        audience: "management-metering",
        sourceId,
        principal: { organization: "org", actor: sourceId, sessionId: null },
      };
    },
    priceCatalog: (): ManagementPriceCatalog => ({
      priceVersion: version,
      runnerUnit: "minute",
      stateUnit: "MiB-hour",
      runnerUnitMicros,
      stateUnitMicros: 50_000,
    }),
    ownsWork: function* (identity, work) {
      yield* get("test", "ownership");
      const owner = owners.get(work.workId);
      return (
        owner?.sourceId === identity.sourceId &&
        owner.appId === work.appId &&
        owner.meter === work.meter
      );
    },
    verifyMeasurement: function* (_identity, work, units) {
      yield* get("test", "measurement");
      return measured.get(work.workId) === units;
    },
  });
  const request = async (
    suffix: string,
    body?: unknown,
    token = "machine-a",
    extra: Record<string, string> = {},
  ) => {
    const response = await api(
      new Request(route + suffix, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...extra,
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const own = (workId: string, appId: string, meter: ManagementMeter, sourceId = "source-a") =>
    owners.set(workId, { sourceId, appId, meter });
  const setNow = (time: string) => {
    now = time;
  };
  const setMeasured = (workId: string, units: number) => {
    measured.set(workId, units);
  };
  const setPrice = (newVersion: string, unit = runnerUnitMicros) => {
    version = newVersion;
    runnerUnitMicros = unit;
  };
  return { api, store, ledger, request, own, setNow, setPrice, setMeasured };
}

test("trusted quote, reserve and finalize charge once at the pinned integer price", async () => {
  const f = await fixture();
  f.own("run-1", "app-a", "hosted-runner");
  const body = { workId: "run-1", appId: "app-a", meter: "hosted-runner", maxUnits: 3 };
  const quote = await f.request("", body);
  expect(quote.status).toBe(201);
  expect(quote.body.maximumMicros).toBe(300_000);
  expect(quote.body.unitMicros).toBe(100_000);
  expect((await f.ledger.view(account, "org", start)).period?.usageMicros).toBe(0);
  expect((await f.request("", body)).body.id).toBe(quote.body.id);
  const id = quote.body.id as string;
  const reserved = await f.request(`/${id}/reserve`);
  expect(reserved.status).toBe(200);
  expect(reserved.body.status).toBe("reserved");
  expect((await f.ledger.view(account, "org", start)).period?.reservedMicros).toBe(300_000);
  expect((await f.request(`/${id}/reserve`)).body.status).toBe("reserved");
  f.setPrice("v2", 250_000);
  expect((await f.request(`/${id}/finalize`, { units: 2 })).status).toBe(403);
  f.setMeasured("run-1", 2);
  const finalized = await f.request(`/${id}/finalize`, { units: 2 });
  expect(finalized.status).toBe(200);
  expect(finalized.body.settledMicros).toBe(200_000);
  expect((await f.request(`/${id}/finalize`, { units: 2 })).body.settledMicros).toBe(200_000);
  expect((await f.request(`/${id}/finalize`, { units: 1 })).status).toBe(409);
  const view = await f.ledger.usageBreakdown(account, "org", start);
  expect(view.byService.management.usageMicros).toBe(200_000);
  expect(view.byService.runtime.usageMicros).toBe(0);
  expect(view.byApp["app-a"]?.usageMicros).toBe(200_000);
  expect(view.reservedMicros).toBe(0);
});

test("release returns reserved capacity and cannot be finalized", async () => {
  const f = await fixture();
  f.own("state-1", "app-a", "hosted-state");
  const quote = await f.request("", {
    workId: "state-1",
    appId: "app-a",
    meter: "hosted-state",
    maxUnits: 4,
  });
  expect(quote.body.maximumMicros).toBe(200_000);
  const id = quote.body.id as string;
  expect((await f.request(`/${id}/reserve`)).status).toBe(200);
  expect((await f.request(`/${id}/release`)).body.status).toBe("released");
  expect((await f.request(`/${id}/release`)).body.status).toBe("released");
  expect((await f.request(`/${id}/finalize`, { units: 1 })).status).toBe(409);
  expect((await f.ledger.view(account, "org", start)).period?.reservedMicros).toBe(0);
});

test("machine audience, ownership and work identity fence other callers and changed payload", async () => {
  const f = await fixture();
  f.own("run-2", "app-a", "hosted-runner");
  const body = { workId: "run-2", appId: "app-a", meter: "hosted-runner", maxUnits: 1 };
  expect((await f.request("", body, "account-service")).status).toBe(403);
  expect((await f.request("", body, "machine-a", { Cookie: "session=x" })).status).toBe(403);
  expect(
    (await f.request("", body, "machine-a", { Origin: "https://browser.example" })).status,
  ).toBe(403);
  expect((await f.request("", { ...body, maximumMicros: 1 })).status).toBe(400);
  expect((await f.request("", { ...body, appId: "app-b" })).status).toBe(403);
  const quote = await f.request("", body);
  const id = quote.body.id as string;
  expect((await f.request("", { ...body, maxUnits: 2 })).status).toBe(409);
  expect((await f.request("", body, "machine-b")).status).toBe(403);
  expect((await f.request(`/${id}/reserve`, undefined, "machine-b")).status).toBe(403);
  f.own("run-2", "app-a", "hosted-runner", "source-b");
  expect((await f.request(`/${id}/reserve`)).status).toBe(403);
});

test("stale quote or changed trusted price cannot reserve", async () => {
  const f = await fixture();
  f.own("run-stale", "app-a", "hosted-runner");
  const body = { workId: "run-stale", appId: "app-a", meter: "hosted-runner", maxUnits: 1 };
  const q = await f.request("", body);
  f.setPrice("v1", 200_000);
  expect((await f.request(`/${q.body.id}/reserve`)).status).toBe(409);
  f.setPrice("v1", 100_000);
  f.setNow("2026-01-01T00:06:00.000Z");
  expect((await f.request(`/${q.body.id}/reserve`)).status).toBe(409);
});

test("runtime reservation cannot be claimed as a management quote", async () => {
  const f = await fixture(true);
  f.own("run-collision", "app-a", "hosted-runner");
  const q = await f.request("", {
    workId: "run-collision",
    appId: "app-a",
    meter: "hosted-runner",
    maxUnits: 1,
  });
  await f.ledger.reserve(account, "org", {
    id: q.body.reservationId as string,
    service: "runtime",
    meter: "resource",
    appId: "app-a",
    at: start,
    priceVersion: "v1",
    amountMicros: 100_000,
  });
  expect((await f.request(`/${q.body.id}/reserve`)).status).toBe(409);
  expect(
    (await f.ledger.view(account, "org", start)).period?.byService.management.reservedMicros,
  ).toBe(0);
});

test("reserve and release accept empty transport streams but no JSON or undeclared bytes", async () => {
  const f = await fixture();
  f.own("empty", "app-a", "hosted-runner");
  const q = await f.request("", {
    workId: "empty",
    appId: "app-a",
    meter: "hosted-runner",
    maxUnits: 1,
  });
  const send = (action: string, body: string, headers: Record<string, string> = {}) =>
    f.api(
      new Request(route + "/" + q.body.id + "/" + action, {
        method: "POST",
        headers: { Authorization: "Bearer machine-a", ...headers },
        body,
      }),
    );
  for (const action of ["reserve", "release"]) {
    expect((await send(action, "{}")).status).toBe(400);
    expect((await send(action, " ")).status).toBe(400);
    expect((await send(action, "", { "Content-Length": "1" })).status).toBe(400);
    expect((await send(action, "", { "Content-Length": "0" })).status).toBe(200);
  }
});

test("overage measurement clamps billable settlement to maxUnits, records absorbedMicros, replays idempotently, and closes period cleanly", async () => {
  for (const [meter, unitMicros, maxUnits, actualUnits] of [
    ["hosted-runner", 100_000, 3, 5],
    ["hosted-state", 50_000, 4, 7],
  ] as const) {
    const f = await fixture();
    const workId = `overage-${meter}`;
    f.own(workId, "app-a", meter);
    const q = await f.request("", { workId, appId: "app-a", meter, maxUnits });
    expect(q.status).toBe(201);
    const id = q.body.id as string;
    const expectedSettled = maxUnits * unitMicros;
    const expectedAbsorbed = (actualUnits - maxUnits) * unitMicros;
    expect(q.body.maximumMicros).toBe(expectedSettled);
    expect((await f.request(`/${id}/reserve`)).status).toBe(200);
    expect((await f.ledger.view(account, "org", start)).period?.reservedMicros).toBe(
      expectedSettled,
    );

    // Untrusted overage measurement is still rejected before settlement.
    expect((await f.request(`/${id}/finalize`, { units: actualUnits })).status).toBe(403);
    expect((await f.ledger.view(account, "org", start)).period?.reservedMicros).toBe(
      expectedSettled,
    );

    // Verified overage settles at clamped maxUnits and records absorbed excess separately.
    f.setMeasured(workId, actualUnits);
    const finalized = await f.request(`/${id}/finalize`, { units: actualUnits });
    expect(finalized.status).toBe(200);
    expect(finalized.body).toMatchObject({
      status: "finalized",
      finalUnits: actualUnits,
      settledMicros: expectedSettled,
      absorbedMicros: expectedAbsorbed,
    });

    // Idempotent replay with the same overage units returns the exact same quote;
    // any differing unit count is rejected.
    const replay = await f.request(`/${id}/finalize`, { units: actualUnits });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(finalized.body);
    expect((await f.request(`/${id}/finalize`, { units: maxUnits })).status).toBe(409);
    expect((await f.request(`/${id}/finalize`, { units: actualUnits + 1 })).status).toBe(409);

    const reservation = await f.store.transact("org", () =>
      get<Reservation>("billing-reservation", q.body.reservationId as string),
    );
    expect(reservation).toMatchObject({
      status: "settled",
      reservedMicros: expectedSettled,
      settledMicros: expectedSettled,
      absorbedMicros: expectedAbsorbed,
    });

    const breakdown = await f.ledger.usageBreakdown(account, "org", start);
    expect(breakdown.reservedMicros).toBe(0);
    expect(breakdown.usageMicros).toBe(expectedSettled);
    expect(breakdown.byService.management.usageMicros).toBe(expectedSettled);
    expect(breakdown.byApp["app-a"]?.usageMicros).toBe(expectedSettled);

    // Period closes cleanly with no stranded hold and only clamped billable usage on the invoice.
    const invoice = await f.ledger.close(account, "org", start, "2026-02-01T00:00:00.000Z");
    expect(invoice.usageMicros).toBe(expectedSettled);
    expect(invoice.totalMicros).toBe(expectedSettled);
    expect(invoice.lines).toHaveLength(1);
    expect(invoice.lines[0]?.amountMicros).toBe(expectedSettled);
  }
});

test("USD threshold-v1 management overage releases hold and closes statement with clamped usage only", async () => {
  const store = memoryStore();
  const f = thresholdFixture(store, "org");
  const payments: string[] = [];
  const rail: CollectionRail = {
    async lookup() {
      return null;
    },
    async collect(req) {
      payments.push(req.amount);
      return { ...req, eventId: crypto.randomUUID(), outcome: "paid" };
    },
  };
  const order = await f.quote();
  await f.approve(order);
  await f.advance(rail);
  expect(payments).toEqual(["2"]);

  const measured = new Map<string, number>();
  const api = createManagementApi({
    baseUrl,
    store,
    ledger: f.ledger,
    now: () => f.clock.at,
    newQuoteId: () => "mgq_overage_1",
    verifyMachineCredential: async () => ({
      audience: "management-metering",
      sourceId: "source-a",
      principal: f.who,
    }),
    priceCatalog: () => ({
      priceVersion: "new-usd",
      runnerUnit: "runner-minute",
      runnerUnitMicros: 10_000,
      stateUnit: "state-86400000000000-byte-ms",
      stateUnitMicros: 1,
    }),
    ownsWork: function* () {
      yield* get("test", "own");
      return true;
    },
    verifyMeasurement: function* (_identity, work, units) {
      yield* get("test", "measure");
      return measured.get(work.workId) === units;
    },
  });
  const call = async (suffix: string, body?: unknown) => {
    const res = await api(
      new Request(route + suffix, {
        method: "POST",
        headers: {
          Authorization: "Bearer machine-a",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  const quoted = await call("", {
    workId: "run-over",
    appId: "application",
    meter: "hosted-runner",
    maxUnits: 3,
  });
  expect(quoted.status).toBe(201);
  expect((await call(`/${quoted.body.id}/reserve`)).status).toBe(200);

  measured.set("run-over", 7);
  const finalized = await call(`/${quoted.body.id}/finalize`, { units: 7 });
  expect(finalized.status).toBe(200);
  expect(finalized.body).toMatchObject({
    status: "finalized",
    finalUnits: 7,
    settledMicros: 30_000,
    absorbedMicros: 40_000,
  });

  // Period close is unblocked (periodHeld === 0n) and charges only the clamped $0.03 + $2 base.
  f.clock.at = next;
  await f.advance(rail);
  expect(payments).toEqual(["2", "2.03"]);
  const statement = (await f.ledger.statementPage(f.who, "org", Date.parse(first), 0)).statement;
  expect(statement).toMatchObject({
    baseMicros: 2_000_000,
    managementAmount: "0.03",
    runtimeAmount: "0",
    total: "2.03",
  });
  const reservation = await store.transact("org", () =>
    get<Reservation>("billing-reservation", quoted.body.reservationId as string),
  );
  expect(reservation).toMatchObject({
    settledMicros: 30_000,
    absorbedMicros: 40_000,
  });
});
