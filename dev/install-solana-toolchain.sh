#!/usr/bin/env bash
set -euo pipefail

pins="${1:?pass the toolchain pin file}"
prefix="${LF_SOLANA_TOOLS_PREFIX:-/opt/leaguefun-solana}"
export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$prefix/bin:$PATH"
machine="$(uname -m)"
case "$machine" in
  x86_64 | aarch64) ;;
  *)
    printf 'No Solana toolchain path for %s.\n' "$machine" >&2
    exit 1
    ;;
esac
minimum_glibc="$(jq -er '.minimumGlibc' "$pins")"
actual_glibc="$(getconf GNU_LIBC_VERSION | awk '{print $2}')"
dpkg --compare-versions "$actual_glibc" ge "$minimum_glibc" || {
  printf 'Solana release binaries need glibc >= %s; found %s.\n' "$minimum_glibc" "$actual_glibc" >&2
  exit 1
}

# Keyed by checksum, so a cached file is only ever the exact bytes pinned.
fetch_checked() {
  local url="$1" expected="$2" destination="$3" cached="$build_cache/downloads/$2"
  if ! printf '%s  %s\n' "$expected" "$cached" | sha256sum -c --status - 2>/dev/null; then
    install -d "$build_cache/downloads"
    curl -fLS --progress-bar --retry 5 --retry-all-errors --connect-timeout 20 "$url" -o "$cached.part"
    printf '%s  %s\n' "$expected" "$cached.part" | sha256sum -c -
    mv "$cached.part" "$cached"
  fi
  cp "$cached" "$destination"
}

# Git verifies the fetched objects against the commit hash, so the pin is the checksum.
checkout_commit() {
  local repository="$1" commit="$2" destination="$3"
  [[ "$(git -C "$destination" rev-parse HEAD 2>/dev/null)" == "$commit" ]] && return
  rm -rf -- "$destination"
  git init -q "$destination"
  git -C "$destination" fetch -q --depth 1 "https://github.com/$repository" "$commit"
  git -C "$destination" checkout -q --detach FETCH_HEAD
  [[ "$(git -C "$destination" rev-parse HEAD)" == "$commit" ]]
}

scratch="$(mktemp -d /tmp/leaguefun-solana-tools.XXXXXX)"
# The Dockerfile mounts a BuildKit cache here; it is not part of the image.
build_cache="${LF_SOLANA_BUILD_CACHE:-$scratch}"
# Build-only toolchains and crates live in the cache, never in the image.
cached_rustup="$build_cache/rustup"
install -d "$build_cache/cargo-registry" "${CARGO_HOME:-$HOME/.cargo}"
ln -sfn "$build_cache/cargo-registry" "${CARGO_HOME:-$HOME/.cargo}/registry"
trap 'rm -rf -- "$scratch"; rm -f -- "${CARGO_HOME:-$HOME/.cargo}/registry"' EXIT
rust="$(jq -er '.rust' "$pins")"
rustup="$(jq -er '.rustup' "$pins")"
anchor="$(jq -er '.anchor' "$pins")"
solana="$(jq -er '.solana' "$pins")"
sbf="$(jq -er '.cargoBuildSbf' "$pins")"
audit="$(jq -er '.cargoAudit' "$pins")"
platform="$(jq -er '.platformTools' "$pins")"
architecture="$(jq -er --arg m "$machine" '.[$m].triple' "$pins")"

fetch_checked \
  "https://static.rust-lang.org/rustup/archive/$rustup/$architecture/rustup-init" \
  "$(jq -er --arg m "$machine" '.[$m].rustupSha256' "$pins")" "$scratch/rustup-init"
chmod 0755 "$scratch/rustup-init"
RUSTUP_HOME="$cached_rustup" "$scratch/rustup-init" -y --no-modify-path --profile minimal --default-toolchain none
# rustup writes a toolchain's update hash last, so a toolchain an interrupted
# build left half-installed in the cache has none and is installed again.
cached_toolchain() { # name [install args]: install into the cache unless it is complete
  [ -f "$cached_rustup/update-hashes/$1-$architecture" ] ||
    RUSTUP_HOME="$cached_rustup" rustup toolchain install --force --profile minimal "$@"
}
cached_toolchain "$rust"
RUSTUP_HOME="$cached_rustup" rustup component add --toolchain "$rust" rustfmt clippy
# The image's default toolchain is a copy of the cached one.
install -d "$HOME/.rustup/toolchains"
rm -rf -- "$HOME/.rustup/toolchains/$rust-$architecture"
cp -a "$cached_rustup/toolchains/$rust-$architecture" "$HOME/.rustup/toolchains/"
install -d "$HOME/.rustup/update-hashes"
cp "$cached_rustup/update-hashes/$rust-$architecture" "$HOME/.rustup/update-hashes/"
rustup default "$rust-$architecture"
install -d "$prefix/bin"

