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
bundle sheets-connector     "$ROOT/services/lambda-workers/sheets-connector"
bundle outbox-republisher   "$ROOT/services/lambda-workers/outbox-republisher"
bundle saga-compensator     "$ROOT/services/lambda-workers/saga-compensator"

# Load every bundle the way Lambda does, so a missing dependency shows up here.
# Lambda does not let require() load an ES module. Node.js on its own does.
LAMBDA_NODE=(env -u NODE_PATH AWS_REGION=ap-south-1 EVENT_STORE_TABLE=check node --no-experimental-require-module)
echo "Checking the bundles..."
for dir in "$BUILD"/*/; do
  (cd "$dir" && "${LAMBDA_NODE[@]}" -e '
    if (typeof require("./handler").handler !== "function") throw new Error("handler.handler is missing");
  ') || { echo "Error: $(basename "$dir") does not load" >&2; exit 1; }
done

# The PDF library is only loaded when a PDF arrives, so read one.
(cd "$BUILD/ocr-worker" && "${LAMBDA_NODE[@]}" -e '
  const page = "BT /F1 12 Tf 20 100 Td (Invoice No: INV-1042 from Asha Traders) Tj ET";
  const pdf = `%PDF-1.4
1 0 obj <</Type /Catalog /Pages 2 0 R>> endobj
2 0 obj <</Type /Pages /Kids [3 0 R] /Count 1>> endobj
3 0 obj <</Type /Page /Parent 2 0 R /MediaBox [0 0 400 200] /Contents 4 0 R /Resources <</Font <</F1 5 0 R>>>>>> endobj
4 0 obj <</Length ${page.length}>> stream
${page}
endstream endobj
5 0 obj <</Type /Font /Subtype /Type1 /BaseFont /Helvetica>> endobj
trailer <</Root 1 0 R>>
%%EOF`;
  require("./pdf-text").pdfText(new TextEncoder().encode(pdf)).then((pages) => {
    if (!pages?.[0].includes("INV-1042")) throw new Error(`the text was not found: ${pages}`);
  });
') || { echo "Error: ocr-worker cannot read a PDF" >&2; exit 1; }

echo "Lambda bundles written to $BUILD"
