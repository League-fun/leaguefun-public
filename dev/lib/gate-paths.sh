# shellcheck shell=bash disable=SC2034  # read by dev/ci-local.sh and dev/gate-paths-test.sh
# The pathspecs each change gate in dev/ci-local.sh diffs against its base.
# They live here so dev/gate-paths-test.sh tests the sets the gate uses.

GO_PATHS=(apps/api "**/*.go" go.mod go.sum)
TS_PATHS=(apps packages "*.json" "*.ts" pnpm-lock.yaml pnpm-workspace.yaml)
SOL_PATHS=(packages/contracts)
DEPS_PATHS=(package.json "*/package.json" "**/package.json" pnpm-lock.yaml pnpm-workspace.yaml apps/api/go.mod apps/api/go.sum packages/solana/Cargo.lock packages/solana/Cargo.toml dev/solana-toolchain.json)
# Everything that is NOT documentation. The e2e suite is gated on this rather
# than on a list of source paths: a change outside docs/ can reach the money
# path through almost anything, so the safe test is "did anything but prose
# move", not "did one of these directories move".
CODE_PATHS=(":(exclude)*.md" ":(exclude)docs/**" ":(exclude).claude/**")
# What the browser suite can see. Narrower than CODE_PATHS on purpose: it drives
# the web app's own UI, so a change confined to the contracts or to the Go
# scheduler cannot alter what a player sees on the leagues grid. packages/tokens
# is in the list because a token IS the layout — the bug this suite was written
# for was a design-token change (the glass pass) breaking a modal.
# dev/lib/container.sh, dev/lib/e2e-stack.sh and the compose files are in the
# list because they decide whether the browser suite can REACH the stack at
# all (the forwarders, the ports override, the boot) — a change there with
# only the API suite running would report green without ever opening a page.
# dev/up.sh, dev/down.sh and dev/entrypoints are on the same path: up.sh adds
# the ports override and drops --build, and configgen.sh writes the VITE_*
# addresses the browser dials. A Markdown file is prose, as in CODE_PATHS.
WEB_PATHS=(":(exclude)*.md" apps/web packages/ui packages/tokens packages/core dev/e2e-web.sh dev/e2e-all.sh dev/lib/e2e-web.sh dev/lib/e2e-stack.sh dev/lib/container.sh dev/compose.yaml dev/compose.ports.yaml dev/up.sh dev/down.sh dev/entrypoints pnpm-lock.yaml)
# What the dual-chain suite can see: everything CODE_PATHS sees except the
# surfaces only a browser reads. The suite drives the API, the scheduler and
# both chains, and no player UI. packages/core stays in because the boot's
# playseed (apps/api/tests/src/playseed.ts) imports it.
CHAIN_PATHS=("${CODE_PATHS[@]}" ":(exclude)apps/web/**" ":(exclude)apps/admin/**" ":(exclude)apps/docs/**" ":(exclude)packages/ui/**" ":(exclude)packages/tokens/**" ":(exclude)dev/e2e-web.sh" ":(exclude)dev/lib/e2e-web.sh")
