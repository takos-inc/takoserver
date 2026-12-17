import { expect, test } from "bun:test";
import { Host, HostKeys, type Job, type Operation, type Target } from "../src/index.ts";
import { get } from "../src/storage/transaction.ts";
import {
  createCustomDomainTarget,
  createFetchTarget,
  deliverServingAccess,
  fetchDomainCatalog,
  selectorDomainAuthority,
  staticIngress,
  type CertificateAuthority,
  type DomainScope,
} from "../src/edge/index.ts";
import { WORKER_CUSTOM_DOMAIN_FORM as domain } from "../src/edge/custom-domain.ts";
import {
  MODULE_WORKER_FORM,
  STATIC_ASSET_BUNDLE_FORM,
  WORKER_DEPLOYMENT_FORM,
  WORKER_ENDPOINT_FORM,
  WORKER_VERSION_FORM,
} from "../src/edge/static-forms.ts";
import { memoryStore } from "./memory.ts";
import { createPaidStaticLookup } from "../src/edge/ingress.ts";

const hash = "a".repeat(64);
const asset = { path: "index.html", sha256: "b".repeat(64), mediaType: "text/html", byteSize: 2 };
const ref = (resourceUid: string) => ({ resourceUid });
const name = "custom.example.net";
const unreachable = async (): Promise<never> => {
  throw new Error("out of fixture");
};
async function site() {
  const organization = "site-owner";
  const principal = { organization, actor: "owner", sessionId: null };
  const execution = memoryStore();
  const reservations = memoryStore();
  let time = Date.parse("2026-01-01T00:00:00.000Z");
  const now = () => time;
  const storage = {
    beginBundle: unreachable,
    async openBlob(digest: string) {
      return digest === asset.sha256 ? new Response("ok").body : null;
    },
  };
  const plane = { selector: execution, partition: "selector", now, storage };
  let verified = true,
    issued = 0,
    tls = false,
    retired = 0;
  let expire = time + 30_000;
  let foreign = false;
  let active: DomainScope | null = null;
  const certificates: CertificateAuthority = {
    async verifyDns() {
      return verified
        ? { verified: true }
        : {
            verified: false,
            requiredDnsRecords: [{ type: "TXT", name: "_control." + name, value: "verification" }],
          };
    },
    async ensureTls(scope) {
      if (!verified) throw new Error("unverified");
      issued++;
      active = scope;
      tls = true;
    },
    async inspect(scope) {
      if (!active || active.resourceUid !== scope.resourceUid) return null;
      return {
        ...active,
        organization: foreign ? "foreign" : organization,
        dnsControlVerified: verified,
        tlsReady: tls,
        validUntil: expire,
      };
    },
    async retire(scope) {
      if (active?.resourceUid === scope.resourceUid) {
        active = null;
        tls = false;
        retired++;
      }
    },
    async fence() {
      return !tls;
    },
  };
  const authority = selectorDomainAuthority({
    ...plane,
    organization,
    certificates,
    endpointSuffix: "apps.example",
  });
  const customDomain = createCustomDomainTarget({
    store: execution,
    reservationStore: reservations,
    partition: "domain",
    authority,
    now,
  });
  const sqlite: Target = { execute: unreachable, reconcile: unreachable, observe: unreachable };
  const target = createFetchTarget({
    ...plane,
    organization,
    sqlite,
    customDomain,
    prepared: unreachable,
    source: { request: unreachable, admit: unreachable },
    suffix: "apps.example",
    ready: async () => true,
    requireServingLease: true,
    resolveBundle: async () => ({
      manifestSha256: hash,
      fileCount: 1,
      totalBytes: 2,
      files: [asset],
    }),
  });
  const host = new Host({
    store: memoryStore(),
    domainReservations: reservations,
    keys: await HostKeys.fromBytes(new Uint8Array(32).fill(9), new Uint8Array(32).fill(13)),
    forms: fetchDomainCatalog.map((f) => ({ ...f, listed: true })),
    capacity: 30,
    clock: now,
    authorize: function* () {
      yield* get("fixture", "rights");
      return { write: true, billing: true };
    },
  });
  const accept = async (form: string, spec: Job["spec"]) => {
    const result = await host.mutate(principal, crypto.randomUUID(), {
      action: "create",
      body: { name: "item-" + crypto.randomUUID(), form, spec },
    });
    if (result.status === 204) throw new Error("No create");
    return result.body;
  };
  const settle = async (op: Operation) => {
    const result = await host.dispatch(organization, op.id, target);
    expect(result?.status).toBe("succeeded");
    return op.resourceUid;
  };
  const install = async (form: string, spec: Job["spec"]) => settle(await accept(form, spec));
  const workerUid = await install(MODULE_WORKER_FORM, {});
  const worker = ref(workerUid);
  const assets = await install(STATIC_ASSET_BUNDLE_FORM, {
    artifact: { url: "https://manifest.example/file.json", sha256: hash },
  });
  const version = await install(WORKER_VERSION_FORM, {
    worker,
    handlers: [],
    assets: {
      bundle: ref(assets),
      runWorkerFirst: false,
      notFoundHandling: "single_page_application",
    },
  });
  const deploymentSpec = { worker, versions: [{ workerVersion: ref(version), weight: 10000 }] };
  const deploymentUid = await install(WORKER_DEPLOYMENT_FORM, deploymentSpec);
  const scope = { organization, workerUid, allowanceId: "paid" };
  const grant = async (sequence: number, generation = 1) =>
    deliverServingAccess(
      { ...plane, ...scope },
      {
        ...scope,
        sequence,
        generation,
        deploymentUid,
        issuedAt: time,
        expiresAt: time + 60000,
      },
    );
  const stop = async (sequence: number) =>
    deliverServingAccess({ ...plane, ...scope }, { ...scope, sequence, stoppedAt: time });
  const remove = async (uid: string, generation = 1) => {
    const result = await host.mutate(principal, crypto.randomUUID(), {
      action: "delete",
      uid,
      generation,
    });
    if (result.status === 204) throw new Error("No delete");
    return settle(result.body);
  };
  const ingress = staticIngress(plane);
  const request = (host = name) => ingress(new Request("https://" + host + "/deep/link"));
  return {
    host,
    principal,
    plane,
    now,
    worker,
    workerUid,
    accept,
    settle,
    install,
    grant,
    stop,
    target,
    deploymentUid,
    deploymentSpec,
    remove,
    request,
    authority,
    reservations,
    state: () => ({ issued, tls, retired, active }),
    advance: (ms: number) => {
      time += ms;
    },
    renewCertificate: () => {
      expire = time + 30000;
    },
    foreign: (value: boolean) => {
      foreign = value;
    },
    verified: (value: boolean) => {
      verified = value;
    },
  };
}

