# Takoserver Deploy Surfaces

This repository owns one deploy entrypoint for all public Host and service surfaces. Inspect the live, read-only `takos.deploy-contract@v2` surface contract before running any operation:

```sh
bun run deploy -- --contract
```

Standard status and apply command shape:

```sh
bun run deploy -- <surface> --status --environment=<integration|rehearsal|production> --commit=<40-hex-sha>
bun run deploy -- <surface> --apply  --environment=<integration|rehearsal|production> --commit=<40-hex-sha>
```

Credential surfaces use `--mint` / `--issue`, `--status`, and `--revoke` instead of `--apply`. Landing-page deployment is documented separately in [deploy-site.md](deploy-site.md).

## Credential Resolution & Host Lock

- **Cloudflare credentials:** An explicit `CLOUDFLARE_API_TOKEN` always wins and is mandatory for `rehearsal` and `production`. In `integration`, if absent, the deploy tool may resolve `{ "type": "oauth", "token": "..." }` via `wrangler auth token --json` (with `WRANGLER_WRITE_LOGS=false`) strictly for in-process direct REST readbacks while Wrangler child processes use their stored OAuth profile. Tokens are never logged, serialized, or passed into public Worker bindings; surfaces that run an owner gate re-resolve the credential immediately after the gate.
- **Target descriptors:** `TAKOSERVER_DEPLOY_TARGET_INTEGRATION`, `TAKOSERVER_DEPLOY_TARGET_REHEARSAL`, and `TAKOSERVER_DEPLOY_TARGET_PRODUCTION` select each environment's operator-private `takoserver.deploy-target@v2` JSON file (default `.deploy/targets/<environment>.json`). All descriptors, receipts, and secrets stay outside Git.
- **Publication lock:** Worker publication takes a per-account/per-Worker kernel `flock` under `$HOME/.takoserver-worker-publication-locks` from the final pre-mutation closure read through post-mutation history and smoke readback. It serializes local invocations only; it does not lock external Cloudflare API/dashboard actors.

## Environment Inputs and Action Matrix

`requiresEnv` in `--contract` lists the union of variables across all actions on a surface; `--contract` reads no operator input.

