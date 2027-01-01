#!/usr/bin/env bash
# Connects a Google Sheet to one tenant (RUNBOOK.md, step 8).
#
#   ./scripts/connect-sheet.sh <tenant>
#
# Uses the newest service account key in ~/Downloads, or KEY_FILE. The key is
# never printed. It is stored encrypted in SSM Parameter Store.
set -euo pipefail

TENANT="${1:?Usage: ./scripts/connect-sheet.sh <tenant>}"
ENVIRONMENT="${ENVIRONMENT:-dev}"
export AWS_REGION="${AWS_REGION:-ap-south-1}" AWS_PAGER=""
[[ "$TENANT" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "Error: not a valid tenant name" >&2; exit 1; }

is_key() { jq -e '.type == "service_account" and .client_email and .private_key and .token_uri' "$1" >/dev/null 2>&1; }

KEY="${KEY_FILE:-}"
if [ -z "$KEY" ]; then
  while IFS= read -r file; do
    if is_key "$file"; then KEY="$file"; break; fi
  done < <(ls -t "$HOME"/Downloads/*.json 2>/dev/null)
fi
if [ -z "$KEY" ] || ! is_key "$KEY"; then
  echo "Error: no Google service account key (.json) found in ~/Downloads" >&2
  exit 1
fi
EMAIL=$(jq -r .client_email "$KEY")

ACCOUNT=$(aws sts get-caller-identity --query Account --output text) || {
  echo "Error: not signed in to AWS. Run: aws login --profile ${AWS_PROFILE:-default}" >&2; exit 1; }

echo "Key file:  $(basename "$KEY")"
echo "Share your Google Sheet with this address, as an Editor:"
echo
echo "  $EMAIL"
echo
read -r -p "Then paste the link of the sheet here: " LINK
[[ "$LINK" =~ /spreadsheets/d/([A-Za-z0-9_-]{20,}) ]] || { echo "Error: this is not the link of a Google Sheet" >&2; exit 1; }
SHEET_ID="${BASH_REMATCH[1]}"

read -r -p "Connect it to the workspace \"$TENANT\" in the AWS account ending in ${ACCOUNT: -4}? (y/n) " ANSWER
[ "$ANSWER" = y ] || { echo "Nothing was changed."; exit 1; }

aws ssm put-parameter --overwrite --type SecureString --name "/hermes/$ENVIRONMENT/googleServiceAccount" --value "file://$KEY" >/dev/null
aws ssm put-parameter --overwrite --type String --name "/hermes/$ENVIRONMENT/tenants/$TENANT/googleSheetId" --value "$SHEET_ID" >/dev/null

echo "Connected. Open an approved invoice in Hermes and click \"Send to Google Sheets\"."
echo "Once a row has arrived, delete the key file: $KEY"
