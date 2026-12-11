#!/usr/bin/env bash
# Does the Rust advisory report warn when an accepted entry needs a person?
#
#   ./dev/rust-advisories-test.sh
#
# dev/lib/rust-advisory-report.py runs against a fixture `cargo audit --json`
# and a fixture crates.io on disk, at a fixed time. Runs on every signoff from
# dev/ci-local.sh, in about a second, with no network.
set -euo pipefail
cd "$(dirname "$0")/.."

TMP="$(mktemp -d "${TMPDIR:-/tmp}/rust-advisories-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()  { printf '\033[1;32m  ok\033[0m   %s\n' "$*"; }
bad() { printf '\033[1;31m  FAIL\033[0m %s\n' "$*"; FAIL=1; }

finding() { # id crate locked patched
  printf '{"advisory":{"id":"%s"},"package":{"name":"%s","version":"%s"},"versions":{"patched":["%s"]}}' "$1" "$2" "$3" "$4"
}
cat >"$TMP/audit.json" <<EOF
{"vulnerabilities":{"list":[
$(finding RUSTSEC-OLD serde_json 1.0.151 '>=1.0.157'),
$(finding RUSTSEC-NEW toml 0.8.1 '>=0.8.5'),
$(finding RUSTSEC-MAJOR curve25519-dalek 4.1.3 '>=5.1.0'),
$(finding RUSTSEC-YANKED base64 0.22.0 '>=0.22.2'),
$(finding RUSTSEC-PRE rustls-webpki 0.103.4 '>=0.103.13, <0.104.0-alpha.1'),
$(finding RUSTSEC-BUILD zstd-sys 2.0.1+zstd.1.5.6 '>=2.0.3'),
$(finding RUSTSEC-ODD odd 1.2.0 '=1.2.3'),
$(finding RUSTSEC-SHORT short 0.7.1 '>=0.7, <0.8'),
$(finding RUSTSEC-MIXED mixed 1.2.0 '>=1.2.3", "=0.8.1')
]},
"warnings":{"unmaintained":[{"advisory":{"id":"RUSTSEC-WARNED"},"package":{"name":"bincode","version":"1.3.3"},"versions":null}],
"unsound":[$(finding RUSTSEC-UNSOUND short 0.7.1 '>=0.7.3')]}}
EOF

crate() { # name, then "version created_at yanked" lines
  local name="$1"; shift
  mkdir -p "$TMP/api/crates/$name"
  printf '%s\n' "$@" | python3 -c '
import json, sys
rows = [l.split() for l in sys.stdin if l.strip()]
print(json.dumps({"versions": [{"num": n, "created_at": t, "yanked": y == "true"} for n, t, y in rows]}))
' >"$TMP/api/crates/$name/versions"
}
# LF_NOW is 2026-12-20. "Old" is more than 4 days before it.
crate serde_json "1.0.158 2026-12-19T00:00:00Z false" "1.0.157 2026-12-07T03:08:15Z false" "1.0.151 2026-07-20T05:54:00Z false"
crate toml "0.8.5 2026-12-18T00:00:00Z false" "0.8.1 2026-01-01T00:00:00Z false"
crate curve25519-dalek "5.1.0 2026-06-01T00:00:00Z false" "4.1.3 2025-06-01T00:00:00Z false"
crate base64 "0.22.2 2026-11-01T00:00:00Z true" "0.22.0 2025-01-01T00:00:00Z false"
crate rustls-webpki "0.103.14-alpha.1 2026-11-02T00:00:00Z false" "0.103.13 2026-11-01T00:00:00Z false" "0.103.4 2025-01-01T00:00:00Z false"
crate zstd-sys "2.0.3+zstd.1.5.7 2026-11-01T00:00:00Z false" "2.0.1+zstd.1.5.6 2025-01-01T00:00:00Z false"
crate odd "1.2.3 2026-11-01T00:00:00Z false" "1.2.0 2025-01-01T00:00:00Z false"
crate short "0.7.3 2026-11-01T00:00:00Z false" "0.7.1 2025-01-01T00:00:00Z false"
crate mixed "1.2.3 2026-11-01T00:00:00Z false" "1.2.0 2025-01-01T00:00:00Z false"