test("custom hostname uses the exact selector and paid gate, coexists with the managed endpoint and expires closed", async () => {
  const f = await site();
  const operation = await f.accept(domain, { hostname: "CUSTOM.Example.NET.", worker: f.worker });
  expect((await f.host.read(f.principal, operation.resourceUid)).output).toEqual({
    hostname: name,
    url: "https://" + name + "/",
  });
  await expect(f.remove(f.deploymentUid)).rejects.toMatchObject({ code: "dependency-conflict" });
  const uid = await f.settle(operation);
  const endpoint = await f.install(WORKER_ENDPOINT_FORM, { worker: f.worker });
  const official = (await f.host.read(f.principal, endpoint)).output.hostname as string;
  expect(f.state()).toMatchObject({ issued: 1, tls: true });
  expect((await f.request()).status).toBe(404);
  await f.grant(1);
  const paidLookup = createPaidStaticLookup(name, "/deep/link");
  const paidSelection = await f.plane.selector.transact(f.plane.partition, () =>
    paidLookup(f.now()),
  );
  expect(paidSelection).toMatchObject({ endpointUid: operation.resourceUid, allowanceId: "paid" });
  expect(paidSelection?.asset.file).toEqual(asset);
  expect(
    await f.plane.selector.transact(f.plane.partition, () => paidLookup(paidSelection!.expiresAt)),
  ).toBeNull();
  expect(await (await f.request()).text()).toBe("ok");
  expect(await (await f.request(official)).text()).toBe("ok");
  const result = await f.host.mutate(f.principal, crypto.randomUUID(), {
    action: "update",
    uid,
    generation: 1,
    body: { spec: { worker: f.worker, hostname: name } },
  });
  expect(result.status).toBe(204);
  f.foreign(true);
  await expect(f.host.read(f.principal, uid, f.target)).rejects.toMatchObject({ status: 503 });
  f.foreign(false);
  f.advance(30000);
  expect((await f.request()).status).toBe(404);
  expect((await f.request(official)).status).toBe(200);
  const expired = await f.host.read(f.principal, uid, f.target);
  expect(expired.observed.tlsReady).toBe(false);
  expect(f.state().issued).toBe(1);
  f.renewCertificate();
  const renewed = await f.host.mutate(f.principal, crypto.randomUUID(), {
    action: "update",
    uid,
    generation: 1,
    body: { spec: { worker: f.worker, hostname: name }, force: true },
  });
  if (renewed.status === 204) throw new Error("no renewal");
  await f.settle(renewed.body);
  expect((await f.request()).status).toBe(200);
  await f.remove(endpoint);
  expect((await f.request(official)).status).toBe(404);
  expect((await f.request()).status).toBe(200);
  await expect(f.remove(f.deploymentUid)).rejects.toMatchObject({ code: "dependency-conflict" });
  await f.stop(2);
  expect(await f.plane.selector.transact(f.plane.partition, () => paidLookup(f.now()))).toBeNull();
  expect((await f.request()).status).toBe(404);
  const prior = f.state().active!;
  await f.remove(uid, 2);
  const afterWithdrawal = createPaidStaticLookup(name, "/deep/link");
  expect(
    await f.plane.selector.transact(f.plane.partition, () => afterWithdrawal(f.now())),
  ).toBeNull();
  expect(f.state()).toMatchObject({ tls: false, retired: 1 });
  await expect(f.authority.ensureRoute(prior)).rejects.toThrow();
  await expect(f.authority.ensureTls(prior)).rejects.toThrow();
  expect(f.state().issued).toBe(2);
  await f.remove(f.deploymentUid);
  expect((await f.request()).status).toBe(404);
});

