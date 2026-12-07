# QM on Microsoft Azure (design spike)

Status: the whole stack ran on a live Azure subscription on 6 December 2026, with agent
computers on ACA Sandboxes (see "Full rollout test"). Facts about Azure are from
Microsoft Learn as of December 2026; items marked **check** still need a test.

## Summary

| Piece              | Azure service                                             | Code change                    | Effort    |
| ------------------ | --------------------------------------------------------- | ------------------------------ | --------- |
| Core               | Azure Container Apps (ACA), one app, two ports            | None                           | 1–2 days  |
| Database           | Azure Database for PostgreSQL Flexible Server + pgvector  | None (check one REVOKE)        | 0.5 day   |
| Object storage     | Blob Storage behind an S3 shim (s3proxy on ACA)           | None                           | 1 day     |
| Secrets            | Key Vault, referenced by ACA through a managed identity   | None                           | 0.5 day   |
| Sign-in            | Entra ID through the existing generic OIDC settings       | Small (done): trust `xms_edov` | 0.5 day   |
| Agent computers    | `azure` backend on ACA Sandboxes (see `azure-sandbox.md`) | New backend (done, ~800 lines) | 2–3 weeks |
| Published web apps | Off (as today); later an ACA deploy provider              | New provider                   | 1–2 weeks |

Recommended first slice: core, Postgres, Blob and Key Vault on Azure, with sign-in by
Entra ID, and agent computers still on Sprites (or E2B). This needs no QM code change.
[`deploy/azure/main.bicep`](../deploy/azure/main.bicep) describes it.

## How QM plugs into a platform

QM has four seams. Each Azure piece goes into one of them.

1. **Deploy target**: where core runs. The `qm` CLI has targets in `cli/src/backends/`
   (`docker`, `fly`, `aws`, `render`). A target builds the core image, stores secrets,
   and sets core's environment. Core itself only needs a container, Postgres and its
   environment variables, so a new platform can start with a template and no CLI target.
2. **Sandbox backend** ("agent computer"): `Sandbox` in `src/sandbox/sandbox.ts`,
   built in `src/wiring.ts`, chosen per computer by `src/sandbox/sandbox-routing.ts`,
   named by `SandboxBackendName`. Most backends reuse `createExecSandboxBase`
   (`src/sandbox/exec-sandbox-base.ts`). A backend then gives only: run a script,
   read and write a file, make sure the machine exists, and delete it.
3. **Deploy provider** (published web apps): `src/deploy/*-deploy-provider.ts`, chosen by
   `DEPLOY_PROVIDER` in `src/deploy/deploy-settings.ts`.
4. **Object storage**: the AWS S3 SDK, used when `SNAPSHOT_STORE=s3` and
   `TRANSFER_STORE=s3`. `AWS_ENDPOINT_URL_S3` points it at any S3-compatible store.

## Core on Azure Container Apps

- One container app runs the existing core image (`deploy/core/Dockerfile`).
- Ingress goes to `PUBLIC_PORT=8000` (front door: sign-in and web UI). The API stays on
  `PORT=8080`, used by the health probe only. ACA supports WebSockets and HTTP/2.
- `minReplicas: 1` keeps it always on. Start with one replica, the same as the Fly
  template. Core supports more than one instance, so the pilot can raise this later.
- `/data` is an `EmptyDir`. With S3 storage on, nothing durable lives there.
- ACA cannot run a Docker daemon (no privileged containers). This blocks only
  `SANDBOX_BACKEND=local` and `DEPLOY_PROVIDER=docker`, which a pilot does not need.
- Slack Socket Mode is an outbound connection, so it works unchanged.
- App Service for Containers would also work. ACA is better here: it has the same
  scale model, managed identity and Key Vault references, and it is also the home of
  ACA Sandboxes for the later agent-computer step.

## Postgres: Flexible Server

- Use PostgreSQL 17 or 18. Both are supported on Flexible Server.
- Allow the three extensions QM uses: `vector` (pgvector 0.8.x), `pg_trgm` and
  `btree_gin`. Set the server parameter `azure.extensions` to `VECTOR,PG_TRGM,BTREE_GIN`.
  The Bicep template does this.