report() {
  LF_CRATES_API="file://$TMP/api" LF_NOW="2026-12-20T00:00:00+00:00" \
    python3 dev/lib/rust-advisory-report.py "$@"
}

rc=0; out="$(report "$TMP/audit.json" RUSTSEC-OLD RUSTSEC-NEW RUSTSEC-MAJOR RUSTSEC-YANKED RUSTSEC-GONE \
  RUSTSEC-PRE RUSTSEC-BUILD RUSTSEC-ODD RUSTSEC-SHORT RUSTSEC-MIXED RUSTSEC-WARNED RUSTSEC-UNSOUND)" || rc=$?

[ "$rc" = 0 ] && ok "exits 0" || bad "exit $rc; the report must never fail the gate"
grep -q 'FIX TAKEABLE for accepted Rust advisory RUSTSEC-OLD: serde_json 1.0.157 is patched, semver-compatible with the locked 1.0.151, .* A manifest pin may need to move first' <<<"$out" \
  && ok "an old, compatible, patched release is takeable" || bad "no takeable line for serde_json 1.0.157: $out"
grep -q 'serde_json 1.0.157 .* A newer 1.0.158 is 1 days old' <<<"$out" \
  && ok "a newer release inside the window is named, not offered" || bad "no newer-release note for 1.0.158: $out"
grep -q 'RUSTSEC-PRE: rustls-webpki 0.103.13 ' <<<"$out" \
  && ok "a range with a pre-release bound parses, and a pre-release is never offered" || bad "rustls-webpki: $out"
grep -q 'RUSTSEC-BUILD: zstd-sys 2.0.3+zstd.1.5.7 ' <<<"$out" \
  && ok "build metadata parses" || bad "zstd-sys: $out"
grep -q 'RUSTSEC-SHORT: short 0.7.3 ' <<<"$out" \
  && ok "two-part bounds such as >=0.7 and <0.8 parse" || bad "short: $out"
grep -q "cannot parse the patched range \['=1.2.3'\] of RUSTSEC-ODD" <<<"$out" \
  && ok "an unknown range form warns instead of going quiet" || bad "no parse warning for RUSTSEC-ODD: $out"
grep -q 'FIX TAKEABLE for accepted Rust advisory RUSTSEC-MIXED: mixed 1.2.3 ' <<<"$out" && ! grep -q 'range.*RUSTSEC-MIXED' <<<"$out" \
  && ok "a known range that matches wins over an unknown one" || bad "RUSTSEC-MIXED: $out"
grep -q 'FIX TAKEABLE for accepted Rust advisory RUSTSEC-UNSOUND: short 0.7.3 ' <<<"$out" \
  && ok "an accepted warning with a patched range gets the takeable check" || bad "RUSTSEC-UNSOUND: $out"
grep -q 'RUSTSEC-NEW' <<<"$out" && bad "toml's only fix is 2 days old: $out" || ok "a fix inside the window is not takeable"
grep -q 'RUSTSEC-MAJOR' <<<"$out" && bad "curve25519-dalek 5.1.0 is outside ^4.1.3: $out" || ok "a fix outside the caret range is not takeable"
grep -q 'RUSTSEC-YANKED' <<<"$out" && bad "base64 0.22.2 is yanked: $out" || ok "a yanked fix is not takeable"
grep -q 'STALE accepted Rust advisory RUSTSEC-GONE' <<<"$out" \
  && ok "an accepted id that cargo audit no longer reports is stale" || bad "no stale line for RUSTSEC-GONE: $out"
[ "$(grep -c STALE <<<"$out")" = 1 ] && ok "only the missing id is stale; an id under warnings is not" || bad "extra stale lines: $out"

