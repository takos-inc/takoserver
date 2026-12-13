import { expect, test } from "bun:test";
import {
  applicationCatalog,
  edgeCatalog,
  applicationIngress,
  staticIngress,
  selectHandler,
  type ServiceBindings,
} from "../src/edge/index.ts";
import { WORKER_VERSION_FORM, WORKER_DEPLOYMENT_FORM } from "../src/edge/static-forms.ts";
import {
  applicationFixture,
  binding,
  compiler,
  distribution,
  organization,
  principal,
  ref,
} from "./application-fixture.ts";

test("candidate catalogs are hidden and handler, Binding and asset shapes are closed", () => {
  expect(applicationCatalog).toHaveLength(17);
  expect(new Set(edgeCatalog.map((x) => x.form)).size).toBe(18);
  expect(edgeCatalog.every((x) => !x.listed)).toBe(true);
  const version = applicationCatalog.find((x) => x.form === WORKER_VERSION_FORM)!;
  const input = {
    worker: ref("worker"),
    bundle: ref("module"),
    handlers: ["scheduled", "fetch", "queue"],
    serviceBindings: [binding("API", "api")],
    queueProducerBindings: [binding("OUT", "queue")],
    actorBindings: [binding("COUNTER", "actor")],
    workflowBindings: [binding("JOB", "job")],
    assets: { bundle: ref("static"), runWorkerFirst: true, notFoundHandling: "none" },
  };
  const normalized = version.validate(input, [], null);
  expect(normalized.spec.handlers).toEqual(["fetch", "queue", "scheduled"]);
  expect(normalized.references.map((x) => x.uid).sort()).toEqual([
    "actor",
    "api",
    "job",
    "module",
    "queue",
    "static",
    "worker",
  ]);
  expect(
    version.validate({ ...input, handlers: ["queue", "scheduled", "fetch"] }, [], normalized.spec)
      .spec,
  ).toEqual(normalized.spec);
  for (const invalid of [
    { handlers: [] },
    { handlers: ["queue", "queue"] },
    { handlers: ["alarm"] },
    { handlers: ["queue"] },
    { vars: { OUT: "duplicate" } },
    { actorBindings: [binding("API", "actor")] },
    { serviceBindings: [{ ...binding("API", "api"), other: true }] },
    { assets: { ...input.assets, extra: true } },
    { assets: { ...input.assets, notFoundHandling: "spa" } },
    { containerBindings: [binding("VM", "container")] },
  ])
    expect(() => version.validate({ ...input, ...invalid }, [], null)).toThrow();
  expect(
    edgeCatalog
      .find((x) => x.form === WORKER_VERSION_FORM)!
      .validate(
        {
          ...input,
          containerBindings: [binding("VM", "container")],
        },
        [],
        null,
      )
      .references.some((x) => x.uid === "container"),
  ).toBe(true);
});

test("asset precedence is shared by mixed Versions, invalid paths cannot trigger SPA, unused 404s are canceled", async () => {
  const f = await applicationFixture();
  const worker = await f.newWorker();
  const assets = {
    bundle: ref(f.assets),
    runWorkerFirst: false,
    notFoundHandling: "single_page_application",
  };
  const first = await f.version(worker, { assets });
  const deployment = await f.deploy(worker, first);
  const url = await f.endpoint(worker);
  const calls: string[] = [];
  let canceled = 0;
  const serve = applicationIngress(f.plane, async (version, request, current) => {
    if (!(await current())) throw new Error("stale invocation");
    calls.push(version.versionUid);
    const path = new URL(request.url).pathname;
    return path === "/"
      ? new Response(
          new ReadableStream({
            cancel() {
              canceled++;
            },
          }),
          { status: 404 },
        )
      : new Response("js-" + request.method, {
          status: path === "/miss" ? 404 : 200,
          headers: { "X-Origin": "user" },
        });
  });
  expect((await serve(new Request(url))).status).toBe(404);
  await f.grant(worker, deployment);
  expect(await (await serve(new Request(url + "spa/path"))).text()).toBe("app-shell");
  expect((await serve(new Request(url + "deep", { method: "HEAD" }))).body).toBeNull();
  expect(calls).toEqual([]);
  expect(await (await serve(new Request(url + "unsafe%2Fpath"))).text()).toBe("js-GET");
  expect(await (await serve(new Request(url + "submit", { method: "POST" }))).text()).toBe(
    "js-POST",
  );
  const second = await f.version(worker, {
    assets: { ...assets, runWorkerFirst: true, notFoundHandling: "none" },
  });
  await f.settle(await f.revise(deployment, distribution(worker, [second])));
  expect((await serve(new Request(url))).status).toBe(404);
  await f.grant(worker, deployment, 2);
  expect(await (await serve(new Request(url))).text()).toBe("app-shell");
  expect(canceled).toBe(1);
  const original = await serve(new Request(url + "miss"));
  expect(original.status).toBe(404);
  expect(original.headers.get("X-Origin")).toBe("user");
  expect(await original.text()).toBe("js-GET");
  expect(await (await serve(new Request(url + "index.html"))).text()).toBe("js-GET");
  const third = await f.version(worker, { handlers: [], assets });
  await f.settle(await f.revise(deployment, distribution(worker, [third]), 2));
  await f.grant(worker, deployment, 3);
  expect((await serve(new Request(url, { method: "POST" }))).status).toBe(404);
  expect(await (await serve(new Request(url))).text()).toBe("app-shell");
  expect(calls).toEqual([first, first, second, second, second]);
});

