#!/usr/bin/env bash
set -euo pipefail

contracts_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
real_git="$(command -v git)"
real_jq="$(command -v jq)"
temporary_root="$(mktemp -d "${TMPDIR:-/tmp}/matchseal-bootstrap-test.XXXXXX")"

cleanup() {
  rm -rf "$temporary_root"
}
trap cleanup EXIT

fail() {
  printf 'bootstrap regression: %s\n' "$*" >&2
  exit 1
}

make_fixture() {
  local fixture="$1"

  mkdir -p "$fixture/script" "$fixture/lib"
  cp "$contracts_dir/script/bootstrap.sh" "$fixture/script/bootstrap.sh"
  cp "$contracts_dir/dependencies.lock.json" "$fixture/dependencies.lock.json"
  cp -R "$contracts_dir/lib/forge-std" "$fixture/lib/forge-std"
  cp -R "$contracts_dir/lib/openzeppelin-contracts" "$fixture/lib/openzeppelin-contracts"
}

write_wrapper() {
  local directory="$1"
  local command_name="$2"
  local failure_mode="$3"
  local real_command="$4"

  mkdir -p "$directory"
  cat >"$directory/$command_name" <<EOF
#!/usr/bin/env bash
set -euo pipefail
if [[ "$failure_mode" == "jq-rows" && "\$*" == *"@tsv"* ]]; then
  exit 42
fi
if [[ "$failure_mode" == "git-status" && " \$* " == *" status "* ]]; then
  exit 43
fi
exec "$real_command" "\$@"
EOF
  chmod +x "$directory/$command_name"
}

assert_failure_without_success() {
  local fixture="$1"
  local wrapper_dir="$2"
  local label="$3"
  local output
  local status

  set +e
  output="$(PATH="$wrapper_dir:$PATH" "$fixture/script/bootstrap.sh" 2>&1)"
  status=$?
  set -e

  [[ $status -ne 0 ]] || fail "$label unexpectedly exited zero"
  [[ "$output" != *"Dependencies verified"* ]] \
    || fail "$label printed the success message"
  printf 'bootstrap regression: %s exit=%s success_message=absent\n' "$label" "$status"
}

[[ -x "$contracts_dir/script/bootstrap.sh" ]] || fail "bootstrap script is not executable"
[[ -d "$contracts_dir/lib/forge-std/.git" ]] || fail "run bootstrap before this regression test"
[[ -d "$contracts_dir/lib/openzeppelin-contracts/.git" ]] \
  || fail "run bootstrap before this regression test"

healthy_fixture="$temporary_root/healthy/contracts"
make_fixture "$healthy_fixture"
healthy_first="$($healthy_fixture/script/bootstrap.sh 2>&1)"
healthy_second="$($healthy_fixture/script/bootstrap.sh 2>&1)"
[[ "$healthy_first" == *"Dependencies verified"* ]] || fail "healthy bootstrap did not succeed"
[[ "$healthy_second" == *"Dependencies verified"* ]] \
  || fail "healthy idempotent bootstrap did not succeed"
printf 'bootstrap regression: healthy verification runs=2 success_message=present\n'

skip_fixture="$temporary_root/skip-worktree/contracts"
make_fixture "$skip_fixture"
skip_file="$skip_fixture/lib/forge-std/README.md"
git -C "$skip_fixture/lib/forge-std" update-index --skip-worktree README.md
printf '\nbootstrap regression mutation\n' >>"$skip_file"
assert_failure_without_success "$skip_fixture" "$(dirname "$real_git")" \
  "skip-worktree modified file"

assume_fixture="$temporary_root/assume-unchanged/contracts"
make_fixture "$assume_fixture"
assume_file="$assume_fixture/lib/forge-std/README.md"
git -C "$assume_fixture/lib/forge-std" update-index --assume-unchanged README.md
printf '\nbootstrap regression mutation\n' >>"$assume_file"
assert_failure_without_success "$assume_fixture" "$(dirname "$real_git")" \
  "assume-unchanged modified file"

jq_fixture="$temporary_root/jq-failure/contracts"
make_fixture "$jq_fixture"
jq_wrappers="$temporary_root/jq-failure/bin"
write_wrapper "$jq_wrappers" jq jq-rows "$real_jq"
write_wrapper "$jq_wrappers" git pass "$real_git"
assert_failure_without_success "$jq_fixture" "$jq_wrappers" "jq row parsing failure"

git_fixture="$temporary_root/git-failure/contracts"
make_fixture "$git_fixture"
git_wrappers="$temporary_root/git-failure/bin"
write_wrapper "$git_wrappers" jq pass "$real_jq"
write_wrapper "$git_wrappers" git git-status "$real_git"
assert_failure_without_success "$git_fixture" "$git_wrappers" "git status failure"

printf 'bootstrap regression: healthy idempotency, index flag rejection, jq failure, and git status failure passed\n'
