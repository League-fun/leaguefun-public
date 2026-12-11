# shellcheck shell=bash
# The commit dev/ci-local.sh's change gates diff against (issue #415).
#
# lf_gate_base <branch> prints the merge base of HEAD and origin/<branch>, or
# nothing when that commit cannot say what changed: the ref is missing, the
# histories share no commit, or HEAD is already inside the branch. Nothing
# means every gate runs. The last case is a release PR: its head IS the tip of
# main, so a diff against main is empty while every input differs from prod.
lf_gate_base() { # <branch> -> merge base, or nothing
  local ref="origin/$1" base
  git rev-parse --verify --quiet "$ref^{commit}" >/dev/null || return 0
  base="$(git merge-base "$ref" HEAD 2>/dev/null)" || return 0
  [ "$base" = "$(git rev-parse HEAD)" ] && return 0
  printf '%s\n' "$base"
}

# lf_gate_changed <base> <pathspec>... returns 0 when a matching path differs
# from <base>. An empty base or a failed `git diff` also returns 0: an error
# read as "no output" would skip the step, and a skip looks like a pass.
lf_gate_changed() {
  local base="$1" out; shift
  [ -z "$base" ] && return 0
  if ! out="$(git diff --name-only "$base...HEAD" -- "$@" 2>&1)"; then
    printf '\033[33m[ci-local]\033[0m git diff failed for pathspec "%s" — treating as changed.\n' "$*" >&2
    return 0
  fi
  [ -n "$out" ]
}