test("service calls select by immutable UID, stream, reject cycles and expire with either caller or destination", async () => {
  const f = await applicationFixture();
  const caller = await f.newWorker(),
    callee = await f.newWorker();
  const a = await f.version(caller, { serviceBindings: [binding("BACKEND", callee)] });
  const b = await f.version(callee, { serviceBindings: [binding("API", caller)] });
  const da = await f.deploy(caller, a),
    db = await f.deploy(callee, b);
  const url = await f.endpoint(caller);
  await f.grant(caller, da);
  let facade: ServiceBindings | undefined;
  let backend: ServiceBindings | undefined;
  let signal: (() => Promise<boolean>) | undefined;
  const seen: string[] = [];
  const serve = applicationIngress(f.plane, async (identity, req, current, services) => {
    seen.push(identity.versionUid);
    if (identity.workerUid === caller) {
      facade = services;
      return new Response("front");
    }
    backend = services;
    signal = current;
    if (req.url.endsWith("/throw")) throw new Error("sensitive detail");
    return new Response(req.body ?? req.url);
  });
  await serve(new Request(url));
  const api = facade!.BACKEND!;
  expect(Object.keys(facade!)).toEqual(["BACKEND"]);
  expect(Object.keys(api)).toEqual(["fetch"]);
  const unavailable = { name: "backend_unavailable" };
  await expect(api.fetch("https://not-the-destination.invalid/")).rejects.toMatchObject(
    unavailable,
  );
  await f.grant(callee, db);
  for (const bad of [
    "abc",
    "/relative",
    "ftp://example.org/",
    "https:foo",
    "https:///missing-host",
    "data:,x",
  ])
    await expect(api.fetch(bad)).rejects.toBeInstanceOf(TypeError);
  expect(await (await api.fetch("http://irrelevant.invalid/ok")).text()).toBe(
    "http://irrelevant.invalid/ok",
  );
  await expect(backend!.API!.fetch(url)).rejects.toMatchObject(unavailable);
  const post = await api.fetch("https://ignored.invalid/stream", {
    method: "POST",
    body: "stream",
  });
  expect(await post.text()).toBe("stream");
  expect((await api.fetch("https://ignored.invalid/throw")).status).toBe(500);
  await expect(
    api.fetch(new Request("https://ignored.invalid/", { headers: { upgrade: "websocket" } })),
  ).rejects.toMatchObject(unavailable);
  expect(seen).toEqual([a, b, b, b]);
  expect(await signal!()).toBe(true);
  const bad = await f.version(callee, { handlers: ["scheduled"] });
  await expect(f.revise(db, distribution(callee, [b, bad]))).rejects.toMatchObject({
    code: "dependency-conflict",
  });
  await f.remove(db);
  await expect(api.fetch("https://ignored.invalid/")).rejects.toMatchObject(unavailable);
  expect(await signal!()).toBe(false);
  await expect(
    f.install(WORKER_DEPLOYMENT_FORM, distribution(callee, [bad])),
  ).rejects.toMatchObject({ code: "dependency-conflict" });
  const replacement = await f.deploy(callee, b);
  await f.grant(callee, replacement, 1, 2);
  expect((await api.fetch("https://ignored.invalid/")).status).toBe(200);
  await f.stop(caller);
  await expect(api.fetch("https://ignored.invalid/")).rejects.toMatchObject(unavailable);
});

