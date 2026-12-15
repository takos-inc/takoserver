import { canonical, identifier } from "../core/json.ts";
import { get, put, remove, type Store, scan, type Transaction } from "../storage/transaction.ts";

export const CONTAINER_VCPU_MS_METER =
  "https://edge.forms.takoform.com/meters/container-vcpu-ms/1.0.0";
export const CONTAINER_MEMORY_MIB_SECONDS_METER =
  "https://edge.forms.takoform.com/meters/container-memory-mib-seconds/1.0.0";
export const CONTAINER_EGRESS_BYTES_METER =
  "https://edge.forms.takoform.com/meters/container-egress-bytes/1.0.0";
export const CONTAINER_IMAGE_STORAGE_METER =
  "https://edge.forms.takoform.com/meters/container-image-storage-byte-seconds/1.0.0";

export type ContainerAllocation = {
  /** Allocated vCPU in millicores (1000 = 1 vCPU, 500 = 0.5 vCPU). */
  vcpuMillicores: number;
  /** Allocated memory in MiB (positive integer, e.g. 256, 512, 1024). */
  memoryMib: number;
};

export const DEFAULT_CONTAINER_ALLOCATION: ContainerAllocation = {
  vcpuMillicores: 1_000,
  memoryMib: 256,
};
export const DEFAULT_CONTAINER_MAX_IMAGE_BYTES = 10_737_418_240;

/**
 * Cumulative native meter totals for one Container generation.
 *
 * When `spec.outboundInternet` is `true`, native runtimes MUST supply explicit
 * `outboundInternetEgressBytes` and/or `httpResponseEgressBytes` so internal HTTP response
 * bytes returned via `ContainerBinding` are not attributed to external
 * `container-egress-bytes/1.0.0`. When `spec.outboundInternet` is `false`, any non-zero
 * `outboundInternetEgressBytes` (or mismatched `httpResponseEgressBytes`) fails closed.
 */
export type ContainerNativeTotals = {
  runningMillis: number;
  ingressBytes: number;
  egressBytes: number;
  /** Optional explicit cumulative vCPU-ms reported by the native runtime. */
  vcpuMillis?: number;
  /** Optional explicit cumulative outbound Internet egress bytes (billed under container-egress-bytes/1.0.0). */
  outboundInternetEgressBytes?: number;
  /** Optional explicit cumulative HTTP response egress bytes returned to Worker callers (excluded from outbound Internet egress). */
  httpResponseEgressBytes?: number;
};

export type ContainerMeterPolicy = {
  resourceUid: string;
  since: number;
  allocation: ContainerAllocation;
  /** Maximum permitted size (in bytes) of a single selected OCI image (config + layers). */
  maximumImageBytes: number;
  retiredAt: number | null;
};

export type ContainerMeterUsage = {
  vcpuMs: string;
  memoryMibMilliseconds: string;
  memoryMibSeconds: string;
  /** External outbound Internet egress bytes (container-egress-bytes/1.0.0). */
  egressBytes: string;
  /** Internal HTTP response egress bytes returned to callers via ContainerBinding. */
  httpResponseEgressBytes: string;
  ingressBytes: string;
  imageStorageByteMilliseconds: string;
  imageStorageByteSeconds: string;
};

export type ContainerMeterPart = ContainerMeterUsage & {
  from: number;
  to: number;
};

export type ContainerMeterReading = ContainerMeterUsage & {
  resourceUid: string;
  from: number;
  to: number;
  allocation: ContainerAllocation;
  maximumImageBytes: number;
  meters: {
    vcpuMs: typeof CONTAINER_VCPU_MS_METER;
    memoryMibSeconds: typeof CONTAINER_MEMORY_MIB_SECONDS_METER;
    egressBytes: typeof CONTAINER_EGRESS_BYTES_METER;
    imageStorageByteSeconds: typeof CONTAINER_IMAGE_STORAGE_METER;
  };
  parts: ContainerMeterPart[];
};

const CONTAINER_METERS = {
  vcpuMs: CONTAINER_VCPU_MS_METER,
  memoryMibSeconds: CONTAINER_MEMORY_MIB_SECONDS_METER,
  egressBytes: CONTAINER_EGRESS_BYTES_METER,
  imageStorageByteSeconds: CONTAINER_IMAGE_STORAGE_METER,
} as const;

const POLICY = "container-meter-policy-v1";
const IMAGE_POSITION = "container-image-position-v1";
const imageHistory = (uid: string) => `container-image-spans-v1:${uid}`;
const imageRetained = (uid: string) => `container-image-retained-v1:${uid}`;
const generationBucket = (uid: string) => `container-meter-gen-v1:${uid}`;
const generationSpansBucket = (uid: string, generation: number) =>
  `container-meter-gen-spans-v1:${uid}:${pad16(generation)}`;

const MINUTE = 60_000;
const MAX_TIME = 8_640_000_000_000_000;
const MAX_QUANTITY = 999_999_999_999_999_999n;
const MAX_CONCURRENT_RETAINED_IMAGES = 16;
const QUANTITY_PATTERN = /^(0|[1-9][0-9]{0,17})$/;
const AREA_PATTERN = /^(0|[1-9][0-9]{0,20})$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const pad16 = (n: number) => String(n).padStart(16, "0");

type PolicyRow = {
  uid: string;
  since: number;
  allocation: ContainerAllocation;
  maximumImageBytes: number;
  closedThrough: number;
  retiredAt: number | null;
  lastEventAt?: number;
};

