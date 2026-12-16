import { performance } from "node:perf_hooks";

export type SqliteTiming = {
  organization: string;
  uid: string;
  waitMs: number;
  runMs: number;
};

type AdmissionLimits = {
  node: number;
  organization: number;
  database: number;
};

type Task = {
  organization: string;
  uid: string;
  invoke: () => Promise<unknown>;
  acceptedAt: number;
  expiresAt?: number;
  timer?: ReturnType<typeof setTimeout>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
};

type DatabaseQueue = {
  tasks: Task[];
  active: boolean;
  queued: boolean;
};
type OrganizationQueue = {
  databases: Map<string, DatabaseQueue>;
  readyUids: string[];
  queued: boolean;
};

const unavailable = (message = "SQLite admission capacity exceeded") =>
  Object.assign(new Error(message), { name: "backend_unavailable" });
const expired = () => unavailable("SQLite queue wait limit exceeded");

export function queueWaitLimit(ms?: number): number | undefined {
  if (ms !== undefined && (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647))
    throw new RangeError("Invalid SQLite queue wait limit");
  return ms;
}

export class SqliteAdmission {
  readonly #limits: AdmissionLimits;
  readonly #organizations = new Map<string, OrganizationQueue>();
  readonly #readyOrganizations: string[] = [];
  readonly #organizationCounts = new Map<string, number>();
  readonly #databaseCounts = new Map<string, Map<string, number>>();
  readonly #observers = new Set<(timing: SqliteTiming) => void>();
  #nodeCount = 0;
  #dispatchScheduled = false;

  constructor(limits: AdmissionLimits = { node: 1024, organization: 256, database: 64 }) {
    if (
      !Number.isSafeInteger(limits.database) ||
      !Number.isSafeInteger(limits.organization) ||
      !Number.isSafeInteger(limits.node) ||
      limits.database <= 0 ||
      limits.database > limits.organization ||
      limits.organization > limits.node
    ) {
      throw new RangeError(
        "SQLite admission limits must be positive safe integers with database <= organization <= node",
      );
    }
    this.#limits = { ...limits };
  }

  submit<T>(
    organization: string,
    uid: string,
    invoke: () => Promise<T>,
    maxQueueWaitMs?: number,
  ): Promise<T> {
    const wait = queueWaitLimit(maxQueueWaitMs);
    const organizationCount = this.#organizationCounts.get(organization) ?? 0;
    const databaseCount = this.#databaseCounts.get(organization)?.get(uid) ?? 0;
    if (
      this.#nodeCount >= this.#limits.node ||
      organizationCount >= this.#limits.organization ||
      databaseCount >= this.#limits.database
    ) {
      return Promise.reject(unavailable());
    }

    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const task: Task = {
      organization,
      uid,
      invoke,
      acceptedAt: performance.now(),
      resolve,
      reject,
    };

    let organizationQueue = this.#organizations.get(organization);
    if (!organizationQueue) {
      organizationQueue = { databases: new Map(), readyUids: [], queued: false };
      this.#organizations.set(organization, organizationQueue);
    }
    let databaseQueue = organizationQueue.databases.get(uid);
    if (!databaseQueue) {
      databaseQueue = { tasks: [], active: false, queued: false };
      organizationQueue.databases.set(uid, databaseQueue);
    }
    databaseQueue.tasks.push(task);
    if (wait !== undefined) this.#watch(task, databaseQueue, wait);
    if (!databaseQueue.active && !databaseQueue.queued) {
      databaseQueue.queued = true;
      organizationQueue.readyUids.push(uid);
      if (!organizationQueue.queued) {
        organizationQueue.queued = true;
        this.#readyOrganizations.push(organization);
      }
    }

    this.#nodeCount++;
    this.#organizationCounts.set(organization, organizationCount + 1);
    let organizationDatabases = this.#databaseCounts.get(organization);
    if (!organizationDatabases) {
      organizationDatabases = new Map();
      this.#databaseCounts.set(organization, organizationDatabases);
    }
    organizationDatabases.set(uid, databaseCount + 1);
    this.#scheduleDispatch();
    return promise as Promise<T>;
  }

