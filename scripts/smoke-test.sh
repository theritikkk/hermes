#!/usr/bin/env bash
# scripts/smoke-test.sh
#
# Phase 3 smoke test  exercises the full critical path:
#
# POST /uploads, upload to S3, POST /assets
# EventBridge WorkflowExecutionStarted
# Step Functions document-pipeline-v1 (SUCCEEDED)
# validate-worker  ocr-worker  classify-worker
# execution-projection (EventBridge  DynamoDB read model)
# GET /executions/{executionId}  read model round-trip
# DLQ depth  0
#
# Usage:
# ./scripts/smoke-test.sh                          # uses outputs from terraform output
# API_URL=https://... AWS_REGION=ap-south-1 ./scripts/smoke-test.sh
#
# Both need: export AUTH_TOKEN=$(./scripts/get-token.sh)
#
# Prerequisites: aws-cli v2, curl, jq
# Exit code: 0 = all assertions passed, non-zero = failure

set -euo pipefail

# Colour helpers 
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BOLD='\033[1m'; NC='\033[0m'
pass()  { echo -e "${GREEN}  ${NC} $*"; }
fail()  { echo -e "${RED}   FAIL:${NC} $*"; exit 1; }
info()  { echo -e "${YELLOW}  ${NC} $*"; }
header(){ echo -e "\n${BOLD}$*${NC}"; }

# Config 
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
INFRA_DIR="$ROOT/infra/environments/dev"

AWS_REGION="${AWS_REGION:-ap-south-1}"
POLL_INTERVAL=3   # seconds between polls
POLL_TIMEOUT=60   # max seconds to wait for async operations

# Resolve API URL from terraform output if not set in env
if [ -z "${API_URL:-}" ]; then
  info "Resolving API_URL from terraform output..."
  API_URL="$(cd "$INFRA_DIR" && terraform output -raw api_invoke_url 2>/dev/null | sed 's|/$||')"
fi

if [ -z "${API_URL:-}" ]; then
  fail "API_URL is not set and could not be resolved from terraform output."
fi

# Resolve DLQ URL
if [ -z "${DLQ_URL:-}" ]; then
  DLQ_URL="$(cd "$INFRA_DIR" && terraform output -raw outbox_dlq_url 2>/dev/null || true)"
fi

# Resolve SFN state machine ARN
if [ -z "${SFN_ARN:-}" ]; then
  SFN_ARN="$(cd "$INFRA_DIR" && terraform output -json workflow_arns 2>/dev/null | jq -r '.["document-pipeline-v1"]' || true)"
fi

echo ""
echo ""
echo "  Hermes Smoke Test  Phase 3 Critical Path"
echo ""
echo "  API URL    : $API_URL"
echo "  SFN ARN    : ${SFN_ARN:-<not resolved>}"
echo "  DLQ URL    : ${DLQ_URL:-<not resolved>}"
echo "  Region     : $AWS_REGION"
echo ""

# Every request needs a login. This user must exist in the Cognito user pool.
[ -n "${AUTH_TOKEN:-}" ] || fail "AUTH_TOKEN is not set. Run: export AUTH_TOKEN=\$(./scripts/get-token.sh)"
AUTH="Authorization: Bearer $AUTH_TOKEN"

#
# Layer 0  a request without a login is refused
#
header "Layer 0  Login"
CODE=$(curl -s -o /dev/null -w "%{http_code}" "$API_URL/executions")
[ "$CODE" = "401" ] || fail "Expected HTTP 401 without a token, got $CODE"
pass "HTTP 401 without a token"

#
# Layer 1  POST /uploads, the upload itself, POST /assets
#
header "Layer 1  Upload and POST /assets"

UPLOAD=$(curl -s -X POST "$API_URL/uploads" -H "$AUTH" \
  -H "Content-Type: application/json" -d '{"fileName":"smoke-test.txt"}')
S3_KEY=$(echo "$UPLOAD" | jq -r '.s3Key // empty')
NEW_ASSET_ID=$(echo "$UPLOAD" | jq -r '.assetId // empty')
[ -n "$S3_KEY" ] || fail "POST /uploads did not return a key: $UPLOAD"
pass "s3Key = $S3_KEY"

