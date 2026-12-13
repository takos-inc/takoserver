import { DurableObject } from "cloudflare:workers";
import type { Mutation } from "../src/core/model.ts";
import { Problem } from "../src/core/problem.ts";
import { durableStore } from "../src/storage/durable.ts";
import type { Store } from "../src/storage/transaction.ts";
import { create, fixture, key, operation, target } from "./host-contract.ts";

interface Env {
  ORGANIZATIONS: DurableObjectNamespace<OrganizationWorkloadObject>;
}

type WorkItem = { organization: string; ordinal: number; resourceUid: string };
type Result = {
  organization: string;
  ordinal: number;
  acceptedMs: number;
  dispatchMs: number;
  totalMs: number;
  queueWaitMs: number;
  queuedBeforeDispatch: number;
  operationId: string;
  resourceUid: string;
  generation: number;
  confirmedRead: boolean;
  error?: string;
};

export class OrganizationWorkloadObject extends DurableObject<Env> {
  private readonly store: Store;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = durableStore(ctx);
  }

  async setup(organization: string) {
    const { host, principal } = await fixture(this.store, organization, 1);
    const accepted = operation(
      await host.mutate(principal, key(`${organization}-seed`), create("seed")),
    );
    await host.dispatch(organization, accepted.id, target);
    return accepted.resourceUid;
  }

  async update(organization: string, resourceUid: string, ordinal: number): Promise<Result> {
    const { host, principal } = await fixture(this.store, organization, 1);
    const mutation: Mutation = {
      action: "update",
      uid: resourceUid,
      generation: ordinal,
      body: { spec: { value: `revision-${ordinal + 1}` } },
    };
    const started = performance.now();
    const accepted = operation(
      await host.mutate(principal, key(`${organization}-update-${ordinal}`), mutation),
    );
    const acceptedAt = performance.now();
    const queuedBeforeDispatch = (await host.pending(organization)).length;
    const dispatchStarted = performance.now();
    const result = await host.dispatch(organization, accepted.id, target);
    const finished = performance.now();
    if (result?.status !== "succeeded") throw new Error(`update did not succeed: ${accepted.id}`);
    const current = await host.read(principal, resourceUid);
    if (current.confirmed?.generation !== ordinal + 1) {
      throw new Error(`wrong generation for ${organization}: ${current.confirmed?.generation}`);
    }
    return {
      organization,
      ordinal,
      acceptedMs: acceptedAt - started,
      dispatchMs: finished - dispatchStarted,
      totalMs: finished - started,
      queueWaitMs: dispatchStarted - acceptedAt,
      queuedBeforeDispatch,
      operationId: accepted.id,
      resourceUid,
      generation: current.confirmed.generation,
      confirmedRead: true,
    };
  }

  async verifyIsolation(organization: string, foreignResourceUid: string): Promise<boolean> {
    const { host, principal } = await fixture(this.store, organization, 1);
    try {
      await host.read(principal, foreignResourceUid);
      return false;
    } catch (error) {
      if (error instanceof Problem && error.code === "not-found") return true;
      throw error;
    }
  }
}

interface RequestBody {
  action: "setup" | "update" | "isolation";
  organizations?: string[];
  item?: WorkItem;
  pairs?: Array<
    [{ organization: string; resourceUid: string }, { organization: string; resourceUid: string }]
  >;
  concurrency?: number;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const body = (await request.json()) as RequestBody;
      if (body.action === "setup") {
        const organizations = body.organizations ?? [];
        const uids: string[] = [];
        const batchSize = Math.min(32, Math.max(1, body.concurrency ?? 8));
        for (let offset = 0; offset < organizations.length; offset += batchSize) {
          uids.push(
            ...(await Promise.all(
              organizations
                .slice(offset, offset + batchSize)
                .map((organization) =>
                  env.ORGANIZATIONS.getByName(organization).setup(organization),
                ),
            )),
          );
        }
        return Response.json({ uids });
      }
      if (body.action === "isolation") {
        const checks: boolean[] = [];
        for (const [left, right] of body.pairs ?? []) {
          checks.push(
            await env.ORGANIZATIONS.getByName(left.organization).verifyIsolation(
              left.organization,
              right.resourceUid,
            ),
          );
          checks.push(
            await env.ORGANIZATIONS.getByName(right.organization).verifyIsolation(
              right.organization,
              left.resourceUid,
            ),
          );
        }
        return Response.json({ checks: checks.length, passed: checks.every(Boolean) });
      }
      if (!body.item) throw new Error("Missing update item");
      const item = body.item;
      const result = await env.ORGANIZATIONS.getByName(item.organization).update(
        item.organization,
        item.resourceUid,
        item.ordinal,
      );
      return Response.json({ result });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 500 },
      );
    }
  },
};
