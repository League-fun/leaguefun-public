# shellcheck shell=bash
# The Solana program the signoff's core lane built, handed to the stack's
# solana-deploy so one signoff compiles it once.
#
# The tools container and the stack build into separate target volumes
# (dev/stack-isolation-test.sh), so the handoff is a tarball in the bind
# mount. It is keyed by a hash of every source the build reads; a false miss
# only rebuilds. Run from the repository root.

LF_SOLANA_PREBUILT=dev/.solana-prebuilt.tgz

lf_solana_sha256() { sha256sum 2>/dev/null || shasum -a 256; }

lf_solana_source_hash() {
  local f
  find packages/solana dev/solana-toolchain.json dev/install-solana-toolchain.sh \
    \( -path packages/solana/target -o -path packages/solana/deployments \
    -o -path packages/solana/.anchor -o -name node_modules -o -name .turbo \
    -o -name coverage -o -name test-results \) -prune -o -type f -print0 \
    | LC_ALL=C sort -z \
    | while IFS= read -r -d '' f; do
        printf '%s %s\n' "$f" "$(lf_solana_sha256 < "$f" | cut -d' ' -f1)"
      done \
    | lf_solana_sha256 | cut -d' ' -f1
}

# After a successful `pnpm --dir packages/solana build`, with the tree unchanged since.
lf_solana_prebuilt_save() {
  local hash
  rm -f "$LF_SOLANA_PREBUILT.sha"
  hash="$(lf_solana_source_hash)" || return 1
  tar -czf "$LF_SOLANA_PREBUILT" -C packages/solana \
    target/deploy target/idl target/types || return 1
  printf '%s\n' "$hash" > "$LF_SOLANA_PREBUILT.sha"
}

# Restores the artifacts into packages/solana/target when they match the sources.
lf_solana_prebuilt_restore() {
  local saved now
  if [ ! -f "$LF_SOLANA_PREBUILT" ]; then
    echo "solana prebuilt: none saved" >&2
    return 1
  fi
  saved="$(cat "$LF_SOLANA_PREBUILT.sha" 2>/dev/null)"
  now="$(lf_solana_source_hash)"
  if [ "$saved" != "$now" ]; then
    echo "solana prebuilt: sources differ (saved ${saved:-none}, now $now)" >&2
    return 1
  fi
  tar -xzf "$LF_SOLANA_PREBUILT" -C packages/solana
}
