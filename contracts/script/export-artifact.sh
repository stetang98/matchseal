#!/usr/bin/env bash
set -euo pipefail

contracts_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
output="$contracts_dir/../packages/wallet/src/generated/MatchVault.json"
temporary="$output.tmp"

cd "$contracts_dir"
"$contracts_dir/script/build.sh" --force >/dev/null
mkdir -p "$(dirname "$output")"
jq -S '{abi: .abi, bytecode: .bytecode.object}' \
  out/MatchVault.sol/MatchVault.json > "$temporary"
mv "$temporary" "$output"