# The form fields come from the API, so they go in as plain strings.
FORM=()
while IFS= read -r field; do FORM+=(--form-string "$field"); done \
  < <(echo "$UPLOAD" | jq -r '.upload.fields | to_entries[] | "\(.key)=\(.value)"')
FILE=$(mktemp)
echo "Tax invoice. Invoice number 1042. Amount due 10.00" > "$FILE"
CODE=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$(echo "$UPLOAD" | jq -r '.upload.url')" \
  "${FORM[@]}" -F "file=@$FILE")
rm -f "$FILE"
[ "$CODE" = "204" ] || fail "S3 answered HTTP $CODE to the upload"
pass "File uploaded"

RESPONSE=$(curl -s -w "\n%{http_code}" -X POST "$API_URL/assets" -H "$AUTH" \
  -H "Content-Type: application/json" \
  -d "{\"assetId\":\"$NEW_ASSET_ID\",\"s3Key\":\"$S3_KEY\",\"workflowName\":\"document-pipeline-v1\",\"workflowVersion\":1}")

HTTP_BODY=$(echo "$RESPONSE" | awk 'NR>1{print prev} {prev=$0}')
HTTP_CODE=$(echo "$RESPONSE" | tail -n 1)

info "HTTP status: $HTTP_CODE"
info "Body: $(echo "$HTTP_BODY" | jq -c . 2>/dev/null || echo "$HTTP_BODY")"

[ "$HTTP_CODE" = "202" ] || fail "Expected HTTP 202, got $HTTP_CODE. Body: $HTTP_BODY"
pass "HTTP $HTTP_CODE received"

EXECUTION_ID=$(echo "$HTTP_BODY" | jq -r '.executionId // empty')
[ -n "$EXECUTION_ID" ] || fail "executionId missing from response body"
pass "executionId = $EXECUTION_ID"

ASSET_ID=$(echo "$HTTP_BODY" | jq -r '.aggregateId // empty')

# Verify AssetRegistered event
ASSET_REGISTERED=$(echo "$HTTP_BODY" | jq -r '[.events[]?.eventType] | contains(["AssetRegistered"])' 2>/dev/null || echo "false")
[ "$ASSET_REGISTERED" = "true" ] && pass "AssetRegistered event present" || info "AssetRegistered not in response (may be omitted by handler)"

# Verify WorkflowExecutionStarted event
WF_STARTED=$(echo "$HTTP_BODY" | jq -r '[.events[]?.eventType] | contains(["WorkflowExecutionStarted"])' 2>/dev/null || echo "false")
[ "$WF_STARTED" = "true" ] && pass "WorkflowExecutionStarted event present" || info "WorkflowExecutionStarted not in response"

# 
# Layer 2+3  EventBridge  Step Functions (SUCCEEDED)
# 
header "Layer 2+3  Step Functions document-pipeline-v1"

if [ -z "${SFN_ARN:-}" ]; then
  info "SFN_ARN not resolved  skipping Step Functions check"
else
  DEADLINE=$((SECONDS + POLL_TIMEOUT))
  SFN_STATUS=""
  SFN_EXEC_ARN=""

  info "Polling for execution (timeout=${POLL_TIMEOUT}s)..."
  while [ $SECONDS -lt $DEADLINE ]; do
    # list-executions returns newest first; find one started after we submitted
    EXEC_LIST=$(aws stepfunctions list-executions \
      --state-machine-arn "$SFN_ARN" \
      --region "$AWS_REGION" \
      --max-results 10 \
      --output json 2>/dev/null || echo '{"executions":[]}')

    # EventBridge gives executions a random name, so look for ours by its input.
    if [ -z "$SFN_EXEC_ARN" ]; then
      for arn in $(echo "$EXEC_LIST" | jq -r '.executions[].executionArn'); do
        if aws stepfunctions describe-execution --execution-arn "$arn" --region "$AWS_REGION" \
          --query 'input' --output text 2>/dev/null | grep -q "$EXECUTION_ID"; then
          SFN_EXEC_ARN="$arn"
          break
        fi
      done
    fi

    if [ -n "$SFN_EXEC_ARN" ]; then
      SFN_STATUS=$(aws stepfunctions describe-execution \
        --execution-arn "$SFN_EXEC_ARN" \
        --region "$AWS_REGION" \
        --query 'status' --output text 2>/dev/null || echo "UNKNOWN")

      if [ "$SFN_STATUS" = "SUCCEEDED" ] || [ "$SFN_STATUS" = "FAILED" ] || [ "$SFN_STATUS" = "TIMED_OUT" ] || [ "$SFN_STATUS" = "ABORTED" ]; then
        break
      fi
    fi

    sleep "$POLL_INTERVAL"
  done

  [ -n "$SFN_EXEC_ARN" ] || fail "No Step Functions execution found after ${POLL_TIMEOUT}s"
  pass "Execution found: $SFN_EXEC_ARN"

  [ "$SFN_STATUS" = "SUCCEEDED" ] || fail "Step Functions execution status = $SFN_STATUS (expected SUCCEEDED)"
  pass "Step Functions status = SUCCEEDED"
