#!/usr/bin/env bash
# Checks the format of every Terraform file and validates each environment with the
# modules it uses. Needs no AWS account.
set -euo pipefail

cd "$(dirname "$0")/../infra"

echo "==> Checking the format"
terraform fmt -check -recursive -diff .

for dir in environments/*/; do
  echo "==> Validating $dir"
  terraform -chdir="$dir" init -backend=false -input=false >/dev/null
  terraform -chdir="$dir" validate
done
