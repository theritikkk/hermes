#!/usr/bin/env bash
# Creates an account. Cognito mails the user a temporary password, valid for 7 days.
#
#   ./scripts/invite-user.sh person@example.com            # a workspace of their own
#   ./scripts/invite-user.sh person@example.com acme       # shares the workspace "acme"
#   GROUPS_TO_ADD="User Service" ./scripts/invite-user.sh ...   # for the load test
#
# People in one workspace (tenant) see each other's documents. The workspace of an
# account can never be changed afterwards.
set -euo pipefail

EMAIL=$(echo "${1:?Usage: invite-user.sh <email> [workspace]}" | tr '[:upper:]' '[:lower:]')
TENANT="${2:-ws-$(LC_ALL=C tr -dc 'a-z0-9' </dev/urandom | head -c 12 || true)}"
GROUPS_TO_ADD="${GROUPS_TO_ADD:-User}"

[[ "$TENANT" =~ ^[a-z0-9-]{2,40}$ ]] || {
  echo "Error: a workspace name has 2 to 40 characters: a-z, 0-9 and -" >&2; exit 1; }

export AWS_REGION="${AWS_REGION:-ap-south-1}" AWS_PAGER=""
INFRA_DIR="$(cd "$(dirname "$0")/.." && pwd)/infra/environments/dev"
POOL_ID="${COGNITO_USER_POOL_ID:-$(cd "$INFRA_DIR" && terraform output -raw cognito_user_pool_id)}"
WEB_URL="${WEB_URL:-$(cd "$INFRA_DIR" && terraform output -raw web_url)}"

aws cognito-idp admin-create-user \
  --user-pool-id "$POOL_ID" --username "$EMAIL" \
  --user-attributes "Name=email,Value=$EMAIL" Name=email_verified,Value=true \
    "Name=custom:tenantId,Value=$TENANT" \
  --desired-delivery-mediums EMAIL >/dev/null

for group in $GROUPS_TO_ADD; do
  aws cognito-idp admin-add-user-to-group \
    --user-pool-id "$POOL_ID" --username "$EMAIL" --group-name "$group"
done

echo "Invited $EMAIL to the workspace $TENANT ($GROUPS_TO_ADD)."
echo "Send them this address: $WEB_URL"
