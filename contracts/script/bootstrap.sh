#!/usr/bin/env bash
set -euo pipefail

script_dir="$(dirname "${BASH_SOURCE[0]}")"
if ! contracts_dir="$(cd "$script_dir/.." && pwd)"; then
  printf 'bootstrap: could not resolve contracts directory\n' >&2
  exit 1
fi
lock_file="$contracts_dir/dependencies.lock.json"
lib_dir="$contracts_dir/lib"
staging=""
lock_rows=""

fail() {
  printf 'bootstrap: %s\n' "$*" >&2
  exit 1
}

cleanup() {
  local status=$?

  trap - EXIT
  if [[ -n "$lock_rows" && -f "$lock_rows" ]]; then
    if ! rm -f "$lock_rows"; then
      printf 'bootstrap: could not remove lock parse file\n' >&2
      status=1
    fi
  fi
  if [[ -n "$staging" && -d "$staging" ]]; then
    if ! rm -rf "$staging"; then
      printf 'bootstrap: could not remove dependency staging directory\n' >&2
      status=1
    fi
  fi
  exit "$status"
}
trap cleanup EXIT

command -v git >/dev/null 2>&1 || fail "git is required"
command -v jq >/dev/null 2>&1 || fail "jq is required"
command -v tar >/dev/null 2>&1 || fail "tar is required"
[[ -f "$lock_file" ]] || fail "missing dependency lock: $lock_file"

if ! lock_rows="$(mktemp "${TMPDIR:-/tmp}/matchseal-dependencies.XXXXXX")"; then
  fail "could not create lock parse file"
fi
if ! jq -er '
  if (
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
  ) then
    .dependencies[] | [.name, .repository, .commit] | @tsv
  else
    error("invalid dependency lock schema")
  end
' "$lock_file" >"$lock_rows"; then
  fail "malformed or unreadable dependency lock"
fi

verify_checkout() {
  local name="$1"
  local repository="$2"
  local commit="$3"
  local destination="$4"
  local worktree_state
  local worktree_root
  local expected_root
  local remotes
  local actual_repository
  local actual_push_repository
  local actual_commit
  local head_name
  local status_output
  local verification_root
  local expected_tree
  local actual_tree
  local archive_file
  local index_flags
  local tree_rows
  local index_entry
  local index_flag
  local tree_entry
  local tree_header
  local tree_path
  local tree_mode
  local tree_type
  local tree_object
  local gitlink_path
  local gitlink_contents

  [[ -d "$destination" ]] || fail "$name checkout is missing"
  if ! worktree_state="$(git -C "$destination" rev-parse --is-inside-work-tree 2>/dev/null)"; then
    fail "$name is not a git worktree"
  fi
  [[ "$worktree_state" == "true" ]] || fail "$name is not a git worktree"
  if ! worktree_root="$(git -C "$destination" rev-parse --show-toplevel 2>/dev/null)"; then
    fail "$name worktree root could not be read"
  fi
  if ! expected_root="$(cd "$destination" && pwd -P)"; then
    fail "$name checkout path could not be resolved"
  fi
  [[ "$worktree_root" == "$expected_root" ]] || fail "$name worktree root mismatch"
  if ! remotes="$(git -C "$destination" remote 2>/dev/null)"; then
    fail "$name remotes could not be read"
  fi
  [[ "$remotes" == "origin" ]] || fail "$name has unexpected remotes"
  if ! actual_repository="$(git -C "$destination" remote get-url --all origin 2>/dev/null)"; then
    fail "$name repository could not be read"
  fi
  [[ "$actual_repository" == "$repository" ]] || fail "$name repository mismatch"
  if ! actual_push_repository="$(git -C "$destination" remote get-url --push --all origin 2>/dev/null)"; then
    fail "$name push repository could not be read"
  fi
  [[ "$actual_push_repository" == "$repository" ]] || fail "$name push repository mismatch"
  if ! actual_commit="$(git -C "$destination" rev-parse HEAD 2>/dev/null)"; then
    fail "$name revision could not be read"
  fi
  [[ "$actual_commit" == "$commit" ]] || fail "$name revision mismatch"
  if ! head_name="$(git -C "$destination" rev-parse --abbrev-ref HEAD 2>/dev/null)"; then
    fail "$name HEAD state could not be read"
  fi
  [[ "$head_name" == "HEAD" ]] || fail "$name checkout is not detached"
  if ! status_output="$(git -C "$destination" status --porcelain --untracked-files=all 2>/dev/null)"; then
    fail "$name status could not be read"
  fi
  [[ -z "$status_output" ]] || fail "$name checkout has local changes"

  if ! verification_root="$(mktemp -d "$staging/.verify-$name.XXXXXX")"; then
    fail "$name verification directory could not be created"
  fi
  expected_tree="$verification_root/expected"
  actual_tree="$verification_root/actual"
  archive_file="$verification_root/locked-tree.tar"
  index_flags="$verification_root/index-flags"
  tree_rows="$verification_root/tree-rows"

  if ! mkdir -p "$expected_tree" "$actual_tree"; then
    fail "$name verification trees could not be created"
  fi
  if ! git -C "$destination" ls-files -v -z >"$index_flags"; then
    fail "$name index flags could not be read"
  fi
  while IFS= read -r -d '' index_entry; do
    index_flag="${index_entry:0:1}"
    if [[ "$index_flag" == "S" ]]; then
      fail "$name index contains a skip-worktree path"
    fi
    if [[ "$index_flag" == [[:lower:]] ]]; then
      fail "$name index contains an assume-unchanged path"
    fi
  done <"$index_flags"

  if ! git -C "$destination" ls-tree -r -z --full-tree "$commit" >"$tree_rows"; then
    fail "$name locked tree could not be read"
  fi
  while IFS= read -r -d '' tree_entry; do
    tree_header="${tree_entry%%$'\t'*}"
    tree_path="${tree_entry#*$'\t'}"
    IFS=' ' read -r tree_mode tree_type tree_object <<<"$tree_header"
    case "$tree_mode:$tree_type" in
      "100644:blob" | "100755:blob" | "120000:blob") ;;
      "160000:commit")
        gitlink_path="$destination/$tree_path"
        if [[ -e "$gitlink_path" || -L "$gitlink_path" ]]; then
          [[ -d "$gitlink_path" && ! -L "$gitlink_path" ]] \
            || fail "$name gitlink is not an uninitialized directory: $tree_path"
          if ! gitlink_contents="$(find "$gitlink_path" -mindepth 1 -print -quit)"; then
            fail "$name gitlink contents could not be inspected: $tree_path"
          fi
          [[ -z "$gitlink_contents" ]] \
            || fail "$name gitlink must remain uninitialized: $tree_path"
        fi
        ;;
      *) fail "$name locked tree contains unsupported entry mode: $tree_path" ;;
    esac
    [[ "$tree_object" =~ ^[0-9a-f]{40,64}$ ]] \
      || fail "$name locked tree contains an invalid object id: $tree_path"
  done <"$tree_rows"

  if ! git -C "$destination" archive --format=tar "$commit" >"$archive_file"; then
    fail "$name locked tree archive could not be created"
  fi
  if ! tar -xf "$archive_file" -C "$expected_tree"; then
    fail "$name locked tree archive could not be extracted"
  fi
  if ! cp -a "$destination/." "$actual_tree"; then
    fail "$name working tree could not be copied for verification"
  fi
  if ! rm -rf "$actual_tree/.git"; then
    fail "$name copied git metadata could not be removed"
  fi
  if ! git -c core.fileMode=true diff --no-index --no-ext-diff --quiet \
    "$expected_tree" "$actual_tree"; then
    fail "$name working tree bytes or modes do not match the locked commit"
  fi
  if ! rm -rf "$verification_root"; then
    fail "$name verification directory could not be removed"
  fi
}

