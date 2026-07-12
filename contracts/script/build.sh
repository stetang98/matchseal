#!/usr/bin/env bash
set -euo pipefail

contracts_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
required_foundry="$(tr -d '[:space:]' < "$contracts_dir/.foundry-version")"

"$contracts_dir/script/bootstrap.sh"
"$contracts_dir/test/bootstrap-regression.sh"
command -v forge >/dev/null 2>&1 || {
  printf 'build: forge %s is required\n' "$required_foundry" >&2
  exit 1
}
actual_foundry="$(forge --version | sed -n 's/^forge Version: //p' | head -n 1)"
if [[ "$actual_foundry" != "$required_foundry" ]]; then
  printf 'build: expected forge %s, found %s\n' "$required_foundry" "$actual_foundry" >&2
  exit 1
fi

cd "$contracts_dir"
forge build "$@"