type ImageSpan = { from: number; bytes: number; integral: string };
type ImagePositionRow = ImageSpan & {
  lastAt: number;
  closedThrough: number;
  retiredAt: number | null;
};
type RetainedImageRow = { generation: number; digest: string; bytes: number };

type NormalizedCumulative = {
  runningMillis: number;
  vcpuMillis: number;
  ingressBytes: number;
  egressBytes: number;
  outboundInternetEgressBytes: number;
  httpResponseEgressBytes: number;
};

type GenerationRow = {
  generation: number;
  vcpuMillicores: number;
  memoryMib: number;
  outboundInternet: boolean;
  startedAt: number;
  lastSampledAt: number;
  finalizedAt: number | null;
  cumulative: NormalizedCumulative;
  sequence: number;
};

type UsageSpanRow = {
  generation: number;
  from: number;
  to: number;
  runningMillis: number;
  vcpuMillis: number;
  memoryMibMilliseconds: string;
  ingressBytes: number;
  egressBytes: number;
  httpResponseEgressBytes: number;
};

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unavailable Container meter evidence");
}
function natural(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}
function validTime(n: number) {
  return natural(n) && n <= MAX_TIME;
}
function retainedImageCeiling(maximumImageBytes: number): bigint {
  return BigInt(maximumImageBytes) * BigInt(MAX_CONCURRENT_RETAINED_IMAGES);
}
function validRetainedBytes(n: number, maximumImageBytes: number) {
  return natural(n) && BigInt(n) <= retainedImageCeiling(maximumImageBytes);
}

export function checkContainerAllocation(allocation: ContainerAllocation): void {
  if (
    !allocation ||
    !natural(allocation.vcpuMillicores) ||
    allocation.vcpuMillicores === 0 ||
    !natural(allocation.memoryMib) ||
    allocation.memoryMib === 0
  )
    throw new RangeError("Invalid Container resource allocation");
}

export function checkContainerImageStorageLimit(maximumBytes: number): void {
  if (!natural(maximumBytes) || maximumBytes === 0)
    throw new RangeError("Invalid Container image storage capacity");
}

function integralAt(span: ImageSpan, at: number) {
  return BigInt(span.integral) + BigInt(span.bytes) * BigInt(at - span.from);
}

function validImageSpan(policy: PolicyRow, span: ImageSpan) {
  requireValid(
    validTime(span.from) &&
      span.from >= policy.since &&
      validRetainedBytes(span.bytes, policy.maximumImageBytes) &&
      typeof span.integral === "string" &&
      /^(0|[1-9][0-9]{0,31})$/.test(span.integral) &&
      BigInt(span.integral) <=
        BigInt(span.from - policy.since) * retainedImageCeiling(policy.maximumImageBytes),
  );
}

function* loadPolicyAndImage(uid: string) {
  const policy = yield* get<PolicyRow>(POLICY, uid);
  const image = yield* get<ImagePositionRow>(IMAGE_POSITION, uid);
  if (policy === null && image === null) return null;
  requireValid(policy?.uid === uid && image !== null && validTime(policy.since));
  checkContainerAllocation(policy.allocation);
  checkContainerImageStorageLimit(policy.maximumImageBytes);
  validImageSpan(policy, image);
  requireValid(
    validTime(policy.closedThrough) &&
      policy.closedThrough >= policy.since &&
      (policy.lastEventAt === undefined ||
        (validTime(policy.lastEventAt) && policy.lastEventAt >= policy.since)) &&
      (policy.retiredAt === null ||
        (validTime(policy.retiredAt) && policy.retiredAt >= policy.since)) &&
      validTime(image.closedThrough) &&
      image.closedThrough >= policy.since &&
      validTime(image.lastAt) &&
      image.lastAt >= image.from &&
      (image.retiredAt === null ||
        (image.retiredAt === image.lastAt &&
          image.retiredAt === image.from &&
          image.closedThrough <= image.retiredAt &&
          image.bytes === 0)),
  );
  return { policy, image };
}

export function* containerMeterPolicy(uid: string): Transaction<ContainerMeterPolicy> {
  requireValid(identifier(uid));
  const state = yield* loadPolicyAndImage(uid);
  requireValid(state);
  return {
    resourceUid: uid,
    since: state.policy.since,
    allocation: { ...state.policy.allocation },
    maximumImageBytes: state.policy.maximumImageBytes,
    retiredAt: state.policy.retiredAt,
  };
}

export function* ensureContainerMeterTx(
  uid: string,
  now: number,
  allocation: ContainerAllocation = DEFAULT_CONTAINER_ALLOCATION,
  maximumImageBytes: number = DEFAULT_CONTAINER_MAX_IMAGE_BYTES,
): Transaction<void> {
  checkContainerAllocation(allocation);
  checkContainerImageStorageLimit(maximumImageBytes);
  requireValid(identifier(uid) && validTime(now));
  const existing = yield* loadPolicyAndImage(uid);
  if (existing) return;
  requireValid(!(yield* scan(imageHistory(uid), "", null, 1)).length);
  yield* put(POLICY, uid, {
    uid,
    since: now,
    allocation: {
      vcpuMillicores: allocation.vcpuMillicores,
      memoryMib: allocation.memoryMib,
    },
    maximumImageBytes,
    closedThrough: now,
    retiredAt: null,
  } satisfies PolicyRow);
  yield* put(IMAGE_POSITION, uid, {
    from: now,
    bytes: 0,
    integral: "0",
    lastAt: now,
    closedThrough: now,
    retiredAt: null,
  } satisfies ImagePositionRow);
}

