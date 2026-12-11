# League.fun monorepo

Fantasy sports for crypto on Base and Solana. Players draft coin teams, pay USDC
entry fees through the Gateway contract on Base or the `leaguefun-solana`
program on Solana, and claim prizes on-chain.

- A league lives on one chain, and its money stays on that chain. There is no
  bridge and no shared balance.
- The Solana mainnet program is deployed (`docs/releases/solana-mainnet.md`).
  Production `GET /chains` lists it after an API deploy with
  `PROD_SOLANA_DEPLOYMENT_JSON` set. The test box serves Base Sepolia and Solana
  devnet (`docs/DEPLOY.md` §9).

Read these before you change behavior:

- `docs/DECISIONS.md`: product calls with dates and names. Read it before you
  "fix" anything to match Figma.
- `docs/WHITEPAPER.md`: how the game works, with a status label per mechanic.
- `docs/PRODUCT.md`: what the product is and wants to be, surveyed from the
  legacy repos.
- `docs/MAINNET.md`: the v1 mainnet-readiness survey. Read `docs/CUTOVER.md`
  first; most of it is closed.
- `docs/PARITY.md`: what v2 keeps, changes and adds versus the deployed backend.
  The cutover SQL is in `apps/api/db/cutover/`.
- `docs/FORWARD-PORTS.md`: what was ported from the legacy repos, and the
  watermark to re-check from.
- `docs/SCHEDULED-LEAGUES.md`: what an operator can set on a scheduled league.
- `docs/SOLANA-MOBILE.md`: the Android app for Seeker and Saga, its signing
  key, and the Solana dApp Store listing.
- `docs/NIGHTLOG.md`: what happened lately. Open issues: what is left to do.

## How to write

