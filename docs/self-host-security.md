# Self-Host Security: Trust Boundaries and Hardening

This document defines what the Bun self-host (`src/entry-bun.ts`) isolates, what it does not isolate, and how to harden the machine. For installation steps, see [Self-host operations](self-host-operations.md).

## Trust Model

- **Operator:** Fully trusted; owns the machine, data root, operator key, and environment credentials.
- **Organization API keys & sessions:** Scoped strictly to their own organization and checked on every request.
- **Tenant code:** Published Workers and modules are untrusted and execute inside `workerd` child processes.
- **Network:** Untrusted; expose only the reverse proxy and explicit public Worker listeners.

## What the `workerd` Sandbox Protects

Tenant Workers run in V8 isolates inside a pinned closed-module-graph `workerd` build ([workerd/README.md](../workerd/README.md)):

- Tenant modules can import only their own Worker's modules, never Host-private modules in the same process.
- Workers reach Host storage/queue services only through declared Version bindings verified by per-Version tokens.
- Data planes and private planes bind `127.0.0.1` only (with signed requests on v2 private planes); Actor, Workflow, and broker listeners use Unix sockets owned by the Host user.
- Actor/Workflow runtimes, owner Workers, private planes, and the module inspector deny all outbound network access. Ordinary published Workers use `workerd`'s default `internet` outbound service (public addresses only; loopback and private ranges are blocked).

## What It Does Not Protect

The V8/`workerd` sandbox is the sole isolation layer between tenants and the Host:

- **Shared Host user:** Every `workerd` child runs as the Host's OS user with no user switching, namespaces, seccomp, or per-tenant cgroups. A sandbox escape exposes the entire data root (SQLite DBs, objects, signing/operator/TLS keys), inherited Host environment secrets (`STRIPE_SECRET_KEY`, AI tokens, etc.), all loopback services, and the Docker socket if container supply is enabled (equivalent to root).
- **Isolate-only multi-tenancy:** Tenants share a user, kernel, and (for ordinary published Workers) a single `workerd` process. Do not rely on this alone for mutually hostile tenants.
- **No per-tenant CPU, memory, or disk quotas** on `workerd` processes.
- **Public egress is allowed** for ordinary tenant Workers unless blocked at the firewall for the Host user.

## Network Exposure

| Listener | Bind Address | Protocol | Intended Caller |
| --- | --- | --- | --- |
| API & console (`PORT`, default `8787`) | `TAKOSERVER_LISTEN_HOST` (default `127.0.0.1`) | Plain HTTP | TLS reverse proxy only |
| Published Workers (`TAKOSERVER_WORKERD_PORT`, default `8788`) | All interfaces | HTTP, or HTTPS with `TAKOSERVER_WORKERD_TLS_*` | Public via TLS |
| Worker / Container Endpoint HTTPS (`443`, when enabled) | All interfaces | HTTPS | Public |
| Data planes & private planes | `127.0.0.1` | HTTP with per-Version tokens | Local `workerd` children |
| Actor, Workflow & broker sockets | Unix sockets under data root and `/tmp/tw-<hash>` | HTTP | Host processes |

The API listener defaults to `127.0.0.1` because real deployments terminate TLS in a local reverse proxy. Set `TAKOSERVER_LISTEN_HOST` to one canonical IP literal (`0.0.0.0` or `::` inside a container/Pod, or a specific private address when the proxy runs remotely) and restrict access with a firewall or network policy. Hostnames, ports, and brackets are rejected at startup.

## Sign-in and Request Limits

- Without an identity provider, the Host prints a single-use 10-minute Ed25519 operator sign-in assertion on boot only until the operator account exists (set `TAKOSERVER_PRINT_OPERATOR_ASSERTION=1` to print on every boot, or mint assertions via `scripts/operator-key.ts`).
- Exchanging a sign-in assertion spends it immediately; subsequent `POST /v1/sessions` or `POST /v1/operator-owner-proof` attempts refuse it until expiry. Keep startup output out of shared logs because an unspent assertion is a live credential.
- `POST /v1/operator/payments/reconcile` (when Stripe is configured) accepts only a 1-minute operator-signed `payments-reconcile` assertion bound to this Host's origin and spent before execution; sessions and API keys are always refused.
- The Host does not enforce per-IP HTTP rate limits because traffic arrives through a reverse proxy. Enforce request-rate and body-size limits at the reverse proxy (especially on `POST /v1/sessions`, `POST /v1/operator-owner-proof`, and upload routes) while allowing valid bundle uploads.

## Recommended OS Hardening

1. **Dedicated OS user:** Run Takoserver as a system user with no login shell, no sudo, and no unrelated services or secrets.
2. **Hardened systemd unit:** Keep this `[Service]` block identical to [Self-host operations step 3](self-host-operations.md#3-configuration) (verify against your local configuration):

   ```ini
   [Service]
   User=takoserver
   Group=takoserver
   # The checkout stays read-only; all state goes to /var/lib/takoserver.
   WorkingDirectory=/opt/takoserver
   # Sources /etc/takoserver/takoserver.env and passes the config file.
   ExecStart=/usr/local/bin/takoserver-run
   # Stop signals the Host alone; it stops its own workerd children in order.
   KillMode=mixed
   StateDirectory=takoserver
   StateDirectoryMode=0700
   Environment=TAKOSERVER_DATA_ROOT=/var/lib/takoserver
   UMask=0077
   NoNewPrivileges=yes
   PrivateTmp=yes
   PrivateDevices=yes
   ProtectSystem=strict
   ProtectHome=yes
   ProtectKernelTunables=yes
   ProtectKernelModules=yes
   ProtectKernelLogs=yes
   ProtectControlGroups=yes
   ProtectClock=yes
   ProtectHostname=yes
   RestrictNamespaces=yes
   RestrictRealtime=yes
   RestrictSUIDSGID=yes
   LockPersonality=yes
   SystemCallArchitectures=native
   RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
   # WorkerEndpoint on TCP 443 requires CAP_NET_BIND_SERVICE; leave empty if not binding 443.
   CapabilityBoundingSet=CAP_NET_BIND_SERVICE
   AmbientCapabilities=CAP_NET_BIND_SERVICE
   ```

   Do not enable `MemoryDenyWriteExecute=yes` (V8 JIT requires RWX memory). `PrivateTmp=yes` isolates `/tmp/tw-<hash>` socket directories per service. If container supply is enabled, exposing the Docker socket weakens OS isolation significantly.
3. **Strict file permissions:** Keep `TAKOSERVER_DATA_ROOT` mode `0700` owned by `takoserver` with non-group/world-writable ancestor directories (enforced at boot for Actor/Workflow runtimes). Keep `/etc/takoserver/takoserver.env` and TLS keys owned by `root:takoserver` mode `0640` so the Host user can read but never modify them. Protect backups identically.
4. **Network & TLS hygiene:** Terminate TLS for `TAKOSERVER_PUBLIC_ORIGIN` in a reverse proxy (idle timeout 120s+), preserve the original `Host` header for Worker endpoints, block `/_takoserver/*` publicly, and restrict egress for the `takoserver` user if required.
5. **Private logs:** Restrict journal and container log access because first-boot logs can include a live operator assertion.

## Reporting

Report vulnerabilities privately per [SECURITY.md](../SECURITY.md).
