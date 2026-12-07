# QM on Azure: architecture and security

For a security review before QM runs on a company Azure subscription. It describes the
layout that `deploy/azure/deploy.sh` builds with the private network and egress proxy on.
Facts are from the code on the `azure-spike` branch and from live tests on 6–7 December
2026 (`docs/azure.md`). Items marked **(inferred)** are reasoning, not read or tested.

## 1. What QM is

QM is a team AI agent. People talk to it in Slack or a web app. It remembers context per
person and per channel, runs scheduled and background work, and does real work (code,
files, commands) on its own Linux computer. One QM deployment serves one organization.
The project's own `SECURITY.md` says it is not a hardened public or multi-tenant service.
Treat it as an internal tool for one company.

## 2. The parts

```
 People (browser, Slack)
        │ HTTPS
        ▼
 ┌──────────── Azure Container Apps environment (VNet "apps" subnet) ────────────┐
 │  qm-core  (public HTTPS, Entra sign-in)                                       │
 │    portal: sign-in, session cookie, reverse proxy to the API                  │
 │    API, turn workers, orchestrator, agent harness, cron, Slack, sweepers      │
 │  qm-s3    (public HTTPS, S3 signatures) – S3 API in front of Blob Storage      │
 └───────────────────────────────────────────────────────────────────────────────┘
        │ private endpoints (VNet "endpoints" subnet)
        ├── Postgres Flexible Server   (all durable state)
        ├── Key Vault                  (deployment secrets)
        ├── Blob Storage               (files, home snapshots, web UI bundle)
        └── Container Registry Premium (images)
        │
        │ HTTPS + Entra token (data plane)            ┌── Model: Anthropic API, or
        ▼                                             │   Claude on Microsoft Foundry
 ACA Sandboxes group ── agent computers (microVMs, VNet "sandboxes" subnet)
        │ every outbound request
        ▼
 qm-egress (internal environment, VNet "internal" subnet, TCP 48080)
        │ allowed destinations only
        ▼
 Internet
```

| Part               | What it is                                                                                                                                                                                                                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `qm-core`          | One Node.js container (2 vCPU, 4 GiB, one replica). Holds the API, the web portal, the agent loop, schedules and ~30 background sweepers. The agent loop ("Pi") runs **here**, not on the agent computer: core calls the model and runs each tool call. |
| `qm-s3`            | s3proxy: an S3-compatible API in front of Blob Storage, because QM speaks S3. Browsers upload files straight to it with short-lived signed URLs.                                                                                                        |
| Postgres           | Conversations, memory, schedules, audit logs, encrypted credentials. Private endpoint only.                                                                                                                                                             |
| Blob Storage       | Uploaded files, home-folder snapshots of agent computers, the web UI bundle. Private endpoint only; public access off.                                                                                                                                  |
| Key Vault          | The deployment's secrets (section 5). Apps read them at start through their managed identity.                                                                                                                                                           |
| Agent computers    | ACA Sandboxes microVMs, one per scope: each person's DM, each channel, group DM, project. Ubuntu-style image with common dev tools. Commands run as root inside the VM. They join the VNet and can only reach the egress proxy.                         |
| `qm-egress`        | Envoy forward proxy plus a small policy service. Checks a signed per-turn token, applies the policy, blocks private and metadata addresses, and logs every decision.                                                                                    |
| Managed identities | `qm-core` identity: reads Key Vault secrets, pulls images, drives the sandbox group. `qm-egress` identity: reads only its two secrets and pulls images.                                                                                                 |

## 3. Main flows

**Sign-in.** OpenID Connect against your Entra tenant: authorization code with PKCE,
state and nonce. QM checks the ID token signature, issuer, audience and expiry. It uses
the email as the person's ID and only accepts it when Entra marks it verified
(`xms_edov`). Two gates decide who gets in:

1. Entra "assignment required" on the app: only users assigned to the app can sign in.
   This is the real access list. Group assignment needs Entra ID P1.
2. QM's `OIDC_ALLOWED_EMAIL_DOMAIN`: the email must be on your domain.

After sign-in QM sets a signed (not encrypted) `HttpOnly`, `Secure` session cookie. It is
stateless, so it can't be revoked on the server. It lasts 7 days by default and renews
(`PORTAL_SESSION_TTL_S`, hard maximum 30 days). Removing someone's Entra assignment
stops new sign-ins, not an existing cookie. Set a shorter TTL (for example 8 hours).

**A message.** Browser → `qm-core` portal → API (the portal adds a 60-second signed
identity header; the API trusts nothing else). The run is queued in Postgres. A worker
builds the context (instructions, recalled memory, skills), calls the model, and runs the
tool calls the model asks for. Shell commands go to the agent computer through the ACA
Sandboxes API. Output is checked for injected secret values before it goes back to the
model. Every step is written to Postgres.

**Files.** Uploads go from the browser straight to `qm-s3` with signed URLs (15 minutes per
part, checksums checked). Downloads stream through core. Agent computers save their home
folder as a tar in Blob Storage, so a computer can be rebuilt.

**Agent internet access.** Each computer gets an Azure egress policy: deny everything
except TCP to the egress proxy. Commands get `HTTPS_PROXY` with a signed token (valid up
to 48 hours, bound to the run). The proxy checks the token, resolves the destination,
refuses loopback, link-local, metadata and private addresses, pins the resolved IP, and
logs the decision in `egress_events`. Tested: public sites and git work; private Postgres,
Key Vault, metadata and direct connections are refused.

**Slack (optional, not in the template yet).** Socket Mode (outbound only) or HTTP events
verified with Slack's signing secret. Channel messages are mirrored into Postgres.

## 4. Who can see what

