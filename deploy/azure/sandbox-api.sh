#!/bin/bash
set -euo pipefail

: "${AZURE_SANDBOX_RESOURCE_GROUP:?set AZURE_SANDBOX_RESOURCE_GROUP}"
: "${AZURE_SANDBOX_GROUP:?set AZURE_SANDBOX_GROUP}"
: "${AZURE_SANDBOX_REGION:?set AZURE_SANDBOX_REGION}"
api_version="${AZURE_SANDBOX_API_VERSION:-2026-09-01-preview}"

if [ $# -lt 2 ]; then
  echo "usage: $0 METHOD PATH [BODY|@FILE] [extra curl args]" >&2
  echo "example: $0 POST /sandboxes/<id>/executeShellCommand '{\"command\":\"uname -a\"}'" >&2
  exit 2
fi

method=$1
path=$2
body=${3:-}
extra_args=()
if [ -n "${4:-}" ]; then read -r -a extra_args <<< "$4"; fi

subscription=$(az account show --query id -o tsv)
token=$(az account get-access-token --resource https://management.azuredevcompute.io --query accessToken -o tsv)
base="https://management.${AZURE_SANDBOX_REGION}.azuredevcompute.io/subscriptions/${subscription}/resourceGroups/${AZURE_SANDBOX_RESOURCE_GROUP}/sandboxGroups/${AZURE_SANDBOX_GROUP}"
separator='?'
case "$path" in *\?*) separator='&' ;; esac
url="${base}${path}${separator}api-version=${api_version}"

args=(-s -w "\nHTTP %{http_code} %{time_total}s\n" -X "$method" -H "Authorization: Bearer ${token}")
if [ -n "$body" ]; then
  args+=(-H "Content-Type: application/json" --data-binary "$body")
fi
curl "${args[@]}" ${extra_args[@]+"${extra_args[@]}"} "$url"
