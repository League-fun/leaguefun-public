# League.fun

Fantasy sports for crypto. Draft a team of coins, compete head-to-head, win USDC on Base or Solana.

A league lives on one chain, and its money stays there. There is no bridge and no shared balance. [`docs/DEPLOY.md`](docs/DEPLOY.md) §9 lists the chains each environment serves.

Monorepo: web app (`apps/web`), Go backend (`apps/api`), Foundry contracts (`packages/contracts`), Solana program (`packages/solana`), shared logic (`packages/core`), design system (`packages/tokens`, `packages/ui`).

## Quick start

**Docker is the only TOOLCHAIN you install.** No Node, no Go, no foundry, no
Python on your machine — the whole stack runs in containers. You do need a bash
to launch it: macOS and Linux have one, and on Windows that means Git Bash or
WSL, because `dev/up.sh` is a bash script and Docker Desktop ships no shell.

```bash
./dev/up.sh        # anvil + Solana validator + contracts + program + postgres + api + scheduler + web + admin
```

Runs on Windows, macOS and Linux alike. **Use this rather than a bare
`docker compose up`**: every boot must start from an empty database, because the
Gateway is redeployed fresh each time and surviving `leagues.contract_league_id`
rows then point at a chain that no longer exists — a stack that looks green and
serves leagues nobody can join. `docker compose up` cannot express that purge,
so `dev/up.sh` does it and then hands over to compose.

`./dev/down.sh` tears everything down; `--purge` also drops the database.
`./dev/up.sh --keep-db` keeps it, for reading rows from a previous run.

New here? **[`LOCAL.md`](LOCAL.md)** is the full guide: which env vars are
optional and what each unlocks, how to play the whole game locally with free
USDC and skippable time, and how to get a change merged.

## Verifying

Everything runs in the `tools` container, which carries the same pinned
toolchain as CI. Prefix with `docker compose -f dev/compose.yaml run --rm tools`:

| Command | What it covers | When |
|---|---|---|
| `… run --rm tools pnpm check` | typecheck + lint + unit tests, every package | Constantly. CI runs exactly this, and so does the pre-push hook. |
| `… -p leaguefun-e2e … dev/e2e.sh` | the API end-to-end suite against a freshly booted stack | After touching the money path. |
| `… -p leaguefun-e2e … dev/e2e-chains.sh` | the dual-chain suite: the Base and Solana money paths, and one chain paying while the other is down | After touching settlement or either chain. |
| `… -p leaguefun-e2e … dev/ci-local.sh` | all six CI jobs **plus** the API, browser, and dual-chain suites | Whenever you want the full picture without touching GitHub. |
| `… -p leaguefun-e2e … dev/signoff.sh` | the above, then records it on the PR and writes the coverage table into the PR body | ~~**Required before a PR is ready for review.**~~ **Required before a PR merges.** |
| `… -p leaguefun-e2e … dev/e2e-soak.sh` | the e2e suite N times, keeping logs from the first failure | Chasing an intermittent failure. |

Anything that BOOTS the stack needs its own compose project (`-p leaguefun-e2e`),
or `docker compose down` inside it removes the container it is running in:

```bash
dev/signoff.sh   # on the host: waits for a quiet machine, then runs in the tools container
```

`dev/signoff.sh` talks to GitHub. On the host it takes `GH_TOKEN` from
`gh auth token`. Without `gh` on the host, run `gh auth login` once inside the
container. Its config persists in a volume.

CI runs on pushes to `main` only, so a branch push produces no checks. Verification
happens locally and is recorded on the PR as a `signoff` status via
[gh-signoff](https://github.com/basecamp/gh-signoff).

~~**No PR goes ready for review, and nothing merges, without a signoff.**~~
**A PR opens ready for review before its signoff. Nothing merges without a
green `signoff` and `signoff/e2e`** (`docs/DECISIONS.md`, 2026-11-03). A signoff
is bound to a commit SHA, so rebasing or amending means running `dev/signoff.sh`
again. The separate `signoff/e2e` status exists because no PR-triggered CI runs
that suite: `.github/workflows/e2e.yml` can (it boots the whole stack on a
runner) but is `workflow_dispatch` only, currently fails on the runner's disk,
and is not a required check, so on a PR the signoff is the only record that the
money path was exercised end to end.

Every PR body also carries this commit's coverage, spliced in by the same script
between the markers `.github/pull_request_template.md` provides — measured, not
typed, and re-measured on whatever commit gets signed off.

Start with `LOCAL.md` to run it, `docs/NIGHTLOG.md` for what happened most
recently, the open issues for what is left, and `docs/CUTOVER.md` for how v2
reaches production. See `CLAUDE.md` for the rules and `docs/` for product and
tech requirements.
