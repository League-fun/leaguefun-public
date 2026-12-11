#!/usr/bin/env bash
# Invariant 3 enforcement: no hex colors and no inline styles in TSX.
# Tokens only (@leaguefun/tokens is the single place colors exist).
#
# Targets are DISCOVERED, not listed: every packages/*/src plus apps/web/src.
# A new package is covered the day it appears, without anyone remembering to
# edit this file. packages/tokens is the one exemption — it is the definition
# of the palette, so hex literals there are the point.
#
# apps/admin runs its own copy of this check (separate app, separate owner).
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/../../.." && pwd)"

targets=("$repo_root/apps/web/src")
for src in "$repo_root"/packages/*/src; do
  [ -d "$src" ] || continue
  case "$src" in
    */packages/tokens/src) continue ;;
  esac
  targets+=("$src")
done

# style={{...}} anywhere, or a #rgb/#rrggbb literal.
pattern='style=\{\{|#[0-9a-fA-F]{3,6}\b'

# ...but only in code. Prose sometimes has to name a hex — documenting a
# vendor default we override, say — and banning that just pushes people into
# vaguer comments. Skip lines that are ENTIRELY a comment: leading //, /* or *.
#
# Deliberately NOT stripping trailing comments. Cutting each line at its first
# "//" would also cut "https://...", hiding any hex later on that line — a
# false negative that quietly weakens the ban. So a hex in a trailing comment
# still trips this check; move the note to its own line.
comment_line='^[^:]*:[0-9]+:[[:space:]]*(//|/\*|\*)'
violations="$(grep -rnE --include='*.tsx' "$pattern" "${targets[@]}" | grep -vE "$comment_line" || true)"

if [ -n "$violations" ]; then
  echo "check-style: hex colors / inline styles are banned in TSX — use @leaguefun/tokens:" >&2
  echo "$violations" >&2
  exit 1
fi

echo "check-style: OK (${#targets[@]} source trees scanned, no hex colors or inline styles in TSX)"
