# League.fun — Mainnet Readiness

Status: draft v1. Surveyed 2026-08-18. **Largely superseded — read
`docs/CUTOVER.md` first.**

This document surveyed the *v1* repos and is preserved as that survey. Since it
was written, most of its P0 and P1 items have been closed in this monorepo:

- Item 1 (mainnet token mismatch) — closed; `VITE_USDC_ADDRESS` is validated at
  boot, and Base mainnet must match canonical USDC exactly.
- Item 2 (voucher integrity) — closed; #311 ported with tests.
- Item 3 (pause freezes withdrawals) — **corrected, not fixed**: the owner
  ratified pause-freezes-claims on 2026-08-18, so web3 PR #32 is REJECTED (see
  `packages/contracts/docs/INVARIANTS.md`).
- Items 9, 10, 12 (fail-open `APP_ENV`, rate limiting, security headers) —
  closed.
- Item 11 (admin routes in the player bundle) — closed by construction; admin
  is a separate app on a separate host.
- Item 17 (error tracking) — closed; Sentry in all three apps, dormant without
  a DSN.
- Item 18 (database backups) — a verifying backup sidecar ships in
  `compose.yaml`, and `dev/restore-rehearsal.sh` proves a dump is restorable.
  Still **on-box only**; an offsite copy remains owed.
- Item 22 (78 tsc errors) — closed; `pnpm check` is green and gates CI.

Still open and still real: **item 13** (the OZ manifest baseline), **item 14**
(domain and TLS for the API — now the practical launch blocker), **item 15**
(single RPC), **item 16** (single price feed), **item 19** (deploy pipeline) and
**item 20** (the Safe drill). Those carry forward into `docs/CUTOVER.md`
Phase 0.

---

