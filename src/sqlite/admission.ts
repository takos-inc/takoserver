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
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
};

type DatabaseQueue = { tasks: Task[] };
type OrganizationQueue = {
  databases: Map<string, DatabaseQueue>;
  uidOrder: string[];
};

const unavailable = () =>
  Object.assign(new Error("SQLite admission capacity exceeded"), { name: "backend_unavailable" });

export class SqliteAdmission {
  readonly #limits: AdmissionLimits;
  readonly #organizations = new Map<string, OrganizationQueue>();
  readonly #organizationOrder: string[] = [];
  readonly #organizationCounts = new Map<string, number>();
  readonly #databaseCounts = new Map<string, Map<string, number>>();
  readonly #observers = new Set<(timing: SqliteTiming) => void>();
  #nodeCount = 0;
  #active = false;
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

  submit<T>(organization: string, uid: string, invoke: () => Promise<T>): Promise<T> {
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
      organizationQueue = { databases: new Map(), uidOrder: [] };
      this.#organizations.set(organization, organizationQueue);
      this.#organizationOrder.push(organization);
    }
    let databaseQueue = organizationQueue.databases.get(uid);
    if (!databaseQueue) {
      databaseQueue = { tasks: [] };
      organizationQueue.databases.set(uid, databaseQueue);
      organizationQueue.uidOrder.push(uid);
    }
    databaseQueue.tasks.push(task);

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

  observe(callback: (timing: SqliteTiming) => void): () => void {
    this.#observers.add(callback);
    return () => this.#observers.delete(callback);
  }

  #scheduleDispatch(): void {
    if (this.#active || this.#dispatchScheduled || this.#organizationOrder.length === 0) return;
    this.#dispatchScheduled = true;
    setImmediate(() => {
      this.#dispatchScheduled = false;
      this.#dispatch();
    });
  }

  #dispatch(): void {
    if (this.#active) return;
    const organization = this.#organizationOrder.shift();
    if (organization === undefined) return;
    const organizationQueue = this.#organizations.get(organization);
    if (!organizationQueue) return;
    const uid = organizationQueue.uidOrder.shift();
    if (uid === undefined) return;
    const databaseQueue = organizationQueue.databases.get(uid);
    if (!databaseQueue) return;
    const task = databaseQueue.tasks.shift();
    if (!task) return;

    if (databaseQueue.tasks.length > 0) organizationQueue.uidOrder.push(uid);
    else organizationQueue.databases.delete(uid);
    if (organizationQueue.databases.size > 0) this.#organizationOrder.push(organization);
    else this.#organizations.delete(organization);

    this.#active = true;
    const startedAt = performance.now();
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

    this.#nodeCount--;
    const organizationCount = (this.#organizationCounts.get(task.organization) ?? 1) - 1;
    if (organizationCount === 0) this.#organizationCounts.delete(task.organization);
    else this.#organizationCounts.set(task.organization, organizationCount);
    const organizationDatabases = this.#databaseCounts.get(task.organization);
    const databaseCount = (organizationDatabases?.get(task.uid) ?? 1) - 1;
    if (databaseCount === 0) organizationDatabases?.delete(task.uid);
    else organizationDatabases?.set(task.uid, databaseCount);
    if (organizationDatabases?.size === 0) this.#databaseCounts.delete(task.organization);

    this.#active = false;
    if (fulfilled) task.resolve(outcome);
    else task.reject(outcome);
    this.#scheduleDispatch();
  }
}

export const localSqliteAdmission = new SqliteAdmission();
