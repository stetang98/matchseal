#!/usr/bin/env bash
set -euo pipefail

contracts_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
lock_file="$contracts_dir/dependencies.lock.json"
lib_dir="$contracts_dir/lib"
staging=""

fail() {
  printf 'bootstrap: %s\n' "$*" >&2
  exit 1
}

cleanup() {
  if [[ -n "$staging" && -d "$staging" ]]; then
    rm -rf "$staging"
  fi
}
trap cleanup EXIT

command -v git >/dev/null 2>&1 || fail "git is required"
command -v jq >/dev/null 2>&1 || fail "jq is required"
[[ -f "$lock_file" ]] || fail "missing dependency lock: $lock_file"

jq -e '
  type == "object"
  and (keys | sort) == ["dependencies", "schemaVersion"]
  and .schemaVersion == 1
  and (.dependencies | type == "array" and length == 2)
  and all(.dependencies[];
    type == "object"
    and (keys | sort) == ["commit", "name", "repository"]
    and (.name | type == "string")
    and (.repository | type == "string")
    and (.commit | type == "string" and test("^[0-9a-f]{40}$"))
  )
  and ([.dependencies[].name] | sort) == ["forge-std", "openzeppelin-contracts"]
  and ([.dependencies[].name] | unique | length) == 2
' "$lock_file" >/dev/null || fail "malformed dependency lock"

mkdir -p "$lib_dir"
staging="$(mktemp -d "$lib_dir/.bootstrap.XXXXXX")"

while IFS=$'\t' read -r name repository commit; do
  case "$name:$repository" in
    "openzeppelin-contracts:https://github.com/OpenZeppelin/openzeppelin-contracts.git" | \
      "forge-std:https://github.com/foundry-rs/forge-std.git") ;;
    *) fail "dependency name or repository is not allowlisted: $name" ;;
  esac

  destination="$lib_dir/$name"
  if [[ -e "$destination" ]]; then
    [[ -d "$destination/.git" ]] || fail "$destination exists but is not a verified git checkout"
    [[ "$(git -C "$destination" remote get-url origin)" == "$repository" ]] \
      || fail "$name repository mismatch"
    [[ "$(git -C "$destination" rev-parse HEAD)" == "$commit" ]] \
      || fail "$name revision mismatch"
    [[ -z "$(git -C "$destination" status --porcelain --untracked-files=all)" ]] \
      || fail "$name checkout has local changes"
    continue
  fi

  checkout="$staging/$name"
  git init --quiet "$checkout"
  git -C "$checkout" remote add origin "$repository"
  git -C "$checkout" fetch --quiet --depth 1 origin "$commit" \
    || fail "could not fetch locked revision for $name"
  [[ "$(git -C "$checkout" rev-parse FETCH_HEAD)" == "$commit" ]] \
    || fail "$name fetched revision mismatch"
  git -C "$checkout" checkout --quiet --detach "$commit"
  [[ "$(git -C "$checkout" rev-parse HEAD)" == "$commit" ]] \
    || fail "$name checkout revision mismatch"
  [[ -z "$(git -C "$checkout" status --porcelain --untracked-files=all)" ]] \
    || fail "$name checkout is not clean"
done < <(jq -r '.dependencies[] | [.name, .repository, .commit] | @tsv' "$lock_file")

while IFS=$'\t' read -r name _repository _commit; do
  destination="$lib_dir/$name"
  if [[ ! -e "$destination" ]]; then
    mv "$staging/$name" "$destination"
  fi
done < <(jq -r '.dependencies[] | [.name, .repository, .commit] | @tsv' "$lock_file")

printf 'Dependencies verified from %s\n' "$lock_file"