function* transitionImageBytes(
  uid: string,
  policy: PolicyRow,
  image: ImagePositionRow,
  at: number,
  nextBytes: number,
  retiring: boolean,
): Transaction<void> {
  if (retiring && image.retiredAt !== null) return;
  requireValid(
    validTime(at) &&
      at >= image.lastAt &&
      at >= image.closedThrough &&
      image.retiredAt === null &&
      validRetainedBytes(nextBytes, policy.maximumImageBytes),
  );
  if (retiring || image.bytes !== nextBytes) {
    if (at > image.from) {
      const { from, bytes, integral } = image;
      const key = pad16(at);
      requireValid((yield* get(imageHistory(uid), key)) === null);
      yield* put(imageHistory(uid), key, { from, bytes, integral } satisfies ImageSpan);
      image.integral = String(integralAt(image, at));
      image.from = at;
    }
    image.bytes = nextBytes;
    if (retiring) image.retiredAt = at;
  }
  image.lastAt = at;
  yield* put(IMAGE_POSITION, uid, image);
}

function* recomputeRetainedImageBytes(uid: string): Transaction<{ total: number; count: number }> {
  const byDigest = new Map<string, number>();
  let after: string | null = null;
  for (;;) {
    const page: { key: string; value: RetainedImageRow }[] = yield* scan<RetainedImageRow>(
      imageRetained(uid),
      "",
      after,
      256,
    );
    for (const { value } of page) {
      requireValid(DIGEST_PATTERN.test(value.digest) && natural(value.bytes));
      const prior = byDigest.get(value.digest);
      if (prior === undefined || value.bytes > prior) byDigest.set(value.digest, value.bytes);
    }
    if (page.length < 256) break;
    after = page.at(-1)?.key ?? null;
  }
  let total = 0;
  for (const bytes of byDigest.values()) {
    total += bytes;
    requireValid(natural(total));
  }
  return { total, count: byDigest.size };
}

/** Register generation allocation and outboundInternet mode idempotently when an image resolves. */
export function* registerContainerGenerationTx(
  uid: string,
  generation: number,
  config: {
    vcpuMillicores: number;
    memoryMib: number;
    outboundInternet: boolean;
    startedAt: number;
  },
): Transaction<void> {
  const state = yield* loadPolicyAndImage(uid);
  requireValid(
    state !== null &&
      natural(generation) &&
      generation >= 1 &&
      validTime(config.startedAt) &&
      typeof config.outboundInternet === "boolean",
  );
  checkContainerAllocation({
    vcpuMillicores: config.vcpuMillicores,
    memoryMib: config.memoryMib,
  });
  const { vcpuMillicores, memoryMib } = state.policy.allocation;
  const key = pad16(generation);
  const existing = yield* get<GenerationRow>(generationBucket(uid), key);
  if (existing) {
    requireValid(
      existing.generation === generation &&
        existing.vcpuMillicores === vcpuMillicores &&
        existing.memoryMib === memoryMib &&
        existing.outboundInternet === config.outboundInternet,
    );
    return;
  }
  requireValid(
    config.startedAt >= state.policy.since &&
      config.startedAt >= state.policy.closedThrough &&
      state.policy.retiredAt === null,
  );
  yield* put(generationBucket(uid), key, {
    generation,
    vcpuMillicores,
    memoryMib,
    outboundInternet: config.outboundInternet,
    startedAt: config.startedAt,
    lastSampledAt: config.startedAt,
    finalizedAt: null,
    cumulative: {
      runningMillis: 0,
      vcpuMillis: 0,
      ingressBytes: 0,
      egressBytes: 0,
      outboundInternetEgressBytes: 0,
      httpResponseEgressBytes: 0,
    },
    sequence: 0,
  } satisfies GenerationRow);
}

/**
 * Retain a generation's verified OCI image bytes (deduplicated by digest across active generations).
 * Enforces `maximumImageBytes` as a per-image cap (failing with typed `image_too_large`) while
 * allowing temporary rolling-update overlap across distinct serving and candidate generations.
 */
export function* retainContainerImageTx(
  uid: string,
  generation: number,
  digest: string,
  bytes: number,
  at: number,
): Transaction<void> {
  const state = yield* loadPolicyAndImage(uid);
  if (!state) return;
  requireValid(
    natural(generation) &&
      generation >= 1 &&
      DIGEST_PATTERN.test(digest) &&
      natural(bytes) &&
      validTime(at),
  );
  if (bytes > state.policy.maximumImageBytes) {
    throw Object.assign(new Error("Container image exceeds maximumImageBytes"), {
      code: "image_too_large",
    });
  }
  const key = pad16(generation);
  const existing = yield* get<RetainedImageRow>(imageRetained(uid), key);
  if (existing) {
    requireValid(
      existing.generation === generation && existing.digest === digest && existing.bytes === bytes,
    );
    return;
  }
  yield* put(imageRetained(uid), key, { generation, digest, bytes } satisfies RetainedImageRow);
  const { total, count } = yield* recomputeRetainedImageBytes(uid);
  if (
    count > MAX_CONCURRENT_RETAINED_IMAGES ||
    !validRetainedBytes(total, state.policy.maximumImageBytes)
  ) {
    throw Object.assign(new Error("Container retained image budget exceeded"), {
      code: "image_too_large",
    });
  }
  yield* transitionImageBytes(uid, state.policy, state.image, at, total, false);
}

