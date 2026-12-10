# Takoform Form Authority

Takoserver's public Worker, router, and OpenAPI surface are strictly read-only consumers of durable Form admission state. Static import guards (`bun run check:imports` and `tests/takoform-static-authority-boundary.test.ts`) forbid public runtime code from importing admission mutation modules.

## Route-less Authority Workers

Durable Form mutation belongs exclusively to two route-less Cloudflare Workers with no public route, `workers.dev` URL, preview URL, customer handler, or secret binding (default `fetch` always returns `404`; named RPC classes carry all calls over explicit service bindings against `STATE_DB` and `OBJECTS`):

- **`takoserver-form-authority-worker` (production/rehearsal/integration):** Exposes RPC methods `plan`, `apply`, `readback`, `reconcileExistingSpaces`, and `verifierIdentity`. Embeds the exact reviewed publisher-set closure and invokes the route-less `CORE_VERIFIER` container (built from `services/takoform-core-verifier`, pinning released Takoform Core `v1.1.0`, outbound internet disabled) on every `apply`, verifying exact protocol, Core tag, Core commit, and source-derived `TAKOSERVER_TAKOFORM_CORE_VERIFIER_ARTIFACT_DIGEST`. Core verifies signatures, provenance, and revocations; Takoserver Host owns the admission policy decision.
- **`takoserver-integration-form-authority-worker` (integration only):** Fixture bridge that permanently reports `verificationMode: integration-fixture` and `productionEligible: false`; never bundled in production.

Whenever any byte under `services/takoform-core-verifier` changes, advance the authority Worker explicitly via [Advancing a Core verifier source change](deploy.md#advancing-a-core-verifier-source-change).

## Plan and apply

1. Build and verify target closure (`bun run deploy -- takoserver-form-authority-worker --status ...` and `takoserver-form-authority-identity-probe --status ...`).
2. Run `plan` to inspect the exact diff between live durable admission heads and the embedded publisher-set + semantic implementation digest `I`.
3. Run `apply` (requiring `TAKOSERVER_INDEPENDENT_REVIEW` and operator-private signing key where applicable) to verify the raw closure through Core and commit new append-only support/activation heads.
4. Confirm `readback` matches the exact expected Form set, policy digest, and live Host `I`.

Worker code rollback never reverses an append-only activation or deactivation event; use the explicit activation/deactivation surfaces instead.

## Exact publisher-set import

The embedded production closure is imported verbatim from a verified checkout of `https://github.com/takos-inc/takoform-forms.git` at the pinned publisher set commit, retaining exact package indices, payloads, Sigstore bundles, trusted root, and revocation checkpoints. `bun run check:form-corpora` verifies exact source commit and catalog bytes; importing bytes does not by itself activate a Form without an implemented backend and explicit admission ([ADR 0007](adr/0007-objectbucket-joins-the-implementation-catalog.md), [ADR 0010](adr/0010-durable-workflow-has-no-provider-owner.md)).

## Self-host Admission Note

Current self-host installations (Takoform v1 and Host API v2) derive supported Forms directly from verified runtime configuration at startup — no publisher-set admission command is needed (see [First install and first use](self-host-operations.md#first-install-and-first-use)).

## Integration cutover order

When bringing up or updating an integration Form-authority topology:
1. Ensure generated integration D1/R2 storage and required D1 migrations are applied (`takoserver-integration-storage-generation` / `takoserver-d1-schema`).
2. Publish the route-less authority Worker (`takoserver-form-authority-worker` or `takoserver-integration-form-authority-worker`) and verify `verifierIdentity`.
3. Publish the read-only identity probe (`takoserver-form-authority-identity-probe`) and public Host Worker (`takoserver-worker`).
4. Publish the integration operator gateway (`takoserver-integration-form-authority-operator-worker`) and run signed activation (`takoserver-integration-form-authority --apply`) or deactivation (`takoserver-integration-form-authority-deactivation --apply`) with `TAKOSERVER_FORM_AUTHORITY_OPERATOR_PRIVATE_JWK_PATH`.
5. For existing Spaces requiring positive-head reconciliation, use `takoserver-existing-space-operator-worker` and `takoserver-existing-space-reconciliation`.