test("immutable preparation rejects unproved handler, class and closure drift without public proof fields", async () => {
  let mode = "unverified";
  const f = await applicationFixture(() => ({
    prepared: async (plan) => {
      const proof = compiler(plan);
      if (mode === "unverified") return true;
      if (mode === "foreign") return { ...proof, fingerprint: "a".repeat(64) };
      if (mode === "wrong") return { ...proof, handlers: ["fetch"] };
      if (mode === "class") return { ...proof, actorClasses: ["default"] };
      return {
        ...proof,
        actorClasses: ["Counter"],
        closureSha256: (mode === "drift" ? "d" : "a").repeat(64),
      };
    },
  }));
  const worker = await f.newWorker();
  const spec = { worker: ref(worker), bundle: ref(f.module), handlers: ["queue"] };
  for (mode of ["unverified", "foreign", "wrong", "class"]) {
    const op = await f.accept(WORKER_VERSION_FORM, spec);
    expect((await f.dispatch(op))?.effect).toBe("none");
  }
  mode = "verified";
  const version = await f.install(WORKER_VERSION_FORM, spec);
  const r = await f.host.read(principal, version);
  expect(r.observed).toEqual({ ready: true, resolvedBindings: true, bundleVerified: true });
  expect(JSON.stringify(r)).not.toContain("Counter");
  const deployment = await f.deploy(worker, version);
  await f.grant(worker, deployment);
  const select = () => selectHandler(f.plane, organization, worker, { kind: "queue" });
  const pinned = await select();
  expect(pinned?.identity.versionUid).toBe(version);
  expect(await selectHandler(f.plane, "other", worker, { kind: "queue" })).toBeNull();
  expect(
    await selectHandler(f.plane, organization, worker, { kind: "actor", className: "Missing" }),
  ).toBeNull();
  expect(
    (await selectHandler(f.plane, organization, worker, { kind: "actor", className: "Counter" }))
      ?.identity.versionUid,
  ).toBe(version);
  mode = "drift";
  expect(
    (await f.dispatch(await f.revise(deployment, distribution(worker, [version]))))?.effect,
  ).toBe("none");
  expect(await pinned?.isCurrent()).toBe(true);
  expect((await f.host.read(principal, version, f.target)).observed.ready).toBe(false);
  await f.stop(worker);
  expect(await pinned?.isCurrent()).toBe(false);
  expect(await select()).toBeNull();
});

test("static, Worker-first fallback and service deliveries expose exactly one trusted identity per target", async () => {
  const f = await applicationFixture();
  const entry = await f.newWorker(),
    backend = await f.newWorker();
  const assets = {
    bundle: ref(f.assets),
    runWorkerFirst: false,
    notFoundHandling: "single_page_application",
  };
  const caller = await f.version(entry, { serviceBindings: [binding("BACKEND", backend)], assets });
  const callee = await f.version(backend, { assets });
  const da = await f.deploy(entry, caller),
    db = await f.deploy(backend, callee);
  const url = await f.endpoint(entry);
  await f.grant(entry, da);
  await f.grant(backend, db);
  const events: string[] = [];
  const serve = applicationIngress(
    f.plane,
    async (identity, req, current, services, selected) => {
      expect(await current()).toBe(true);
      expect(Object.isFrozen(selected)).toBe(true);
      expect(selected.versionUid).toBe(identity.versionUid);
      events.push([selected.source, "script", selected.workerUid, selected.generation].join("/"));
      if (new URL(req.url).pathname === "/call")
        return services.BACKEND!.fetch("https://ignored.invalid/");
      return new Response(null, { status: 404 });
    },
    async (selected, current, open) => {
      expect(await current()).toBe(true);
      expect(Object.isFrozen(selected)).toBe(true);
      expect(selected.organization).toBe(organization);
      expect(selected.versionUid).toBe(selected.workerUid === entry ? caller : callee);
      expect(selected.deploymentUid).toBe(selected.workerUid === entry ? da : db);
      events.push([selected.source, "asset", selected.workerUid, selected.generation].join("/"));
      return open();
    },
  );
  expect(await (await serve(new Request(url + "spa"))).text()).toBe("app-shell");
  expect(await (await serve(new Request(url + "call", { method: "POST" }))).text()).toBe(
    "app-shell",
  );
  const second = await f.version(entry, { assets: { ...assets, runWorkerFirst: true } });
  await f.settle(await f.revise(da, distribution(entry, [second])));
  await f.grant(entry, da, 2);
  expect(await (await serve(new Request(url))).text()).toBe("app-shell");
  expect(events).toEqual([
    "http/asset/" + entry + "/1",
    "http/script/" + entry + "/1",
    "service/asset/" + backend + "/1",
    "http/script/" + entry + "/2",
  ]);
  await f.stop(entry);
  expect((await serve(new Request(url))).status).toBe(404);
  expect(events).toHaveLength(4);
});