/** Release a generation's OCI image retention idempotently once port.release succeeds. */
export function* releaseContainerImageTx(
  uid: string,
  generation: number,
  at: number,
): Transaction<void> {
  const state = yield* loadPolicyAndImage(uid);
  if (!state || state.image.retiredAt !== null) return;
  requireValid(natural(generation) && generation >= 1 && validTime(at));
  const key = pad16(generation);
  const existing = yield* get<RetainedImageRow>(imageRetained(uid), key);
  if (!existing) return;
  yield* remove(imageRetained(uid), key);
  const { total } = yield* recomputeRetainedImageBytes(uid);
  yield* transitionImageBytes(uid, state.policy, state.image, at, total, false);
}

export function* retireContainerMeterTx(uid: string, at: number): Transaction<void> {
  const state = yield* loadPolicyAndImage(uid);
  if (!state) return;
  const { policy, image } = state;
  if (policy.retiredAt !== null) return;
  requireValid(validTime(at) && at >= policy.since && at >= policy.closedThrough);
  const bump = policy.lastEventAt === at && (at % MINUTE === 0 || at === policy.since);
  const retiredAt = bump ? at + 1 : at;
  requireValid(validTime(retiredAt));
  if (bump) {
    yield* transitionImageBytes(uid, policy, image, at, 0, false);
    yield* transitionImageBytes(uid, policy, image, retiredAt, 0, true);
  } else {
    yield* transitionImageBytes(uid, policy, image, retiredAt, 0, true);
  }
  yield* put(POLICY, uid, { ...policy, retiredAt } satisfies PolicyRow);
  let after: string | null = null;
  for (;;) {
    const page: { key: string; value: RetainedImageRow }[] = yield* scan<RetainedImageRow>(
      imageRetained(uid),
      "",
      after,
      256,
    );
    for (const row of page) yield* remove(imageRetained(uid), row.key);
    if (page.length < 256) return;
    after = page.at(-1)?.key ?? null;
  }
}

function normalizeTotals(
  input: ContainerNativeTotals,
  vcpuMillicores: number,
  outboundInternet: boolean,
): NormalizedCumulative {
  const { runningMillis, ingressBytes, egressBytes } = input;
  requireValid(natural(runningMillis) && natural(ingressBytes) && natural(egressBytes));
  let vcpuMillis: number;
  if (input.vcpuMillis !== undefined) {
    requireValid(natural(input.vcpuMillis));
    vcpuMillis = input.vcpuMillis;
  } else {
    const derived = (BigInt(runningMillis) * BigInt(vcpuMillicores) + 999n) / 1000n;
    requireValid(derived <= BigInt(Number.MAX_SAFE_INTEGER));
    vcpuMillis = Number(derived);
  }
  const rawOutbound = input.outboundInternetEgressBytes;
  const rawHttp = input.httpResponseEgressBytes;
  let outboundInternetEgressBytes: number;
  let httpResponseEgressBytes: number;
  if (!outboundInternet) {
    requireValid(
      (rawOutbound === undefined || rawOutbound === 0) &&
        (rawHttp === undefined || (natural(rawHttp) && rawHttp === egressBytes)),
    );
    outboundInternetEgressBytes = 0;
    httpResponseEgressBytes = egressBytes;
  } else if (rawOutbound !== undefined && rawHttp !== undefined) {
    requireValid(
      natural(rawOutbound) &&
        natural(rawHttp) &&
        rawHttp <= egressBytes &&
        rawOutbound <= egressBytes - rawHttp,
    );
    outboundInternetEgressBytes = rawOutbound;
    httpResponseEgressBytes = rawHttp;
  } else if (rawOutbound !== undefined) {
    requireValid(natural(rawOutbound) && rawOutbound <= egressBytes);
    outboundInternetEgressBytes = rawOutbound;
    httpResponseEgressBytes = egressBytes - outboundInternetEgressBytes;
  } else if (rawHttp !== undefined) {
    requireValid(natural(rawHttp) && rawHttp <= egressBytes);
    httpResponseEgressBytes = rawHttp;
    outboundInternetEgressBytes = egressBytes - httpResponseEgressBytes;
  } else {
    outboundInternetEgressBytes = egressBytes;
    httpResponseEgressBytes = 0;
  }
  return {
    runningMillis,
    vcpuMillis,
    ingressBytes,
    egressBytes,
    outboundInternetEgressBytes,
    httpResponseEgressBytes,
  };
}

function countersNotExceeding(a: NormalizedCumulative, b: NormalizedCumulative): boolean {
  return (
    a.runningMillis <= b.runningMillis &&
    a.vcpuMillis <= b.vcpuMillis &&
    a.ingressBytes <= b.ingressBytes &&
    a.egressBytes <= b.egressBytes &&
    a.outboundInternetEgressBytes <= b.outboundInternetEgressBytes &&
    a.httpResponseEgressBytes <= b.httpResponseEgressBytes
  );
}

/**
 * Exact telescoping ceiling-prefix share of `total` over `[ovFrom, ovTo)` inside `[spanFrom, spanTo)`.
 * Conserves exact totals across any number of UTC minutes (O(1) for arbitrary durations) and is
 * strictly split-additive across arbitrary subintervals and boundary cuts.
 */