All writing follows ASD-STE100 (Simplified Technical English) and the
[Google developer documentation style guide](https://developers.google.com/style).
This covers docs, `CLAUDE.md` files, comments, commit messages, PR bodies, and
session replies. Where they conflict, Google style wins.

- One idea per sentence, 20 words or fewer. Paragraphs of 6 sentences or fewer.
- Active voice, present tense, American spelling, sentence-case headings.
- Use the same word for the same thing every time.
- Use "you", not "we". No idioms or metaphors.
- Do not write "simply", "just", "easy" or "obviously".
- Link text describes the target. Expand an abbreviation the first time.
- Apply the rule to new and edited text. Do not restyle a file only for style.
- Precision wins over length. Split a long sentence; do not drop a fact.
- A doc strikes a superseded line. A `CLAUDE.md` file deletes it: git keeps
  the history (`docs/DECISIONS.md`, 2026-11-03).

## Code comments

- A comment says why, not how. A comment that restates the code is deleted.
- No history in a comment ("used to be", "moved from", "PR #N"). Git has it.
- A dated decision goes in `docs/DECISIONS.md`. A comment about an incident or
  an external contract must cite that entry.
- Keep a comment only for a non-obvious constraint, a rejected alternative, an
  external contract, or a load-bearing invariant.
- Before you cut a comment, check that each fact also lives in code, a test or
  a doc.
- Directive comments are code: `biome-ignore`, `@ts-expect-error`, `//go:`,
  `//nolint`, `v8 ignore`. Leave them.

## Product rules

- Each whitepaper mechanic has a label: Done, Differs, Blocked, Not built or
  Removed. Change the label in the same commit as the code.
- Only the owner changes the whitepaper's intent prose.
- The whitepaper is versioned. Bump `MAJOR.MINOR.PATCH` and add a changelog
  entry that names the PR, in the PR that edits it. Its "How to version this
  document" section has the rules.
- Do not build a credit or budget cap. The founders removed it as an error.
- The founders set no cap on players per league. Merkle settlement loops over
  no players. Legacy Base leagues created before 2026-10-22 pay in a loop that
  the gas limit stops near 700 players (issue #201).
- The founder's answers on GitHub issues are binding. They go into
  `docs/DECISIONS.md`.
- Figma is the design source:
  <https://www.figma.com/design/lsQly7V4KUt33VWKSeGDej/League.fun>. Every
  Figma value goes into `packages/tokens` and nowhere else.
  `packages/tokens/CLAUDE.md` records each token's source.

## Layout

- `apps/web`: Vite + React SPA. UI only, no business logic.
- `apps/admin`: the admin panel.
- `apps/android`: the Android app, a Trusted Web Activity that opens
  `league.fun`. Not a pnpm package. `docs/SOLANA-MOBILE.md` covers it.
- `apps/docs`: the VitePress docs site.
- `apps/maintenance`: the static maintenance page. `dev/maintenance.sh`
  switches it on (`docs/DEPLOY-RUNBOOK.md` §18).
- `apps/api`: Go API, scheduler and on-chain indexer. Change it conservatively.
- `packages/contracts`: Foundry. `Gateway.sol` is a live mainnet UUPS proxy.
- `packages/solana`: Anchor program, deploy scripts, and the dual-chain suite.
- `packages/core`: platform-agnostic TypeScript: API client, queries, domain
  types, HostAdapter. No DOM imports; it must run under Expo.
- `packages/ui`: web React primitives. Tokens only.
- `packages/tokens`: design tokens. The only place colors exist.
- `dev/`: the containerized local stack. `compose.yaml` holds every service;
  `Dockerfile` is the one image and pins the toolchain. Docker is the only
  prerequisite.

## Running and checking

- `LOCAL.md` is the local guide. Keep it in step with `dev/compose.yaml`.
- Real browser login needs both `LF_PRIVY_APP_ID` and
  `LF_PRIVY_VERIFICATION_KEY`.
- Each package has `dev`, `check` (typecheck, lint, unit tests), `test`, and
  `test:cov` where coverage is gated.
- Root `pnpm check` runs everything. CI runs exactly `pnpm check`. They can
  never disagree.
- Run it in the tools container:
  `docker compose -f dev/compose.yaml run --rm tools pnpm check`.
  The pre-push hook runs the same command (`dev/pre-push-check.sh`).
- Three suites need the booted stack and are outside `check`: `apps/api/tests`
  (Deno, API money path), `apps/web` `test:e2e-web` (Playwright), and
  `packages/solana/stack/dual-chain.test.ts`. `dev/e2e-all.sh` runs all three
  on one boot. A signoff skips the dual-chain suite when the diff against main
  (prod for a PR into prod) touches only docs and UI-only apps and packages
  (`CHAIN_PATHS` in `dev/lib/gate-paths.sh`).

### Complexity gate

- `check` fails a TypeScript function with Cognitive Complexity over 30
  (`biome.json`). Refactor it. Do not raise the limit.
- `noExcessiveLinesPerFunction` stays off. It counts comment lines.
- `git grep "biome-ignore lint/complexity/noExcessiveCognitiveComplexity"` is
  the list of exceptions. Each one names why. Adding one is a review decision.

### Biome configuration

`biome.json` cannot hold comments, so this section gives its reasons.

- `noComponentHookFactories` is off for `*.test.ts` and `*.test.tsx`. A test
  defines each harness or global stub once, not once per render. The harness
  keeps its state. Harnesses close over per-test fixtures. Source code stays
  under the rule.
- The Markdown formatter is off. It re-pads tables in three in-scope files, and
  `docs/` is outside Biome's scope. Formatting part of the Markdown adds diffs
  and gives no consistency.

## Agent workflow (owner rules)

- Open a PR for finished work without asking. Open it ready for review, never
  as a draft: Copilot does not review drafts.
- Never merge a PR and never push to `main`. The owner merges.
- Create a branch from `origin/main` with `--no-track`. On its first push,
  push `<branch>:<branch>` by name. Cause: with `push.default=upstream`, a
  branch that tracks `origin/main` pushes to `main`.
- For a task in several parts, ask at the start: one PR, or a stack.
- Default: build the parts in parallel, join them on one branch, and run one
  signoff on the tip.
- Check a running signoff about every minute. Stop it when it is stuck. Kill
  the stuck child container, not the tools container, so the locks release.
- Stop a signoff at the first failed test, even when it is not stuck. Kill
  `dev/signoff.sh` and its `leaguefun-e2e-tools-run-*` container, then
  diagnose. A green signoff needs a clean full run, so the rest of the run
  is wasted.

## Signoff

Nothing merges without a green `signoff` and `signoff/e2e` on the head commit.
A PR opens ready for review before its signoff; its body says when the signoff
is pending. Branch pushes run no CI.

```bash
dev/signoff.sh
```

- Run it on the host. It seeds a new worktree's build caches, runs the
  preflight, and waits while the host load is over 6 tenths of the CPUs
  (`docs/DECISIONS.md`, 2026-11-09). Then it runs itself in the tools container
  under `-p leaguefun-e2e`.
- `-p leaguefun-e2e` keeps the runner out of the project that `dev/e2e.sh` tears
  down.
- It takes `GH_TOKEN` from `gh auth token` on the host, or uses a one-time
  `gh auth login` in the container.
- It runs `dev/ci-local.sh`: `pnpm check`, the other CI jobs, and the three
  stack suites. The browser suite runs at 1280x800 and 390x844.
- Only on green does it call `gh signoff` and `gh signoff e2e`, which post the
  `signoff` and `signoff/e2e` statuses. There is no skip flag. On a diff that
  the chain gate skips, `signoff/e2e` attests the browser and API suites, not
  the dual-chain suite.
- Slither is baked into `dev/Dockerfile` at an exact version. The version must
  match: `dev/ci-local.sh` fails on a mismatch, not only on absence.
- A signoff is bound to a commit SHA. Re-run it after a rebase or amend.
- A stack needs one signoff, on its tip. Merge the stack in one sitting. Re-run
  the signoff if a lower branch changes. Exception: majors split out of a deps
  pass sign off every head (`.claude/commands/update-deps.md`).
- Each worktree runs its own stack (`LF_STACK_PROJECT`), so two signoffs can
  run at once (`LOCAL.md`).
- The signoff writes this commit's coverage table into the PR body between the
  `<!-- coverage:start -->` markers. Do not write it by hand.
- No PR-triggered CI runs the stack suites. Only the signoff runs them. There
  is no scheduled run on `main` (`docs/DECISIONS.md`, 2026-11-16, weekly e2e).
- GitHub cannot enforce this on the repo's plan. Treat it as binding anyway.

### Browser suite

The signoff attests that a player can use the app, not only that it is
correct. jsdom has no layout, so only Playwright can catch a clipped or
covered control.

- Run it alone: `docker compose -p leaguefun-e2e -f dev/compose.yaml run --rm tools dev/e2e-web.sh`.
- `--dirty` runs against a stack you already have up. It is never a valid
  signoff.
- Chromium is baked into `dev/Dockerfile` at the version Playwright pins.

## Deploy-first

Anything that runs somewhere other than a laptop ships with the mechanism that
puts it there, in the same PR:

- the workflow, script or compose change that deploys it;
- every variable and secret it needs, named in the repo;
- idempotent, create-if-absent provisioning for each external resource;
- a test for every coupling a human would otherwise have to remember. Where two
  things must agree, the test fails when they drift in either direction
  (model: `TestEverySecretsConfigFieldIsRegisteredForRedaction`).

The failure mode is silent: instrumentation wired but collecting nothing fails
no test. It is found during an incident.

A data repair that SQL can express ships as a migration
(`apps/api/cmd/migrate/post_migrate.sql`). A repair with off-chain inputs ships
as a command in the API image that previews by default and writes only with an
explicit flag.

## Invariants

1. Identity is the Privy DID (`user.id`). A wallet address is a session attribute, never an identity.
2. Money amounts are atomic USDC (6 decimals) end to end. Format only at the UI edge.
3. No hex colors and no `style={{}}` in TSX. Tokens only (`packages/tokens`). Enforced by `check`.
4. No `useEffect` for data fetching. Server state lives in TanStack Query via `packages/core` query options.
5. Business logic lives in `packages/core`, not in components. Components render; hooks from core decide.
6. One way to do each thing: one API client, one tx sender, one config format. A second way gets deleted the week it appears.
7. Every bug fix lands with the test that would have caught it.
8. Secrets never enter the repo. Only `*.example` templates are committed.
9. License: first-party code is BUSL-1.1 (converts to MIT on 2029-08-18). New packages set `"license": "BUSL-1.1"`; new Solidity files use `SPDX-License-Identifier: BUSL-1.1`. Never edit a vendored file under `lib/` or change its SPDX header. See `docs/LICENSING.md`.
10. The mainnet Gateway proxy is live. Never change storage layout without an upgrade-safety check. Upgrades go through the two-step propose/approve flow with the Safe.
