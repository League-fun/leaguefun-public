#!/usr/bin/env bash
# Invariant 3 enforcement: no hex colors and no inline styles in TSX.
# Same ban as apps/web/scripts/check-style.sh, scoped to the admin SPA.
# Tokens only (@leaguefun/tokens).
set -euo pipefail

repo_root="$(cd "$(dirname "$0")/../../.." && pwd)"
targets=(
  "$repo_root/apps/admin/src"
)

pattern='style=\{\{|#[0-9a-fA-F]{3,6}\b'

# Whole-line comments are not violations; trailing ones still are. See
# apps/web/scripts/check-style.sh for why the distinction matters.
comment_line='^[^:]*:[0-9]+:[[:space:]]*(//|/\*|\*)'
violations="$(grep -rnE --include='*.tsx' "$pattern" "${targets[@]}" | grep -vE "$comment_line" || true)"

if [ -n "$violations" ]; then
  echo "check-style: hex colors / inline styles are banned in TSX — use @leaguefun/tokens:" >&2
  echo "$violations" >&2
  exit 1
fi

echo "check-style: OK (no hex colors or inline styles in TSX)"
