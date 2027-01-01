#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUILD="$ROOT/infra/.build"
rm -rf "$BUILD"
mkdir -p "$BUILD"

cd "$ROOT"
npm run build

# Terraform creates the functions with this stub, and deploy-lambdas.sh replaces it.
STUB="$ROOT/infra/environments/dev/placeholder.zip"
if [ ! -f "$STUB" ]; then
  mkdir "$BUILD/stub"
  echo 'exports.handler = async () => { throw new Error("run scripts/deploy-lambdas.sh"); };' > "$BUILD/stub/handler.js"
  (cd "$BUILD/stub" && zip -q "$STUB" handler.js)
  rm -r "$BUILD/stub"
fi

bundle() {
  local name=$1
  local dir=$2
  local out="$BUILD/$name"
  mkdir -p "$out"
  cp -R "$dir/dist/"* "$out/"
  cp "$dir/package.json" "$out/"
  echo "Bundling $name..."
  node "$ROOT/scripts/copy-deps.js" "$dir/package.json" "$ROOT/node_modules" "$out/node_modules"
  (cd "$BUILD/$name" && zip -rq "../$name.zip" .)
}

bundle command-api          "$ROOT/services/command-api"
bundle query-api            "$ROOT/services/query-api"
bundle validate-worker      "$ROOT/services/activity-workers/validate-worker"
bundle ocr-worker           "$ROOT/services/activity-workers/ocr-worker"
bundle classify-worker      "$ROOT/services/activity-workers/classify-worker"
bundle extract-worker       "$ROOT/services/activity-workers/extract-worker"
bundle execution-projection "$ROOT/services/event-projections/execution-projection"
bundle usage-projection     "$ROOT/services/event-projections/usage-projection"
bundle opensearch-projection "$ROOT/services/event-projections/opensearch-projection"
bundle outbox-publisher     "$ROOT/services/lambda-workers/outbox-publisher"
bundle snapshot-trigger     "$ROOT/services/lambda-workers/snapshot-trigger"
bundle dlq-handler          "$ROOT/services/lambda-workers/dlq-handler"
bundle webhook-dispatcher   "$ROOT/services/lambda-workers/webhook-dispatcher"
bundle outbox-republisher   "$ROOT/services/lambda-workers/outbox-republisher"
bundle saga-compensator     "$ROOT/services/lambda-workers/saga-compensator"

# Load every bundle the way Lambda does, so a missing dependency shows up here.
echo "Checking the bundles..."
for dir in "$BUILD"/*/; do
  (cd "$dir" && env -u NODE_PATH AWS_REGION=ap-south-1 EVENT_STORE_TABLE=check node -e '
    if (typeof require("./handler").handler !== "function") throw new Error("handler.handler is missing");
  ') || { echo "Error: $(basename "$dir") does not load" >&2; exit 1; }
done

echo "Lambda bundles written to $BUILD"
