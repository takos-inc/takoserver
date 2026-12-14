import { thresholdContract } from "./threshold-contract.ts";
import { cardContract } from "./card-contract.ts";
import { walletContract } from "./wallet-contract.ts";
import { bucketRecovery } from "./bucket-recovery.ts";
import { kvRecovery } from "./kv-recovery.ts";
import { supplementalContract } from "./supplemental-contract.ts";
import { billingContract } from "./billing-contract.ts";
import { faultContract } from "./fault-contract.ts";
import { DurableObject } from "cloudflare:workers";
import { durableStore } from "../src/storage/durable.ts";
import type { Query, Store, Transaction } from "../src/storage/transaction.ts";
import { finishRecovery, hostContract, seedRecovery } from "./host-contract.ts";

interface Env {
  OBJECTS: R2Bucket;
  STORE: DurableObjectNamespace<DurableStoreHarness>;
}

type Command = Query | { op: "fail" };

export class DurableStoreHarness extends DurableObject<Env> {
  private readonly store: Store;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = durableStore(ctx);
  }

  async run(organization: string, commands: Command[]): Promise<unknown[]> {
    return this.store.transact(organization, function* (): Transaction<unknown[]> {
      const results: unknown[] = [];
      for (const command of commands) {
        if (command.op === "fail") throw new Error("injected transaction failure");
        results.push(yield command);
      }
      return results;
    });
  }

  async increment(organization: string): Promise<number> {
    return this.store.transact(organization, function* (): Transaction<number> {
      const rows = yield { op: "get", bucket: "counter", key: "value" };
      const next = Number(rows[0]?.value ?? "0") + 1;
      yield { op: "put", bucket: "counter", key: "value", value: String(next) };
      return next;
    });
  }

  async runHostContract(organization: string): Promise<void> {
    await hostContract(this.store, organization);
    await faultContract(this.store, organization);
    await billingContract(this.store, organization);
  }

  async storageRecovery(step: "seed" | "resume") {
    await kvRecovery(this.store, step);
    await bucketRecovery(this.store, step, this.env.OBJECTS);
    const records = await this.env.OBJECTS.list({ prefix: "object-bucket-v1/" });
    if ((step === "seed") !== records.objects.length > 0)
      throw new Error("Unexpected bucket contents");
  }

  async card(organization: string, phase: "seed" | "resume") {
    await cardContract(this.store, organization, phase);
  }

  async threshold(organization: string, phase: "seed" | "resume") {
    await thresholdContract(this.store, organization, phase);
  }

  async runWalletContract(organization: string): Promise<void> {
    await walletContract(this.store, organization);
  }

  async supplemental(organization: string): Promise<void> {
    await supplementalContract(this.store, organization);
  }

  async seedRecovery(organization: string): Promise<string> {
    return seedRecovery(this.store, organization);
  }

  async finishRecovery(organization: string, operationId: string): Promise<void> {
    await finishRecovery(this.store, organization, operationId);
  }
}

interface RequestBody {
  organization: string;
  method:
    | "seedKv"
    | "resumeKv"
    | "run"
    | "supplemental"
    | "runHostContract"
    | "runWalletContract"
    | "seedCard"
    | "resumeCard"
    | "seedCollection"
    | "resumeCollection"
    | "seedRecovery"
    | "finishRecovery";
  commands?: Command[];
  operationId?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const body = (await request.json()) as RequestBody;
      const stub = env.STORE.getByName(
        new URL(request.url).searchParams.get("id") ?? body.organization,
      );
      let result: unknown;
      switch (body.method) {
        case "seedKv":
        case "resumeKv":
          await stub.storageRecovery(body.method === "seedKv" ? "seed" : "resume");
          result = null;
          break;
        case "run":
          result = await stub.run(body.organization, body.commands ?? []);
          break;
        case "seedCard":
        case "resumeCard":
          await stub.card(body.organization, body.method === "seedCard" ? "seed" : "resume");
          result = null;
          break;
        case "seedCollection":
        case "resumeCollection":
          await stub.threshold(
            body.organization,
            body.method === "seedCollection" ? "seed" : "resume",
          );
          result = null;
          break;
        case "runWalletContract":
          await stub.runWalletContract(body.organization);
          result = null;
          break;
        case "runHostContract":
          await stub.runHostContract(body.organization);
          result = null;
          break;
        case "supplemental":
          await stub.supplemental(body.organization);
          result = null;
          break;
        case "seedRecovery":
          result = await stub.seedRecovery(body.organization);
          break;
        case "finishRecovery":
          await stub.finishRecovery(body.organization, body.operationId ?? "");
          result = null;
          break;
      }
      return Response.json({ result });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 500 },
      );
    }
  },
};