if [[ "$machine" == x86_64 ]]; then
  fetch_checked \
    "https://github.com/otter-sec/anchor/releases/download/v$anchor/anchor-$anchor-$architecture" \
    "$(jq -er '.x86_64.anchorSha256' "$pins")" "$scratch/anchor"
  install -m 0755 "$scratch/anchor" "$prefix/bin/anchor"

  fetch_checked \
    "https://github.com/anza-xyz/agave/releases/download/v$solana/solana-release-$architecture.tar.bz2" \
    "$(jq -er '.x86_64.solanaSha256' "$pins")" "$scratch/solana.tar.bz2"
  tar -xjf "$scratch/solana.tar.bz2" -C "$prefix" --strip-components=1
else
  # Anchor and Agave publish no Linux ARM binaries; build the pinned commits
  # with the compiler each release used.
  anchor_rust="$(jq -er '.source.anchorRust' "$pins")"
  solana_rust="$(jq -er '.source.solanaRust' "$pins")"
  cached_toolchain "$anchor_rust"
  cached_toolchain "$solana_rust"
  target_root="$build_cache"
  # A stable source path keeps Cargo fingerprints valid across image rebuilds.
  source_root="$target_root/src"

  checkout_commit "$(jq -er '.source.anchorRepository' "$pins")" \
    "$(jq -er '.source.anchorCommit' "$pins")" "$source_root/anchor"
  # Anchor's commit declares no Rust toolchain, so unlike Agave there is no
  # file to check anchorRust against; it comes from the release binary.
  RUSTUP_HOME="$cached_rustup" CARGO_TARGET_DIR="$target_root/anchor" cargo "+$anchor_rust" build \
    --manifest-path "$source_root/anchor/Cargo.toml" --release --locked --package anchor-cli
  install -m 0755 "$target_root/anchor/release/anchor" "$prefix/bin/anchor"

  checkout_commit "$(jq -er '.source.solanaRepository' "$pins")" \
    "$(jq -er '.source.solanaCommit' "$pins")" "$source_root/agave"
  declared="$(sed -nE 's/^channel = "([^"]+)"/\1/p' "$source_root/agave/rust-toolchain.toml")"
  [[ "$declared" == "$solana_rust" ]] || {
    printf 'Agave declares Rust %s; the pin says %s.\n' "$declared" "$solana_rust" >&2
    exit 1
  }
  # --workspace matches scripts/cargo-install-all.sh, which relies on it for feature unification.
  (cd "$source_root/agave" && RUSTUP_HOME="$cached_rustup" CARGO_TARGET_DIR="$target_root/agave" cargo "+$solana_rust" build \
    --release --locked --workspace --bin solana --bin solana-keygen --bin solana-test-validator)
  for bin in solana solana-keygen solana-test-validator; do
    install -m 0755 "$target_root/agave/release/$bin" "$prefix/bin/$bin"
  done
fi
anchor --version | grep -Fx "anchor-cli $anchor"
solana --version | grep -F "solana-cli $solana "
solana-test-validator --version | grep -F "$solana"

cargo install --locked --jobs 2 --target-dir "$build_cache/cargo-install" --version "$sbf" cargo-build-sbf
cargo install --locked --jobs 2 --target-dir "$build_cache/cargo-install" --version "$audit" cargo-audit
fetch_checked \
  "https://github.com/anza-xyz/platform-tools/releases/download/$platform/platform-tools-linux-$machine.tar.bz2" \
  "$(jq -er --arg m "$machine" '.[$m].platformToolsSha256' "$pins")" "$scratch/platform-tools.tar.bz2"
install -d "$HOME/.cache/solana/$platform/platform-tools"
tar -xjf "$scratch/platform-tools.tar.bz2" -C "$HOME/.cache/solana/$platform/platform-tools"
cargo build-sbf --install-only --tools-version "$platform"

rustc --version | grep -F "rustc $rust "
anchor --version | grep -Fx "anchor-cli $anchor"
solana --version | grep -F "solana-cli $solana "
solana-test-validator --version | grep -F "$solana"
solana-keygen --version | grep -F "$solana"
cargo build-sbf --version | grep -Fx "cargo-build-sbf $sbf"
# The Cargo subcommand has a different display name from the standalone binary.
audit_version="$(cargo audit --version)"
printf '%s\n' "$audit_version"
[[ "$audit_version" == "cargo-audit-audit $audit" ]]