- There is no true superuser. The admin login is in `azure_pg_admin`.
- **Risk, check:** on Fly Managed Postgres, QM's schema fails on
  `REVOKE ALL ON FUNCTION … FROM PUBLIC` (an open upstream issue). On Azure, the admin
  owns these functions, and Postgres lets an owner revoke on its own functions, so it
  should pass. Microsoft's docs do not say so directly. Test it first: boot core once
  against an empty Flexible Server database.
- Burstable `B2s` is enough for a pilot. Use private networking (VNet) for anything
  beyond a pilot; the template uses "allow Azure services" to stay small.

## Object storage: Blob Storage

Blob Storage has no S3 API. QM talks only S3. Two options:

| Option                                      | Work                                                                                                                                                                                             | Notes                                                                                                                                                              |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **S3 shim** (s3proxy, `azureblob` provider) | None in QM                                                                                                                                                                                       | One more small container app. Recommended for the pilot.                                                                                                           |
| Native Blob adapter in QM                   | 6 files use `@aws-sdk/client-s3`: `src/persistence/s3.ts`, `blob-transfer.ts`, `src/files/durable-byte-store.ts`, `direct-file-upload.ts`, `src/sandbox/home-snapshot.ts`, `src/web/releases.ts` | About 1–2 weeks with tests. Presigned uploads become SAS URLs. Adds a second storage path, which the spec's "duplication" and "config-matrix" lenses warn against. |

The shim must be **public**, not a sidecar on localhost. Core gives the browser
presigned S3 URLs for direct file upload (`src/files/direct-file-upload.ts`), so the
browser must reach the shim. The template gives s3proxy its own HTTPS ingress and CORS
for the QM origin only.

**Check:** s3proxy with presigned multipart upload (`UploadPart`) and `aws-v4`
signatures. If it fails, set no `S3_BUCKET` for direct uploads and keep only server-side
storage on the shim, or build the native adapter.

## Secrets: Key Vault

- Put every core secret in Key Vault. The template lists the names (`coreSecretNames`).
- One user-assigned managed identity has the role "Key Vault Secrets User". ACA reads
  each secret by reference. An unversioned reference refreshes within 30 minutes and
  restarts the revision.
- Generate the QM signing secrets the same way `qm secrets` does (32+ random bytes).

## Sign-in: Entra ID

QM's front door takes any OIDC provider through `OIDC_*` variables
(`plugins/portal/src/index.ts`). No code is needed for Entra ID:

| Variable                 | Value                                                                 |
| ------------------------ | --------------------------------------------------------------------- |
| `OIDC_ISSUER`            | `https://login.microsoftonline.com/<tenant-id>/v2.0`                  |
| `OIDC_AUTH_ENDPOINT`     | `https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/authorize` |
| `OIDC_TOKEN_ENDPOINT`    | `https://login.microsoftonline.com/<tenant-id>/oauth2/v2.0/token`     |
| `OIDC_USERINFO_ENDPOINT` | `https://graph.microsoft.com/oidc/userinfo`                           |
| `OIDC_JWKS_URI`          | `https://login.microsoftonline.com/<tenant-id>/discovery/v2.0/keys`   |
| `OIDC_SCOPES`            | `openid profile email`                                                |
| `OIDC_PRINCIPAL_CLAIM`   | `sub`                                                                 |

Register a single-tenant app in Entra ID with redirect URI
`<PUBLIC_WEB_URL>/auth/callback`. Turn on "Assignment required" on its enterprise app,
then assign the pilot users or a group. That is the access list.

**Gap:** with `OIDC_PRINCIPAL_CLAIM=email`, QM requires `email_verified: true` from
userinfo (`resolvePrincipal` in `plugins/portal/src/oidc.ts`). Entra ID does not send
`email_verified`. So use `sub`, and leave `OIDC_ALLOWED_EMAIL_DOMAIN` and
`OIDC_ALLOWED_EMAILS` unset (they need `email`). Email-keyed sign-in needs a small
change: accept Entra's `xms_edov` (email domain owner verified) optional claim as
verification. About a day with tests. **Check:** that Slack identity linking works when
web principals are `sub` values.

## Agent computers

Today the user's setup uses Sprites: a persistent Linux VM per scope with a durable disk,
checkpoints, and an exec API. The best Azure match is the one closest to that.