test("unverified DNS produces a recovery challenge without TLS or route; recovery reclaims the hostname", async () => {
  const f = await site();
  f.verified(false);
  const spec = { hostname: name, worker: f.worker };
  const op = await f.accept(domain, spec);
  const failed = await f.host.dispatch(f.principal.organization, op.id, f.target);
  expect(failed).toMatchObject({
    status: "failed",
    effect: "none",
    error: { code: "dns_verification_failed" },
  });
  expect(f.state().issued).toBe(0);
  const resource = await f.host.read(f.principal, op.resourceUid);
  expect(resource.observed).toMatchObject({
    dnsControlVerified: false,
    requiredDnsRecords: [{ type: "TXT" }],
  });
  await f.grant(1);
  expect((await f.request()).status).toBe(404);
  f.verified(true);
  const repaired = await f.host.mutate(f.principal, crypto.randomUUID(), {
    action: "update",
    uid: resource.uid,
    generation: 1,
    body: { spec },
  });
  if (repaired.status === 204) throw new Error("no repair");
  await f.settle(repaired.body);
  expect((await f.request()).status).toBe(200);
  await f.remove(resource.uid, 2);
  expect((await f.request()).status).toBe(404);
});

test("a deployment in flight rejects independent domain admission without initiating TLS", async () => {
  const f = await site();
  const result = await f.host.mutate(f.principal, crypto.randomUUID(), {
    action: "update",
    uid: f.deploymentUid,
    generation: 1,
    body: { spec: f.deploymentSpec, force: true },
  });
  if (result.status === 204) throw new Error("missing deployment check");
  await expect(f.accept(domain, { worker: f.worker, hostname: name })).rejects.toMatchObject({
    status: 409,
    code: "resource-busy",
    operationId: result.body.id,
  });
  expect(f.state().issued).toBe(0);
  await f.settle(result.body);
});
