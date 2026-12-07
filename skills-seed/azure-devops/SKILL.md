---
name: azure-devops
description: Create, read, query and update Azure DevOps work items (epics, features, user stories, tasks), clone and push Azure Repos, and open pull requests, through the org's shared Azure DevOps credential.
---

# Azure DevOps

Use this skill when the user asks about Azure DevOps (ADO) work items, boards, Azure Repos
or pull requests. Every call goes through the credential broker with the org's shared
credential, slug `azure-devops`. You never see the token. If that slug is not listed as
available in this conversation, tell the user an admin must set it up, and stop.

The organization, project and repository names come from the user or the channel's
guidance. Ask if they are missing; don't guess.

## Calling the REST API

```bash
ado() {
  jq -n --arg m "$1" --arg u "$2" --arg ct "${4:-application/json}" --arg b "${3:-}" \
    '{credential:"azure-devops",method:$m,url:$u,headers:{"content-type":$ct,accept:"application/json"}} + (if $b=="" then {} else {body:$b} end)' |
  curl -fsS -X POST "$AGENT_API_URL/v1/credentials/broker" \
    -H "x-agent-capability: $AGENT_CREDENTIAL_TOKEN" -H 'content-type: application/json' --data @-
}
BASE="https://dev.azure.com/$ORG/$PROJECT/_apis"
```

The reply holds the upstream `status` and `body`. A `401` or `203` with an HTML sign-in page
means the token is wrong or expired: tell the user and stop.

## Work items

Work item types depend on the project's process. Agile: `Epic`, `Feature`, `User Story`,
`Task`, `Bug`. Basic: `Epic`, `Issue`, `Task`. Check with
`ado GET "$BASE/wit/workitemtypes?api-version=7.1"` when unsure.

Create one (the body is a JSON Patch list; URL-encode the type, `User%20Story`):

```bash
ado POST "$BASE/wit/workitems/\$User%20Story?api-version=7.1" "$(jq -nc \
  --arg t "$TITLE" --arg d "$DESCRIPTION_HTML" --arg ac "$ACCEPTANCE_HTML" --arg p "$BASE/wit/workItems/$PARENT_ID" '[
  {op:"add",path:"/fields/System.Title",value:$t},
  {op:"add",path:"/fields/System.Description",value:$d},
  {op:"add",path:"/fields/Microsoft.VSTS.Common.AcceptanceCriteria",value:$ac},
  {op:"add",path:"/relations/-",value:{rel:"System.LinkTypes.Hierarchy-Reverse",url:$p}}]')" \
  application/json-patch+json
```

Leave out the relation for a top-level epic. Create parents first and use the returned `id`.
Descriptions are HTML: use `<p>`, `<ul><li>`, `<b>`.

- Read: `ado GET "$BASE/wit/workitems/$ID?\$expand=relations&api-version=7.1"`. Children
  are relations with `rel` `System.LinkTypes.Hierarchy-Forward`; the id is the last part of `url`.
- Update a field or state: `PATCH` the same URL with
  `[{"op":"add","path":"/fields/System.State","value":"Active"}]` and
  `application/json-patch+json`.
- Comment: `ado POST "$BASE/wit/workItems/$ID/comments?api-version=7.1-preview.4" '{"text":"…"}'`.
- Query: `ado POST "$BASE/wit/wiql?api-version=7.1" '{"query":"SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.State] = '"'"'New'"'"'"}'`,
  then read the returned ids.
- Link to show people: `https://dev.azure.com/$ORG/$PROJECT/_workitems/edit/$ID`.

## Repos and pull requests

Clone and push through the core's Git broker. Never put a token in a URL.

```bash
REMOTE="$AGENT_API_URL/v1/credentials/git/azure-devops/$ORG/$PROJECT/_git/$REPO"
git -c http.extraHeader="x-agent-capability: $AGENT_CREDENTIAL_TOKEN" clone "$REMOTE" "$REPO"
cd "$REPO" && git checkout -b "qm/$ID-short-name"
# … change, test, commit …
git -c http.extraHeader="x-agent-capability: $AGENT_CREDENTIAL_TOKEN" push origin HEAD
```

Open the pull request and link the work items:

```bash
ado POST "$BASE/git/repositories/$REPO/pullrequests?api-version=7.1" "$(jq -nc \
  --arg s "refs/heads/qm/$ID-short-name" --arg t "$TITLE" --arg d "$SUMMARY" --arg id "$ID" \
  '{sourceRefName:$s,targetRefName:"refs/heads/main",title:$t,description:$d,workItemRefs:[{id:$id}]}')"
```

Show the user the PR link: `https://dev.azure.com/$ORG/$PROJECT/_git/$REPO/pullrequest/<pullRequestId>`.
Before you push or open a pull request, say what you will push and where, unless the user
already asked for exactly that.
