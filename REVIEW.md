# Review guide

Every reviewer reads this file: each model, each round, and each verifier. [CLAUDE.md](CLAUDE.md) holds the repository rules. This file holds the bar a finding must clear. The `review` skill (`.claude/skills/review/SKILL.md`) runs the process.

## Priorities

Tag every finding with one priority. List findings in priority order, P0 first.

- **P0, money.** It can move, strand, or misprice funds: entry fees, prizes, sponsor funds, vouchers, Merkle roots, or claims, on Base or Solana. Or it widens a trust boundary: a key, a signer, a Safe role, an OIDC subject, a secret, a CI or deploy workflow.
- **P1, game.** It degrades play: joins, drafts, substitutions, scoring, standings, settlement, the scheduler, the indexer, or price snapshots. A silent stall counts. So does an alert or health check that passes on a wrong result here, or alarms on a correct one.
- **P2, contracts.** It makes the code disagree with a status label in `docs/WHITEPAPER.md`, or with `docs/DECISIONS.md`, with no money or game effect. Or it breaks the PR's stated intent, a contract between two components (an ABI, an API wire shape, a `packages/core` type, an event the indexer reads), the Gateway storage layout, or a supply-chain rule. Or it breaks a rule in CLAUDE.md, other than a writing rule, that you quote word for word.
- **Cut.** Lines that can go with no change in behavior: dead code, a duplicate helper, a comment that restates the code, AI filler, or a simpler design that does the same job. Say how many lines the cut removes.

Report nothing else. No style nits. Writing-style rules (ASD-STE100, Google style) are never P0–P2.

Do not report what the signoff already catches: Biome (including the complexity gate), `tsc`, knip, golangci-lint, govulncheck, gitleaks, slither, solhint, coverage floors, and schema drift.

**Pre-existing:** a P0 or P1 in code that was there before this PR. Add `(pre-existing)` after the priority. It does not block the PR; it goes to a follow-up. Do not report a pre-existing P2 or Cut.

P0, P1 and P2 block the merge. Cut does not block, but the author applies it or says why not.

## What failure looks like here

- **Whitepaper drift.** The code no longer matches a status label in `docs/WHITEPAPER.md`, or the file changed without a version bump and a changelog entry. Trust `docs/DECISIONS.md` over Figma.
- **Chain mix-up.** A league's money crosses chains, or a Base-only path runs for a Solana league, or the reverse. A league lives on one chain.
- **Legacy leagues.** A change assumes Merkle settlement, but leagues created before the 2026-10-22 upgrade settle by the per-player loop.
- **Identity.** A wallet address used as an identity. The Privy DID is the identity (invariant 1).
- **Units.** A money amount that is not atomic USDC (6 decimals) before the UI edge (invariant 2).
- **One direction only.** A check reviewed for false alarms but not for false passes, or the reverse. Ask both questions of anything that alerts, verifies, or reports.
- **Silent stalls.** A scheduler job, indexer loop, or poller that can stop making progress without an alarm. RPC lag, a 429, and a reorg are known causes.
- **Deploy-first.** A new service, variable, or secret with no mechanism that deploys or names it (CLAUDE.md, "Deploy-first").
- **Bug fix with no test.** A fix that lands without the test that would have caught it (invariant 7).
- **Supply chain.** A lowered `minimumReleaseAge`, a new `allowBuilds: true` entry, an override that is not an advisory fix, or a new dependency with no justification.

## Evidence

- Every finding names a file and a line, the mechanism, and an input or state that triggers it.
- A claim about git history, chain state, a library version, or a test result must come from a command you ran. Name the command. A claim you could not run is not a finding.
- If you are not sure a finding is real, do not report it.
- Trust the whitepaper status text and `docs/DECISIONS.md` over a code comment. A comment can be stale.

## Skip

Do not review generated output. Review its generator and the check that holds them equal.

- Any file that opens with `GENERATED FILE` or `Code generated … DO NOT EDIT`
- `pnpm-lock.yaml`, `dist/`, `coverage/`, `node_modules/`
- `packages/contracts/lib/`, `packages/contracts/out/`, `packages/solana/target/`

## Output

The first line is a count: `3 findings (1 P0, 1 P1, 1 Cut)`, or `No findings.`

Then one line and one paragraph per finding, in priority order:

```
[P0] path/to/file.ts:123 — one-line summary
Trigger first, then the mechanism, in one paragraph. At most three lines of code. Name any command you ran.
```

No praise, no summary of the PR, no closing advice.

## Later rounds

- Review only the delta since the last round, and the findings it claims to fix.
- Do not repeat a finding that is already posted. Say whether its fix holds.
- When a finding is one case of a class, name the class and every instance you can find, so one round fixes them all.
- From round three on, before you report new edge cases, ask whether the design is the problem. Say so if a simpler design removes the class.

## Verifiers

A verifier judges findings another reviewer raised. For each finding, answer `REAL`, `NOT REAL`, or `UNSURE`, with one line of evidence. Check the mechanism against the code. Do not trust the finding's own description. Check the priority too, and say if it is wrong. Do not add new findings in a verify pass.