- **Scopes.** Each DM, channel, group DM and project has its own memory, files, schedules
  and computer. Members of a channel share that channel's computer. A person's DM is
  private to them. Crossing scopes needs an explicit, audited grant.
- **Roles.** `org_admin`, `owner`, `developer`. The first admin comes from `ADMIN_EMAIL`.
- **Admins can read everything:** transcripts, stored model requests, memory, files,
  credential metadata, mirrored Slack messages. Reads are audited but need no consent.
  Admins can also **impersonate** any user (audited, one hour). Keep the admin list short.
- **Database tenancy.** Tables carry a tenant ID with row-level security, but QM connects
  as the database owner, which bypasses it **(inferred)**. Rely on "one organization per
  deployment", not on database isolation.

## 5. Secrets and credentials

| Secret                                              | Protects                                                                                        |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `core-signing-secret`                               | Signed calls between QM's own services                                                          |
| `capability-secret`                                 | Every per-turn token, including egress tokens. Shared with the egress proxy                     |
| `portal-identity-secret`, `portal-session-secret`   | Who the person is (API header) and the session cookie                                           |
| `connector-secret-key`                              | Root key for AES-256-GCM encryption of stored credentials (connector tokens, saved keys, Slack) |
| `skill-signing-secret`, `deployment-control-secret` | Skill tamper check; deployment control routes                                                   |
| `database-url`, `postgres-admin-password`           | The Postgres admin login                                                                        |
| `oidc-client-secret`                                | Entra app secret (one year)                                                                     |
| `anthropic-api-key`                                 | The model key (Anthropic or Foundry)                                                            |
| `s3-access-key-id`, `s3-secret-access-key`          | `qm-s3` access. s3proxy itself uses the storage account key                                     |

QM refuses to start in production if a required secret is missing, short, or reused.

**On the agent computer.** The model key never goes there. The computer gets short-lived
signed tokens: the egress token and, with `PUBLIC_API_URL`, tokens to call back to core.
Org credentials (for example an Azure DevOps token) stay in core: the computer asks core's
credential broker, and core adds the secret to the request for one allowed host. The
exception: a credential set to "env" delivery, or a CLI login, sits on the computer in
plain text while in use. QM masks those values out of output sent to the model, but a
prompt-injected agent could still misuse them. Prefer broker delivery.

## 6. Data

- **Where it is.** Postgres (conversations, memory, audit, encrypted credentials) and Blob
  Storage (files, home snapshots). Both private. Azure encrypts both at rest with
  Microsoft-managed keys; no customer-managed keys are set.
- **What leaves Azure.** Prompts, conversation history, tool output, recalled memory and
  attached files go to the model provider. With the Anthropic API that is Anthropic's
  service; with Claude on Foundry it is billed and reached through your Azure. Check
  Foundry's data-processing terms for Claude with your legal team. No other third party is
  on by default: Sentry, email, push, Composio and analytics are each off until set.
- **How long.** Exact model requests: 30 days (`PI_CAPTURE_REQUESTS`). Temporary
  transfers: 6 hours. Conversations, memory, audit and files: no automatic expiry.
- **Backups.** Postgres: 7 days, no geo-redundancy, no high availability.

## 7. Audit

`audit_log` records admin reads and writes, impersonation, unlocks, credential use and
screening verdicts. `egress_events` records every outbound decision. Container logs go to
Log Analytics (30 days). Admins see all of it in the admin console.

## 8. Findings and what to do

Fixed on this branch:

- Agent computers had open internet when the proxy was off. With the proxy on, only the
  proxy is reachable (tested).
- The egress proxy shared core's identity, which can read every secret. It now has its own
  identity that reads two secrets.
- Agent computers could not reach the private endpoints except through the proxy, and the
  proxy blocks private addresses (tested).
- No first admin was set; `ADMIN_EMAIL` sets one.

Do before real users:

| #   | Item                                                                            | Why                                                                                            |
| --- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 1   | Deploy with the egress proxy on, and keep the security posture `auto`           | Without the proxy, agent computers have open internet. `strict` stops private-address blocking |
| 2   | Set `PORTAL_SESSION_TTL_S` to 8–12 hours                                        | Cookies can't be revoked; default is 7 days                                                    |
| 3   | Keep admins to 1–2 people                                                       | Admins read all content and can impersonate                                                    |
| 4   | Use Claude on Foundry, or confirm Anthropic API data terms                      | Conversation content goes to the model provider                                                |
| 5   | Pin the s3proxy image by digest, and copy it into your registry                 | It is `:latest` from Docker Hub today                                                          |
| 6   | Give the egress proxy a database role that can only insert `egress_events`      | It holds the admin `database-url` today                                                        |
| 7   | Turn on Key Vault purge protection                                              | Secrets can be purged after soft delete                                                        |
| 8   | Use broker delivery for shared credentials, not "env"                           | Env credentials sit on the agent computer in plain text                                        |
| 9   | Decide on `PI_CAPTURE_REQUESTS` (stored model requests)                         | Full prompts kept 30 days, readable by admins                                                  |
| 10  | Consider `SECURITY_SCREEN=observe`                                              | Flags risky tool calls (prompt injection) without blocking                                     |
| 11  | Postgres TLS uses `sslmode=require` (encrypts, does not verify the certificate) | Low risk inside the VNet; `verify-full` is stricter                                            |

Known limits from QM's own `SECURITY.md`: command approval rules can be bypassed; browser
actions skip approvals and the proxy; screening is heuristic; there is no org-wide kill
switch; data is kept until deleted. Azure-specific: ACA Sandboxes is in preview (preview
API, beta SDK), and the proxy token crosses the VNet unencrypted (the traffic inside it is
TLS).
