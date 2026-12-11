#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

pins=dev/solana-toolchain.json

# The validator/deployment lifecycle uses real kernel file locks and owned
# process groups. These are image/runner system commands, not npm packages.
for lifecycle_command in flock setsid timeout realpath; do
  command -v "$lifecycle_command" >/dev/null || {
    printf 'Missing Solana lifecycle command: %s. Use the pinned tools image.\n' "$lifecycle_command" >&2
    exit 1
  }
done
minimum_glibc="$(jq -er '.minimumGlibc' "$pins")"
actual_glibc="$(getconf GNU_LIBC_VERSION | awk '{print $2}')"
dpkg --compare-versions "$actual_glibc" ge "$minimum_glibc" || {
  printf 'Solana tooling requires glibc >= %s; found %s.\n' "$minimum_glibc" "$actual_glibc" >&2
  exit 1
}
rust="$(jq -er '.rust' "$pins")"
anchor="$(jq -er '.anchor' "$pins")"
solana="$(jq -er '.solana' "$pins")"
sbf="$(jq -er '.cargoBuildSbf' "$pins")"
audit="$(jq -er '.cargoAudit' "$pins")"
platform="$(jq -er '.platformTools' "$pins")"

expect_line() {
  local name="$1" expected="$2" actual="$3"
  if ! grep -Fxq -- "$expected" <<< "$actual"; then
    printf '%s mismatch: expected %s, got %s\n' "$name" "$expected" "$actual" >&2
    exit 1
  fi
}

expect_line Rust "$rust" "$(rustc --version | awk '{print $2}')"
expect_line Anchor "anchor-cli $anchor" "$(anchor --version)"
expect_line Solana "$solana" "$(solana --version | awk '{print $2}')"
expect_line validator "$solana" "$(solana-test-validator --version | awk '{print $2}')"
expect_line SBF "cargo-build-sbf $sbf" "$(cargo build-sbf --version)"
expect_line RustSec "cargo-audit-audit $audit" "$(cargo audit --version)"
expect_line platform-tools "platform-tools $platform" "$(cargo build-sbf --version)"
test -x "$HOME/.cache/solana/$platform/platform-tools/rust/bin/rustc"
test -x "$HOME/.cache/solana/$platform/platform-tools/llvm/bin/clang"

declared_rust="$(sed -nE 's/^channel = "([^"]+)"/\1/p' packages/solana/rust-toolchain.toml | tr -d '\r')"
declared_anchor="$(sed -nE 's/^anchor_version = "([^"]+)"/\1/p' packages/solana/Anchor.toml | tr -d '\r')"
declared_solana="$(sed -nE 's/^solana_version = "([^"]+)"/\1/p' packages/solana/Anchor.toml | tr -d '\r')"
expect_line rust-toolchain.toml "$rust" "$declared_rust"
expect_line Anchor.toml "$anchor" "$declared_anchor"
expect_line Anchor.toml "$solana" "$declared_solana"
printf 'Solana toolchain and package pins agree.\n'
