#!/usr/bin/env bash
# Runs every *.integration.test.ts against stand-ins for AWS on this machine:
#
#   docker compose -f docker-compose.test.yml up -d
#   npm run test:integration
#
# DynamoDB Local is Amazon's own engine. moto covers S3 and EventBridge.
set -euo pipefail

cd "$(dirname "$0")/.."
export AWS_ENDPOINT_URL_DYNAMODB="${AWS_ENDPOINT_URL_DYNAMODB:-http://127.0.0.1:8000}"
export MOTO_URL="${MOTO_URL:-http://127.0.0.1:5000}"

for url in "$AWS_ENDPOINT_URL_DYNAMODB" "$MOTO_URL"; do
  curl -s --noproxy '*' -o /dev/null --max-time 5 "$url" || {
    echo "Error: nothing answers at $url. Run: docker compose -f docker-compose.test.yml up -d" >&2
    exit 1
  }
done

FILES=$(find shared services scripts -name "*.integration.test.ts" -not -path "*/node_modules/*")
node --import tsx --test $FILES
