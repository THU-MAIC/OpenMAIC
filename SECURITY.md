# Security Policy

We appreciate responsible security research and take vulnerabilities affecting OpenMAIC, its multi-agent runtime, and self-hosted deployments seriously.

## Supported Versions

Security fixes are maintained for the active `main` branch and the latest published release. Before reporting an issue, confirm that it reproduces on a supported version.

| Version | Supported |
| --- | --- |
| `main` | Yes |
| Latest release | Yes |
| Older releases | No |

## Reporting a Vulnerability

Do **not** report security vulnerabilities through public GitHub issues, pull requests, or discussions.

Please submit reports privately via **GitHub Private Vulnerability Reporting**:

1. Open the repository's [Security tab](https://github.com/THU-MAIC/OpenMAIC/security).
2. Choose **Advisories** and click **Report a vulnerability**.

Include enough detail for maintainers to reproduce and assess the issue quickly:

- Affected component, route, or configuration and the security impact.
- Clear step-by-step reproduction instructions or a minimal proof of concept.
- Relevant logs, HTTP traces, screenshots, or code references.
- Optional remediation ideas or proposed patches.

Maintainers aim to acknowledge private reports within **48 hours** and provide ongoing updates during triage and remediation.

## Before Submitting

- Verify the issue against `main` or the latest release; issues already fixed in a published release are closed as duplicates.
- Check existing [published security advisories](https://github.com/THU-MAIC/OpenMAIC/security/advisories). If you found a bypass or variant of a published fix, explain specifically what remains reachable.
- Test against the default deployment configuration (`Dockerfile`, `docker-compose.yml`, and `.env.example`) whenever possible. If reproduction requires non-default settings or a custom network topology, state those prerequisites clearly.

## Security Model and Deployment Assumptions

Reports are evaluated against OpenMAIC's documented trust boundaries:

- **Shared access code (`ACCESS_CODE`)**: `ACCESS_CODE` is a shared site password rather than per-user authentication. Everyone holding the code shares access, and guessing resistance depends on choosing a high-entropy value. When `ACCESS_CODE` is unset (the default in `.env.example`), the request gate (`runtime/server/gate.ts`) allows requests through without an additional authentication gate. Outbound URL validation remains enforced regardless of whether `ACCESS_CODE` is set (see [GHSA-9m7h-vh2h-rc3w](https://github.com/THU-MAIC/OpenMAIC/security/advisories/GHSA-9m7h-vh2h-rc3w)).
- **Render service isolation**: The render service executes untrusted HTML inside headless Chromium and relies on its default container isolation—egress lockdown (`RENDER_EGRESS_LOCKDOWN=true`, requiring `CAP_NET_ADMIN`) and an internal Docker network (`internal: true`). Disabling egress lockdown or placing the render service on a routable network is an operator opt-in; see [`render-service/README.md`](render-service/README.md).
- **Proxy headers (`TRUST_PROXY_HEADERS`)**: Forwarding headers (`X-Forwarded-For`, `X-Real-IP`) are trusted only when `TRUST_PROXY_HEADERS=true`. Enable this setting only behind a trusted reverse proxy that strips and overwrites client-supplied forwarding headers.
- **Persistence owner identity**: Every `/api/persistence` request (documents, runtime sessions, and assets) is scoped to the owner resolved by `lib/server/identity/`. By default, this falls back to a 30-day unsigned `anonymous_id` cookie, which separates browser sessions without authenticating users. Course document reads and reads of media referenced by a live course use capability-by-ID access; accordingly, slide HTML is sanitized to the renderer's allowed formatting subset on write and read. Multi-user deployments should register account-backed auth methods (such as signed JWT verification against an identity provider) and consider setting `anonymousFallback: false`. Auth methods must return `invalid` when a supplied credential fails verification so core rejects the request instead of falling through. Because sibling subdomains under the same registrable domain can set cookies, host OpenMAIC on its own registrable domain.
- **Sandbox admission**: When `sandbox` is enabled in `openmaic.yml`, any admitted owner—including anonymous or shared-team owners—may launch sandboxes within `maxActivePerOwner` and `maxActive`. Public anonymous deployments should combine `ACCESS_CODE` or custom auth with strict sandbox caps, lifetimes, and provider budgets. Launching sandboxes within configured caps is expected behavior; accessing another owner's sandboxes, files, previews, or checkpoints is a vulnerability.
- **Operator configuration vs. end-user input**: Server-side endpoints configured by the operator via environment variables (such as `OLLAMA_BASE_URL` or `RENDER_SERVICE_URL`) are trusted operator configuration and bypass the outbound URL guard. URLs provided by end users at request time are untrusted and must pass the outbound URL guard.

## Triage and Severity Assessment

- Maintainers reproduce confirmed reports, identify affected code paths, and score severity with **CVSS v4.0** based on the default repository deployment (`Dockerfile`, `docker-compose.yml`, and `.env.example`). Deployment-specific amplifiers are noted in the advisory narrative rather than inflated in the base vector.
- Reporters who disagree with a proposed severity score should raise their concerns in the advisory thread before publication; maintainers resolve active metric discussions before publishing.
- Features explicitly documented as unsafe for public deployments (such as `ALLOW_LOCAL_NETWORKS=true`), or issues requiring a violation of the [Security Model and Deployment Assumptions](#security-model-and-deployment-assumptions), are evaluated against their documentation: behavior matching documented opt-in trade-offs is treated as a hardening request rather than a vulnerability.

## Coordinated Disclosure

Once a fix is prepared and released, maintainers publish a GitHub Security Advisory describing the vulnerability, affected versions, and remediation, crediting the reporter unless anonymity is requested.

- Maintainers request CVE identifiers directly through GitHub at publication time so the CVE record stays synchronized with the advisory. Please avoid requesting a duplicate CVE through another CNA; if one already exists, share it in the advisory thread so we can link it.
- Advisories, release notes, and CVE records are published together after the patched release ships.
- Collaborators should discuss any post-publication edits to advisory severity or description in the thread before applying changes so published records remain consistent.