rc=0; out="$(report "$TMP/missing.json" RUSTSEC-OLD)" || rc=$?
[ "$rc" = 0 ] && grep -q 'cannot read the cargo audit JSON' <<<"$out" \
  && ok "an unreadable audit warns and exits 0" || bad "unreadable audit: exit $rc, $out"

rc=0; out="$(LF_CRATES_API="file://$TMP/nowhere" LF_NOW="2026-12-20T00:00:00+00:00" \
  python3 dev/lib/rust-advisory-report.py "$TMP/audit.json" RUSTSEC-OLD)" || rc=$?
[ "$rc" = 0 ] && grep -q 'cannot read crates.io for serde_json' <<<"$out" \
  && ok "an unreachable crates.io warns and exits 0" || bad "unreachable crates.io: exit $rc, $out"

mkdir -p "$TMP/paged/crates/serde_json"
echo '{"versions":[],"meta":{"next_page":"?page=2"}}' >"$TMP/paged/crates/serde_json/versions"
rc=0; out="$(LF_CRATES_API="file://$TMP/paged" python3 dev/lib/rust-advisory-report.py "$TMP/audit.json" RUSTSEC-OLD)" || rc=$?
[ "$rc" = 0 ] && grep -q 'cannot read crates.io for serde_json.*one page' <<<"$out" \
  && ok "a paginated version list warns instead of hiding a fix" || bad "paginated list: exit $rc, $out"

# Three accepted ids on one crate; the first has no patched range.
cat >"$TMP/shared.json" <<EOF
{"vulnerabilities":{"list":[
{"advisory":{"id":"RUSTSEC-NOFIX"},"package":{"name":"serde_json","version":"1.0.151"},"versions":{"patched":[]}},
$(finding RUSTSEC-OLD serde_json 1.0.151 '>=1.0.157'),
$(finding RUSTSEC-OLD2 serde_json 1.0.151 '>=1.0.157')
]}}
EOF
rc=0; out="$(LF_CRATES_API="file://$TMP/nowhere" python3 dev/lib/rust-advisory-report.py "$TMP/shared.json" RUSTSEC-NOFIX RUSTSEC-OLD RUSTSEC-OLD2)" || rc=$?
grep -q 'serde_json, so RUSTSEC-OLD is not checked' <<<"$out" && grep -q 'serde_json, so RUSTSEC-OLD2 is not checked' <<<"$out" && ! grep -q 'RUSTSEC-NOFIX is not checked' <<<"$out" \
  && ok "a crates.io failure names each id it leaves unchecked" || bad "shared crate: $out"

rc=0; out="$(LF_CRATES_API="file://$TMP/api" LF_NOW="not-a-date" \
  python3 dev/lib/rust-advisory-report.py "$TMP/audit.json" RUSTSEC-OLD)" || rc=$?
[ "$rc" = 0 ] && grep -q 'the Rust advisory report failed' <<<"$out" \
  && ok "an unexpected error warns and exits 0" || bad "bad LF_NOW: exit $rc, $out"

# The gate itself: a broken report must not stop the final cargo audit.
mkdir "$TMP/stub"
cat >"$TMP/stub/cargo" <<'EOF'
#!/bin/sh
case "$*" in
  "audit --version") echo "cargo-audit-audit $(jq -r .cargoAudit dev/solana-toolchain.json)" ;;
  "audit --json"*) echo '{}' ;;
  *) echo "GATE $*" ;;
esac
EOF
printf '#!/bin/sh\nexit 1\n' >"$TMP/stub/python3"
chmod +x "$TMP/stub/cargo" "$TMP/stub/python3"
rc=0; out="$(PATH="$TMP/stub:$PATH" bash dev/check-rust-advisories.sh 2>&1)" || rc=$?
[ "$rc" = 0 ] && grep -q 'WARN the Rust advisory report failed' <<<"$out" \
  && grep -q '^GATE audit --file packages/solana/Cargo.lock --ignore RUSTSEC-' <<<"$out" \
  && ok "a failed report warns and the gate still runs" || bad "gate after a failed report: exit $rc, $out"

exit "$FAIL"