Facts: the Gateway contract is already deployed on Base mainnet. Mainnet wallet flows are merged in the frontend. The launch tracking issue (backend #205) has an empty body. This document is the checklist that issue never had.

Legend: **[P0]** blocks launch. **[P1]** fix before real volume. **[P2]** fix soon after. "Fix exists" = the work is already written in an open PR or branch.

## A. Money safety

1. **[P0] Frontend mainnet token mismatch.** Deposit/withdraw points at a "USDC (Mock)" token while the mainnet Gateway pays canonical USDC. Users can deposit the wrong asset. Frontend issue #20. No fix exists. Write it first.
2. **[P0] Voucher integrity.** The backend must refuse vouchers for wallets the caller does not own (slot hijack, self-referral farming). Fix exists: backend PR #311 (green, mergeable) + api-lib PR #56. Merge both.
3. ~~[P0] `pause()` freezes user withdrawals.~~ **Resolved by decision, 2026-08-18.** The owner ratified the freeze: pause is a full stop for user money movement, and PR #32 (which unfreezes credited withdrawals) is rejected. The claim UI now explains a pause instead of failing a wallet prompt. Not a launch blocker.
4. **[P1] Referral pool solvency.** The deployed referral design accrues debt but does not fund it; claims revert when the pool is dry. Fix exists: `audit/fix-8` (fee-funded accrual) for v4. Until then: a funded-pool runbook and the existing shortfall alert.
5. ~~[P1] Distribution gas ceiling.~~ **Resolved 2026-10-22 (issue #201).** `distribute()` and `cancelLeague()` loop over all players of a legacy league, and ~700 players can lock funds. ~~Decision: cap league size at 500 now; ship Merkle claims later.~~ The cap was never enforced. Merkle settlement is live since the upgrade in Base block 52949732 on 2026-10-22: every new league settles by Merkle, which loops over no players. The largest legacy league has 23 players. Web3 issue #54.
6. **[P1] Cancellation blindness.** `cancelLeague` emits no event, and the backend ignores it; state would silently diverge. Backend issue #291 + the missing event in v4. Until fixed: never call `cancelLeague` on mainnet.

## B. Security

7. **[P0] Rotate and purge the leaked GitHub PAT.** Tracked `.npmrc` in the frontend repo holds a live PAT (frontend issue #1; PR #19 is conflicting). Rotate the token today, untrack the file, purge history. Also: invalidate the Privy JWT committed in `test-getMyteam.mjs`, and rotate the testnet admin bearer key hardcoded in `adminApi.ts`.
8. **[P0] Ungated reinitializers on the contract.** The audit's P0 (`initializeV3` had no access control). The mainnet proxy is already initialized to v3, so the exposure is for future upgrades: every new reinitializer must be role-gated. Fix exists: `audit/fix-1`. Land before v4.
9. **[P1] Backend fail-open production guard.** A typo in `APP_ENV` accepts self-signed test JWTs in production. Issue #235; stale fix PR #265. Rebase and merge.
10. **[P1] No rate limiting on sensitive routes.** Issue #236; stale fix PRs #270/#271. Rebase and merge.
11. **[P1] Admin routes unguarded in the frontend.** `/admin` is publicly reachable by URL. Issue #4; fix PR #28 (stacked on #21). Land with the July stack.
12. **[P1] Security headers.** No CSP/HSTS today. Fix exists: frontend PR #38 (in the green perf stack). Merge the stack.

## C. Operations

13. **[P0] Upgrade-safety baseline is wrong.** The OpenZeppelin manifest records a stale implementation address. Any future upgrade validates storage layout against the wrong baseline and can brick the proxy. Repair with `forceImport` against the live implementation before any upgrade. Documented on branch `docs/web3-onchain-layout-verify`.
14. **[P1] Domain + TLS for the API.** The API is a bare IP; the frontend dev proxy disables TLS checks to reach it. Backend issue #253, frontend issue #3 (fix PR #25). Buy the domain, put Caddy or a LB in front, remove `secure:false`.
15. **[P1] Single RPC provider.** A prior outage (#210) proved the failure mode. Issue #213. Add a fallback provider.
16. **[P1] Single price feed settles real money.** CoinGecko free tier is the only source. Issue #243. Add a second source or a sanity band before mainnet volume.
17. **[P1] Error tracking.** No Sentry anywhere. Fixes exist (frontend PR #34, backend PR #278), both stale. Rebase and merge, set the DSNs.
18. **[P1] Database backups.** No backup story was found in the repo. Add nightly `pg_dump` to object storage and test a restore. No issue exists — open one.
19. **[P2] Deploy pipeline.** Today: SSH, build on the prod host, downtime on every deploy. Move builds to CI + registry; pull-based deploy. Backend `origin/prod` has diverged from `main` (+3/−8) — reconcile before the next deploy.
20. **[P2] Gnosis Safe drill.** Verify the mainnet ADMIN Safe can reach quorum; execute one test transaction. Web3 issue #24.

## D. Product truth (user-visible honesty)

21. **[P0] Remove or gate mock pages.** `/settings`, `/league/:id/active`, `/league/:id/leaderboard`, `/admin/analytics`, `/custom-league`, and the waitlist form are partly or fully fake. `/rewards` fakes the claim with a timer and its endpoints 404 (issue #31). The legacy join flow charges a mock then errors (issue #30). Delete, gate, or wire each one before mainnet users see them.
22. **[P1] Type errors in money paths.** 78 tsc errors, including null receipt handling (issue #22). Make `tsc --noEmit` green, then a merge gate.
23. **[P2] Kill dev artifacts in production.** `/test-leagues` (1,326-line dev tool), 446 console.* calls logging user objects, dead Supabase code (fix PR #26), root-level test scripts.

## E. Merge plan (order matters)

1. Today: item 7 (secrets), then merge the already-green set — backend #311, api-lib #56, backend #263, frontend perf stack #36→#37→#38→#40→#43.
2. This week: rebase frontend #21 (build unblock) onto main, then land its stack (#19, #23, #25, #26, #27, #28, #29, #33), #24 (CI), #18. Rebase backend #265, #269, #270, #271, #274, #276 and land. Land frontend #17 (Farcaster + the only test suite) early — it brings the test infrastructure everything else needs.
3. Next: web3 — fix the OZ manifest (item 13), land `audit/quality-ci` + test branches, land the 13 audit fixes as one series, ship Gateway v4 via the two-step Safe flow.
4. Then: operations items 14–19.
5. Close or convert to issues: everything left open after the sprint. Make backend #205 the living checklist, pasted from this document.