| Option                                       | Isolation         | Persistent disk               | Exec API                                                                | Pause/resume                           | Fit with QM                                                                                                                                                    |
| -------------------------------------------- | ----------------- | ----------------------------- | ----------------------------------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ACA Sandboxes**                            | microVM           | Yes (data disk, Blob volumes) | Yes, plus file ops                                                      | Yes, memory and disk snapshots         | **Closest to Sprites.** New `azure` backend on `createExecSandboxBase`.                                                                                        |
| ACA dynamic sessions (custom container)      | Hyper-V           | No                            | No: you ship your own HTTP server                                       | No (idle cooldown, 5–60 min)           | Like E2B without snapshots. Needs an in-container exec agent and home snapshot to Blob on every teardown. Microsoft now points new work to ACA Sandboxes.      |
| ACI (confidential or standard) + Azure Files | Hyper-V / SEV-SNP | Yes (Azure Files, root only)  | No usable one: `az container exec` is interactive, one process, no args | Stop/start loses the container's state | Needs an in-container exec agent. Slow cold start. Poor fit.                                                                                                   |
| ACI serverless sandboxes (preview)           | Hyper-V microVM   | Snapshots                     | **check**                                                               | Snapshots                              | Promising, but preview. Watch it.                                                                                                                              |
| AKS + Kata (`kata-vm-isolation`)             | VM per pod        | Yes (PVC)                     | Kubernetes exec                                                         | No (pod restart)                       | Works, close to the `porter` backend. Most operations work: a cluster, Azure Linux node pools, nested-virt VM sizes. Use only if the company already runs AKS. |

The full design is in [`azure-sandbox.md`](./azure-sandbox.md).

**Recommendation: ACA Sandboxes.** Microsoft announced it as generally available in
September 2026; some Learn pages still say preview, so **check** the status and region.

Code an `azure` backend needs (same shape as `e2b-sandbox.ts` or `modal-sandbox.ts`):

1. `src/sandbox/azure-client.ts`: a thin wrapper over the ACA Sandboxes SDK or REST API:
   create, get, exec, read and write file, suspend, resume, delete. Auth by the core
   managed identity (role "Container Apps SandboxGroup Data Owner").
2. `src/sandbox/azure-sandbox.ts`: a `Sandbox` built on `createExecSandboxBase`, with
   `writablePersistence: "resident_disk"`, `parksOnTeardown: true` (suspend), and
   `egressEnforcement: "domain"` if the sandbox egress policy can carry QM's egress proxy.
3. Add `"azure"` to `SandboxBackendName`, its settings to `src/sandbox/sandbox-settings.ts`
   and `src/config.ts`, its build in `src/wiring.ts`, its secrets to `cli/src/secrets.ts`,
   and decide if it keeps tenants apart (`TENANT_SEPARATED` in `sandbox-routing.ts`).
4. An image: reuse the shared agent image (`deploy/e2b/e2b.Dockerfile` is the nearest
   model) so the agent gets the same machine as on other providers ("provider drift").
5. Tests on a fake client, like `test/e2b-sandbox.test.ts`, plus one live smoke script
   like `scripts/aws-sandbox-smoke.ts`.

Effort: about 2–3 weeks for one engineer, including the image and a live smoke test.

## Published web apps

Off on the current personal deployment, and not needed for a pilot. Later, an
`azure` deploy provider can run each app as its own Container App (closest models:
`render-deploy-provider.ts` or `aws-deploy-provider.ts`, which uses App Runner). About
1–2 weeks.

## Model access

Background jobs need a model API key, not a personal Claude subscription. For a work
pilot, check whether the company wants Claude through its Azure agreement (Microsoft
Foundry) and whether QM's model gateway (`docs/model-gateway.md`) can point at it. This
is a procurement question more than a code question.

Claude on Foundry speaks the Anthropic Messages API at
`https://<resource>.services.ai.azure.com/anthropic`, with the key in `x-api-key`. QM
already reads `ANTHROPIC_BASE_URL`, so the template's `modelBaseUrl` parameter is the
whole switch: set it, and put the Foundry key in the `anthropic-api-key` secret. Leave it
empty for Anthropic's own API. Limits to check on the work subscription:

- Foundry's Claude models need a pay-as-you-go or enterprise agreement. Free trial and
  credit subscriptions can't deploy them, and Marketplace billing does not use credits.
- Regions: East US 2 and Sweden Central only (preview).
- The `model` field is the deployment name. Name each deployment after its model.
- Pass `foundryAccountId` (the Foundry resource ID) to reach it through a private
  endpoint. The docs don't say Claude traffic uses it; test that.

No API Management gateway for the pilot. Its Anthropic support needs the v2 tiers, and
Foundry already gives keys, quotas and logs.

## Private network

`privateNetwork=true` (the default) puts every part except sign-in and file transfer
on one VNet (`10.40.0.0/16`):

| Subnet      | Size | Holds                                                                     |
| ----------- | ---- | ------------------------------------------------------------------------- |
| `apps`      | /23  | Environment for core and s3proxy. Public ingress, workload profiles       |
| `internal`  | /23  | Internal-only environment for the egress proxy                            |
| `sandboxes` | /23  | The sandbox group's VNet connection. Agent computers join it              |
| `endpoints` | /24  | Private endpoints: Key Vault, Blob, ACR, Postgres, and Foundry when given |

- **Stays public:** core (behind Entra sign-in) and s3proxy (behind S3 signatures). The
  browser must reach both: core for the UI, s3proxy for presigned uploads.
- **Goes private:** Postgres, Blob and the registry turn public access off, or allow only
  `deployerIp`. Key Vault denies all but `deployerIp` and trusted Azure services, so the
  deploy machine can still write secrets and push images.
- **ACR Premium.** Private endpoints need it (about $50 a month, against $5 for Basic).
- **DNS.** Private DNS zones for each endpoint, linked to the VNet. The internal
  environment gets a wildcard zone pointing at its static IP.
- **Agent computers.** `AZURE_SANDBOX_VNET_CONNECTION` names the group's VNet connection
  (`private`). QM sends it on every create. A computer can't move networks later, so
  computers made before the switch stay off the VNet.
- **Egress proxy.** Pass `egressProxyImage` (`deploy/egress-proxy/Dockerfile`, built for
  `linux/amd64`). It runs in the internal environment with TCP ingress on 48080, and core
  gets `EGRESS_PROXY_URL=http://qm-egress.<internal domain>:48080`. QM then creates
  computers that may reach only that host. The proxy writes audit rows straight to
  Postgres. It has its own identity, which can read only `database-url` and
  `capability-secret`. `database-url` is still the admin login; a narrower database role
  for audit rows is a follow-up.

Proven on 7 December 2026 (see "Private network test" and "Egress proxy test"): egress
rules apply to VNet traffic, disk image import from the locked registry, Key Vault secrets
through the private endpoint, and the egress proxy end to end. Notes:

1. **Raw TCP rule.** The sandbox's own egress layer passes only web traffic (80/443) to an
   allowed host. QM now also adds a TCP rule for the proxy's IP and port to each
   computer, so a CONNECT on 48080 reaches the proxy. The proxy token crosses the VNet in
   clear text; TLS to the real destination stays end to end.
2. **Container Apps HTTPS ingress can't carry a forward proxy.** It answers `CONNECT`
   and absolute-form requests with 404. The proxy needs TCP ingress.
3. **Private addresses.** The proxy denies private addresses under the default `auto`
   security posture (`denyPrivateNetworks`). The `strict` posture turns that off and
   relies on per-call approval instead. Keep `auto`, or agents can reach the private
   endpoints (Postgres, Key Vault) through the proxy.
4. The proxy can't add its iptables metadata firewall: Container Apps gives no
   `NET_ADMIN`. Its Envoy rules and policy still deny metadata addresses (tested).

Cost on top of the public layout: about $50 a month for ACR Premium and $7 a month per
private endpoint (4 or 5). The environments add no fixed fee on the Consumption profile.

## Risks

1. **Postgres REVOKE** (see above). Low risk, one test.
2. **s3proxy and presigned multipart uploads.** Medium risk, one test. The fallback is a
   native Blob adapter.
