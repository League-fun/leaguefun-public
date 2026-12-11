#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

expected="$(jq -er '.cargoAudit' dev/solana-toolchain.json)"
actual="$(cargo audit --version)"
[[ "$actual" == "cargo-audit-audit $expected" ]] || {
  printf 'Expected cargo-audit-audit %s; found %s. Rebuild the tools image.\n' "$expected" "$actual" >&2
  exit 1
}
test -s packages/solana/Cargo.lock

# The Rust advisories this gate accepts. Each one has a trace and a removal
# condition, as accepted_advisories() in dev/ci-local.sh has for Go and npm.
# dev/lib/rust-advisory-report.py warns when an entry is stale or its fix can
# be taken.
accepted_rust_advisories() {
  # RUSTSEC-2026-0620 — curve25519-dalek 1.1.0 to 5.0.0 can compute a wrong
  # scalar multiplication on the AVX-512 backend.
  #
  # THERE IS NO FIX THIS LOCK CAN TAKE. The only patched line is 5.1.0. The
  # 4.1.3 copy comes through solana-address 2.7.0, solana-curve25519 3.1.14,
  # solana-zk-sdk 4.0.0 and spl-token-confidential-transfer-proof-generation
  # 0.5.1. Each one requires curve25519-dalek 4.
  #
  # NO BUILD HERE SELECTS THAT BACKEND. On 4.0.0 to 4.1.3, the AVX-512
  # backend runs only in a build made with a nightly rustc, on a CPU with
  # avx512ifma and avx512vl. packages/solana/rust-toolchain.toml pins stable
  # 1.91.1 for host builds. The program builds for SBF, which is not x86_64.
  #
  # Accepted 2026-11-30.
  # REMOVE WHEN: `cargo audit` no longer lists RUSTSEC-2026-0620, because the
  # Solana crates move to curve25519-dalek >= 5.1.0.
  echo 'RUSTSEC-2026-0620'
}

accepted=()
while read -r id; do accepted+=("$id"); done < <(accepted_rust_advisories)

# Warn when an accepted entry is stale or its fix can now be taken. This run
# has no ignores, so the report sees every finding. It never fails the gate:
# that is the run below, which must run even when the report breaks.
python3 dev/lib/rust-advisory-report.py \
  <(cargo audit --json --file packages/solana/Cargo.lock 2>/dev/null || true) \
  "${accepted[@]}" >&2 \
  || echo "WARN the Rust advisory report failed, so accepted advisories are not checked." >&2

ignore=()
for id in "${accepted[@]}"; do ignore+=(--ignore "$id"); done
exec cargo audit --file packages/solana/Cargo.lock "${ignore[@]}"
