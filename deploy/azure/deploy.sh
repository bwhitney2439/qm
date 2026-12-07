#!/bin/bash
set -euo pipefail
export PYTHONWARNINGS=ignore

: "${RG:?set RG, the resource group to deploy into}"
: "${LOCATION:?set LOCATION, for example uksouth}"
: "${ORG_ID:?set ORG_ID, a short name for this deployment}"
PREFIX=${PREFIX:-qm}
PRIVATE_NETWORK=${PRIVATE_NETWORK:-true}
EGRESS_PROXY=${EGRESS_PROXY:-$PRIVATE_NETWORK}
MODEL_BASE_URL=${MODEL_BASE_URL:-}
FOUNDRY_ACCOUNT_ID=${FOUNDRY_ACCOUNT_ID:-}
APP_NAME=${APP_NAME:-QM ($RG)}

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
tag=$(git -C "$repo" rev-parse --short HEAD)
step() { printf '\n== %s\n' "$*"; }
graph() { az rest --headers Content-Type=application/json --url "https://graph.microsoft.com/v1.0/$2" --method "$1" "${@:3}"; }

step "Register resource providers"
for ns in Microsoft.App Microsoft.ContainerRegistry Microsoft.DBforPostgreSQL Microsoft.KeyVault \
  Microsoft.Storage Microsoft.OperationalInsights Microsoft.ManagedIdentity Microsoft.Network; do
  az provider register -n "$ns" --wait >/dev/null
done

step "Resource group $RG in $LOCATION"
az group create -n "$RG" -l "$LOCATION" -o none

step "Entra ID app: $APP_NAME"
tenant=$(az account show --query tenantId -o tsv)
me=$(az ad signed-in-user show --query id -o tsv)
domain=${ALLOWED_EMAIL_DOMAIN:-$(graph get domains --query "value[?isDefault].id | [0]" -o tsv)}
app_id=$(az ad app list --display-name "$APP_NAME" --query "[0].appId" -o tsv)
if [ -z "$app_id" ]; then
  app_id=$(az ad app create --display-name "$APP_NAME" --sign-in-audience AzureADMyOrg --query appId -o tsv)
fi
app_object=$(az ad app show --id "$app_id" --query id -o tsv)
graph patch "applications/$app_object" \
  --body '{"optionalClaims":{"idToken":[{"name":"email","essential":false},{"name":"xms_edov","essential":false}]}}'
sp=$(az ad sp show --id "$app_id" --query id -o tsv 2>/dev/null || az ad sp create --id "$app_id" --query id -o tsv)
graph patch "servicePrincipals/$sp" --body '{"appRoleAssignmentRequired":true}'
if ! graph get "servicePrincipals/$sp/appRoleAssignedTo" --query "value[?principalId=='$me'].id" -o tsv | grep -q .; then
  graph post "servicePrincipals/$sp/appRoleAssignedTo" -o none \
    --body "{\"principalId\":\"$me\",\"resourceId\":\"$sp\",\"appRoleId\":\"00000000-0000-0000-0000-000000000000\"}"
fi