function spanShare(
  total: bigint,
  spanFrom: number,
  spanTo: number,
  ovFrom: number,
  ovTo: number,
): bigint {
  if (total === 0n || ovTo <= ovFrom) return 0n;
  if (ovFrom === spanFrom && ovTo === spanTo) return total;
  const len = BigInt(spanTo - spanFrom);
  const cumTo = (total * BigInt(ovTo - spanFrom) + len - 1n) / len;
  const cumFrom = (total * BigInt(ovFrom - spanFrom) + len - 1n) / len;
  return cumTo - cumFrom;
}

/**
 * Reconcile a cumulative native meter reading for `(uid, generation)` into the durable ledger.
 * Safe across crashes, retries, concurrent polls, and terminal retirement replays: stores O(1)
 * end-indexed delta spans per generation without double-counting or duration cliffs.
 */
export function* recordContainerSampleTx(
  uid: string,
  generation: number,
  at: number,
  rawTotals: ContainerNativeTotals,
  options: { terminal: boolean },
): Transaction<void> {
  const state = yield* loadPolicyAndImage(uid);
  if (!state) return;
  const { policy } = state;
  requireValid(natural(generation) && generation >= 1 && validTime(at));
  const key = pad16(generation);
  const gen = yield* get<GenerationRow>(generationBucket(uid), key);
  if (!gen) return;
  const next = normalizeTotals(rawTotals, gen.vcpuMillicores, gen.outboundInternet);
  if (gen.finalizedAt !== null) {
    if (options.terminal) {
      requireValid(canonical(next) === canonical(gen.cumulative));
    } else {
      requireValid(countersNotExceeding(next, gen.cumulative));
    }
    return;
  }
  // Strictly stale out-of-order non-terminal samples (e.g. concurrent sampleMeter vs finish)
  // are idempotent no-ops; any counter growth at an earlier timestamp fails closed.
  if (!options.terminal && at < gen.lastSampledAt) {
    requireValid(countersNotExceeding(next, gen.cumulative));
    return;
  }
  const effectiveAt = options.terminal ? Math.max(at, gen.lastSampledAt) : at;
  requireValid(
    effectiveAt >= gen.lastSampledAt &&
      effectiveAt >= policy.closedThrough &&
      (policy.retiredAt === null || effectiveAt <= policy.retiredAt) &&
      countersNotExceeding(gen.cumulative, next),
  );
  const dRunning = next.runningMillis - gen.cumulative.runningMillis;
  const dVcpu = next.vcpuMillis - gen.cumulative.vcpuMillis;
  const dMemoryMibMs = BigInt(gen.memoryMib) * BigInt(dRunning);
  const dIngress = next.ingressBytes - gen.cumulative.ingressBytes;
  const dOutbound = next.outboundInternetEgressBytes - gen.cumulative.outboundInternetEgressBytes;
  const dHttp = next.httpResponseEgressBytes - gen.cumulative.httpResponseEgressBytes;
  const hasDelta =
    dRunning > 0 || dVcpu > 0 || dMemoryMibMs > 0n || dIngress > 0 || dOutbound > 0 || dHttp > 0;
  let seq = gen.sequence;
  if (hasDelta) {
    const prevAt = gen.lastSampledAt;
    const spanKey = `${pad16(effectiveAt)}:${pad16(seq++)}`;
    yield* put(generationSpansBucket(uid, generation), spanKey, {
      generation,
      from: prevAt,
      to: effectiveAt,
      runningMillis: dRunning,
      vcpuMillis: dVcpu,
      memoryMibMilliseconds: String(dMemoryMibMs),
      ingressBytes: dIngress,
      egressBytes: dOutbound,
      httpResponseEgressBytes: dHttp,
    } satisfies UsageSpanRow);
    // Point spans at `effectiveAt` need retirement cutoff bump if retired at exact minute/since boundary.
    if (
      prevAt === effectiveAt &&
      (policy.lastEventAt === undefined || effectiveAt > policy.lastEventAt)
    ) {
      yield* put(POLICY, uid, { ...policy, lastEventAt: effectiveAt } satisfies PolicyRow);
    }
  }
  yield* put(generationBucket(uid), key, {
    ...gen,
    lastSampledAt: effectiveAt,
    finalizedAt: options.terminal ? effectiveAt : null,
    cumulative: next,
    sequence: seq,
  } satisfies GenerationRow);
}

function* imageValueAt(
  policy: PolicyRow,
  image: ImagePositionRow,
  at: number,
): Transaction<bigint> {
  if (at >= image.from) return integralAt(image, at);
  const [row] = yield* scan<ImageSpan>(imageHistory(policy.uid), "", pad16(at), 1);
  requireValid(row);
  const until = Number(row.key);
  validImageSpan(policy, row.value);
  requireValid(
    validTime(until) &&
      pad16(until) === row.key &&
      row.value.from <= at &&
      at < until &&
      until <= image.from &&
      integralAt(row.value, until) <= BigInt(image.integral),
  );
  return integralAt(row.value, at);
}

type ScaledSlice = { from: number; to: number; area: bigint };

