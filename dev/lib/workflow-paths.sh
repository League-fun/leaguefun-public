# shellcheck shell=bash
# A workflow's push.paths filter, read the one way every script here reads it.

# lf_workflow_push_paths <workflow file>
# Prints one pattern per line. A line in the block with any other shape prints
# as "BAD-SHAPE <line>" and ends the list, because a reader that skipped it
# would report the entry as absent. So does a pattern using `?`, `[...]` or a
# leading `!`, which lf_path_matches does not implement.
lf_workflow_push_paths() {
  awk '
    /^  push:$/                 { push = 1; next }
    push && /^    paths:$/      { in_paths = 1; next }
    in_paths && /^ *#/          { next }
    in_paths && /^      - /     {
      line = $0; sub(/^      - /, "", line)
      if (line ~ /^'\''[^'\''?![]+'\''$/) { gsub(/'\''/, "", line); print line }
      else { print "BAD-SHAPE " $0; exit }
      next
    }
    in_paths                    { exit }
  ' "$1"
}

# lf_path_matches <path> <pattern>
# GitHub's filter semantics: `*` stops at `/`, `**` crosses it.
lf_path_matches() {
  local re
  re="$(printf '%s' "$2" | sed -e 's/[].[^$+?(){}|\\]/\\&/g' \
    -e 's/\*\*/__DSTAR__/g' -e 's/\*/[^\/]*/g' -e 's/__DSTAR__/.*/g')"
  [[ $1 =~ ^${re}$ ]]
}