deployer_ip=""
if [ "$PRIVATE_NETWORK" = true ]; then deployer_ip=$(curl -fsS https://api.ipify.org); fi

vault=$(az keyvault list -g "$RG" --query "[0].name" -o tsv)
pg_password=""
if [ -n "$vault" ]; then
  pg_password=$(az keyvault secret show --vault-name "$vault" -n postgres-admin-password --query value -o tsv 2>/dev/null || true)
fi
pg_password=${pg_password:-$(openssl rand -hex 24)}

params=(
  prefix="$PREFIX" orgId="$ORG_ID" entraTenantId="$tenant" entraClientId="$app_id"
  allowedEmailDomain="$domain" postgresAdminPassword="$pg_password" deployerObjectId="$me"
  privateNetwork="$PRIVATE_NETWORK" deployerIp="$deployer_ip"
  modelBaseUrl="$MODEL_BASE_URL" foundryAccountId="$FOUNDRY_ACCOUNT_ID" adminEmail="${ADMIN_EMAIL:-}"
  slack="${SLACK:-false}" azureDevOpsOrg="${AZURE_DEVOPS_ORG:-}"
)
deploy() {
  az deployment group create -g "$RG" -n "qm-$1" -f "$here/main.bicep" -p "${params[@]}" "${@:2}" \
    --query properties.outputs -o json
}
output() { python3 -c 'import json,sys; print(json.load(sys.stdin)[sys.argv[1]]["value"])' "$1"; }

step "Pass 1: network, data, registry, sandbox group"
outputs=$(deploy infra deployApps=false coreImage=unused publicWebUrl=https://placeholder.invalid)
core_url=$(output coreUrl <<<"$outputs")
registry=$(output registryLoginServer <<<"$outputs")
identity=$(output identityResourceId <<<"$outputs")
vault=$(output keyVaultName <<<"$outputs")
pg_host=$(output postgresHost <<<"$outputs")
az ad app update --id "$app_id" --web-redirect-uris "$core_url/auth/callback"

step "Secrets in $vault"
have() { az keyvault secret show --vault-name "$vault" -n "$1" --query name -o tsv >/dev/null 2>&1; }
put() { az keyvault secret set --vault-name "$vault" -n "$1" --value "$2" -o none; echo "set $1"; }
have postgres-admin-password || put postgres-admin-password "$pg_password"
put database-url "postgres://qmadmin:$pg_password@$pg_host:5432/qm?sslmode=require"
for name in core-signing-secret deployment-control-secret capability-secret portal-session-secret \
  portal-identity-secret connector-secret-key skill-signing-secret s3-secret-access-key; do
  have "$name" || put "$name" "$(openssl rand -hex 32)"
done
have s3-access-key-id || put s3-access-key-id "qm$(openssl rand -hex 8)"
have oidc-client-secret ||
  put oidc-client-secret "$(az ad app credential reset --id "$app_id" --display-name qm --years 1 --query password -o tsv)"
if ! have anthropic-api-key; then
  if [ -z "${ANTHROPIC_API_KEY:-}" ]; then read -rsp "Model API key (Anthropic or Foundry): " ANTHROPIC_API_KEY && echo; fi
  put anthropic-api-key "$ANTHROPIC_API_KEY"
fi
ask_secret() {
  local value
  have "$1" && return
  read -rsp "$2: " value && echo
  put "$1" "$value"
}
if [ "${SLACK:-false}" = true ]; then
  ask_secret slack-bot-token "Slack bot token (xoxb-...)"
  ask_secret slack-app-token "Slack app token (xapp-...)"
fi
if [ -n "${AZURE_DEVOPS_ORG:-}" ] && ! have azure-devops-auth; then
  read -rsp "Azure DevOps personal access token: " ado_pat && echo
  put azure-devops-auth "$(printf ':%s' "$ado_pat" | base64 | tr -d '\n')"
fi

step "Build and push images ($tag)"
az acr login -n "${registry%%.*}" >/dev/null
build() { docker buildx build --platform linux/amd64 -f "$repo/$1" -t "$registry/$2:$tag" --push "$repo"; }
build deploy/core/Dockerfile qm-core --build-arg "GIT_SHA=$tag"
build deploy/e2b/e2b.Dockerfile qm-agent
egress_image=""
if [ "$EGRESS_PROXY" = true ]; then
  build deploy/egress-proxy/Dockerfile qm-egress
  egress_image="$registry/qm-egress:$tag"
fi

step "Import the agent image into the sandbox group"
export AZURE_SANDBOX_RESOURCE_GROUP=$RG AZURE_SANDBOX_GROUP=$PREFIX-sandboxes AZURE_SANDBOX_REGION=$LOCATION
image_name="qm-agent-$tag"
vnet_field=""
if [ "$PRIVATE_NETWORK" = true ]; then vnet_field=',"vnetConnectionName":"private"'; fi
disk_image=$("$here/sandbox-api.sh" GET /diskimages | head -1 |
  python3 -c 'import json,sys; print(next((i["id"] for i in json.load(sys.stdin).get("value",[]) if i.get("name")==sys.argv[1]),""))' "$image_name")
if [ -z "$disk_image" ]; then
  body="{\"name\":\"$image_name\",\"lifecycle\":{\"autoDeletePolicy\":{\"enabled\":false}}$vnet_field,\"source\":{\"kind\":\"registry\",\"imageUrl\":\"$registry/qm-agent:$tag\",\"authentication\":{\"identity\":{\"type\":\"UserAssigned\",\"identityResourceId\":\"$identity\"}}}}"
  disk_image=$("$here/sandbox-api.sh" POST /diskimages "$body" | head -1 | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
fi
until state=$("$here/sandbox-api.sh" GET "/diskimages/$disk_image" | head -1 |
  python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("status",{}).get("state",""))') &&
  [ "$state" = Ready ]; do
  echo "disk image: ${state:-unknown}"
  case "$state" in Failed | Error) exit 1 ;; esac
  sleep 15
done

step "Pass 2: apps"
deploy apps deployApps=true coreImage="$registry/qm-core:$tag" publicWebUrl="$core_url" \
  azureSandboxImage="$disk_image" egressProxyImage="$egress_image" -o none

step "Health"
until curl -fsS -m 10 -o /dev/null "$core_url/healthz"; do sleep 10; done
echo "QM is up: $core_url"