  // A write that exceeds its queue limit must never run later. Unlink it
  // even when the preceding task is still active, releasing its input bytes
  // through the ordinary promise rejection path.
  #watch(task: Task, queue: DatabaseQueue, wait: number): void {
    const expiresAt = task.acceptedAt + wait;
    task.expiresAt = expiresAt;
    const expire = () => {
      const index = queue.tasks.indexOf(task);
      if (index < 0) return;
      const remaining = expiresAt - performance.now();
      if (remaining > 0) {
        task.timer = setTimeout(expire, Math.ceil(remaining));
        return;
      }
      queue.tasks.splice(index, 1);
      this.#release(task, "waiting");
      task.reject(expired());
    };
    task.timer = setTimeout(expire, wait);
  }

  observe(callback: (timing: SqliteTiming) => void): () => void {
    this.#observers.add(callback);
    return () => this.#observers.delete(callback);
  }

  #scheduleDispatch(): void {
    if (this.#dispatchScheduled || this.#readyOrganizations.length === 0) return;
    this.#dispatchScheduled = true;
    setImmediate(() => {
      this.#dispatchScheduled = false;
      this.#dispatch();
    });
  }

  #dispatch(): void {
    const organization = this.#readyOrganizations.shift();
    if (organization === undefined) return;
    const organizationQueue = this.#organizations.get(organization);
    if (!organizationQueue) {
      this.#scheduleDispatch();
      return;
    }
    organizationQueue.queued = false;
    const uid = organizationQueue.readyUids.shift();
    if (uid === undefined) {
      if (organizationQueue.databases.size === 0) this.#organizations.delete(organization);
      this.#scheduleDispatch();
      return;
    }
    const databaseQueue = organizationQueue.databases.get(uid);
    if (!databaseQueue) {
      if (organizationQueue.readyUids.length > 0) {
        organizationQueue.queued = true;
        this.#readyOrganizations.push(organization);
      }
      this.#scheduleDispatch();
      return;
    }
    databaseQueue.queued = false;
    const task = databaseQueue.tasks.shift();
    if (!task) {
      if (!databaseQueue.active) organizationQueue.databases.delete(uid);
      if (organizationQueue.readyUids.length > 0) {
        organizationQueue.queued = true;
        this.#readyOrganizations.push(organization);
      } else if (organizationQueue.databases.size === 0) {
        this.#organizations.delete(organization);
      }
      this.#scheduleDispatch();
      return;
    }

    databaseQueue.active = true;
    if (organizationQueue.readyUids.length > 0) {
      organizationQueue.queued = true;
      this.#readyOrganizations.push(organization);
    }
    // Schedule remaining idle databases/organizations without waiting for this DB to finish.
    this.#scheduleDispatch();

    // Timers can run late while synchronous SQLite is busy. Check the
    // monotonic deadline again before opening a connection. Once selected,
    // the statement owns its outcome and cannot be timed out by the queue.
    if (task.timer !== undefined) clearTimeout(task.timer);
    const startedAt = performance.now();
    if (task.expiresAt !== undefined && startedAt >= task.expiresAt) {
      this.#release(task, "selected");
      task.reject(expired());
      return;
    }
    let result: Promise<unknown>;
    try {
      result = Promise.resolve(task.invoke());
    } catch (error) {
      result = Promise.reject(error);
    }
    this.#settle(task, startedAt, result);
  }

  #settle(task: Task, startedAt: number, result: Promise<unknown>): void {
    void result.then(
      (value) => this.#finish(task, startedAt, true, value),
      (error: unknown) => this.#finish(task, startedAt, false, error),
    );
  }

  #finish(task: Task, startedAt: number, fulfilled: boolean, outcome: unknown): void {
    const finishedAt = performance.now();
    const timing: SqliteTiming = {
      organization: task.organization,
      uid: task.uid,
      waitMs: startedAt - task.acceptedAt,
      runMs: finishedAt - startedAt,
    };
    for (const observer of this.#observers) {
      try {
        observer(timing);
      } catch {
        // Metrics observers must not affect the operation result.
      }
    }

    this.#release(task, "selected");
    if (fulfilled) task.resolve(outcome);
    else task.reject(outcome);
  }

  #release(task: Task, phase: "waiting" | "selected") {
    this.#nodeCount--;
    const organizationCount = (this.#organizationCounts.get(task.organization) ?? 1) - 1;
    if (organizationCount === 0) this.#organizationCounts.delete(task.organization);
    else this.#organizationCounts.set(task.organization, organizationCount);
    const organizationDatabases = this.#databaseCounts.get(task.organization);
    const databaseCount = (organizationDatabases?.get(task.uid) ?? 1) - 1;
    if (databaseCount === 0) organizationDatabases?.delete(task.uid);
    else organizationDatabases?.set(task.uid, databaseCount);
    if (organizationDatabases?.size === 0) this.#databaseCounts.delete(task.organization);

    const organizationQueue = this.#organizations.get(task.organization);
    const databaseQueue = organizationQueue?.databases.get(task.uid);
    if (organizationQueue && databaseQueue) {
      if (phase === "selected") databaseQueue.active = false;
      if (databaseQueue.active) return;
      if (databaseQueue.tasks.length > 0) {
        if (!databaseQueue.queued) {
          databaseQueue.queued = true;
          organizationQueue.readyUids.push(task.uid);
        }
        if (!organizationQueue.queued) {
          organizationQueue.queued = true;
          this.#readyOrganizations.push(task.organization);
        }
      } else {
        organizationQueue.databases.delete(task.uid);
        // The last task can expire before its UID or organization is selected.
        if (databaseQueue.queued)
          organizationQueue.readyUids = organizationQueue.readyUids.filter(
            (uid) => uid !== task.uid,
          );
        if (organizationQueue.queued && !organizationQueue.readyUids.length) {
          organizationQueue.queued = false;
          const index = this.#readyOrganizations.indexOf(task.organization);
          if (index >= 0) this.#readyOrganizations.splice(index, 1);
        }
        if (organizationQueue.databases.size === 0 && !organizationQueue.queued)
          this.#organizations.delete(task.organization);
      }
    }

    this.#scheduleDispatch();
  }
}

export const localSqliteAdmission = new SqliteAdmission();