/** Round total up once in 1000-ms units and distribute to parts preserving nonzero exposure. */
function allocateMillisToSeconds(slices: readonly ScaledSlice[], label: string) {
  let total = 0n;
  let assigned = 0n;
  const rows = slices.map(({ from, to, area }) => {
    requireValid(area >= 0n);
    const amount = area > 0n && area < 1000n ? 1n : area / 1000n;
    total += area;
    assigned += amount;
    return { from, to, area, amount };
  });
  const quantity = (total + 999n) / 1000n;
  requireValid(quantity <= MAX_QUANTITY);
  const candidates = rows
    .filter((row) => row.area > row.amount * 1000n)
    .sort((a, b) => Number(b.area % 1000n) - Number(a.area % 1000n) || a.from - b.from);
  for (const row of candidates) {
    if (assigned >= quantity) break;
    row.amount++;
    assigned++;
  }
  if (assigned !== quantity) throw new RangeError(`Unrepresentable Container ${label} partition`);
  return {
    totalArea: String(total),
    totalQuantity: String(quantity),
    parts: rows.map((row) => ({
      area: String(row.area),
      quantity: String(row.amount),
    })),
  };
}

function* listAllGenerations(uid: string): Transaction<GenerationRow[]> {
  const rows: GenerationRow[] = [];
  let after: string | null = null;
  for (;;) {
    const page: { key: string; value: GenerationRow }[] = yield* scan<GenerationRow>(
      generationBucket(uid),
      "",
      after,
      256,
    );
    for (const { value } of page) rows.push(value);
    if (page.length < 256) return rows;
    after = page.at(-1)?.key ?? null;
  }
}

function* aggregateMinute(
  uid: string,
  policy: PolicyRow,
  image: ImagePositionRow,
  generations: readonly GenerationRow[],
  points: readonly number[],
  includeEnd: boolean,
): Transaction<{ totals: ContainerMeterUsage; parts: ContainerMeterPart[] }> {
  const from = points[0];
  const to = points.at(-1);
  requireValid(from !== undefined && to !== undefined);
  const acc = Array.from({ length: points.length - 1 }, (_, i) => {
    const start = points[i];
    const end = points[i + 1];
    requireValid(start !== undefined && end !== undefined);
    return {
      from: start,
      to: end,
      vcpuMs: 0n,
      memoryMibMs: 0n,
      egressBytes: 0n,
      httpResponseEgressBytes: 0n,
      ingressBytes: 0n,
    };
  });
  for (const gen of generations) {
    if (gen.startedAt > to || (!includeEnd && gen.startedAt === to)) continue;
    if (gen.finalizedAt !== null && gen.finalizedAt < from) continue;
    const spanBucket = generationSpansBucket(uid, gen.generation);
    // Keys are `${pad16(span.to)}:${pad16(seq)}`. Starting strictly after `${pad16(from)}`
    // returns every span with `span.to >= from` (including instant spans at `from`) in O(log N).
    let after: string | null = pad16(from);
    for (;;) {
      const page: { key: string; value: UsageSpanRow }[] = yield* scan<UsageSpanRow>(
        spanBucket,
        "",
        after,
        256,
      );
      let done = false;
      for (const { value: span } of page) {
        requireValid(
          validTime(span.from) &&
            validTime(span.to) &&
            span.from <= span.to &&
            natural(span.runningMillis) &&
            natural(span.vcpuMillis) &&
            AREA_PATTERN.test(span.memoryMibMilliseconds) &&
            natural(span.ingressBytes) &&
            natural(span.egressBytes) &&
            natural(span.httpResponseEgressBytes),
        );
        if (span.from > to || (!includeEnd && span.from === to)) {
          done = true;
          break;
        }
        if (span.from === span.to) {
          if (span.from < from) continue;
          let index = acc.findIndex((part) => span.from >= part.from && span.from < part.to);
          if (index === -1 && includeEnd && span.from === to) index = acc.length - 1;
          const part = index >= 0 ? acc[index] : undefined;
          if (!part) continue;
          part.vcpuMs += BigInt(span.vcpuMillis);
          part.memoryMibMs += BigInt(span.memoryMibMilliseconds);
          part.egressBytes += BigInt(span.egressBytes);
          part.httpResponseEgressBytes += BigInt(span.httpResponseEgressBytes);
          part.ingressBytes += BigInt(span.ingressBytes);
          continue;
        }
        if (span.to <= from) continue;
        const spanVcpu = BigInt(span.vcpuMillis);
        const spanMem = BigInt(span.memoryMibMilliseconds);
        const spanOut = BigInt(span.egressBytes);
        const spanHttp = BigInt(span.httpResponseEgressBytes);
        const spanIn = BigInt(span.ingressBytes);
        for (const part of acc) {
          const ovFrom = Math.max(span.from, part.from);
          const ovTo = Math.min(span.to, part.to);
          if (ovTo <= ovFrom) continue;
          part.vcpuMs += spanShare(spanVcpu, span.from, span.to, ovFrom, ovTo);
          part.memoryMibMs += spanShare(spanMem, span.from, span.to, ovFrom, ovTo);
          part.egressBytes += spanShare(spanOut, span.from, span.to, ovFrom, ovTo);
          part.httpResponseEgressBytes += spanShare(spanHttp, span.from, span.to, ovFrom, ovTo);
          part.ingressBytes += spanShare(spanIn, span.from, span.to, ovFrom, ovTo);
        }
      }
      if (done || page.length < 256) break;
      after = page.at(-1)?.key ?? null;
    }
  }

  const memoryAlloc = allocateMillisToSeconds(
    acc.map((part) => ({ from: part.from, to: part.to, area: part.memoryMibMs })),
    "memory",
  );
  const imageValues: bigint[] = [];
  for (const at of points) imageValues.push(yield* imageValueAt(policy, image, at));
  const imageSlices: ScaledSlice[] = [];
  const imgCeiling = retainedImageCeiling(policy.maximumImageBytes);
  for (let i = 0; i < acc.length; i++) {
    const part = acc[i];
    const startVal = imageValues[i];
    const endVal = imageValues[i + 1];
    requireValid(part !== undefined && startVal !== undefined && endVal !== undefined);
    const area = endVal - startVal;
    requireValid(area >= 0n && area <= imgCeiling * BigInt(part.to - part.from));
    imageSlices.push({ from: part.from, to: part.to, area });
  }
  const imageAlloc = allocateMillisToSeconds(imageSlices, "image storage");

  let vcpuMs = 0n;
  let egressBytes = 0n;
  let httpResponseEgressBytes = 0n;
  let ingressBytes = 0n;
  const parts: ContainerMeterPart[] = acc.map((part, i) => {
    const memPart = memoryAlloc.parts[i];
    const imgPart = imageAlloc.parts[i];
    requireValid(memPart !== undefined && imgPart !== undefined);
    vcpuMs += part.vcpuMs;
    egressBytes += part.egressBytes;
    httpResponseEgressBytes += part.httpResponseEgressBytes;
    ingressBytes += part.ingressBytes;
    return {
      from: part.from,
      to: part.to,
      vcpuMs: String(part.vcpuMs),
      memoryMibMilliseconds: memPart.area,
      memoryMibSeconds: memPart.quantity,
      egressBytes: String(part.egressBytes),
      httpResponseEgressBytes: String(part.httpResponseEgressBytes),
      ingressBytes: String(part.ingressBytes),
      imageStorageByteMilliseconds: imgPart.area,
      imageStorageByteSeconds: imgPart.quantity,
    };
  });
  requireValid(
    vcpuMs <= MAX_QUANTITY &&
      egressBytes <= MAX_QUANTITY &&
      httpResponseEgressBytes <= MAX_QUANTITY &&
      ingressBytes <= MAX_QUANTITY,
  );
  return {
    totals: {
      vcpuMs: String(vcpuMs),
      memoryMibMilliseconds: memoryAlloc.totalArea,
      memoryMibSeconds: memoryAlloc.totalQuantity,
      egressBytes: String(egressBytes),
      httpResponseEgressBytes: String(httpResponseEgressBytes),
      ingressBytes: String(ingressBytes),
      imageStorageByteMilliseconds: imageAlloc.totalArea,
      imageStorageByteSeconds: imageAlloc.totalQuantity,
    },
    parts,
  };
}