| Surface | Actions | Environments | Key Inputs & Notes |
| --- | --- | --- | --- |
| `takoserver-worker` | `--status`, `--apply` | integration, rehearsal, production | Routine public Worker code publication. Pre-composes target startup before upload, checks bindings/secrets/D1 lineage, uploads immutable Version, re-fences predecessor, deploys 100% traffic, and verifies discovery/OpenAPI smoke. |
| `takoserver-worker-authority-cutover` | `--status`, `--apply` | integration, rehearsal, production | Auth/authorization/closure/secret transitions (`TAKOSERVER_INDEPENDENT_REVIEW`, optional `TAKOSERVER_WORKER_CLOSURE_SECRET_DIRECTORY`). |
| `takoserver-integration-worker-bootstrap` | `--status`, `--apply` | integration | Bootstraps a fresh integration public Host against freshly generated storage. |
| `takoserver-site` / `takoserver-console` | `--status`, `--apply` | integration, rehearsal, production | Static Cloudflare Pages upload + byte-exact immutable URL readback ([deploy-site.md](deploy-site.md)). |
| `takoserver-d1-schema` | `--status`, `--apply` | integration, rehearsal, production | Protected D1 schema waves (`--through-migration=<wave>`, `TAKOSERVER_INDEPENDENT_REVIEW`, per-wave `TAKOSERVER_D1_REHEARSAL_RECEIPT_PATH`, chained `TAKOSERVER_D1_PREDECESSOR_REHEARSAL_RECEIPT_PATH`; pending `0043` also requires `TAKOSERVER_ARTIFACT_BLOB_IO_QUIESCENCE_RECEIPT_PATH`). Integration without selector uses disposable fast path. |
| `takoserver-d1-schema-rehearsal-baseline` / `takoserver-d1-schema-0058-rehearsal` | `--status`, `--apply` | rehearsal | Isolated rehearsal-only D1 baseline (`0001–0022`) and `0058` rehearsal (`TAKOSERVER_D1_0058_ISOLATED_TARGET_PATH`). |
| `takoserver-rehearsal-d1-create` / `takoserver-d1-snapshot-restore` | `--status`, `--apply` | rehearsal | Explicit `0600` declaration files (`TAKOSERVER_REHEARSAL_D1_CREATE_DECLARATION_PATH`, `TAKOSERVER_D1_SNAPSHOT_RESTORE_DECLARATION_PATH`); explicit `CLOUDFLARE_API_TOKEN` required. |
| `takoserver-production-d1-fresh-init` | `--status`, `--apply` | production | Creates and migrates one new `takoserver-p-<generation>` D1 (`--generation=<32-hex>`); never mutates incumbent storage. |
| `takoserver-integration-storage-generation` / `takoserver-integration-storage-disposal` | `--status`, `--apply` | integration | Creates (`integration-takoserver-<32-hex>` D1 + R2) or disposes unreferenced integration storage. |
| `takoserver-integration-host-retirement` | `--status`, `--apply` | integration | Retires a superseded integration Host (`--retired-target`, `--retired-deployment`, `--retired-version`). |
| `takoserver-form-authority-identity-probe` / `takoserver-form-authority-worker` | `--status`, `--apply` | integration, rehearsal, production | Read-only RPC identity probe and route-less Form-authority Worker ([form-authority.md](form-authority.md)). |
| `takoserver-integration-form-authority-worker` / `-operator-worker` / `takoserver-integration-form-authority` / `-deactivation` | `--status`, `--apply` | integration | Integration Form-authority fixture, gateway, activation, and deactivation (`TAKOSERVER_FORM_AUTHORITY_OPERATOR_PRIVATE_JWK_PATH`). |
| `takoserver-existing-space-operator-worker` / `takoserver-existing-space-reconciliation` | `--status`, `--apply` | integration, rehearsal, production | Dedicated operator bridge and signed existing-Space reconciliation (`TAKOSERVER_EXISTING_SPACE_REQUEST_PATH`, `TAKOSERVER_EXISTING_SPACE_OPERATOR_PRIVATE_JWK_PATH`). |
| `takoserver-signing-key-register` / `takoserver-signing-repair` / `takoserver-signing-rotation` | `--status`, `--apply` | integration, rehearsal, production | Runtime-grant Ed25519 key lifecycle (`TAKOSERVER_SIGNING_{PUBLIC,PRIVATE,NEXT_PRIVATE}_JWK_PATH`). |
| `takoserver-operator-identity` | `--status`, `--apply` | integration, rehearsal, production | Operator sign-in identity publication (`--organization=org_...`, `TAKOSERVER_OPERATOR_PRIVATE_JWK_PATH`, `TAKOSERVER_ORG_API_KEY_OPERATOR_IDENTITY_PATH`). |
| `takoserver-org-api-key` | `--mint`, `--status`, `--revoke` | integration, rehearsal, production | Durable organization API key issuance/revocation into `TAKOSERVER_ORG_API_KEY_OUTPUT_DIRECTORY` (no Cloudflare credential read). |
| `takoserver-integration-e2e-credentials` | `--issue`, `--status`, `--revoke` | integration | Short-lived 1-hour E2E smoke credentials (`TAKOSERVER_INTEGRATION_E2E_API_KEY_PRIVATE_JWK_PATH`, `TAKOSERVER_INTEGRATION_E2E_OUTPUT_DIRECTORY`). |
| `takoserver-sponsorship-authority-worker` / `-public-route-retirement` / `takoserver-host-runtime-topology-retirement` / `takoserver-hosted-token-retirement` / `takoserver-worker-retirement-attribution-repair` | `--status`, `--apply` | integration, production | Route-less sponsorship authority Worker and legacy token/route/topology retirement surfaces (`TAKOSERVER_CLOUDFLARE_TOPOLOGY_AUDIT_CREDENTIAL`, sponsorship private JWKs). |

Private Workers for Platforms runtime surfaces and `takoserver-public-parent-token-retirement` belong to the separate private composition via `@takoserver/core/deploy-extension` and are intentionally refused by this public CLI.

## Hosted TEST Billing Target Configuration

An optional closed `hostedBilling` block in a target descriptor selects the canonical TEST billing lane (`selector: "canonical-test"`, `stripeMode: "test"`, explicit Stripe `accountId`, `billingAuthority` matching the D1 financial realm, `billingConfig`, `hostedPricing`, and `consoleOrigin`). Do not mix it with legacy `stripeCheckout`/`stripeWebhook` flags. Both `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` are required by name only (values never enter the descriptor). Optional `hostedBilling.onDemand` configures explicit terms, same-origin HTTPS `cardSetupReturnUrls`, and `setupDisclosureRevision` per [hosted-billing-api-spec.md](hosted-billing-api-spec.md).

