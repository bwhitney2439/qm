# Handover: deploy QM to a work Azure subscription

Give this file to Claude Code at work. It is the brief for building QM in a new,
self-contained Azure environment, with the private network and egress proxy on, and
Claude on Microsoft Foundry as the model.

## Context

- The code is the `azure-spike` branch of a QM source fork. It adds an `azure` agent
  computer backend (ACA Sandboxes), Bicep templates and a one-command deploy script.
- The whole stack ran on a personal Azure trial on 6–7 December 2026: Entra sign-in,
  agent turns, file upload, private network and egress proxy. Results and every fix:
  `docs/azure.md` ("Full rollout test", "Private network test", "Egress proxy test").
- Read first: `docs/azure.md` (design, deploy steps, test results), `docs/azure-security.md`
  (architecture, security findings), `docs/azure-sandbox.md` (the backend),
  `docs/azure-devops-workflow.md` (the planned Slack → Azure DevOps workflow),
  `docs/SPEC.md` and `CLAUDE.md` (project rules).
- For a company fork, the repository guide recommends a private standalone repository
  (not a GitHub fork). Keep company names and details out of any public repository.

## Rules for this work

- Ask the person before any action that creates Azure resources or costs money, and
  before deleting anything.
- Never handle secrets yourself. `deploy.sh` asks for the model key in the terminal; the
  person types it. Interactive commands (`az login`, `deploy.sh`) run in a real terminal.
- Commit only on the person's request, with no AI attribution lines (`CLAUDE.md`).

## Before deploying: check these

| Check                                                       | How                                                                                                                                                                                          |
| ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A subscription (or at least a resource group) only for QM   | Ask the cloud team. A dedicated subscription keeps quotas, cost and access separate                                                                                                          |
| Container Apps environments: at least 2 in the region       | `az rest --method get --url "https://management.azure.com/subscriptions/<id>/providers/Microsoft.App/locations/<region>/usages?api-version=2024-03-01"`; `ManagedEnvironmentCount` limit ≥ 2 |
| ACA Sandboxes available in the region, `SandboxCores` quota | Same usages call. The trial had 10 cores: 10 running computers of 2 GiB (1 core each)                                                                                                        |
| Claude on Foundry                                           | Needs pay-as-you-go or an enterprise agreement, East US 2 or Sweden Central. Deploy a Claude model; name the deployment after the model                                                      |
| Region                                                      | Foundry Claude regions differ from where QM can run. QM may run in one region and call Foundry in another                                                                                    |
| Permissions for the person running `deploy.sh`              | Owner (or Contributor + User Access Administrator) on the subscription or resource group; rights to create an Entra app registration and enterprise app assignments                          |
| VNet range                                                  | The template uses `10.40.0.0/16`. Fine while the VNet is not peered to company networks; change `addressSpace` in `deploy/azure/network.bicep` if it will be                                 |
| Tools                                                       | `az` (logged in to the work tenant with `az login --tenant <domain>`), Docker with `buildx`, `git`, `python3`, `openssl`                                                                     |

## Deploy

```bash
RG=<resource group> LOCATION=<region> ORG_ID=<short name> \
  APP_NAME="QM" ADMIN_EMAIL=<first admin's work email> \
  MODEL_BASE_URL=https://<foundry resource>.services.ai.azure.com/anthropic \
  FOUNDRY_ACCOUNT_ID=<Foundry resource ID, for a private endpoint> \
  deploy/azure/deploy.sh 2>&1 | tee deploy.log
```

`PRIVATE_NETWORK` and `EGRESS_PROXY` default to on. When it asks for the model API key,
paste the Foundry key. Then assign the pilot users to the Entra enterprise app ("Users and
groups"). Full step list: `docs/azure.md` → "Deploy: steps".

## Verify (the same checks as the trial)

1. `/healthz` returns 200; an assigned user can sign in; an unassigned user is blocked.
2. The `ADMIN_EMAIL` user sees the Admin entry in the menu.
3. Ask the agent to run `cat /etc/os-release` and write a file; it works.
4. Upload a file and ask the agent what is in it.
5. Ask the agent to run these and show raw output. Expect 200, 403, 403, 403, blocked,
   and a git hash:

   ```
   curl -sS -m 20 -o /dev/null -w "%{http_code}\n" https://example.com
   curl -sS -m 20 -o /dev/null -w "%{http_code}\n" https://<postgres host>:5432
   curl -sS -m 20 -o /dev/null -w "%{http_code}\n" https://<key vault>.vault.azure.net/healthstatus
   curl -sS -m 20 -o /dev/null -w "%{http_code}\n" http://169.254.169.254/metadata/instance
   curl -sS -m 20 --noproxy '*' -o /dev/null -w "%{http_code}\n" https://example.com
   git ls-remote https://github.com/octocat/Hello-World.git | head -1
   ```

6. Check that model calls reach Foundry (Foundry metrics show requests).

## Not done yet: work items for this deployment

1. **Foundry with QM, live.** Untested. The switch is `MODEL_BASE_URL`; QM sends
   `x-api-key`. Check model names match deployment names, and that traffic uses the
   private endpoint (`FOUNDRY_ACCOUNT_ID`).
2. **Internal environment layout, live.** The trial could only test the proxy in the public
   environment. The template puts it in a second, internal environment with a private DNS
   zone. Run verify step 5 to prove it.
3. **Security list.** Work through "Do before real users" in `docs/azure-security.md`
   (session TTL, s3proxy digest, egress database role, Key Vault purge protection, …).
4. **Slack.** The template has no Slack settings yet. Add `SLACK_BOT_TOKEN`,
   `SLACK_APP_TOKEN` (Socket Mode, outbound only) or `SLACK_SIGNING_SECRET` as Key Vault
   secrets and core env in `deploy/azure/main.bicep`, like the other secrets. See
   `src/slack/README.md`.
5. **Azure DevOps workflow.** Skills and an org PAT; see `docs/azure-devops-workflow.md`.
   Allow `dev.azure.com` in the egress policy.
6. **OpenAI on Azure (optional).** QM supports `MODEL_PROVIDER=openai` with
   `OPENAI_API_KEY` and `OPENAI_BASE_URL`; the template and script only wire the Anthropic
   path today.
7. **Operations.** One core replica, 7-day Postgres backups, no HA. Decide what the pilot
   needs.

## Known Azure behaviours (learned the hard way)

- `Microsoft.App/sandboxGroups` needs `properties: {}`; its VNet connection needs `location`.
- Container Apps HTTPS ingress can't carry a forward proxy (`CONNECT` gets 404); the
  proxy uses TCP ingress.
- ACA Sandboxes egress passes only web traffic to allowed hosts; QM adds a TCP rule for
  the proxy's IP and port to each computer. Computers made before a policy change keep
  their old policy until rebuilt.
- Entra sends no `email_verified`; QM trusts `xms_edov` when the emails match. The
  optional ID-token claims `email` and `xms_edov` must be on the app (`deploy.sh` does it).
- Guest accounts without a `mail` attribute are refused ("no email").
- ACR Tasks can be blocked by policy; images are built locally with `docker buildx`.
- The AWS SDK inside QM needs `AWS_REGION` even for s3proxy, and path-style S3 URLs.
