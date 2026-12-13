import { DurableObject } from "cloudflare:workers";
import { Problem } from "../src/core/problem.ts";
import { durableStore } from "../src/storage/durable.ts";
import type { Store } from "../src/storage/transaction.ts";
import { fixture } from "./host-contract.ts";
import {
  measureUpdate,
  seedResource,
  type UpdateResult,
  type WorkItem,
} from "./organization-workload-operations.ts";

interface Env {
  ORGANIZATIONS: DurableObjectNamespace<OrganizationWorkloadObject>;
}

export class OrganizationWorkloadObject extends DurableObject<Env> {
  private readonly store: Store;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = durableStore(ctx);
  }

  async setup(organization: string) {
    return seedResource(this.store, organization);
  }

  async update(
    organization: string,
    resourceUid: string,
    ordinal: number,
    measurePendingOutbox = true,
  ): Promise<UpdateResult> {
    return measureUpdate(this.store, { organization, resourceUid, ordinal }, measurePendingOutbox);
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
  measurePendingOutbox?: boolean;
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
        body.measurePendingOutbox ?? true,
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