## Advancing a Core Verifier Source Change

Because `TAKOSERVER_TAKOFORM_CORE_VERIFIER_ARTIFACT_DIGEST` hashes every byte under `services/takoform-core-verifier`, any Go toolchain or dependency update changes the derived digest and causes routine applies to fail closed on closure mismatch. Advance the authority Worker explicitly with:

```sh
bun run deploy -- takoserver-form-authority-worker --apply \
  --environment=<env> --commit=<40-hex-sha> \
  --closure-predecessor-version=<live-version-id> \
  --refresh-var=TAKOSERVER_TAKOFORM_CORE_VERIFIER_ARTIFACT_DIGEST
```

This rebuilds the verifier container image rather than reusing the running image and verifies the new digest on readback. See [form-authority.md](form-authority.md#plan-and-apply).

## Source, Artifacts, and Readback

- `--commit` must equal `HEAD`. Routine integration/rehearsal allows a dirty `HEAD`; production and production-proof rehearsals require clean `main` equal to freshly fetched `origin/main` (or clean `HEAD` reachable from an exact remote ref).
- Routine uploads run one scoped owner gate, build into a fresh link-free directory, seal artifact digest `A` (and build-derived payload `P` / semantic implementation digest `I` on Form-authority targets), upload once, and verify authoritative Cloudflare Version/deployment/binding/secret closure plus public smoke.
- When semantic digest `I` changes on a Form-authority target, run the owning Form-authority workflow ([form-authority.md](form-authority.md#plan-and-apply)) to reconcile durable support/activation heads. Unchanged `I` needs no reconvergence.
- Worker version IDs are internal provider deployment history, not consumer-pinned published identities.

## Operator-Private Inputs & Secret Hygiene

- All secret files (private JWKs, API keys, declarations, receipts) must be user-owned, symlink-free regular files at mode `0600` inside user-owned `0700` directories outside every Git worktree.
- Secrets are transmitted only via stdin or an ephemeral Wrangler `--secrets-file`, never via CLI arguments or logs.
- D1 rehearsal and production waves write no-overwrite `.attempt` / `.production-attempt` markers before mutation to enable safe resume without fabricating receipts; remove them only via exact post-shape reconciliation.
- Credential origins:
  - `TAKOSERVER_RESERVATION_API_KEY`: durable `resources:write` org key from `takoserver-org-api-key --mint` (never use 1-hour E2E smoke keys).
  - `TAKOSERVER_SIGNING_KEY`: managed by `takoserver-signing-key-register`, `takoserver-signing-repair`, and `takoserver-signing-rotation`.
  - `CLOUDFLARE_API_TOKEN`: deploy CLI authority only, never a public Worker binding.
  - `TAKOSERVER_RUNTIME_INPUT_SEAL_KEYRING`: supplied only through reviewed closure transition secret directories (`TAKOSERVER_WORKER_CLOSURE_SECRET_DIRECTORY`).

## Failure Handling

- **Preflight failure:** Nothing was mutated; fix the reported drift or precondition and re-run.
- **Indeterminate acknowledgement failure:** Never blindly retry `--apply`, `--mint`, or `--issue`. Run the **same surface** with `--status` (and the same `--closure-predecessor-version` / `--legacy-predecessor-version` / declaration when applicable) to inspect authoritative Cloudflare state before deciding forward repair or explicit rollback.
- **Post-condition failure:** The mutation was acknowledged; inspect the printed immediate predecessor Version (for routine Worker/Pages surfaces) or follow the surface's forward-repair contract (irreversible schema, activation, and retirement surfaces never roll back via Version revert).
- **Worker startup refusal:** A misconfigured Worker returns `503 backend_unavailable` with `details.reason` (`public-origin`, `supply-composition`, `runtime-configuration`, or `unavailable`). Because startup caches only success, fixing the underlying configuration restores service on the next request.
- **Durable API key mint interruption:** If `--status` shows the named key exists with no local `.secret` file, revoke it by exact `--key-id` and mint a new key.
- **Task/check non-authority:** A green check, PR approval, or task file never authorizes a deploy; operator approval is always explicit.
