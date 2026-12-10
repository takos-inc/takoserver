# Takoserver Architecture Context

Takoserver turns operator-owned infrastructure capacity into independently managed cloud resources. [Takoform](https://takoform.com) defines portable resource meaning and relationships; Takoserver owns placement, commercial availability, provider execution, credentials, metering, and migration.

## Host API Boundary

- **Primary Host API — Takoform v1 (`takoform.com/v1`):** Mounted at `/.well-known/takoform` and `/takoform/v1` on both the Cloudflare Worker entry (`api.takoserver.com`) and the Bun/Docker self-host entry. Serves Edge Forms `1.0.0` (exact versioned HTTPS URLs under `https://edge.forms.takoform.com/forms/<Kind>/1.0.0/`) with Direct Login, Allowances, Org Wallet settlement (`https://takoserver.com/payment-methods/org-wallet/1.0.0`), and fail-closed capability discovery.
- **Retained Host API v2 (`forms.takoform.com/v2`):** Retained on the Bun self-host entry for existing native Linux x86-64 `workerd` deployments (see [Takoform Host API v2 adoption](docs/takoform-v2.md)).
- **Product APIs (`/v1` and `/account`):** Separate Host-owned routes for account management, zero-JS browser console, browser OAuth sign-in, organization API keys, wallet/billing, and AI inference.
- **Ownership & ledger:** Organizations own Resources and Operations (`org:<id>`). Every request checks the current credential's read/write scopes and active organization status. One atomic SQL ledger records acceptance, execution, and reconciliation.

The domain terms below cover both the active Takoform v1 runtime and retained internal provider/resource abstractions; they are vocabulary definitions, not claims that every capability is advertised on every Host profile.

## Resource Model

- **Form:** Provider-neutral meaning and lifecycle of one resource class (for example `SQLiteDatabase`, `ModuleWorker`, `ObjectBucket`). *Avoid: Provider Form, Cloudflare Form, product SKU.*
- **Interface:** Versioned data-plane contract a Resource provides to consumers, independent of provider deployment. *Avoid: protocol flag, provider API name.*
- **Logical Resource:** Customer-owned resource identity with a stable UID and generation, independent of any single provider instance. *Avoid: provider resource, native resource.*
- **Deployment:** One provider-backed realization of a Logical Resource under one exact Offering. Multiple Deployments may coexist during migration. *Avoid: Resource, placement record.*
- **Attachment:** Declared connection from one Logical Resource to an Interface provided by another. *Avoid: raw binding, embedded credential, child resource.*
- **Migration:** Explicit operation that creates and verifies a candidate Deployment, cuts Attachments over, and retains or deletes the previous Deployment. *Avoid: provider update, transparent move.*

## Supply Model

- **Provider Pack:** Technical implementation of provisioning, attachment, transfer, credential, metering, and cost capabilities for a provider family. *Avoid: Provider Form, Offering.*
- **Provider Installation:** Configured upstream account, project, or self-hosted substrate usable by a Provider Pack. *Avoid: Provider Pack, customer account.*
- **Supply Contract:** Operator authority to serve specified provider capacity through defined delivery modes and regions. *Avoid: API credential, provider capability.*
- **Offering:** Orderable configuration binding one exact Form to a Provider Pack, Provider Installation, Supply Contract, price plan, regions, isolation, and portability claims. *Avoid: Form, provider, deployment.*
- **Price Plan:** Recurring and usage meters applied to an Offering. *Avoid: unit price, provider invoice.*

## Access Model

- **Credential Grant:** Bounded authority issued for an Attachment or direct Interface session without placing long-lived secrets in Resource outputs. *Avoid: password output, native access key output.*
- **Binding Resolution:** Resolving an Attachment against the provider Resource's active Deployment and consumer Deployment to select a concrete connection method. *Avoid: hard-coded Worker binding.*
