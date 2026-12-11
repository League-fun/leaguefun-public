#!/usr/bin/env bash
# The bindings stamp, asserted with a fake `go` and `abigen`:
# dev/lib/bindings.sh regenerates when an input or an output moved, and only then.
#
#   ./dev/bindings-test.sh
#
# A wrong skip compiles the API against stale bindings. Runs on every signoff
# from dev/ci-local.sh, in well under a second.
set -euo pipefail
cd "$(dirname "$0")/.."
. dev/lib/bindings.sh

TMP="$(mktemp -d "${TMPDIR:-/tmp}/lf-bindings-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

# The fake `go generate` writes outputs derived from the ABIs and counts runs.
mkdir -p "$TMP/bin" "$TMP/pkg"
cat > "$TMP/bin/go" <<'EOF'
#!/bin/sh
echo run >> "$LF_TEST_RUNS"
cat gateway.abi > gateway.go
cat erc20.abi > erc20.go
EOF
cat > "$TMP/bin/abigen" <<'EOF'
#!/bin/sh
echo "abigen version $LF_TEST_ABIGEN"
EOF
chmod +x "$TMP/bin/go" "$TMP/bin/abigen"
export PATH="$TMP/bin:$PATH" LF_TEST_RUNS="$TMP/runs" LF_TEST_ABIGEN=1.0
P="$TMP/pkg"
echo A > "$P/gateway.abi"
echo E > "$P/erc20.abi"
printf '//go:generate abigen --abi gateway.abi\n' > "$P/client.go"
: > "$LF_TEST_RUNS"

runs() { wc -l < "$LF_TEST_RUNS" | tr -d ' '; }
# expect <name> <generates|skips>
expect() {
  local before after got
  before="$(runs)"
  lf_bindings_ensure "$P" >/dev/null
  after="$(runs)"
  got=skips
  [ "$after" != "$before" ] && got=generates
  if [ "$got" = "$2" ]; then ok "$1 $2"; else bad "$1: want $2, got $got"; fi
}

echo "bindings stamp:"
expect "a fresh tree" generates
expect "an unchanged tree" skips
echo B > "$P/gateway.abi"
expect "a changed ABI" generates
printf '//go:generate abigen --abi gateway.abi --type G\n' > "$P/client.go"
expect "a changed directive" generates
export LF_TEST_ABIGEN=1.1
expect "a new abigen" generates
expect "the same abigen again" skips
rm "$P/erc20.go"
expect "a missing output" generates
# Another tool regenerates from other ABIs, then the ABI returns: the outputs
# no longer match the stamp, so this must regenerate.
echo C > "$P/gateway.go"
expect "outputs rewritten elsewhere" generates
if [ "$(cat "$P/gateway.go")" = B ]; then ok "the outputs match the ABI again"; else bad "stale gateway.go"; fi

if [ "$FAIL" = 0 ]; then printf '\033[1;32mbindings stamp: all good\033[0m\n'; exit 0; fi
printf '\033[1;31mbindings stamp: FAILURES above\033[0m\n' >&2
exit 1
