# Security Policy

## Reporting a Vulnerability

Report security issues privately to **security@takos.jp** rather than opening a public issue. Please do not disclose details publicly until a fix is released.

Include:
- Affected component or endpoint
- Reproduction steps
- Expected impact

## Supported Versions

Security fixes are released only for the latest version of the current major line.

| Version | Support |
| --- | --- |
| 2.x | Supported. Security fixes ship on the latest 2.x release. |
| 1.0.0 | End of life (2026-12-08, upon the 2.0.0 release). |

No fixes are backported to prior major lines. Upgrade to the latest release in the current major series to receive security updates.

## Self-Host Trust Boundaries

See [docs/self-host-security.md](docs/self-host-security.md) for what a self-hosted deployment isolates, what it does not isolate, and recommended OS hardening.