export async function readContainerLedger(
  store: Store,
  organization: string,
  uid: string,
  from: number,
  to: number,
): Promise<ContainerMeterUsage> {
  if (
    !identifier(organization) ||
    !identifier(uid) ||
    !validTime(from) ||
    !validTime(to) ||
    from >= to ||
    Math.floor(from / MINUTE) !== Math.floor((to - 1) / MINUTE)
  )
    throw new TypeError("Invalid Container meter range");
  return store.transact(organization, function* (): Transaction<ContainerMeterUsage> {
    const state = yield* loadPolicyAndImage(uid);
    requireValid(state);
    requireValid(from >= state.policy.since);
    const generations = yield* listAllGenerations(uid);
    for (const gen of generations) {
      if (gen.finalizedAt === null && gen.lastSampledAt < to)
        throw new Error("Container meter has an unsampled active generation");
    }
    const includeEnd = state.policy.retiredAt !== null && to === state.policy.retiredAt;
    const { totals } = yield* aggregateMinute(
      uid,
      state.policy,
      state.image,
      generations,
      [from, to],
      includeEnd,
    );
    return totals;
  });
}

export function closeContainerLedger(
  store: Store,
  organization: string,
  uid: string,
  minuteStart: number,
  cuts: readonly number[],
  now: () => number,
): Promise<ContainerMeterReading> {
  return store.transact(organization, () => {
    const observed = now();
    const boundaries = [...cuts];
    return (function* (): Transaction<ContainerMeterReading> {
      const end = minuteStart + MINUTE;
      requireValid(
        identifier(organization) &&
          identifier(uid) &&
          validTime(minuteStart) &&
          minuteStart % MINUTE === 0 &&
          validTime(end) &&
          validTime(observed) &&
          boundaries.length <= 64,
      );
      const state = yield* loadPolicyAndImage(uid);
      requireValid(state);
      const { policy, image } = state;
      const from = Math.max(policy.since, minuteStart);
      const to = Math.min(end, policy.retiredAt ?? end);
      requireValid(
        from < to &&
          observed >= to &&
          observed >= policy.closedThrough &&
          observed >= image.closedThrough &&
          observed >= image.lastAt,
      );
      const generations = yield* listAllGenerations(uid);
      for (const gen of generations) {
        if (gen.finalizedAt === null && gen.lastSampledAt < to)
          throw new Error("Container meter has an unsampled active generation");
      }
      const points = [from, ...boundaries, to];
      let prior = -1;
      for (const at of points) {
        requireValid(validTime(at) && at > prior && at <= to);
        prior = at;
      }
      const includeEnd = policy.retiredAt !== null && to === policy.retiredAt;
      const { totals, parts } = yield* aggregateMinute(
        uid,
        policy,
        image,
        generations,
        points,
        includeEnd,
      );
      if (to > policy.closedThrough) {
        yield* put(POLICY, uid, { ...policy, closedThrough: to } satisfies PolicyRow);
      }
      if (to > image.closedThrough) {
        yield* put(IMAGE_POSITION, uid, { ...image, closedThrough: to } satisfies ImagePositionRow);
      }
      return {
        resourceUid: uid,
        from,
        to,
        allocation: { ...policy.allocation },
        maximumImageBytes: policy.maximumImageBytes,
        meters: CONTAINER_METERS,
        ...totals,
        parts,
      };
    })();
  });
}

