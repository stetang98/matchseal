#!/usr/bin/env bash
set -euo pipefail

contracts_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
real_git="$(command -v git)"
real_jq="$(command -v jq)"
real_rm="$(command -v rm)"
temporary_root="$(mktemp -d "${TMPDIR:-/tmp}/matchseal-bootstrap-test.XXXXXX")"
success_messages=()

cleanup() {
  local status=$?

  trap - EXIT
  if [[ -n "$temporary_root" ]]; then
    if ! rm -rf "$temporary_root"; then
      printf 'bootstrap regression: could not remove temporary root\n' >&2
      status=1
    fi
  fi
  exit "$status"
}
trap cleanup EXIT

fail() {
  printf 'bootstrap regression: %s\n' "$*" >&2
  exit 1
}

record_success() {
  success_messages+=("$1")
}

finish_success() {
  local message

  if [[ -n "$temporary_root" ]]; then
    if ! rm -rf "$temporary_root"; then
      fail "could not remove temporary root"
    fi
    temporary_root=""
  fi
  trap - EXIT
  for message in "${success_messages[@]}"; do
    printf '%s\n' "$message"
  done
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
cleanup_target="\${@: -1}"
cleanup_failure_marker="\${BASH_SOURCE[0]}.$failure_mode.failed"
if [[ "$failure_mode" == "bootstrap-cleanup" \
  && "\${cleanup_target##*/}" == .bootstrap.* \
  && ! -e "\$cleanup_failure_marker" ]]; then
  : >"\$cleanup_failure_marker"
  exit 44
fi
if [[ "$failure_mode" == "harness-cleanup" \
  && "\${cleanup_target##*/}" == matchseal-bootstrap-test.* \
  && ! -e "\$cleanup_failure_marker" ]]; then
  : >"\$cleanup_failure_marker"
  exit 45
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
  record_success "bootstrap regression: $label exit=$status success_message=absent"
}

assert_harness_cleanup_failure_without_success() {
  local wrapper_dir="$1"
  local probe_tmpdir="$wrapper_dir/tmp"
  local output
  local status

  mkdir -p "$probe_tmpdir"
  set +e
  output="$(MATCHSEAL_REGRESSION_CLEANUP_PROBE_ONLY=1 \
    TMPDIR="$probe_tmpdir" \
    PATH="$wrapper_dir:$PATH" "$contracts_dir/test/bootstrap-regression.sh" 2>&1)"
  status=$?
  set -e

  [[ $status -ne 0 ]] || fail "regression harness cleanup failure unexpectedly exited zero"
  [[ "$output" != *"cleanup probe success"* ]] \
    || fail "regression harness cleanup failure printed the success message"
  [[ -z "$(find "$probe_tmpdir" -mindepth 1 -maxdepth 1 \
    -type d -name 'matchseal-bootstrap-test.*' -print -quit)" ]] \
    || fail "regression harness cleanup failure left temporary root residue"
  record_success \
    "bootstrap regression: harness cleanup failure exit=$status success_message=absent"
}

if [[ "${MATCHSEAL_REGRESSION_CLEANUP_PROBE_ONLY:-0}" == "1" ]]; then
  record_success "bootstrap regression: cleanup probe success"
  finish_success
  exit 0
fi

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
record_success "bootstrap regression: healthy verification runs=2 success_message=present"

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

cleanup_fixture="$temporary_root/cleanup-failure/contracts"
make_fixture "$cleanup_fixture"
cleanup_wrappers="$temporary_root/cleanup-failure/bin"
write_wrapper "$cleanup_wrappers" jq pass "$real_jq"
write_wrapper "$cleanup_wrappers" git pass "$real_git"
write_wrapper "$cleanup_wrappers" rm bootstrap-cleanup "$real_rm"
assert_failure_without_success "$cleanup_fixture" "$cleanup_wrappers" \
  "dependency staging cleanup failure"

harness_cleanup_wrappers="$temporary_root/harness-cleanup-failure/bin"
write_wrapper "$harness_cleanup_wrappers" rm harness-cleanup "$real_rm"
assert_harness_cleanup_failure_without_success "$harness_cleanup_wrappers"

record_success \
  "bootstrap regression: healthy idempotency, index flag rejection, jq failure, git status failure, and cleanup failure probes passed"
finish_success