3. **Entra `email_verified`.** Known. Use `sub`, or a small code change.
4. **ACA Sandboxes maturity** (GA status, quotas, regions, cost). Medium risk. Keep
   Sprites/E2B until a smoke test passes.
5. **Data leaving Azure.** With Sprites or E2B, agent computers and their files run
   outside Azure. A company security review may reject that for real data. Agree on
   pilot data rules before the pilot, or move agent computers to Azure first.
6. **Fork upkeep.** The pilot runs a source fork. Keep changes small and in new files,
   and merge upstream often (`update-qm`). The repository guide suggests a private
   standalone repository for an organization's fork.

## Deploy: steps

`deploy/azure/deploy.sh` does the whole deploy. Sign in with `az login` first, and run it
in a real terminal: it may ask for the model API key.

```bash
RG=qm-pilot LOCATION=uksouth ORG_ID=qm-pilot deploy/azure/deploy.sh
```

Optional settings: `PREFIX` (default `qm`), `PRIVATE_NETWORK` (default `true`),
`EGRESS_PROXY` (default: same as `PRIVATE_NETWORK`; it needs a second Container Apps
environment, and trial subscriptions allow one per region),
`MODEL_BASE_URL` and `FOUNDRY_ACCOUNT_ID` for Claude on Foundry, `ADMIN_EMAIL` (the first
org admin; sign in with this account to reach the admin console), `ALLOWED_EMAIL_DOMAIN`
(default: the tenant's default domain), `APP_NAME`, and `ANTHROPIC_API_KEY` to skip the
prompt. `SLACK=true` connects a Slack app in Socket Mode; the script asks for its bot and app
tokens. `AZURE_DEVOPS_ORG=<org>` adds a shared `azure-devops` broker credential for
`dev.azure.com/<org>`; the script asks for a personal access token (Work Items and Code,
read and write). Agents never see either. It is safe to run again; it keeps existing secrets and the Postgres password.

What it does:

1. Registers the resource providers and creates the resource group.
2. Creates or updates the Entra ID app: single tenant, optional ID-token claims `email`
   and `xms_edov`, "assignment required" on, and assigns you.
3. Pass 1 of `main.bicep` with `deployApps=false`: network, Postgres, Key Vault, Blob,
   registry, sandbox group. Both apps read Key Vault secrets when they start, so they
   wait for pass 2. Sets the app's redirect URI to `<coreUrl>/auth/callback`.
4. Writes the secrets to Key Vault. It makes random ones and reuses ones already there.
5. Builds `qm-core`, `qm-agent` and, with the private network, `qm-egress` for
   `linux/amd64` with `docker buildx`, and pushes them. ACR Tasks are not used, because
   some subscriptions block them.
6. Imports the agent image into the sandbox group with auto-delete off (it is on, 30
   days, by default) and waits for it to be ready.
7. Pass 2 with `deployApps=true`, then waits for `/healthz`.

Then sign in, and run one command on the agent computer. Assign other people to the
Entra app (Enterprise applications → Users and groups) before they can sign in.

## Full rollout test (6 December 2026)

Run on a personal Free Trial subscription in UK South, with the template above, the
`azure` sandbox backend, our own agent image, and an Anthropic API key. Cost: a few
dollars. **Result: it works.** A user signed in with Entra ID, an agent turn ran a command
on an ACA Sandboxes computer made from our image, QM snapshotted and stopped it after the
turn, and the next turn woke it with the file kept.

Found and fixed during the run:

| Problem                                                                                         | Fix                                                                          |
| ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Production QM refuses to start without an email allow-list, and Entra sends no `email_verified` | QM trusts Entra's `xms_edov` claim for the email in the same signed ID token |
| A custom disk image is referenced by its `id`, not its name                                     | `AZURE_SANDBOX_IMAGE` takes the disk image id                                |
| ARM pre-check refuses a sandbox group with no `properties` block                                | `properties: {}`, in a module so the identity exists first                   |
| Home snapshot stores ignored `AWS_ENDPOINT_URL_S3` path style, so TLS failed through s3proxy    | All six stores use the shared, configured S3 client (every provider)         |
| The S3 SDK needs `AWS_REGION` even with a custom endpoint                                       | Set in the template                                                          |
| Postgres refused two configuration writes at once                                               | The template orders them                                                     |
| Wrong AcrPull role id                                                                           | Fixed in the template                                                        |

What a work subscription may differ on:

- Free Trial blocks ACR Tasks (`az acr build`), so the images were built locally.
- Resource providers must be registered, which may need an admin.
- Azure Policy may forbid public endpoints (Postgres, s3proxy, core) or require private
  networking. This test used public endpoints.
- The app registration may need admin consent, and "Assignment required" should be on.
- `OIDC_ALLOWED_EMAIL_DOMAIN` must be a domain the tenant has verified, or `xms_edov` is false.

Sign-in, tested like production (Entra "Assignment required" on, QM allowed domain set):

| Account                                      | Result                                           |
| -------------------------------------------- | ------------------------------------------------ |
| Directory member, assigned to the app        | Signed in                                        |
| Directory member, not assigned               | Entra refused it before QM (`AADSTS50105`)       |
| Personal Microsoft account (guest), assigned | QM refused it: Entra sent no email for the guest |

On the free Entra plan only users can be assigned to an app; assigning a group needs
Entra ID P1. QM's refusal page says "This is usually temporary", which misleads a person
who is not allowed in.

Still open:

- An imported disk image auto-deletes after 30 days by default. `deploy.sh` now turns that off.
- Fixed since: the deep-idle sweep now deletes computers left by failed first starts.
- No egress proxy in this run: sandboxes ran with open egress. See Private network.
- s3proxy does not support bucket lifecycle rules; QM falls back to its sweep.
- The Postgres `REVOKE` risk did not show: migrations ran.

## Private network test (7 December 2026)

One run of `deploy.sh` with `PRIVATE_NETWORK=true` and `EGRESS_PROXY=false` into a new
resource group in UK South. The trial subscription allows one Container Apps environment
per region, so the egress proxy (a second environment) was left out.

| Check                                               | Result                                                                                                         |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Both Bicep passes, private endpoints and DNS        | Passed                                                                                                         |
| Key Vault and registry writes from `deployerIp`     | Passed                                                                                                         |
| Agent image import from the locked registry         | Passed, ready at once; auto-delete off                                                                         |
| Container Apps reads Key Vault through the endpoint | Passed (apps started)                                                                                          |
| Core reaches Postgres and Blob privately            | Passed (migrations, web UI upload)                                                                             |
| Computer joins the VNet                             | Passed: Postgres and Key Vault names resolve to `10.40.6.x`                                                    |
| Egress rules apply to VNet traffic                  | Passed: deny-default computer got refused/403 for Postgres, Key Vault and Google; 200 for the one allowed host |
| Entra sign-in (assigned test user)                  | Passed                                                                                                         |
| Agent turn runs a command on the computer           | Passed                                                                                                         |
| File upload through s3proxy, agent reads the file   | Passed                                                                                                         |

Fixes found: the sandbox group's VNet connection needs a `location`. `deploy.sh` got the
`EGRESS_PROXY` switch for subscriptions with one environment per region.

On the work subscription, check the Container Apps environment quota (`Microsoft.App`
usages, `ManagedEnvironmentCount`) before deploying with the egress proxy.

## Egress proxy test (7 December 2026)

Same template, with the proxy placed in the one environment the trial allows: TCP ingress
on 48080, public, token-checked. Test-only: the template puts it in an internal
environment. The agent ran six checks through QM:

| Check                                    | Result                         |
| ---------------------------------------- | ------------------------------ |
| Public HTTPS through the proxy           | 200                            |
| `git ls-remote` on GitHub through it     | Worked                         |
| Private Postgres name through the proxy  | 403 from the proxy             |
| Private Key Vault name through the proxy | 403 from the proxy             |
| Metadata address `169.254.169.254`       | 403                            |
| Direct, skipping the proxy               | Timed out (Azure egress layer) |
| Request with no token, from outside      | 407 from the proxy             |

The first run failed: every connection to port 48080 was refused. The fix is the raw TCP
rule in each computer's egress policy (note 1 under "Private network"). Computers made
before the fix keep their old policy until they are deleted and rebuilt from a snapshot.

Also in this run: `PUBLIC_API_URL` set (agent computers can call core), `ADMIN_EMAIL` gave
the test user the admin console.