export function verifyContainerLedger(
  reading: ContainerMeterReading,
  uid: string,
  allocation: ContainerAllocation,
  maximumImageBytes: number,
  from: number,
  to: number,
  cuts: readonly number[],
): void {
  checkContainerAllocation(allocation);
  checkContainerImageStorageLimit(maximumImageBytes);
  requireValid(
    identifier(uid) &&
      validTime(from) &&
      validTime(to) &&
      from < to &&
      Math.floor(from / MINUTE) === Math.floor((to - 1) / MINUTE) &&
      cuts.length <= 64 &&
      Array.isArray(reading.parts) &&
      reading.parts.length === cuts.length + 1,
  );
  let at = from;
  let vcpuMs = 0n;
  let egressBytes = 0n;
  let httpResponseEgressBytes = 0n;
  let ingressBytes = 0n;
  const memSlices: ScaledSlice[] = [];
  const imgSlices: ScaledSlice[] = [];
  const imgCeiling = retainedImageCeiling(maximumImageBytes);
  for (const [index, part] of reading.parts.entries()) {
    const end = index < cuts.length ? cuts[index] : to;
    requireValid(
      end !== undefined &&
        validTime(end) &&
        end > at &&
        end <= to &&
        part.from === at &&
        part.to === end &&
        QUANTITY_PATTERN.test(part.vcpuMs) &&
        AREA_PATTERN.test(part.memoryMibMilliseconds) &&
        QUANTITY_PATTERN.test(part.memoryMibSeconds) &&
        QUANTITY_PATTERN.test(part.egressBytes) &&
        QUANTITY_PATTERN.test(part.httpResponseEgressBytes) &&
        QUANTITY_PATTERN.test(part.ingressBytes) &&
        AREA_PATTERN.test(part.imageStorageByteMilliseconds) &&
        QUANTITY_PATTERN.test(part.imageStorageByteSeconds),
    );
    const imgArea = BigInt(part.imageStorageByteMilliseconds);
    requireValid(imgArea <= imgCeiling * BigInt(end - at));
    vcpuMs += BigInt(part.vcpuMs);
    egressBytes += BigInt(part.egressBytes);
    httpResponseEgressBytes += BigInt(part.httpResponseEgressBytes);
    ingressBytes += BigInt(part.ingressBytes);
    memSlices.push({ from: at, to: end, area: BigInt(part.memoryMibMilliseconds) });
    imgSlices.push({ from: at, to: end, area: imgArea });
    at = end;
  }
  requireValid(
    vcpuMs <= MAX_QUANTITY &&
      egressBytes <= MAX_QUANTITY &&
      httpResponseEgressBytes <= MAX_QUANTITY &&
      ingressBytes <= MAX_QUANTITY,
  );
  const memAlloc = allocateMillisToSeconds(memSlices, "memory");
  const imgAlloc = allocateMillisToSeconds(imgSlices, "image storage");
  const parts: ContainerMeterPart[] = reading.parts.map((part, i) => {
    const memPart = memAlloc.parts[i];
    const imgPart = imgAlloc.parts[i];
    requireValid(memPart !== undefined && imgPart !== undefined);
    return {
      from: part.from,
      to: part.to,
      vcpuMs: part.vcpuMs,
      memoryMibMilliseconds: memPart.area,
      memoryMibSeconds: memPart.quantity,
      egressBytes: part.egressBytes,
      httpResponseEgressBytes: part.httpResponseEgressBytes,
      ingressBytes: part.ingressBytes,
      imageStorageByteMilliseconds: imgPart.area,
      imageStorageByteSeconds: imgPart.quantity,
    };
  });
  const expected: ContainerMeterReading = {
    resourceUid: uid,
    from,
    to,
    allocation: {
      vcpuMillicores: allocation.vcpuMillicores,
      memoryMib: allocation.memoryMib,
    },
    maximumImageBytes,
    meters: CONTAINER_METERS,
    vcpuMs: String(vcpuMs),
    memoryMibMilliseconds: memAlloc.totalArea,
    memoryMibSeconds: memAlloc.totalQuantity,
    egressBytes: String(egressBytes),
    httpResponseEgressBytes: String(httpResponseEgressBytes),
    ingressBytes: String(ingressBytes),
    imageStorageByteMilliseconds: imgAlloc.totalArea,
    imageStorageByteSeconds: imgAlloc.totalQuantity,
    parts,
  };
  requireValid(canonical(reading) === canonical(expected));
}

export function* activeContainerGenerationsTx(uid: string): Transaction<number[]> {
  const generations: number[] = [];
  let after: string | null = null;
  for (;;) {
    const page: { key: string; value: GenerationRow }[] = yield* scan<GenerationRow>(
      generationBucket(uid),
      "",
      after,
      256,
    );
    for (const { value } of page) {
      if (value.finalizedAt === null) generations.push(value.generation);
    }
    if (page.length < 256) return generations;
    after = page.at(-1)?.key ?? null;
  }
}
