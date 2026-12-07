# QM features and an Azure DevOps workflow

This page answers two questions. What can QM do? Can it run a "grill the requirement,
then make tickets, then build it" workflow with Azure DevOps (ADO) as the tracker and git
host? Nothing in QM is ADO-specific today, so the ADO parts below are configuration plus
skills. Items marked **(untested)** are read from the code but have not run.

## What QM gives you

| Area                 | What it does                                                                                                                                                                                                                                                                                                                                  |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Slack                | DMs, and channels where an @mention starts a thread. After that, the agent follows the thread without new mentions. "Ambient" mode makes it read every message in a channel. Files work both ways. It can post to other channels (`reach`), react, edit, read threads and search (`src/slack/README.md`, `src/agent/agent-tools/surface.ts`). |
| Web UI               | The same conversations as Slack, plus files, admin, settings (`plugins/web-ui`, `plugins/portal`).                                                                                                                                                                                                                                            |
| Agent computer       | Each person, channel, group DM, project and persona gets its own durable Linux computer. The agent runs shell commands, edits code, runs tests there.                                                                                                                                                                                         |
| Channel guidance     | Standing instructions for one channel, set by talking to the agent (`guidance` tool). Org-wide policy sits above it and can't be overridden.                                                                                                                                                                                                  |
| Personas             | Named agents with their own instructions, skills, memory, schedules and computers. Pin one to a channel and every conversation there uses it. Behind the `personas` feature flag (`docs/personas.md`).                                                                                                                                        |
| Skills               | Folders with a `SKILL.md`. Built-in ones include `coding`, `github-gitlab`, `linear`, `hand-off`. Skills belong to a scope (org, team, channel, project, persona, person). Admins import skill packs from git into chosen scopes, including one channel (`docs/skill-registry.md`).                                                           |
| Memory               | A notebook per scope with recall on every turn (`docs/memory-records.md`). A channel's memory stays in that channel.                                                                                                                                                                                                                          |
| Schedules and events | Crons (calendar, or polling every 60 s or more, with an optional pre-check script). Inbound webhooks with signature checks; the `token` scheme takes a bearer header (`src/webhooks/verifiers.ts`).                                                                                                                                           |
| Multi-agent          | Subagents, durable agent pools (`docs/swarms.md`), and messages between conversations (`sessions` tool).                                                                                                                                                                                                                                      |
| Credentials          | Org credentials are used by proxy: QM adds the secret to a request for one host and allowed paths, so the agent never holds it. A git broker does clone and push with an org credential. People can also save their own tokens or CLI logins.                                                                                                 |
| Connectors           | Native OAuth for Google, Slack, Notion, Linear, Dropbox, GitHub, X, Zoom. Composio for many more (needs a Composio key). Remote MCP servers over Streamable HTTP, registered by an admin (`docs/mcp-connectors.md`).                                                                                                                          |
| Approvals and audit  | Command rules can require a person's approval before a step runs. Egress, tool calls and turns are logged.                                                                                                                                                                                                                                    |
| Published web apps   | Deploy providers for AWS, Docker, E2B, Fly, Porter, Render. Not Azure yet.                                                                                                                                                                                                                                                                    |

## The workflow, step by step

**1. Requirements channel, "grill" mode.** Works with configuration. Make a channel such
as `#requirements`, invite the product people, and either pin a "Requirements" persona or
set channel guidance:

> Grill the author one question at a time until scope, non-goals, users and acceptance
> criteria are clear. Then propose the epic → feature → story breakdown and wait for "yes".

Add a channel-scoped `grill` skill with the full question style. Turn on ambient mode so the
agent answers follow-ups without an @mention.

**2. Create the ADO work items.** Needs one new skill, an `azure-devops` skill like
`skills-seed/linear/SKILL.md`. It calls the ADO REST API: create work items with
`application/json-patch+json`, link parents (`System.LinkTypes.Hierarchy-Reverse`), and
query with WIQL. Auth: store an ADO personal access token (PAT) as an **org credential**
for host `dev.azure.com`, limited to your organization's paths. QM injects it, so the agent
never sees it. **(untested)**

**3. Build channel.** Works with configuration. A second channel, such as `#build`, with a
"Builder" persona or guidance: "When asked to build ADO #N, read the item and its
children, implement, run the tests, open a PR." Hand-off between channels is the ticket
itself: the builder re-reads the work items by ID. The requirements agent can also post
"Stories 123–130 created" into `#build`. Another bot can trigger builds once its Slack bot
ID is on the channel's `bots` list.

**4. Pull tickets, build, open a PR in Azure Repos.** Works with configuration plus the
same skill. Clone and push through QM's git broker using the org PAT (scheme `Basic`)
**(untested)**. Open the PR with the REST API (`POST .../pullrequests`). Or put the Azure
CLI with the `azure-devops` extension on the agent computer and use `az repos pr create`;
the agent image has `gh` but not `az` today.

**Optional: automatic pickup.** A cron in `#build` polls ADO with WIQL for stories in a
"Ready" state and wakes the agent only when there is one. Or point an ADO service hook at a
QM webhook with the `token` scheme **(untested)**.

## Gaps and choices

- **Who the PR is from.** With one org PAT, ADO shows the PAT owner as the author. QM's
  own audit records who asked. Per-person ADO identity needs a small code change
  (`src/credentials/personal-git.ts` is GitHub-only) or each person saving their own PAT.
- **The ADO MCP server.** Microsoft's local `@azure-devops/mcp` speaks stdio; QM only takes
  remote HTTP MCP servers. The REST skill avoids this.
- **Egress.** Allow `dev.azure.com` (and `*.visualstudio.com` if your org uses it) in the
  egress policy.
- **Approvals.** Add a command rule so a person approves before `git push` or PR creation,
  at least at the start.
- **CI.** QM has GitHub helpers but nothing for Azure Pipelines. The agent can read build
  results through the same REST skill.

## Verdict

A good fit. Slack threads, per-channel behaviour, durable computers, crons, credentials by
proxy and approvals are what QM is built for. ADO needs no core code, only two skills
(grill and `azure-devops`), one org PAT, and channel setup. Rough effort for a pilot on a
running QM: 1–2 weeks for one engineer, mostly writing and tuning the two skills and
testing ADO auth.
