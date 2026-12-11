# shellcheck shell=bash
# The Go contract bindings, generated only when an input or an output moved.
#
# The stamp also hashes the outputs. Another tool (dev/ci-local.sh, the stack's
# `bindings` one-shot) can regenerate them from other ABIs without writing the
# stamp, and an inputs-only stamp would then skip a stale pair.

lf_sha256() { sha256sum 2>/dev/null || shasum -a 256; }

lf_bindings_digest() { # pkg_dir
  (
    cd "$1" || exit 1
    {
      cat gateway.abi erc20.abi
      grep -h '^//go:generate' ./*.go
      abigen --version
      cat gateway.go erc20.go
    } 2>/dev/null | lf_sha256 | cut -d' ' -f1
  )
}

lf_bindings_ensure() { # pkg_dir
  local dir="$1" stamp="$1/.bindings.stamp"
  if [ -f "$dir/gateway.go" ] && [ -f "$dir/erc20.go" ] \
    && [ "$(cat "$stamp" 2>/dev/null)" = "$(lf_bindings_digest "$dir")" ]; then
    echo "[bindings] up to date"
    return 0
  fi
  echo "[bindings] generating (abigen)"
  (cd "$dir" && go generate .) || return 1
  lf_bindings_digest "$dir" > "$stamp"
}