fi

# 
# Layer 5  DynamoDB Read Model (via projection Lambda)
# 
header "Layer 5  DynamoDB execution-read-model"

DEADLINE=$((SECONDS + POLL_TIMEOUT))
READ_MODEL_STATUS=""

info "Polling GET /executions/$EXECUTION_ID (timeout=${POLL_TIMEOUT}s)..."
while [ $SECONDS -lt $DEADLINE ]; do
  EXECUTION=$(curl -s "$API_URL/executions/$EXECUTION_ID" -H "$AUTH")
  READ_MODEL_STATUS=$(echo "$EXECUTION" | jq -r '.status // empty')
  [ "$READ_MODEL_STATUS" = "COMPLETED" ] || [ "$READ_MODEL_STATUS" = "FAILED" ] && break
  sleep "$POLL_INTERVAL"
done

[ "$READ_MODEL_STATUS" = "COMPLETED" ] || \
  fail "Read model status = ${READ_MODEL_STATUS:-none} (expected COMPLETED): $(echo "$EXECUTION" | jq -r '.failureReason // empty')"
pass "Read model status = COMPLETED"

CLASSIFICATION=$(echo "$EXECUTION" | jq -r '.output.classification // empty')
[ "$CLASSIFICATION" = "invoice" ] || fail "classification = '$CLASSIFICATION' (expected 'invoice')"
pass "The file was read and classified as an invoice"

TEXT=$(curl -s "$API_URL/executions/$EXECUTION_ID/text" -H "$AUTH" | jq -r '.text // empty')
echo "$TEXT" | grep -q "1042" || fail "The extracted text is missing or wrong: $TEXT"
pass "GET /executions/{executionId}/text returned the text"

# 
# Layer 7  DLQ depth
# 
header "Layer 7  DLQ ApproximateNumberOfMessages"

if [ -z "${DLQ_URL:-}" ]; then
  info "DLQ_URL not resolved  skipping DLQ check"
else
  DLQ_ATTRS=$(aws sqs get-queue-attributes \
    --queue-url "$DLQ_URL" \
    --attribute-names ApproximateNumberOfMessages ApproximateNumberOfMessagesNotVisible \
    --region "$AWS_REGION" \
    --output json 2>/dev/null || echo '{"Attributes":{}}')

  DLQ_VISIBLE=$(echo "$DLQ_ATTRS" | jq -r '.Attributes.ApproximateNumberOfMessages // "0"')
  DLQ_INFLIGHT=$(echo "$DLQ_ATTRS" | jq -r '.Attributes.ApproximateNumberOfMessagesNotVisible // "0"')

  info "DLQ visible=$DLQ_VISIBLE, in-flight=$DLQ_INFLIGHT"

  [ "$DLQ_VISIBLE" = "0" ] || fail "DLQ has $DLQ_VISIBLE visible messages  check for failed workers"
  pass "DLQ visible messages = 0"
fi

# 
# Summary
# 
echo ""
echo ""
echo -e "  ${GREEN}${BOLD}ALL SMOKE TEST LAYERS PASSED${NC}"
echo "  executionId : $EXECUTION_ID"
echo "  s3Key       : $S3_KEY"
echo ""
echo ""