test("an asset hook can deny a matched file before storage and never runs for an unresolved path", async () => {
  const f = await applicationFixture();
  const worker = await f.newWorker();
  const version = await f.version(worker, {
    handlers: [],
    assets: { bundle: ref(f.assets), runWorkerFirst: false, notFoundHandling: "none" },
  });
  const deployment = await f.deploy(worker, version),
    url = await f.endpoint(worker);
  await f.grant(worker, deployment);
  let calls = 0;
  const serve = applicationIngress(
    f.plane,
    async () => {
      throw new Error("must not run");
    },
    async (scope, current) => {
      calls++;
      expect(scope).toEqual({
        organization,
        workerUid: worker,
        versionUid: version,
        deploymentUid: deployment,
        generation: 1,
        source: "http",
      });
      await f.stop(worker);
      expect(await current()).toBe(false);
      throw new Error("no allocation");
    },
  );
  expect((await serve(new Request(url + "missing"))).status).toBe(404);
  expect(calls).toBe(0);
  expect((await serve(new Request(url))).status).toBe(503);
  expect(calls).toBe(1);
});

test("static-only ingress can reserve HEAD and GET without a user script or a second draw", async () => {
  const f = await applicationFixture();
  const worker = await f.newWorker();
  const version = await f.install(WORKER_VERSION_FORM, {
    worker: ref(worker),
    handlers: [],
    assets: {
      bundle: ref(f.assets),
      runWorkerFirst: false,
      notFoundHandling: "single_page_application",
    },
  });
  const deployment = await f.deploy(worker, version),
    url = await f.endpoint(worker);
  let calls = 0;
  const serve = staticIngress(f.plane, async (scope, current, open) => {
    calls++;
    expect(scope).toEqual({
      organization,
      workerUid: worker,
      versionUid: version,
      deploymentUid: deployment,
      generation: 1,
      source: "http",
    });
    expect(await current()).toBe(true);
    return open();
  });
  expect((await serve(new Request(url))).status).toBe(404);
  await f.grant(worker, deployment);
  expect((await serve(new Request(url, { method: "POST" }))).status).toBe(404);
  expect(calls).toBe(0);
  expect((await serve(new Request(url, { method: "HEAD" }))).body).toBeNull();
  expect(await (await serve(new Request(url + "nested"))).text()).toBe("app-shell");
  expect(calls).toBe(2);
});

test("only a handler 404 allows Worker-first fallback for each HTTP or service invocation", async () => {
  const f = await applicationFixture();
  const entry = await f.newWorker();
  const backend = await f.newWorker();
  const assets = {
    bundle: ref(f.assets),
    runWorkerFirst: true,
    notFoundHandling: "single_page_application",
  };
  const callee = await f.version(backend, { assets });
  const caller = await f.version(entry, { assets, serviceBindings: [binding("BACKEND", backend)] });
  await f.grant(backend, await f.deploy(backend, callee));
  await f.grant(entry, await f.deploy(entry, caller));
  const url = await f.endpoint(entry);
  let opened = 0;
  const open = f.plane.storage.openBlob.bind(f.plane.storage);
  f.plane.storage.openBlob = async (...args) => {
    opened++;
    return open(...args);
  };
  let billedAssets = 0;
  const serve = applicationIngress(
    f.plane,
    async (identity, request, _current, services) => {
      const path = new URL(request.url).pathname;
      if (identity.workerUid === entry && path.startsWith("/nested/")) {
        const nested = await services.BACKEND!.fetch("https://service.invalid" + path);
        return new Response(await nested.text(), { status: 200 });
      }
      // Identical wire responses cannot select whether the host may serve a file.
      const response = new Response("not found", {
        status: 404,
        headers: { "cache-control": "no-store" },
      });
      return { origin: path.endsWith("/invoke") ? "worker" : "operator", response };
    },
    async (_selection, _current, fetch) => {
      billedAssets++;
      return fetch();
    },
  );
  for (const method of ["GET", "HEAD", "POST"]) {
    for (const path of ["", "spa"]) {
      const refusal = await serve(new Request(url + path, { method }));
      expect(refusal.status).toBe(404);
      expect(refusal.headers.get("cache-control")).toBe("no-store");
      expect(await refusal.text()).toBe("not found");
    }
  }
  expect(opened).toBe(0);
  for (const bad of [
    { origin: "unknown", response: new Response(null, { status: 404 }) },
    { origin: "worker", response: { status: 404 } },
    null,
  ]) {
    const invalid = applicationIngress(f.plane, async () => bad as never);
    expect((await invalid(new Request(url))).status).toBe(500);
  }
  expect(opened).toBe(0);
  const replies = await Promise.all(
    ["invoke", "nested/deny", "nested/invoke", "deny"].map(async (path) =>
      (await serve(new Request(url + path))).text(),
    ),
  );
  expect(replies).toEqual(["app-shell", "not found", "app-shell", "not found"]);
  expect(opened).toBe(2);
  expect(billedAssets).toBe(0);
});