row_count=0
while IFS=$'\t' read -r name repository commit; do
  row_count=$((row_count + 1))
  case "$name:$repository:$commit" in
    "openzeppelin-contracts:https://github.com/OpenZeppelin/openzeppelin-contracts.git:5fd1781b1454fd1ef8e722282f86f9293cacf256" | \
      "forge-std:https://github.com/foundry-rs/forge-std.git:bf647bd6046f2f7da30d0c2bf435e5c76a780c1b") ;;
    *) fail "dependency lock entry is not allowlisted: $name" ;;
  esac
done <"$lock_rows"
[[ $row_count -eq 2 ]] || fail "dependency lock row count mismatch"

if ! mkdir -p "$lib_dir"; then
  fail "could not create dependency directory"
fi
if ! staging="$(mktemp -d "$lib_dir/.bootstrap.XXXXXX")"; then
  fail "could not create dependency staging directory"
fi

while IFS=$'\t' read -r name repository commit; do
  destination="$lib_dir/$name"
  if [[ -e "$destination" ]]; then
    verify_checkout "$name" "$repository" "$commit" "$destination"
    continue
  fi

  checkout="$staging/$name"
  if ! git init --quiet "$checkout"; then
    fail "could not initialize checkout for $name"
  fi
  if ! git -C "$checkout" remote add origin "$repository"; then
    fail "could not configure repository for $name"
  fi
  if ! git -C "$checkout" fetch --quiet --depth 1 origin "$commit"; then
    fail "could not fetch locked revision for $name"
  fi
  if ! fetched_commit="$(git -C "$checkout" rev-parse FETCH_HEAD 2>/dev/null)"; then
    fail "$name fetched revision could not be read"
  fi
  [[ "$fetched_commit" == "$commit" ]] || fail "$name fetched revision mismatch"
  if ! git -C "$checkout" checkout --quiet --detach "$commit"; then
    fail "could not check out locked revision for $name"
  fi
  verify_checkout "$name" "$repository" "$commit" "$checkout"
done <"$lock_rows"

while IFS=$'\t' read -r name _repository _commit; do
  destination="$lib_dir/$name"
  if [[ ! -e "$destination" ]]; then
    [[ -d "$staging/$name" ]] || fail "$name staged checkout is missing"
    if ! mv "$staging/$name" "$destination"; then
      fail "could not install $name checkout"
    fi
  fi
done <"$lock_rows"

while IFS=$'\t' read -r name repository commit; do
  verify_checkout "$name" "$repository" "$commit" "$lib_dir/$name"
done <"$lock_rows"

if [[ -n "$lock_rows" ]]; then
  if ! rm -f "$lock_rows"; then
    fail "could not remove lock parse file"
  fi
  lock_rows=""
fi
if [[ -n "$staging" ]]; then
  if ! rm -rf "$staging"; then
    fail "could not remove dependency staging directory"
  fi
  staging=""
fi
trap - EXIT
printf 'Dependencies verified from %s\n' "$lock_file"
