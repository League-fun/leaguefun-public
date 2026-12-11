# Product decisions

The register of **product calls made by a human**, so that an agent reading the
code six weeks from now can tell a deliberate choice from an accident.

It exists because the alternative was failing in a specific, expensive way. The
Figma↔v2 fidelity audit (issue #61) produced thirteen open questions, and every
one of them looked, from inside the code, exactly like a bug: a missing field, a
different column, a screen Figma has and the app does not. An agent that "just
matches the design" removes a capability, or reopens a decision that was already
argued and settled, or starts contract work on a live mainnet proxy. The only
defence is writing the answer down next to the thing it governs.

Two rules keep this file honest:

- **A decision is recorded with its date and who made it.** "We decided" is not
  a decision. A name and a date make one.
- **Status tracks the code, not the intent.** A row says *shipped* only when the
  behaviour is in `main`. When a stack of PRs ships several rows at once, the
  flip belongs in the TIP of that stack — merging the tip is what puts every
  ancestor on `main`, and a row flipped lower down would claim shipped while
  the work above it is still open. Everything else is *queued* or *scoped*, and the
  difference matters — see [NIGHTLOG](NIGHTLOG.md) for what is in flight.

Decisions that govern one file are ALSO restated at that file's top, because
that is where they will actually be read. This file is the index; the code
comment is the load-bearing copy.

---

## 2026-08-21 — Figma↔v2 fidelity (issue #61)

Answered by the founder (@CerveFi) on
[issue #61](https://github.com/League-fun/leaguefun/issues/61#issuecomment-5370619364).
Thirteen questions, raised by an audit that had already checked each one against
both the Figma render and the current code, and separately against the legacy v1
app to sort genuine decisions from unfinished ports.

### Build it

| # | Decision | Shape of the work | Status |
|---|---|---|---|
| **A1** | Build the first-run onboarding carousel. It triggers **once per account, on first login**, and a button replays it on demand so a player is never stranded. | Per-account, so it is a server-side flag — not a per-device latch. Modal over the dashboard; `/tutorial` stays as it is, a separate surface. | shipped (#74) |
| **A3** | Add X (Twitter) account linking, including X login. | Privy already lists `twitter` in `loginMethods`; what is missing is the profile link control, a column to persist the handle, and the read path. | shipped (#71) |
| **B2** | League-detail leaderboard shows **both LP and payout on desktop**. ~~**Mobile shows payout only** — it is the immediate money fact. Mobile gains LP once C1 ships the rank arrow.~~ **Superseded 2026-09-10** — see "the league standings show LP at every width" below. Mobile keeps the payout column and shows LP under the player's name. | Frontend only. ~~Deliberately staged: the mobile row earns LP back when it can carry the arrow that makes LP worth the width.~~ The staging held for three weeks. A player reported the missing score as a bug. | shipped (#70); mobile LP restored 2026-09-10 |
| **B3** | Leaderboard identity is the player's **X handle when they have linked one, their chosen username otherwise**. Never the DID. | Supersedes backend decision **D-08** (the leaderboard endpoint deliberately omitted usernames and let the client fan out to `/users/{id}`). The join is now the cheaper answer, and D-08 should be read as retired, not violated. | shipped (#71) |
| **C1** | Build rank-change arrows on both leaderboards. Rank history has to be stored first — scope that work. | The only item here that needs new *storage*: nothing in v2 records a previous rank, which is exactly why v1's own arrow was hardcoded to `"flat"` and never rendered a thing. | global arrow shipped (#76); the league-detail one is still **scoped** — see `design/rank-history.md` |
| **C5** | Add column headers to the league-reveal standings. | Frontend. Needs a header that lines up with `ListRow`'s box model, which is why it was deferred the first time. | shipped (#70) |

### Ratified as built — do not "fix" these

Each of these is a place where Figma and the app disagree and **the app is
right**. They are listed because an audit will find them again.

| # | Decision | Why the app wins |
|---|---|---|
| **B1** | Custom league entry fee stays a **free-text input**. No preset dropdown. | Figma's dropdown *removes capability*: v2 accepts any whole number from 1 to 1,000,000 USDC. v1's real create modal was also free text — the preset buttons existed only on a dead mock page. |
| **B4** | Join flow is **draft first, then pay**. | Ratifies the current code and the earlier owner ratification. A player choosing their own team is the whole product; paying from a card before seeing the coins inverts that. See `apps/web/src/pages/LeaguesPage.tsx`. |
| **B5** | ~~Deposit and withdraw stay **routed to `/wallet`**. Not inline on the profile.~~ **Superseded 2026-09-08** — see "a flow does not redirect to open a dialog" below. | ~~An IA choice, already deliberate: money actions live on the money screen.~~ The IA still holds: `/wallet` keeps the address, the ledger and both flows. What changed is that the profile no longer navigates there to open a dialog it can open itself. |
| — | Notification dismissal is **permanent per device, with undo** (option 1 of three). | Already shipped in #65: a per-DID latch, so a dismissal survives a reload — unlike v1, where it evaporated. Undo is what makes a one-click permanent action fair. |
| — | The profile stat stays **"Total points (XP)"**. No career-LP figure. | `/users/self` carries `xp`, not career LP, and the two use different formatters. Relabelling would put every profile in disagreement with league standings. "Career LP" does not exist as a concept in the backend and does not need to. |

### Not building

| # | Decision | What it saves |
|---|---|---|
| **A2** | **No max-players cap.** Do not build it. | The most expensive item on the list, now closed: a real cap is a request field, a column, join-time enforcement **and a Gateway change on a live mainnet proxy**. The gap is recorded in [`design/pending-confirm-collapse.md`](design/pending-confirm-collapse.md); it stays a gap on purpose. **Scope: this is about ADDING a per-league player limit a creator chooses.** It says nothing about the contract's own settlement limits — how many players `distribute()` can pay in one block is a scalability problem, and work that RAISES or removes such a limit runs in the opposite direction to this decision rather than against it. |
| **D1** | **Prediction** ships as coin direction (PR #187). | Figma `2264:2373` is built: every coin on a team carries Up or Down, picked at draft time, drawn on every team surface. The 2026-08-20 "do not build" stands down for this frame. |

### What the audit settled before the founder saw it

Worth keeping, because it is the reason the list was thirteen questions and not
twenty. Four items that looked like decisions were **unfinished ports** — v1
shipped them for real, reachable by a player, backed by real data — and were
built rather than asked about: the league-detail LP column with its per-row PRO
badge, the pinned "your rank" row (#63), and per-notification dismissal (#65).

The test that separated them was *reachable and real*: v1 has dead routes
reachable only from a QA harness, and pages backed by `mockData`. "The code
exists in v1" is not the same as "v1 shipped it", and treating the two alike
would have had us port a slider whose submit handler was the comment
`// Simulate API call`.

---

## 2026-09-01 — Read-only admin league views

Requested by the owner on 2026-09-01: "an admin panel to check leagues,
participants, winners etc — something easy to read from DB in a nice way."
Shipped as `GET /admin/leagues` + `GET /admin/leagues/:id` and the
Leagues pages in `apps/admin`.

Two deliberate widenings this records, so a later audit reads them as
decisions rather than drift:

1. **The admin roster links usernames to wallet addresses.** That is wider
   than the existing admin endpoints' deliberate minimum (`admin_wallets.go`
   discloses the DID and nothing else, per threat T-01-01). Here the linkage
   IS the feature — "who is in this league and did the winner get paid" cannot
   be answered without it — and it stays read-only behind the same
   password+TOTP / bearer-key admin gate as every other `/admin` surface.

2. **The admin league list bypasses the D-09 visibility predicate** (nil
   viewer — the trusted-internal path documented on `LeagueRepo`), and does
   not redact `entry_code`. D-09 protects player-facing reads from leaking
   private leagues; an operator checking a stuck private league needs to see
   it, code included.

Read-only is the scope: no mutation endpoints were added, and adding one is a
new decision, not an extension of this one.

---

## 2026-09-01 — Founder answers relayed by the owner (seven questions)

Seven questions raised against the v2 launch stack — the marketing header, the
join dialog, XP, the invite gate, the dashboard menu, and the two open
scalability items. Answered by the founder (@CerveFi) and relayed by the owner
on 2026-09-01. Six of the seven are settled and shipped in this stack; one is
deferred and one is settled-with-a-question-outstanding, and both say so.

The rule this file opens with applies: **status tracks the code, not the
intent.** These rows read *shipped* because they land in the TIP of the
six-PR launch stack (#118), and merging that tip is what puts every ancestor
on `main`.

### Settled and built

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | ~~**One auth button on the marketing header, labelled "Sign in".**~~ **Relabelled "Play now" on 2026-11-20 (the landing page follows the CCG reference, #1). It is still one button.** Not the Sign up / Sign in pair Figma draws. | **Privy makes no sign-in/sign-up distinction** — in the founder's words, it "will automatically create your account on first login". Two buttons reaching the same Privy modal and producing the same account is not a choice a visitor can get right or wrong; it is a fork asking them to self-classify before they can know it does not matter. The surviving button keeps **Sign up's gate-aware routing** (`landingCtaTarget`), not Sign in's direct `/login`: on an invite-gated backend a code-less registration is a 400, so collapsing onto `/login` would have manufactured that failure for every new player. `apps/web/src/components/LandingHeader.tsx`.<br><br>**Owner, 2026-12-08:** Play now opens Privy's modal over the page and then goes to `/leagues`. It no longer links to `/login`, a page whose only control opens the same modal. Every landing CTA and the app header's Sign in follow the same rule. `/login` stays for `RequireAuth`, `/join` and builds with no Privy app id. `landingCta` in `packages/core/src/landing.ts`. | shipped (#118) |
| **2** | ~~**The pre-draft join dialog is free-aware.** A free league reads "This league is free to enter — no payment needed." with a **"Join for free"** CTA; a paid league keeps "Remember: to join this league you must pay the entry fee." and **"Pay and Confirm"**.~~ **SUPERSEDED 2026-09-03 — see "the join flow is two clicks" below.** The dialog this governed is deleted; the card's CTA links straight to the draft. | The copy was unconditional, so a free league told the player they "must pay the entry fee" and offered them "Pay and Confirm" — while its own Entry fee row said "Free" and the card button that opened the dialog already said "Join for free". The card and the stat row were right; the dialog is what disagreed with them. That reasoning was right and is why the second surface is now gone rather than reworded. ~~`apps/web/src/components/JoinConfirmModal.tsx`~~. | shipped (#118), superseded |
| **4** | **XP renders to two decimals, everywhere.** "143.78 XP", not "144 XP". Two decimals on whole values too ("500.00"). | v1 rendered XP as the float it is; v2 rounded it on the theory that players read XP as a count. They do not — and rounding costs a leaderboard the thing that makes it legible: two players 0.4 XP apart printed the same number on adjacent rows, which reads as a ranking bug. One formatter, `formatXp` in `packages/core/src/format.ts`, backs every surface (leaderboard rows, podium, profile, league detail), so they cannot disagree. | shipped (#118) |
| **5b** | **The tagline is v1's: "Fantasy Football meets crypto."** Capital F on Football. | Figma says "Where Fantasy Sports meet Crypto."; the invite gate carried a lowercase-f approximation and an explicit note that copy was a human call. This is the human call. The capital is part of the decision — "Fantasy Football" is the name of the game the product is a version of — and `InvitePage.test.tsx` pins it so a later pass does not normalise it back to sentence case. `apps/web/src/pages/InvitePage.tsx`. | ~~shipped (#118)~~ Not shipped since 2026-10-12: League-fun/leaguefun#347 deletes `InvitePage`, the only page that carried this line. ~~`HomePage` carries Figma's wording. The owner decides: move this line to `HomePage`, or strike this row.~~ Since 2026-11-20, `HomePage` carries neither line: it uses the CCG reference's copy (2026-11-20, #4). |
| **6a** | **Main-menu pill order is "All leagues / Upcoming / Active / Custom"** — Upcoming **second**, as v1 has it. | Figma draws Upcoming last and v2 followed the render. v1 puts it second because Upcoming is the only category a player can still *act* on — an upcoming league is one they can still join, where Active and Custom are mostly status. The nearest action goes nearest the front. The pills are scroll-to anchors, not filters. This entry originally governed the pill order only, with the stacked sections keeping their own order — 6c below extends the same order to the sections. `apps/web/src/pages/LeaguesPage.tsx`.<br><br>**Owner, 2026-09-01 — re-confirmed with the founders.** The v1 order stands: Upcoming → Active → Custom, after "All leagues". **The Figma file is OUTDATED on this point.** Do not "fix" the app to match the frame, and do not reopen it from a Figma reading alone — verified against `LeaguesPage.tsx`'s `SECTION_NAV` on the same date and already correct there. | shipped (#118) |
| **6c** | **The stacked sections on `/leagues` follow the pill order too: Upcoming → Active → Custom, with the pill-less Completed last.** | **Owner, 2026-09-01, reviewing the deployed test.league.fun side by side with production**: "first upcoming leagues, then active, then custom. this is not the case." Until then the sections kept Figma 120:16's stacking (Active first) under 6a's "sections keep their own order" note — this supersedes that note and the Figma stacking, for the same reason the pills lead with Upcoming: it is the one category a player can still act on. Completed stays last: the owner named only the three live categories, and a finished league's reveal also arrives via the `league_completed` notification. `LeagueSections` in `apps/web/src/pages/LeaguesPage.tsx`; the order is pinned by `LeaguesPage.test.tsx`. | this PR |

### Ratified as built — do not "fix" these

| # | Decision | Why the app already wins |
|---|---|---|
| **1b** | **Post-gate browse-first** stands: a visitor who clears the invite gate lands on the app and can browse before signing in. | Already the shape of `RequireInvite` + the public routes, and re-confirmed rather than changed. The wall is at the money, not at the door — a visitor who cannot see a league has no reason to make an account for one. |
| **5a** | **The compact countdown style stays "3h 15m".** | `formatCountdown` in `packages/core/src/format.ts` already renders exactly this ("3d 4h" / "4h 12m" / "12m" / "<1m"). Recorded because it was asked, and because an audit comparing against the HH:MM:SS clock (`formatCountdownClock`, which the join dialog's "Enroll ends in" row uses) will find the two and read the difference as drift. They are two formatters on purpose: a glanceable card, and a live clock. |
| **6b** | **"Back to home" stays removed.** No back-link chrome on interior screens. | v2 is URL-routed everywhere, so the browser's own back button and the always-present logo-home both work on every screen. A rendered "Back to home" is a third way to do the second thing. |

### Deferred

| # | Decision | What is waiting |
|---|---|---|
| **3** | **The badge ladder is DEFERRED.** No change to badge tiers, thresholds or artwork in this stack. | The owner is reviewing screenshots. Deferred is not declined — it is "do not touch it while the answer is being formed", which is exactly the state in which an agent would otherwise "fix" it to match Figma. Raise it again when the review lands. |

### Settled, with one question still out

| # | Decision | Shape of the work |
|---|---|---|
| **7** | **Sponsor slots ship first; unlimited-member leagues rebase on top of them.** The sponsor upgrade takes Gateway storage **slots 16–17** per the plan of record, and PR #72's unlimited-player work (Merkle settlement + pull refunds) **rebases its own storage to slots 18+** afterwards. ~~**The 500-player cap stays until #72 lands.**~~ **Superseded 2026-10-22 (issue #201):** no cap was ever enforced, and Merkle settlement is live on mainnet since the upgrade in Base block 52949732 on 2026-10-22. Every new league settles by Merkle and loops over no players. The largest legacy league has 23 players. | The ordering is the decision, and it is a storage-layout decision on a **live mainnet proxy** — the two cannot both claim 16–17, and whichever ships second must rebase rather than renumber the one already deployed. The cap is the existing mitigation for the same problem (`docs/MAINNET.md` A5, `docs/PRODUCT.md` Q7: `distribute()` and `cancelLeague()` loop over all players and lock funds near ~700), so it stays in force until the thing that replaces it exists. ~~**Still out, and it is the founder's to answer: are >500-player leagues needed before launch?**~~ **Moot since 2026-10-22:** the Merkle settlement shipped. A yes reverses the ordering and makes #72 the next contract change; a no leaves this as written. Until it is answered, do not start either upgrade. |

---

## 2026-09-02 — Sentry: what each app collects

Decided by the **owner** (@lethaale) when the company Sentry org was set up. It
is recorded here because it **reverses two decisions that are written into the
code as settled**, and an agent reading either comment six weeks from now would
otherwise be right to treat the reversal as a regression to fix.

### What was reversed

| Where | Said | Now |
|---|---|---|
| `apps/web/src/lib/errorTracking.ts` | "No session replay and `tracesSampleRate: 0`… It is not merely left unconfigured: no replay integration is ever registered." | Replay **on**, fully masked. Traces at 20%. |
| `apps/api/pkg/errtrack/errtrack.go` | "`tracesSampleRate` stays at 0. This is an error tracker, not an APM." | Traces at 20%, propagated from the browser. |

Neither comment was wrong when written. Both were arguing against paying a cost
for something nobody had asked for; the owner has now asked for it, and the
trial plan (`am3_t` — 1M errors, 100k replays, 100M spans) makes the quota half
of the objection moot. What remains is the privacy half, which is answered by
masking rather than by declining.

### Build it

| # | Decision | Why / what it costs |
|---|---|---|
| **S1** | **`league` collects**: errors, traces, session replay and profiling. **Not structured logs** — see below. | The player app is where a bug costs money and where "it felt broken" is otherwise unfalsifiable. |
| **S2** | **Replay is fully masked** — `maskAllText`, `maskAllInputs`, `blockAllMedia`. | The concession that makes S1 admissible on an app with a Privy login and wallet addresses on screen. What survives is layout, clicks, navigation and timing — which is precisely the signal that catches the `JoinConfirmModal` class of bug (rendered, accessible, unit-tested, and clipped off-screen). It is **not** here to watch people type, ~~and `networkDetailAllowUrls` stays unset so request bodies are never recorded~~. Superseded 2026-11-11: replay records the error code and message of a failed Privy request, and no other body. |
| **S3** | **`backend` collects errors and traces**, api and scheduler together, separated by the `server_name` tag. | One DSN, one `sentry_dsn` key, no code change to route between two projects. A second project would buy differentiated alerting that a tag filter already buys. |
| **S4** | **`docs` collects errors and traces, no replay.** Traces at 100%. | Its question is "which pages are read", which is a pageload count — a sampled count would be an extrapolation. Affordable because a docs site is low-traffic. Replay would record nothing worth having. |
| **S5** | **`admin` collects errors only.** | Low volume, few operators, and the surface with the most sensitive material on screen (TOTP enrolment, admin emails). Nothing here justifies recording a session. |
| **S6** | **Cron monitors on every scheduler tick.** | The failure errors structurally cannot see: the scheduler does not crash, it stops. No exception, no event, Sentry stays green while prize distribution quietly stops. A monitor alerts on the check-in that *did not arrive*. |
| **S7** | **Uptime monitors on all four hosts.** | The other thing an in-app SDK cannot report: the app not being there. In a bad deploy, an expired certificate or a dead container, the SDK never runs. |
| **S8** | **Releases are the commit SHA, and sourcemaps are uploaded.** | Reverses the "no `release`" comment in both SPAs, whose stated objection was that *inventing* a version is worse than having none. A SHA is not invented. Without it a React stack trace is a wall of `t` and `Nn`. |
| **S9** | **Every project reports under the CHAIN it talks to**: `mainnet` (Base, 8453), `testnet` (Base Sepolia, 84532), `local` (Anvil, 31337). Not `APP_ENV`, not Vite's `MODE`. | Owner's call, 2026-09-02: "each project has a testnet and mainnet env — according to the chain they are talking to. sepolia => testnet". The two can disagree, and the case that matters is a staging deployment pointed at mainnet: that is a mainnet incident however it was launched, and filing it under "staging" is how a real one gets ignored. `MODE` cannot express it at all — it is `production` for every `vite build`, including the testnet one. |

### Consequences worth knowing

- **The API's CORS allow-list gained `sentry-trace` and `baggage`**
  (`apps/api/api/middleware/cors.go`). This is not cosmetic: `apps/web` sets
  `tracePropagationTargets` to the API origin, so the browser attaches those
  headers to every cross-origin API call, and a header the preflight does not
  allow **fails the preflight**. Removing them does not degrade tracing, it
  breaks the app. Guarded by a test that says so.
- **Sourcemaps are `"hidden"`, uploaded, then stripped from the artifact.**
  Sentry gets them via the injected debug id; the CDN never serves them.
- **The dormancy checks now skip `*.map`.** A sourcemap embeds the original
  source of `errorTracking.ts`, which says "sentry" throughout — so a dormant
  build tripped its own check. The `.js` assertion is unchanged.
- **Monitor slugs are coupled to scheduler tick names.** `deploy/sentry/provision.sh`
  and `apps/api/scheduler/main.go` must agree, and a test
  (`TestMonitorSlugsMatchProvisioning`) fails the build if they drift. Both
  failure modes it guards against shipped in the first draft of this work.
- **Where each app gets its environment from.** The rule is one sentence — *the
  chain this deployment talks to* — but the best available signal differs, so
  each app reads the most authoritative one it has rather than all of them
  sharing a weaker one:

  | App | Source | Why |
  |---|---|---|
  | `apps/web` | `VITE_CHAIN`, via `env.chain.environment` | It knows its own chain. Declared on the chain record itself, so adding a chain without choosing an environment is a type error. |
  | `apps/api` (api + scheduler) | `gateway_chain_id`, via `errtrack.EnvironmentForChain` | Same: derived from the real thing, so it cannot drift. An unknown chain becomes `chain-<id>` rather than a guess — ugly on purpose. |
  | `apps/admin`, `apps/docs` | `VITE_SENTRY_ENVIRONMENT` from the deploy | Neither talks to a chain. The deploy environment is the honest proxy, and `deploy-pages.yml` **cross-checks it against `VITE_CHAIN`** and fails the deploy on a mismatch. |

- **Alert rules are scoped to `mainnet`.** Testnet events are collected and
  visible; they simply do not page. An unscoped rule would wake someone for a
  Sepolia deploy, and a channel that cries wolf gets muted. Sentry's
  auto-created default rule per project is NOT scoped — see the note in
  `deploy/sentry/README.md`.

- **`testnet` does not exist in Sentry until a testnet deploy sends its first
  event.** Environments cannot be created through the API (`POST` to the
  environments endpoint answers 405, verified 2026-09-02); Sentry materialises
  them from events. `mainnet` exists already only because the alert rules
  reference it. This is Sentry's lifecycle, not a gap in the setup.
- **Structured logs are not collected, and that is the decision.** `enableLogs`
  was set and collected nothing: it needs `Sentry.logger.*` call sites or
  `consoleLoggingIntegration`. The console integration would ship the raw
  arguments of every `console.*` call — ~~the exact thing `console: false` on the
  breadcrumbs integration exists to prevent~~ the exact thing the console
  breadcrumb control prevents — so the fix was to drop the flag, not to add the
  integration. Wire `Sentry.logger.*` deliberately if logs are wanted later.
  Since Sentry 11 (#425), the control is removing the default `Console`
  integration. The decision stands.
- **Profiling needs a header.** `browserProfilingIntegration` is inert unless the
  document is served with `Document-Policy: js-profiling`; that header is now in
  `apps/web/public/_headers`. A sample rate without it is a number with no effect.
- **Tracing needs a second scrubber hook.** The SDKs route transactions to
  `beforeSendTransaction`, not `beforeSend`. Turning tracing on with only the
  latter wired put every sampled request outside the scrubber — including
  `GET /leagues/by-code/:code`, which carries an entry code in its URL. Both
  hooks now share one scrubber on all four apps, and on the Go side `Init` and
  `EnableForTest` build their options from one function so the test seam cannot
  wire fewer hooks than production.
- **The trial is a trial.** These sample rates are set for signal, not to fit a
  budget. Revisit them when the plan converts.

---

## 2026-09-03 — Owner: the join flow is two clicks

Joining a league cost **six clicks across four layers**: a league card's "Join
League" → `JoinConfirmModal`'s "Pay and Confirm" (which did not pay — it
navigated) → the draft screen's "Join for $5" → Privy's own modal for the USDC
approve → Privy's modal again for `applyLeague` → the success sheet → "View
your team". Four of those six were confirmations of a decision the player had
already made, and two of them were the same wallet asking twice.

The owner's call is **two**, and only two.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **A league card's CTA reads "Pick your team" and links straight to `/leagues/:id/draft`.** No intermediate dialog. Same label at every price — a free league says it too. | Everything the pre-draft dialog showed is already on the card three inches above the button it charged a click to reach: prize, players, the live enrollment countdown, the entry fee. A `<Link>` also restores middle-click and open-in-new-tab on the journey's front door, and the price belongs on the click that spends it — the draft screen's own "Join for $5" / "Join for free". `apps/web/src/components/LeagueCard.tsx`; league detail's second join CTA (`LeagueDetailPage.tsx`) says the same words, with the fee in the `Entry` tile above it. | this PR |
| **2** | **The approve and the apply are signed with NO wallet modal**, for a Privy embedded wallet. | The confirmation is not removed, it is MOVED: the draft screen's CTA names the exact fee under the lineup the player just built, and `JoinSheet` narrates each step. That is the app confirming once, instead of Privy confirming twice for two transactions a player cannot meaningfully tell apart — and the approve, the one people understand least, arrives *before* the one that moves money. Safe for exactly one reason: it is honoured only for a wallet WE provisioned. Sponsorship is a second, separate test — that wallet, on a chain where our paymaster exists (`sponsorshipAvailable`, off the chain record's `gasSponsored`); on local anvil the same wallet signs silently and pays its own gas. **An external wallet and a Farcaster host wallet still prompt**, the adapters refuse to pretend otherwise, and the sheet's copy says so. `signing: "auto"` on `HostTransactionRequest`, set by `packages/core/src/join/machine.ts`. | this PR |
| **3** | ~~**The success sheet auto-redirects to the team**, counting down five seconds with a "Go now" button.~~ **Superseded 2026-09-17** — see "the join ends on one button back to the leagues list" below. | ~~The journey should end on the team, not on one more button. It is cancellable three ways — "Stay here", closing the sheet, and a click anywhere in the body — because the sheet's success state is also where the notification prompts live, and a player reaching for one must not be yanked away mid-tap.~~ The half that survives is why the cancels existed: the notification prompts live in that body, and nothing may pull a player off them. The new rule keeps that by removing the timer instead of by cancelling it. | shipped, then replaced |

### What this supersedes, and what it strengthens

- **2026-09-01 row #2 ("The pre-draft join dialog is free-aware") is
  superseded.** The dialog it governed — `JoinConfirmModal` — is deleted, so
  its free-aware copy has nothing to be free-aware about. The *reasoning*
  survives and was right: the fix then was making one surface agree with the
  card and the stat row; the fix now is not having the second surface. The
  balance pre-check it also carried was always explicitly belt-and-braces over
  `createJoinFlow`'s own preflight, which raises the identical `joinBlocker`
  verdict inside `JoinSheet` — where a player who has to deposit now meets it
  after building a team rather than before.
- **B4 (draft first, then pay) still holds, and is stronger for this.** The
  first screen a player reaches is the coin pool, and the only click that
  spends money is the one under their own finished lineup. Do not read "fewer
  clicks" as licence to invert the order back toward Figma's pay-first
  dashboard modal ("Pay and play {fee}") — that was asked and answered (issue
  #61 B4, founder, 2026-08-21), and this change moves in the same direction
  rather than against it.

---

## 2026-09-04 — Owner: a shared league link has to look like the league

The `league_published` announcement had shipped the day before with previews
suppressed, and the owner found it in the Telegram group: one line of copy and a
naked URL, next to nothing. The Open Graph card behind that URL was healthy the
whole time — `x-leaguefun-page-meta: league`, full `og:*` tags, a 1200x630 PNG
rendered at the edge in 2.6s. Nothing was broken except that no one was ever
going to see it.

Following the link found the second half of the same problem: the card renders
the league's cover art, its name and its numbers, and the page it opens showed
the name on a bare background under a pill reading `enrolling`.

**Owner's call: "I want previews to always show", and league detail shows what
the card shows.**

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **Telegram announcements render the link preview**, at full width. | The card IS the message — entry fee, prize pool, players, start date, art. ~~The one line of copy above it exists to be scrolled past.~~ **Superseded 2026-09-09** — see "the announcement names the league and the price" below. The card decision itself stands: the preview still unfurls the league's own page. `link_preview_options` with `is_disabled: false`, the league link as `url`, and `prefer_large_media: true` in `apps/api/pkg/telegram/client.go`; the deprecated `disable_web_page_preview` is gone. **The `url` is not optional decoration** — the Bot API ignores `prefer_large_media` "if the URL isn't explicitly specified", so the first version of this shipped the flag without the field and it did nothing at all; review caught it. The link is now plumbed through `Announce`/`SendMessage` beside the text rather than only embedded in it, and the tests pin the pair in both directions (set together, or neither when there is no link). | this PR |
| **2** | **League detail opens with the card's hero** — the same cover photo, the same pill, the same uppercase name. | The page a shared link lands on was the one surface in the product that never showed the league's own art, which made the tap from an unfurled card feel like leaving for a different app. `LeagueHero` in `apps/web/src/components/LeagueHero.tsx`. It is NOT `LeagueCardShell`: the card's cover is a band positioned behind an overlapping glass panel, and that overlap is what makes it a card — bending it into a page banner would put the card's Figma composition at risk for a layout that does not want it. | this PR |
| **3** | **One badge ladder, in core.** `leagueBadge` decides; the card and league detail render it. | The ladder lived inside `LeagueCard`, so the page it links to grew a second version — `summary.phase` printed verbatim. A league the grid called "Free entry" introduced itself as "enrolling" one tap later. It is a decision, not markup, so it moved to `packages/core/src/leagues.ts` (invariant 5) and there is one of it (invariant 6). An ordinary paid league that has not started draws NO pill, exactly as on the card: the countdown directly beneath it is the honest answer, where a phase token is jargon. | this PR |

### The joined view deliberately keeps production's layout

The hero is on the **visitor** view only. The participant layout — back link,
league name, ★ Expected winnings, the LABEL: VALUE stat list — was measured
against production on 2026-09-01 and is not being reopened here; a player who
has joined is not arriving from a card for the first time. The visitor view was
already the surface that "carries the same summary a league card carries" in its
own words, and this finishes that sentence rather than starting a new one.

### ~~Not fixed here~~ — fixed in the follow-up

~~`ProfilePage`'s past-league rows print the raw phase token too (`{phase}`, and
`{phase === "completed" ? "Finished" : phase}`).~~ **Done 2026-09-05**, and the
diagnosis above was right on both counts. `leagueBadge` was indeed the wrong
instrument — every league on a profile is one the viewer joined, so the ladder
answers "Joined" for all of them and says nothing about which are still
running — so the follow-up added `leaguePhaseBadge` beside it in
`packages/core/src/leagues.ts`: `Upcoming` / `Enrolling` / `Live` / `Completed`,
exhaustive over `LeaguePhase` with no default. It returns a whole
`LeagueBadge` — label, tone and dot — so the tone stops being a ternary in the
component and the pill regains the live dot its counterpart on a card has.

Two things that only became visible while fixing it, neither of them a product
call to make in this file:

- **"Live", not "Active".** The word is `leagueBadge`'s. The leagues grid's
  **Active** section heading is a different kind of thing — it names a group,
  and `groupLeagues` owns it. **Corrected after review:** the first draft
  justified this as "the same league already wears Live on its card", which is
  false for this surface — every league on a profile is joined, so its card says
  "Joined". The agreement still matters (a visitor's card describes the same
  league) but it is not the same pill on the same screen.
- **"Completed", not "Finished".** Also corrected after review: the first
  version returned "Finished" while `leagueBadge` said "Completed", creating the
  exact drift this was written to end, on the one phase where the two functions
  overlap. The consistency test now covers `completed` as well as `active`.
- **The row said its status twice.** The phase went under the league name AND in
  the badge, so a finished league read "Finished" on one and "completed" on the
  other: one fact, two vocabularies, one of them the enum. Naming the phase
  properly makes the duplication literal, so the sub-line went and the badge —
  the purpose-built chip — is what carries it.

---

## 2026-09-06 — Owner: a coin can go Up or Down

Until this decision a team scored only when its coins gained value. The owner
asked for a direction per coin, with a Figma view (node 2264:2373, "Prediction")
that puts an Up and a Down button under every picked coin. The agent raised
six questions before the build. The owner answered them in the session that
opened the pull request (PR #187).

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **Every coin on a team carries a direction, Up or Down. Substitutes carry one too.** | `short_coins` on `league_participants`, `pending_league_participants` and `match_participants` (`apps/api/pkg/models/models.go`): the set of Down coin ids on the row. Everything else is Up, so an empty set is today's behavior and no row needs a backfill. | shipped |
| **2** | **The direction is fixed at draft time.** A swap moves a coin with its direction. Nothing flips a direction during a league. | The swap endpoint never writes `league_participants.short_coins`, the row that owns a direction; `UpdateTeamAtomic`'s first column map (`apps/api/pkg/store/gorm/league_participant.go`) is the mechanism, and its comment says so. Its second map carries the set onto the pending match row, narrowed to the new starters, which moves a direction with its coin and never changes one. Core's `swap.ts` payload stays a permutation. | shipped |
| **3** | **A Down coin scores the inverse of its price change, with no lower bound.** A coin that doubles gives a Down slot -100%. | `signedGain` in `apps/api/pkg/leaderboard/score.go`, applied to every segment in both scoring versions. The captain still doubles after the sign. Whitepaper section 4.1 carries the formula. | shipped |
| **4** | **The captain doubles Down slots too.** | Same code path; whitepaper section 3.1 already said the double applies to losses. | shipped |
| **5** | **One coin cannot be both Up and Down in one team.** | The existing unique-coin check in `HandleJoinLeague` (`apps/api/api/handlers/leagues.go`) already makes this impossible; `short_coins` must name coins on the team or the join is a 400. | shipped |
| **6** | **No per-league switch. Every league offers both directions.** | No league column, no flag. A switch is a later decision if a creator asks for one. | shipped |
| **7** | **Every view of a team shows each coin's direction.** | `CoinAvatar`'s `direction` prop in `apps/web` is the one indicator; the draft preview, the pitch, match lineups, the swap sheet, the profile line, the share card and the admin roster all pass it. | shipped |
| **8** | **The Figma frame is the design.** "Are you bullish or bearish?" under a picked coin, Up in accent green, Down in danger red, a corner arrow on each avatar. | `apps/web/src/components/DraftCoinRow.tsx`. The captain keeps its crown; the direction is only the corner badge, because two rings do not fit on a 26px avatar. | shipped |

### Consequences worth knowing

- **The contract does not change.** `Gateway.applyLeague` carries no team data,
  and prize shares reach the contract as basis points that the backend computes.
- **Whitepaper version 1.3.0.** A reviewer argued for MAJOR, because the
  version 1.0.0 sentence "each coin scores its price change" no longer covers a
  Down coin. The owner chose MINOR on 2026-09-06: every Up coin scores as
  before, so the old belief is incomplete rather than wrong.
- **"Worst 24h" auto-pick keeps every coin Up.** It is a bet on a bounce, not a
  short. The button copy says so.

## 2026-09-07 — Owner: the direction pills use a soft fill

On the draft screen a picked coin shows two rows of pills: the role row
(Captain, Starter, Super Sub) and the direction row (Up, Down). Figma 2264:2373
draws a selected Up in solid accent green, the same fill the selected Captain
pill uses one line above. The owner looked at the built screen and asked for
the two to differ.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **A selected direction pill uses a soft fill with a colored border and text. A selected role pill keeps its solid fill.** Solid means role, soft means direction. | Green and red stay for Up and Down, because that pairing already means direction on the avatar badge and on the 24h change. The change is the weight, not the hue. `DirectionButton` in `apps/web/src/components/DraftCoinRow.tsx`, on the `accent-soft` and `danger-soft` tokens. This departs from the Figma frame on purpose. | shipped |

## 2026-09-06 — Founders: you buy it you keep it, you earn it you lose it

The 2026-08-21 review confirmed that a bought PRO followed the same rule as an
earned one: a broken streak revoked it, and buying "skips earning it, not
maintaining it". PR #142 shipped the opposite on 2026-09-05 and backfilled every
player who had already paid. Asked to settle it, the founders reversed the
earlier answer.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **A purchased badge is permanent. An earned badge is not.** A broken streak revokes an earned badge at any tier and never touches a purchased one. | `exempt := user.ProViaDev \|\| user.ProViaPurchase` in `apps/api/pkg/notifications/notifications.go`. The demotion sweep skips a buyer; the earned path is unchanged. A buyer cannot lose the flag by accident either — `decideClaim` refuses a same-tier claim and refuses a downgrade, so the earned-claim write that clears `pro_via_purchase` is unreachable while they hold PRO. | shipped |
| **2** | **"Keep" means the badge, the ×2.0 XP multiplier, and the perks** — not the badge alone. | Nothing separates them in code: the multiplier and the reserve bench read the claimed tier. This entry records that the founders were asked precisely this and chose the whole bundle. | shipped |

### Deferred, and deliberately

**Whether a buyer's referral code should also be permanent.** It is today, and
not by a separate decision: section 7.2 ties an active referral code to PRO
status, so permanence propagates. ~~While the invite gate is on, a purchase
therefore buys invite capacity that never expires.~~ Moot since 2026-10-06:
sign-up is open, so a code is no longer invite capacity. The founders were shown this
consequence and chose to leave it and revisit. Nothing in the code separates the
badge from the code it mints, so acting on it later is a change, not a toggle.

---

## 2026-09-06 — Owner: the profile matches Figma and production

The owner put test.league.fun/profile beside production and the Figma frame
(1055:654) and asked for the page to match. Production is the deployed v1
profile; Figma is the design. Where the two agree, the app follows them.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **The profile follows Figma 1055:654, in its order.** One summary panel: identity card, balance card with Deposit and Withdraw, portfolio summary, and the five stats. Then STREAKS AND BADGES with the four-tile ladder. Then PAST LEAGUES with a search field, five cards per page, and pagination. | The app had the right data in a different shape: a small header, a "Wallet balance" card with one link, a single "Badge" card with a progress bar, and a "Your leagues" list of rows. `ProfileSummary`, `StreaksAndBadges` and `PastLeagues` in `apps/web/src/components/` each render one section; `ProfilePage.tsx` composes them. | this PR |
| **2** | ~~**Deposit and Withdraw are links to `/wallet?action=deposit` and `/wallet?action=withdraw`.**~~ **Superseded 2026-09-08**: both open their dialog on the profile. | ~~B5 (2026-08-21) stands: the money flows live on the wallet screen. The two buttons open the matching sheet there, so the profile draws Figma's pair without a second deposit path (invariant 6). `WalletPage.tsx` reads the query parameter.~~ The `?action=` parameter is deleted with the links that were its only caller. One deposit path survives, because both screens mount the same `DepositModal` and the same `WithdrawModal`. | shipped in #212 |
| **3** | **The badge ladder's tiers, thresholds, multipliers and artwork do not change.** Only the layout does. | The 2026-09-01 deferral stands. The four tiles read `BADGE_LADDER`, the tile state comes from `badgeTileStatus` in `packages/core/src/badges.ts`, and the gems are the existing `RankGem`. A tile says "Claimed", offers "Claim", or says "Still grinding", as production does. | this PR |
| **4** | **Past leagues lists completed leagues only.** | Production and Figma both list finished leagues. A running league is counted under "Active teams" and lives on `/leagues`. The profile no longer renders `leaguePhaseBadge` (2026-09-05); the function stays in core with its tests. | this PR |
| **5** | **The controls Figma does not draw stay, under an "Account" heading after past leagues:** the intro replay, connected accounts, the notifications signpost, and sign out. The "Invite friends" card is removed. | Each control has a job the designed sections cannot do, and each is tested. The invite card duplicated the header's "Invite Friends" button and the tab bar's Invite tab, both of which reach `/referral`. | this PR |
| — | **"Total points (XP)" stays.** Figma prints "2.987 LP". | The 2026-08-21 row above. | unchanged |
| **6** | **Dollar figures group thousands: "$1,234.50".** | Asked by the owner on the same day, on seeing a dev balance print "$1000000.00". `formatUsdc` and `formatUsdcRounded` in `packages/core/src/format.ts` insert the comma, so every surface that prints one — cards, wallet, rewards, the OG description, notification copy — changes together. `parseUsdc` reads the figure back: a comma parses only in a grouping position followed by a decimal fraction, which is what `formatUsdc` prints, so a player can paste the withdraw hint. A bare grouped number such as "1,500" is rejected, because a decimal-comma keypad types it for 1.5 and the withdraw path is irreversible. | this PR |

Two wordings follow the app's sentence case rather than Figma's title case:
"Your balance" and "Unclaimed rewards". "Your current rank" takes Figma's
wording; the app said "Current rank".

---

## 2026-09-06 — Owner: the coin pool has no stated size

The draft header carried a pill that read "200 coins". It looked like a rule of
the game. It is not one. The number was also wrong for a private league, whose
pool is the list that its creator selects.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **The pill leaves the draft header, and the docs state no pool size.** Player-facing text names "the league's coin pool" and gives no number. | `DraftHeader` in `apps/web/src/pages/DraftPage.tsx` drops the badge. The same wording change covers `apps/web/edge/pageMeta.ts`, `apps/web/src/pages/HomePage.tsx`, `packages/core/src/onboarding.ts`, `apps/docs/`, `docs/PRODUCT.md`, and `docs/WHITEPAPER.md` § 3.1. The backend's top-200 fetch (`CoinsCount` in `apps/api/scheduler/constants.go`) is unchanged; a change to the pool size is a separate call. | shipped |

---

## 2026-09-06 — Owner: only the player sets the captain

The owner opened the draft with "Starter" and saw that coin shown as captain.
The reconcile step that runs during render filled the empty captain slot with
the first player, and other write paths in `packages/core/src/draft.ts` also set
the captain slot on the player's behalf.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **No role button and no repair sets the captain for the player.** Starter or Super Sub on a coin never sets it as captain. The reconcile step never fills an empty captain slot, and removing the captain never promotes a player. The player sets the captain with the Captain button, or with an auto-pick, which sets the top-ranked coin as captain because the player asked for a whole team. An empty captain slot is a legal state that validation reports. | `assignRole`, `setCaptain`, `autoDraft`, `removeCoin`, and `reconcileDraft` in `packages/core/src/draft.ts`; the section "Only the player sets the captain" in `packages/core/CLAUDE.md`. `pickCoin` is the tap-to-add model, where a tap carries no role and the coin takes the first open slot in roster order, the captain slot first; no web surface uses it. | shipped |
| **2** | **The Captain button changes one role.** Captain on a coin that is not on the team sets it as captain, and the coin that held the slot leaves the team. It is the same move on a partial roster as on a complete five: the button says nothing about where the outgoing captain should go, so it does not re-file it into an open starter slot. | `assignRole` in `packages/core/src/draft.ts`, tested on both roster shapes in `packages/core/src/draft.test.ts`. This is the behavior `main` already shipped; the rule above did not change it. | shipped |

---

## 2026-09-07 — Owner: a revealed league leaves the dashboard

The owner reported the difference against v1: "when I win a comp and claim
results, the comp disappears. In v2 I still see them all."

v1 is right, and this was an unfinished port rather than a decision.
`docs/MIGRATION.md` lists `lib/hiddenCompletedLeagues.ts` as TO-PORT with no
note. v1 hides a completed league once the player opens its reveal, and keeps it
while its prize is unclaimed. The second half is the money half: a v1 player
lost the only route to a prize, and the exception is what the legacy repo added
to fix it.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **A completed league leaves the dashboard once the player reveals it.** ~~The latch is per device, keyed per Privy DID,~~ **The record is per account (2026-09-14, below),** and it records the reveal rather than the hide. | Same rule as v1. ~~Same storage as v1.~~ `GET /leagues` returns every league the player joined, so without it the Completed section grows for the life of an account. Seeing the result is the event, so a reveal reached from a `league_completed` notification counts the same as one reached from the card. ~~`apps/web/src/lib/revealedLeaguesStore.ts`, latched in `LeagueDetailPage.tsx`.~~ `league_participants.revealed_at`, ~~written from `LeagueDetailPage.tsx`~~ written from `LeagueRevealSheet.tsx` and from the dashboard card (2026-12-01, below). | this PR |
| **2** | **A league with an unclaimed prize stays, however often it is revealed.** | The grid is the only surface that puts a claim button next to the league it belongs to. `visibleCompletedLeagues` in `packages/core/src/leagues.ts` owns the rule, and reads `claimed` from `GET /users/self/rewards`. | this PR |
| **3** | **A lost league leaves after its reveal**, because it owes nothing. **Since 2026-12-01 the card's final position is the reveal, so a lost league leaves on the next visit with no click.** | v1's behavior. The league stays in the profile's "Your leagues" history, which is the surface for a finished season. | this PR |

### Two deliberate differences from v1

**An unknown reward list hides nothing.** v1 fell back to the plain hidden list
when `listSelfRewards` failed, so a failed request could hide a league whose
prize was unclaimed. Here `visibleCompletedLeagues` takes `null` for "unknown"
and returns the list unfiltered. The cost of the v1 direction is a lost route to
money. The cost of this one is a card that stays one refresh too long.

**A card revealed before distribution returns when the prize lands.** A league
reads completed from `end_time`, and distribution runs as a separate job. A
winner who reveals in that window meets a known reward list with no row for the
league, so the card leaves and then returns once the row lands with
`claimed: false`. The prize stays reachable from `/rewards` throughout. Holding
the card until each league answers would cost one reward read per card.

---

## 2026-09-07 — Owner: the profile's two remaining Figma misses

The owner put test.league.fun/profile beside production again. The question was
which side Figma settles. Six differences came out of the comparison. Four were
already answered. Sentence case and grouped dollar figures are the 2026-09-06
rows above. The five stats wrap under 1024px, because Figma draws them across a
1252px card. The missing bio line is an account with no `status` set. Two
differences were open.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **The portfolio CTA reads "Claim rewards" in every state, and stays a live link to `/rewards`.** It does not change on the amount. It does not disable at zero, at an unreadable amount, or in a build with no chain addresses. | Figma 1055:687 and production agree on the wording. The 2026-09-06 entry above says the app follows them where they agree. The rebuild flipped the label to "View rewards" on a zero or an unreadable amount. That put the amount in two places, and the figure directly above the button already carries it. Production disables the button instead, which is a dead end. `/rewards` is also where a player reads what they claimed before. The unconfigured build is the same call for a different reason than the sibling Withdraw button: that one links onto a disabled control, while `RewardsPage` swaps the claim button for the sentence naming the reason and still lists the prize history. `PortfolioCard` in `apps/web/src/components/ProfileSummary.tsx`. | this PR |
| **2** | **The Hide control sets the label first, then a glyph that draws the action.** A visible balance offers "Hide" beside a crossed-out eye. | Figma 1055:677 draws that order and that glyph. Production draws the same pair. The rebuild put the glyph first and made it name the state, so an open eye sat beside "Hide". The label and the glyph are read off one record in `BalanceCard`, so they cannot be changed apart. | this PR |

`unclaimedPrizeStatus` in `packages/core/src/claim.ts` does not change. It still
separates loading, unavailable and a real zero, because the "Unclaimed rewards"
figure prints all three and a failed read must never render as "$0.00".

---

## 2026-09-08 — Warm-up timeouts retry only before broadcast

A cold embedded wallet's first signing call can time out in wallet auth,
before anything is broadcast. v1 retried exactly this class once
(`sendTxWithWarmupRetry`). The port marks it retryable instead of resending
itself: every money surface already keys its retry offer off the verdict, so
an automatic resend would be a second mechanism for one decision.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **A hash proves broadcast and always wins over the message.** A timeout carrying a hash stays non-retryable even when its prose matches the warm-up pattern. | Only the `wallets/authenticate` alternative proves where a failure happened; `no response` and `aborted` are generic transport prose. The adapters attach a hash only after `sendTransaction` returns one, so a hashless failure is pre-broadcast by construction. `HostTxError` owns the rule, in its constructor, so direct construction and `toHostTxError` cannot disagree. | this PR |
| **2** | **A timeout runs its witness before any retry verdict.** The PRO, claim, and orphan-sweep flows re-read the allowance, the claimable balance, and the source balance first, and only then honor a retryable verdict. | The witness is what catches a purchase that landed on an earlier attempt. A retry past it charges twice (PRO, sweep) or re-sends for nothing (claim). Withdraw has no witness — no balance can prove a transfer's outcome — so the hash clause is its only guard. | this PR |
| **3** | **Timeout copy follows the verdict it was given.** A retryable timeout says nothing was sent; a non-retryable one says the transaction may be on its way. | The join sheet branched while the other surfaces printed the cautious line beside a live retry button. `describeTxError` owns the generic pair; the wallet page, the claim notice, and the PRO modal branch the same way in their own words. | this PR |

---

## 2026-09-08 — Owner: a player can switch the captain mid-league

The owner confirmed the mid-league captain move is legal. The port follows v1's
Edit team: the new captain takes slot 0, and the old captain takes that coin's
slot. It works without a bench. Both slots restart scoring at the switch.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **A player names a new captain at any time before the league ends.** The old captain takes the new captain's slot, among the starters or on the bench. | v1's Edit team allowed the move through drag and drop onto the captain slot. The backend accepts any permutation of the same coin set and re-baselines each changed slot. ~~`buildCaptainSwitchRequest` and `editAvailability` in `packages/core/src/swap.ts`, picked on the Edit team sheet in `apps/web/src/components/SwapSheet.tsx`.~~ The sheet went away on 2026-09-08 (see the entry below): the move is now a drag or a tap onto the captain slot, through `swapSlots` and `editAvailability` in `packages/core/src/swap.ts` and `apps/web/src/components/TeamEditor.tsx`. | shipped in #208, recorded here |

---

## 2026-09-08 — Owner: Edit team is in place, with drag and drop like v1

v1 edited the team on the pitch. The port shipped a pick-list sheet instead,
which needs a player to read three lists to make one move. This entry returns
the interaction to v1's, and states the two rules where v2 does not follow it.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **The edit happens in place on the Team tab pitch.** "Edit team" toggles an edit mode; there is no dialog. A mouse drags a coin onto its new slot. A touch or a keyboard activates a slot to hold it, activates a legal target to swap, and activates the held slot again or presses Escape to release it. Drag is offered on a fine pointer only; on a coarse one the slots are tap-only, so a pan stays a pan. | Both paths call one core function, so the state model does not know a tap from a drag. The touch path is not optional: HTML5 drag events never fire on Android, and the browser gate runs the mobile project with `hasTouch`. Every slot in edit mode is a real `<button>` named "TICKER, captain" / "TICKER, starter n" / "TICKER, super sub n", so a screen reader reaches the move a mouse does. `apps/web/src/components/TeamEditor.tsx` and `TeamPitch.tsx`, on `swapSlots` in `packages/core/src/swap.ts`. `SwapSheet.tsx` is deleted — one way to edit a team (invariant 6). | this PR |
| **2** | **A starter cannot swap with a starter, and a reserve cannot swap with a reserve.** Legal moves are captain with a starter, captain with a reserve, and starter with a reserve. | A reorder inside one row has zero effect on the game, and the backend would still write a swap event per changed active slot, so a starter reorder costs a player two re-baselined slots and buys nothing. v1 allowed it. `canSwapSlots` in `packages/core/src/swap.ts` owns the rule; the pitch rings only the legal targets and refuses a drop on the rest. | this PR |
| **3** | **A save that changes nothing is impossible.** Confirm stays disabled until the draft differs from the team slot for slot. | The backend accepts a no-op and reports success, so v1 spent a request and told the player their team was saved when nothing moved. `editRequest` in `packages/core/src/swap.ts` returns null for an unchanged draft, and that null is what disables the button. The scoring notice above it counts the active slots that restart, from `changedActiveSlots`, which mirrors the handler's `diffActiveSlots`. | this PR |

Decision 1 of the 2026-09-06 entry ("only the player sets the captain") is
satisfied, not weakened: a drag onto the captain slot IS the player naming the
captain. No repair and no role button sets it.

---

## 2026-09-08 — Owner: a flow does not redirect to open a dialog

The owner pressed **Deposit** on the profile and landed on `/wallet`, a page
they had never seen. The button had no work of its own to do there. It moved
the player to another screen so that screen could open a dialog.

**The rule: keep the player on the page when the remedy is a dialog.** If a
control can open the dialog where the player already is, it opens it there. A
link to another route is correct when the destination is a real page with
content of its own. It is wrong when the destination exists only to host the
dialog.

The rule is not new. `apps/web/src/components/SignInCta.tsx` already carries
it for sign-in, and states the cost in one line: a `<Link to="/login">` throws
the flow away. This entry generalizes that argument to every dialog.

Three things make a redirect expensive:

- **It discards component state.** The draft screen holds the lineup in
  component state. A route change loses the team the player just built.
- **It fires guards that were never about leaving.** `useUnsavedDraftGuard`
  raises "Leave the draft?" over a click that meant "deposit".
- **It strands the player.** The destination has no way back to the flow, so
  the player has to find the entry point again.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **The profile's Deposit and Withdraw open their dialog on the profile.** `/wallet` keeps the address, the explorer link and its own copies of both flows. | `BalanceCard` in `apps/web/src/components/ProfileSummary.tsx` mounts `DepositModal` and `WithdrawModal`. `WithdrawModal` moved out of `WalletPage.tsx` into `apps/web/src/components/WithdrawModal.tsx`, so the two screens mount one component — a transfer that cannot be reversed must not have two implementations that can disagree (invariant 6). | shipped in #212 |
| **2** | **`/wallet` keeps no `?action=` parameter.** | The profile's two links were its only caller. | shipped in #212 |
| **4** | **`/wallet` keeps exactly one door: a link on the profile's balance card.** | The rule takes every flow off that route, and a review found the route had been left with no in-app link at all. The link has to sit on the profile rather than in the header's account menu, because that menu is hidden below 640px. The page still holds what no dialog does: the full address, the chain's ledger, and lifetime winnings. `ProfileSummary.tsx`. | shipped in #212 |
| **3** | **A dialog moved onto a glass surface needs a browser test.** | Every `Card` in this design system carries `backdrop-filter`, which makes it the containing block for a `fixed inset-0` layer. `dialogPortal` lifts the layer out, and `tests/e2e/profile.spec.ts` measures it against the viewport at both widths. This is the `JoinConfirmModal` failure, and jsdom cannot see it. | shipped in #212 |

### The sweep

Every internal link in `apps/web` was read against the rule. Two more carry
the pattern.

| Where | What it does | Verdict |
|---|---|---|
| `BuyProModal.tsx`, "Deposit USDC" on `insufficient_usdc` | Linked to `/wallet` from inside the purchase dialog. | **Fixed, shipped in #212.** `BuyProModal` opens over the draft screen through `ReserveLockModal`, so the link discarded the lineup and raised the draft guard. `ReserveLockModal` already opens `BuyProModal` in place for that reason, and this link was the one remaining leak in the same chain. It is now `DepositPanel` in the notice — the same component, and the same answer, `JoinWalletGuard` gives a blocked join. |
| `JoinWalletGuard.tsx`, "Open wallet" | Linked to `/wallet` from the blocked join step. | **Removed, shipped in #212.** For `insufficient_funds` the guard already mounts `DepositPanel` inline, so the link was a second way to abandon a join. For `no_wallet`, `/wallet` renders only "Your wallet is still being set up", which the guard already says. It was also the only anchor mid-draft carrying its own `onClick`, so `DraftPage.test.tsx` used it to pin the exit guard's `stopPropagation` rule (`useUnsavedDraftGuard.ts`); that test now passes a handler to its own outside link, which tests the rule without depending on a product control. |
| `/rewards` from `ProfileSummary`, `RevealWinnersSheet`, `WalletPage` | Links to the prize page. | **Keep.** `/rewards` is a real page: prize history plus the claim. `Gateway.claim()` drains the whole accumulator, so the claim UI is deliberately one implementation. |
| `/settings/notifications` from `NotificationsPanel`, `WebPushPrompt`, `ProfilePage` | Links to the settings page. | **Keep.** A real page, with a switch per notification type. |
| `?reveal=1` on `/leagues/:id` | Opens the winners sheet from the query string. | **Keep.** This is the rule already satisfied. The dialog opens on the page it belongs to, and the URL is the state, so a share and a reload both work. |

## 2026-09-09 — Owner: a dollar amount shows two decimals

The owner saw "$30.6796" on the profile's balance card. `formatUsdc` printed
every non-zero digit of the atomic amount, up to six.

**The rule: a dollar amount shows exactly two decimals, never more.** USDC has
six decimals on chain. The screen shows cents.

Sub-cent digits are cut, not rounded. A balance the player reads is a balance
they can withdraw. The withdraw hint prints the same figure. `validateWithdraw`
rejects an amount above the balance. Rounding half up would print "$30.68" for
30.6796 USDC. The paste would then be refused. Projections keep their own
rounding. `formatUsdcRounded` and `formatUsdcCompact` round an expected payout
to the nearest cent. Nobody withdraws a projection.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **`formatUsdc` prints exactly two decimals and cuts the rest.** Every balance, fee, claim, receipt and wallet prompt goes through it, so no surface can print a third digit. | `packages/core/src/format.ts`. `format.test.ts` pins the cut. `wallet.test.ts` pins that the printed figure of a dusty balance still passes `validateWithdraw`. `ProfileSummary.test.tsx` pins the card. | shipped in #219 |

## 2026-09-09 — Owner: the announcement names the league and the price

The Telegram post was one line and a link. A reader in the group had to open
the card to learn which league it was, and what it cost. The owner asked for a
fixed layout that says both in the message itself.

**The layout: league name, `Public`, the entry fee, and a "CLICK AND JOIN NOW"
button.**

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **The message carries the league name, the type and the entry fee**, above the card. | The 2026-09-04 call put every fact in the card. That was right about the card and wrong about the copy: a group scrolls past an unfurled image, and the line above it said nothing. `telegramAnnouncement` in `apps/api/scheduler/leaguecreated.go`. A free league reads "Free entry", the same word the league card and league detail use. | this PR |
| **2** | **The join button goes to the leagues list, not to the league.** | The owner asked for one destination for every announcement. A player who taps it sees every joinable league, including this one. `/dashboard` is not a route — it reaches the list only through the SPA catch-all — so the button names `/leagues` directly. | this PR |
| **3** | **The preview card still names the specific league.** | `link_preview_options.url` picks the card independently of the text, so decision 2 costs nothing: the group still sees this league's art, entry fee, prize pool and player count. This is the 2026-09-04 call, unchanged. | this PR |
| **4** | **An unconfigured `telegram.web_app_url` skips the post.** | Both the button and the card are paths on that origin. With no origin the message is a dead button and no card. `MarkAnnounced` has already claimed the league, so fixing the config later does not post a stale league to every group. `TestAnnouncePublishedLeague_NoWebAppURLSkipsButStillMarks`. | this PR |

The message is sent with `parse_mode: "HTML"`, which the button needs. Every
value in the text is escaped with `html.EscapeString`, the league name and the
button's own URL alike.

## 2026-09-09 — Owner: the invite gate applies in the Farcaster mini app too

Opening the mini app skipped the invite screen and produced no account. The
owner's call: "also on farcaster you should have the invite code gate."

The bypass was never a founder decision — it was an implementation choice
recorded only in `RequireInvite`'s own comment, on the grounds that a mini app
has no UI for a typed code.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | ~~**A Farcaster host no longer bypasses `RequireInvite`.**~~ Superseded 2026-10-06: the gate is removed. | The backend's `require_referral_code` is on in both environments and does not care which surface asks. Skipping the screen did not skip the rule: it removed the only way to satisfy it, so every mini app player registered without a code, was refused, and reached the app with a Privy DID and no `users` row. `apps/web/src/components/RequireInvite.tsx`. | this PR |
| **2** | ~~**A `referral_code_required` refusal sends the player to `/invite`, on every surface.**~~ Superseded 2026-10-06: the backend no longer sends it. | `isAuthenticated` means a Privy identity, not an account, and the two come apart exactly here. `RegistrationBridge` computed the outcome and dropped it, which is issue #228: a signed-in player reading "User not found" on every screen with nothing telling them why. `apps/web/src/lib/registrationGate.ts` carries it to the gate. | this PR |
| **3** | ~~**Entering a code re-runs registration in the same page load.**~~ Superseded 2026-10-06: no screen asks for a code. | The bridge allows one attempt per DID, so a code accepted by `/invite` would otherwise be stored and never sent, and the player would sit behind the gate they had just satisfied until they reloaded. The attempt counter is part of the latch key. | this PR |

This does not change `docs/WHITEPAPER.md` §7.2. That section already describes
one app gate in front of an anonymous visitor and says nothing about a
per-surface exemption; the code was the outlier, and now matches.

## 2026-09-09 — Registration checks for the account before the invite gate

From the moment the gate change above went live, every reload sent a
signed-in player to the invite screen, on league.fun and in the Farcaster mini
app alike.

`RegistrationBridge` re-sends `POST /auth/register` on every page load, and it
holds no code once the account exists. `HandleRegister` checked
`require_referral_code` before it checked for the account, so that reload
answered `referral_code_required`. Before the gate change the web app dropped
that answer. Now it carries the answer to `RequireInvite`, which is the screen
the owner saw.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **An existing account answers 409 before the invite gate runs.** | The gate protects signup. An account that exists has passed it, and a code it no longer holds is no reason to challenge it again. `HandleRegister` in `apps/api/api/handlers/auth.go`; ~~`TestHandleRegister_ExistingAccountAnswersConflictBeforeInviteGate`~~ `TestHandleRegister_ExistingAccountAnswersConflict`. | this PR |
| **2** | ~~**A new identity with no code is still refused.**~~ Superseded 2026-10-06: it registers. | ~~The gate itself does not change. `TestHandleRegister_NewIdentityWithoutCodeIsRefused`.~~ `TestHandleRegister_NewIdentityWithoutCodeRegisters`. | this PR |

~~The local stack runs with `require_referral_code: false`, so neither e2e suite
reaches this branch. The unit test with the flag on is the regression test.~~
The flag and that test are gone since 2026-10-06 (entry below).

## 2026-09-09 — Owner: the scheduler runs from the database, one schedule per league

The scheduled-league configuration lived in `config.yaml`, and an operator
changed it by editing that file and restarting the scheduler. A scheduled league
had no identity beyond its rendered display name, which is issue #217: a rename
left two name shapes in the table, `resumeIncompleteWave` compared names for
equality, and a whole wave was minted twice against the live mainnet Gateway.

The owner asked for a table an operator owns, and answered six questions about
what replaces the wave planner. Design: `docs/superpowers/specs/2026-09-09-scheduler-cron-design.md`.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **A mint is identified by `(job_id, fire_at)`, unique in the database.** Names become output, and no code parses one. | This is the fix for #217. `naming.go:30-40` already predicted the failure it replaces: two name shapes differ as full strings, so no `UNIQUE` violation fires and the wave mints again. A structural key cannot be defeated by a rename, a season token or a punctuation edit. `scheduled_job_fires` in `apps/api/pkg/models/schedule.go`. | shipped, this PR |
| **2** | **One schedule per league. The stagger tiling goes.** The owner chose this over keeping wave-level tiling: "One cron per league, no wave tiling." | Today `league_duration == maxStaggerIndex * enrollment_duration` is enforced at boot, so exactly one paid league is enrollable at a time and the slots tile by construction. Per-league schedules drop that guarantee, and an operator can open a gap or an overlap. **The engine reports one and does not refuse it** (`AnalyzeCoverage`), because the freedom is the point. Read a coverage gap as a configuration choice, not as a bug. | shipped, this PR |
| **3** | **A schedule is either a cron expression or an anchor plus an interval.** | Cron cannot express production's cadence. `deploy/prod/config.yaml` runs 36-hour enrollment across three slots, so a wave lands every **108 hours**, and cron has no "every N hours from an epoch". Production imports as `interval` and its calendar does not move; `cron` exists for a short-format league such as Flash. Verified against mainnet on 2026-09-10: the live wave sits at +0h, +0h, +36h, +72h from slot 0. | shipped, this PR |
| **4** | **After downtime, mint the most recent missed fire only, at its own scheduled times.** The owner: "mint the most recente MISSED fire only, if no miss is nop." A fire whose enrollment window has already closed is recorded and skipped. | Minting every missed fire spends gas, and for a sponsored league treasury seed, on leagues nobody can enter. Minting none is today's behaviour, and it is why production's wave numbers run 1 to 95 with 25 missing: the lapsed-coverage branch creates one wave whatever the outage length. `PlanFire` in `apps/api/pkg/schedule/plan.go`. | shipped, this PR |
| **5** | **`#N` is a per-job counter, seeded once from existing rows.** The owner: "per job counter but the migration must backfill so that we don't start again from #1." | The counter replaces a regex over display names. The seed reads the maximum across **both** name prefixes, because a renamed league reads 0 under the new prefix alone and mints `#1` beside an existing `#92`. Measured on the test server: `Telegram Smoke Test` has legacy rows to #92 and no plain-prefix rows at all. Consequence to expect: two jobs can diverge, because a paused job stops counting. `#N` is a run count, not a wave number. | shipped, this PR |
| **6** | **A job names a wave key, and fires that share it share a `wave_id`.** | Streaks count consecutive public league **waves** (`docs/WHITEPAPER.md` §5.2), and with one schedule per league nothing else groups them. The id is derived, not stored: `wave_id` has no table behind it and its only readers are `GROUP BY wave_id` in `ListWavesAfterEnrollmentStart` and `DISTINCT l.wave_id` in `ListConfirmedJoinedWaveIDs`. An interval job buckets on its own fire index, never on elapsed unix time, or a staggered wave splits at most origins and joining one slot stops counting as joining the wave. | shipped, this PR |
| **7** | **Legacy `'26` names are data, never identity, and are never renamed.** Issue #217 asks for this ruling by name. | A rename would rewrite rows that on-chain leagues already reference, and `leagues_name_key` would collide where both shapes exist at the same wave number. The names are read exactly twice, both at migration time: to seed the counter, and to stamp history. Nothing reads one afterwards. | shipped, this PR |
| **8** | **A sponsored league that the treasury cannot cover is still created unseeded, and the shortfall becomes a record.** | This is issue #160. The database erased the intent: a league meant to carry 50 USDC and a league never meant to carry anything were byte-identical rows. `sponsor_requested_usdt` carries the intent while `sponsor_amount_usdt` keeps mirroring the chain, so no column ever claims money the contract does not hold. On-chain behaviour does not change. | partly shipped, this PR: the intent columns ship, and a shortfall is a badge on the admin leagues row rather than a page of its own; the alert channel does not. The orphan on-chain leagues are closed — see 2026-09-12 |

---

## 2026-09-10 — Owner: the league standings show LP at every width

A player reported it, in the owner's words relayed to the agent: "in the
league leaderboard I see players and teams, before I also saw the score, now
I do not." The owner's call: look at what v1 did and fix it.

v1's `ManageLeagueModal` showed LP on every width. On a phone it pinned LP to
the right of the row and drew no payout. #61 B2 kept the payout on the phone
and removed LP until the C1 rank arrow shipped on league detail. That arrow
needs rank history the backend does not store, so the wait had no end date,
and a player read the gap as a bug.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **Below `sm`, the league standings row shows LP under the player's name, before the lineup.** From `sm` up the labelled LP column stays as B2 drew it, and the two copies are exact complements. | The payout keeps the trailing column, so B2's reason for it stands. LP goes under the name rather than beside the payout because the trailing group has no fixed width on a phone, and a stacked second value would take the width from the lineup on every row. This is the layout v2 had before #70 and the layout the winners reveal kept throughout. `LeaderboardPanel` in `apps/web/src/pages/LeagueDetailPage.tsx`; `StandingColumns` carries the complement rule; `LeagueDetailPage.test.tsx` pins the pair. | this PR |
| **2** | **C1's league-detail arrow no longer gates mobile LP.** | The arrow, when it ships, joins the LP that is already there. `docs/design/rank-history.md` strikes its own "B2 is waiting on this" note. | this PR |

## 2026-09-10 — Owner: the migration is one transaction, and an outage is minted by hand

Three calls made while reviewing the implementation plan, on
[PR #236](https://github.com/League-fun/leaguefun/pull/236).

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **The new tables, the new columns and the whole backfill land in one transaction, derived from the old schema.** The owner: "when the new tables with new dimension are added to the databse, in the same transaction we do backfill all the data starting from the old schema in such a way that when the new scheduler starts, with configurations which match exaclty what the old scheduler engines was using, the miniting restarts without problems." | Postgres has transactional DDL, so `apps/api/db/migrations/028_scheduler_jobs.sql` runs `BEGIN` to `COMMIT`. Either the model exists with history stamped, or none of it does, and the engine can never observe a half-built model. **Derive rather than read the file**: `deploy/prod/config.yaml` had already drifted from the data — commit `04fdd0f` dropped `Free Money` while `Free Money '26 - #16` was open on mainnet with 50 USDC seeded. Data cannot drift from itself. Verified on production 2026-09-10: the derived 36h, 72h, 108h and 12h match the file exactly. | shipped, this PR |
| **2** | ~~**`enabled` is not derived. The scheduler reconciles it at boot from the same configuration the old engine ran on.**~~ **Reversed 2026-09-11: `enabled` IS derived, and the operator is its only writer after that.** | ~~SQL cannot read YAML, and which leagues are active lives in `scheduled_leagues.leagues` and `creation_enabled`. So every job arrives disabled and `ReconcileEnabled` enables what the file names.~~ The premise was false. `cmd/migrate/post_migrate.sql` already hardcodes the same league list twenty lines away, so SQL does not need to read the file — it needs to name the set, once. The reconcile was a second writer fighting the operator: a schedule enabled in the panel was silently paused on the next scheduler restart, which then needed `operator_owned` to mark the rows it must not touch, which then needed a third method when that flag bit. The owner: "cantt the fucking migration script simply inset the scheduled league correctly?" Migration 028 now names production's live set in its `enabled` expression (`Degen Summer`, `Moonshot League`, `Send It Season`), and `Free Money` and `Flash League` arrive disabled. Deleted with it: `ReconcileEnabled`, `operator_owned` (column, model field, three SQL predicates), `SetEnabledForNames`, `SetEnabledByOperator`. | reversed, this PR |
| **3** | **An outage that swallows a fire leaves no joinable league until the next scheduled fire. An operator mints that wave by hand.** The owner: "if an autage like this happen we will mint manually." | Today's lapsed-coverage branch (`apps/api/scheduler/leagues.go:101-109`) anchors at `now`, so enrollment reopens on restart. The calendar rule does not, and on production the gap can reach **108 hours**. That is deliberate: anchoring at `now` is what makes the calendar drift after every outage, and it produced the 25 missing waves. **Read a multi-day gap after an incident as this decision, not as a bug.** The remediation ships with it: `cmd/mintfire` takes a job and a fire time and mints through the same claim path the tick uses. It **converts the `skipped` row** catch-up wrote, rather than refusing it, and it refuses only `minted`, an in-flight `claimed`, or a time the job's schedule never produces. | shipped, this PR |
| **3b** | **A hand-minted league opens a fresh enrollment window, from the moment it is minted.** Its `fire_at` keeps the original scheduled time. | The original window has closed by definition — that is why catch-up skipped it — so reusing it would mint a league nobody can join, which does not answer the outage. Keeping the original `fire_at` means the record still says which fire this answers, and the job's grid is untouched because `last_fire_at` moved past it when the skip was recorded. This is a one-off catch-up league, not a shift of the calendar. | shipped, this PR |
| **4** | **An admin mutation may touch a league, and may cause the backend to send a transaction.** | The 2026-09-01 entry made the admin **league views** read-only and said adding a mutation is a new decision. This is that decision. Two admin mutations already exist — `POST /admin/users/influencer` and `POST /admin/users/note` (`apps/api/api/main.go:416-417`) — so what is new is narrower and sharper: the first that touches a league, and the first that spends gas or moves player money. New handlers follow the established shape at `apps/api/api/handlers/admin.go:90-147`: bind, resolve, mutate, write `admin_audit_log`, and answer 500 when the audit insert fails. | shipped, this PR |
| **6** | **`leagues.hidden` takes a league off the players' screens without deleting its row.** Display only, and NEGATIVE on purpose. | On 2026-09-10 the owner deleted three league rows by hand to stop players seeing the duplicates issue #217 minted. That was the only tool available, and the cost is permanent: on-chain leagues 45, 46 and 47 now have no row, so they can never be stamped, guarded or reconciled. The column removes the reason to delete. **The field is negative because GORM writes a bool's zero value**, and `apps/api/api/handlers/leagues.go:1130` and `apps/api/scheduler/leagues.go:585` both build these structs without naming every field — a positive `visible` would make a forgotten field hide the league from every player on the next mint. **It must never reach the money path** — a hidden league with participants still scores, resolves, distributes and pays, and filtering it out of `buildLeaderboards` or `distributeLeague` would strand real funds. The filter goes in `visibility()` (`apps/api/pkg/store/gorm/league.go:19-81`), whose `nil` user is already the trusted-internal path, so operators keep seeing everything. Stack 1 ships the column and the filter; stack 3 ships the toggle. | shipped, this PR |
| **7** | **Defer everything a `SIGNER` cannot do.** | The scheduler holds `SIGNER_ROLE` and nothing else, asserted against the chain at boot (`apps/api/scheduler/main.go:519-533`). So these stacks build only `createLeague` under a signed voucher and `distribute`. `cancelLeague` needs `MAINTAINER_ROLE`, which no service holds, and `sponsorLeague` is not deployed at all — both are deferred until someone decides who holds the key, and neither is designed around here. This is what keeps a scheduler refactor from turning into a custody decision. | shipped, this PR |
| **5** | **A player sees the on-chain prize pool and nothing about a shortfall.** The owner: "nothing, that's something the operator must know." | Issue #160 asked for this call before any UI change. `prize_pool` already mirrors the chain, so a league that opened unseeded shows zero rather than an advertised pool the contract cannot pay — which is what the issue argues for. The intent, the audit row, the alert and the treasury view are operator-facing. **Stack 2 therefore ships no player-facing change**, and `docs/WHITEPAPER.md` §2.4 needs no edit: League.fun still supplies a free league's pool, and a shortfall is a failure to meet that intent rather than a change to the mechanic. | partly shipped, this PR: the intent columns ship, and a shortfall is a badge on the admin leagues row rather than a page of its own; the alert channel does not. The orphan on-chain leagues are closed — see 2026-09-12 |

## 2026-09-11 — Owner: the prize ladder is per schedule, and the round cadence is per league

Two calls made while reviewing the scheduler refactor ([issue #217](https://github.com/League-fun/leaguefun/issues/217)).

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **A schedule sets how much of the top ladder gets how much.** The owner: "flash leagues do foresee to change how much of the top ladder gets how much." | `docs/WHITEPAPER.md` §6.1 and §6.2 describe one ladder for the whole platform: the top 30% at an exponent of 0.65. A short-format league pays a different slice of the table, so the shape is a property of the schedule. `scheduled_jobs.winner_share_bps` and `payout_alpha_bps` carry it; a league **copies both at mint** and keeps them for its whole life, because the matchmaker and the payout run after people have joined and an edit must not re-shape a prize somebody entered for. **The panel requires both and refuses 0** — the owner, on seeing the form apply one silently: "tjere should be not a platform default, it makes only congusion all goelds must be required and explicitly set." 0 survives only on league rows minted before the columns existed, and resolves to the platform ladder, so no league that exists today changes shape. `pkg/distribution/ladder.go` is where it lives; `distribution.go`'s own note already said a per-league distribution was the right home for a variable alpha, and this is that home. The `Flash League` seed row carries a DRAFT shape (top 10%, exponent 1.0) and is DISABLED: the numbers are the owner's to confirm before it is turned on. | this PR |
| **2** | **A schedule's round cadence decides its leagues' rounds.** | `scheduled_jobs.round_duration_ns` shipped with the design's own note that it "replaces the global `matchmaking_interval`" — and nothing read it. An operator could set a 1-hour cadence on a short-format schedule, get a 200 back, and watch every round still land 12 hours apart. `leagues.round_duration_ns` carries it, copied at mint for the same reason the ladder is: `nextRoundForLeague` walks rounds from `start_time`, so a cadence edited mid-league would move matches already played. 0 keeps the global, which is every custom league and everything the wave planner minted. `scheduler/matchmaker.go`'s `roundInterval` is the one reader. | this PR |

## 2026-09-12 — Owner: one scheduler, any live league can be sponsored, and the orphan leagues are closed

Three calls made while validating the scheduler refactor on the local stack.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **The database-driven engine is authoritative and the v1 scheduler is deleted. There is no rollback.** The owner: "make it authoritative and retire v1 scheduler completely. no dead code, nothing" — and, on being told `engine_mints` was the rollback: "engine_mints what does it even mean? there's no fallback." | The flag was a real fallback in the code (`EngineMints` false ran the wave planner and dark-ran the engine), but it was not a real *rollback*: the wave planner reads `scheduled_leagues.leagues` from the YAML and knows nothing about a cron schedule, a per-schedule prize ladder or a per-schedule round cadence. Flipping back after an operator had configured any of those would not restore the previous behavior, it would silently drop what they configured — and `Flash League`, a cron schedule with no YAML equivalent, would stop existing. A fallback that cannot reproduce the state it falls back from is a liability, not a safety net. **Deleted:** the wave planner (`scheduleEnrollment`, `planWave`, `resumeIncompleteWave`, `scheduleLeague`), `scheduler/naming.go`, `scheduler/unscheduled.go`, `cmd/schedulediff`, `models.FireDarkRun`, `engineDeps.mintEnabled`, `plannedMint.legacy`, the whole `scheduled_leagues:` config block and the `scheduled_leagues_immediate_start` dev seam. About 1,900 lines. **What replaces the pre-flight check:** `pkg/schedule/parity_test.go` asserts the migrated calendar against the census's own history, and the admin panel's next-runs preview plans from the same `schedule.NextFire` the tick does. **What replaces the local stack's leagues:** `dev/entrypoints/scheduleseed.sh` seeds two `scheduled_jobs` rows and pauses the five production ones. | shipped, this PR |
| **2** | **Any league that is live on chain and has not ended can be topped up, from the league row.** The owner: "the league do not have any button to sponsor. i said that any league can be sponsored (not closed ones)." | A shortfall is a state of one league, so the answer to it belongs on that league rather than on a page of its own — which is why the Sponsorship page was deleted on 2026-09-11. `POST /admin/leagues/:id/sponsor` calls `sponsorLeague(leagueId, amount)` and the leagues table carries the action next to the shortfall badge. **The endpoint writes no league row**: the Gateway emits `LeagueSponsored`, and the indexer credits `prize_pool` and the sponsored share from that event (`scheduler/leaguesponsored.go`, through `processOnce` so the WS delivery and the catch-up scan cannot double-pay). The owner made that call — "the prize_pool should change should come from the chain listener which listens to the event emitted by the chain" — and it is the only version that is correct, because `sponsorLeague` is permissionless: a write inside the endpoint would record the sponsorships this platform sent and silently miss every one that anybody else sent. `sponsor_requested_usdt` is deliberately NOT moved, because that column is what a SCHEDULE asked for and is what makes issue #160's shortfall legible. It is **not** the seed mechanism: `voucher.initialPrizepool` draws on the Gateway's allocable excess and only at createLeague, while `sponsorLeague` moves the caller's own tokens, so this path needs a balance and an allowance. The caller is the backend signer — the same key the scheduler creates leagues with, no second custody surface — under the 2026-09-10 §4 call that an admin mutation may spend gas and move money. ~~**`sponsorLeague` is absent from the live mainnet implementation** (selector `d2d48755`, verified by byte scan of `packages/contracts/deployments/base-mainnet.json`); it is present on every local and Sepolia Gateway and reaches mainnet with the v-next upgrade, so the handler answers 501 there rather than a bare revert. `docs/WHITEPAPER.md` keeps sponsored leagues at **Blocked** for that reason.~~ **Superseded 2026-10-22:** `sponsorLeague` is live on mainnet since the upgrade in Base block 52949732, for Merkle leagues (`packages/contracts/deployments/base-mainnet.json`). The handler still answers 501 for a Gateway without the selector. | shipped, this PR; ~~blocked on mainnet until the v-next upgrade~~ live on mainnet since 2026-10-22 |
| **3** | **The four on-chain leagues with no database row are accepted, not a backlog item.** The owner: "(28, 45, 46, 47) where manually removed by me to remove double minted leagues from user view. not a problem." | Issue #160 and three documents carried "reconcile the orphan on-chain leagues" as outstanding work. It is not. The rows were deleted deliberately, by the operator, to take issue #217's duplicates off the players' screens with the only tool that existed at the time. The leagues they point at are the DUPLICATES — the ones that should never have been minted — so there is nothing to recover and nobody to pay. `leagues.hidden` removes the reason to ever do it again, which is the part that mattered. Stop listing it as a gap. | closed, this PR |

## 2026-09-11 — Owner: the onboarding backfill is retired, not deferred

`026_backfill_onboarded_at` stamped `onboarded_at = created_at` on every row
where it was NULL. It was written so that accounts predating the first-run
carousel (issue #61 A1) would not be shown it.

The owner's call, made while reviewing the migration runner: that reasoning
stopped holding at the 2026-09-09 cutover. `models.User.OnboardedAt` defines
NULL as "the carousel has never been shown", and after the cutover every
surviving account is NULL until it completes one. The UPDATE therefore no
longer separates "already onboarded" from "not yet onboarded" — it stamps both,
suppressing the carousel for people who have never seen it.

Measured on the boxes the same day: 87 of 123 rows on production and 44 of 49
on test.

**The file is emptied rather than deleted.** The version stays in
`schema_migrations` so a ledger that already records it stays valid, and so a
database adopting the ledger needs no special case for a gap. It is declared
`safe` because it now touches nothing.

Emptying it — rather than relying on a baseline — is what makes this safe on
the test box specifically. `--baseline` ships in the same binary as the runner,
and `lf-deploy` runs `migrate` inside the same `docker compose up` that
delivers that binary, so there is no moment at which an operator could record
the skip before the first deploy would have applied it. A runbook line cannot
close that window; an empty file can.

## 2026-09-11 — Owner: every panel is liquid glass

The owner reviewed the desktop pass and asked for two things: an even hover
glow on every league card, and "every opaque or semi-transparent element,
like the header and the league cards' details section, in liquid glass."

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **Every panel-level surface is a liquid pane: the Figma wash with a specular sheen over it, a lit top edge and soft drop, and a backdrop that is blurred and saturated.** The app bar, the tab bar, the league card's panel, `Card`, every dialog, the account menu, the draft's sticky bars, toasts, the profile's outer panels and the marketing sections. | Figma's fills stay underneath as the wash; the pane is three additions on top, so the hue and the lighting direction of each surface are still Figma's. The values are tokens (`--lf-glass-liquid-*`, `packages/tokens`), the compositions are `theme.css`, and `glassSurface` in `@leaguefun/ui` is the one class string per surface, so a header and a card cannot drift. Controls (pills, ghost buttons, stat tiles inside a card) stay flat: a nested backdrop filter per tile costs paint on every scroll and adds nothing a reader sees. | this PR |
| **2** | **The hover glow on a league card is even on all four sides, in every section.** | The Active carousel is a scroll box, and a scroll box clips its children's shadows. It now pads itself for the glow and pulls the same margin back, so the cards stay where the grid puts them. `ActiveLeaguesCarousel` in `LeaguesPage.tsx`. | this PR |

---

## Admin operations (2026-09-11)

The owner requests match results and admin invitations in the admin panel.
League detail includes every stored match and its round, participants, scores, and result.
A fully verified admin session can create another admin account with generated credentials.
The operator shares credentials privately. Authenticator enrollment remains mandatory. The panel does not send email.
This extends the earlier command-line-only provisioning decision in `ADMIN_AUTH.md`.

---

## 2026-09-12 — Owner: cutover data ships in SQL unless its inputs live off-chain

A data repair that SQL can express ships as a migration. A repair whose inputs live
off-chain ships as a command that previews by default and writes only with an
explicit flag. No manual cutover scripts for what a migration can carry.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **A repair that SQL can express ships as a migration.** `post_migrate.sql` is the pattern: data fix before constraint, order matters. | A hand-run script on the box is archaeology the next environment repeats. The constraint half already runs in CD; the data half rides with it. | this PR |
| **2** | **A repair whose inputs live off-chain ships as a preview/apply command.** It changes nothing by default, is safe to repeat, and never overwrites. It ships in the API image and runs on the box, as `adminuser` does. | Some inputs exist only outside the database. The referral fee repair reads per-application values from chain receipts (`docs/ADMIN_FEE_RECOVERY.md`): no SQL can express it, and writing estimates into the exact column would poison it. | this PR |

---

## 2026-09-14 — CerveFi: a reveal is remembered per account

CerveFi reported that finished leagues stayed on the dashboard after "Reveal
winners". The 2026-09-07 rule was live and worked, but it stored the reveal in
the browser that opened it. Another browser or a phone did not see that
reveal, so the card stayed there.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **The API records the reveal per account.** This replaces the per-device latch of 2026-09-07 #1. | A player uses more than one browser and device. `league_participants.revealed_at` holds the first reveal. `POST /leagues/:league_id/reveal` writes it once, with the database clock. `GET /leagues` and `GET /leagues/:league_id` return `revealed`. ~~`LeagueDetailPage.tsx` sends the write when the reveal opens~~ `LeagueRevealSheet.tsx` and the dashboard card send the write (2026-12-01), and `visibleCompletedLeagues` reads `league.revealed`. The unclaimed-prize exception (2026-09-07 #2) does not change. | this PR |
| **2** | **The API refuses a reveal before `end_time`, with 409.** | A reveal recorded early hides the league when it ends, before the player sees a result. The boundary is core's `leaguePhase`: a league at or after `end_time` is completed. | this PR |
| **3** | **Reveals stored in browser storage are not imported.** | A league revealed before this change shows once more. The player opens its reveal again, and the league leaves on every device. An import needs a bulk endpoint that has no other use. | this PR |

---

## 2026-09-14 — CerveFi: inside the Farcaster mini app, the Farcaster wallet is the account wallet

CerveFi read the Privy dashboard as "Farcaster users get two to four wallets
from one login". The dashboard and the chain were measured on 2026-09-14. The
extra wallets are the user's own Farcaster verified addresses, some verified in
2023. A Farcaster account gets no Privy embedded wallet, because
`createOnLogin: "users-without-wallets"` skips a user who already has a linked
wallet. CerveFi then set how a Farcaster account holds money.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | ~~**Inside the mini app, the Farcaster client's wallet is the League.fun wallet. The player pays the gas from that wallet.**~~ | ~~Gas sponsorship covers only a wallet the app created. `VITE_MINIAPP_SIGNER=host` already signs with the client's wallet. This decision keeps `host` and retires the recommendation to move to `embedded` (`docs/FARCASTER.md` §1).~~ | **Replaced 2026-10-13** (owner): the mini app uses League.fun wallets. `host` stays as an escape hatch. |
| **2** | ~~**The API accepts a Farcaster-verified address of the caller's fid as the caller's wallet.**~~ **The API accepts the caller's Farcaster client wallet: the verification labeled `warpcastWallet` on the caller's fid. Older verifications do not count.** | A voucher needs an address the caller owns, and Privy does not always link the client's wallet: one measured account had five verified addresses, and Privy linked four. A verification is a signature by the address over the fid, and Privy supplies the fid. The review of #273 (lethaale) noted that a verification proves control only when it was made, and a leftover one lets a caller plant a pending join for an address they no longer control. CerveFi chose the client wallet only. `pkg/farcaster`, `walletmembership.WithFarcaster`, config key `farcaster.api_base_url`, `TestIsOwned_LeftoverVerificationIsRefused`. | this PR |
| **3** | **A self-paid join checks the ETH balance before it signs.** | Without the check, the join fails inside the Farcaster wallet with no reason the app can show. The flow stops in `blocked` with `insufficient_gas`. The budget comes from `packages/contracts/.gas-snapshot`. `requiredGasWei` in `packages/core/src/join/machine.ts`. | this PR. **Applies only under `VITE_MINIAPP_SIGNER=host` since 2026-10-13**: a sponsored join needs no ETH. |
| **4** | ~~**On the web, a Farcaster account with no embedded wallet is read-only.** It sees its balance and its prizes. Every play action happens from the mini app. | A Farcaster wallet cannot sign outside a Farcaster client, and a second wallet would split the account's money. The web reads the wallet the account joined with: `/users/self` carries `wallet_address`, and a public profile omits it. `walletAccess` in `packages/core/src/walletAccess.ts` decides; `VITE_FC_MINIAPP_URL` names the mini app's link. Join, claim, and withdraw shipped in #274. Create, buy PRO, and edit team: this PR.~~ | **Replaced 2026-10-12** (one wallet model, step 1.3): the account gets its own League.fun wallets on the web, and `walletAccess` and `VITE_FC_MINIAPP_URL` are deleted. |
| **5** | ~~**An account with an embedded wallet that links Farcaster keeps one wallet per surface.** The embedded wallet signs on the web, and the Farcaster wallet signs in the mini app. A prize is claimed from the surface whose wallet joined.~~ | `Gateway.claim()` pays `msg.sender`, so a prize belongs to the wallet that joined. | **Replaced 2026-10-13** (owner): the League.fun wallet signs on both surfaces. A prize owed to the Farcaster wallet is still claimed by that wallet, in the mini app. |

---

## 2026-09-15 — Owner: Farcaster read-only on the web covers every play action

The 2026-09-14 #4 rule named join and claim. The Create, Buy PRO, and Edit
team controls still looked live. Each one failed with "No wallet is
available". The same rule now hides those actions and shows
`FarcasterPlayNotice`.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | ~~**Every play action on the web for a Farcaster account with no embedded wallet is read-only.** Hide the send. Show `FarcasterPlayNotice`. Join, claim, withdraw, create a league, buy PRO, and edit team.~~ | ~~A live button that errors is not read-only. The Farcaster wallet cannot sign on the web. Edit team is an API write, and it is play the same as the chain sends. `BuyProModal`, `CustomLeagueSheet`, `TeamEditor`.~~ | **Replaced 2026-10-12** (one wallet model, step 1.3): `FarcasterPlayNotice` is deleted, and every play action is live. |

---

## 2026-09-17 — Owner: the join ends on one button back to the leagues list

CerveFi read the success sheet as shipped and rejected both of its actions.
"Stay here" asks a player to stay on a screen that has nothing left on it.
"Go now" names no destination, so a player cannot tell what the press does.
This replaces row #3 of 2026-09-03.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **A finished join offers one action: "Back to leagues".** It goes to `/leagues`. | The label is the destination, so the press holds no surprise. One action also removes the question the pair created — a player who reads two buttons must first work out how they differ. `goToLeagues` in `apps/web/src/components/JoinSheet.tsx`. | this PR |
| **2** | **Nothing on the success sheet navigates on its own.** The five-second countdown is removed, with the "Stay here" cancel and the body's click-to-cancel. | A timer that can be called off needs a control that says so, and that control was the button CerveFi rejected. With no timer the notification prompts in that body stay on screen for as long as the player wants them, which is what the three cancels protected. | this PR |
| **3** | **The exit still REPLACES the draft in history.** | Unchanged from 2026-09-03. A push would leave `/leagues/:id/draft` one Back away, on a league already joined, in a fresh `DraftPage` whose exit guard is armed again. | this PR |

The player does not lose the team. `/leagues` lists the league they just
joined, and its card opens the league. The sheet says so in one line above the
button.

The review of PR #285 (Luscha, 2026-09-18) added two rules. CerveFi told the
session to apply the review.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **4** | **Every close of a finished join takes the same exit.** The header ✕, the scrim and Escape go to `/leagues`, as the button does. | Any other close leaves the player on the draft of a league they already joined, with the exit guard off and nothing to do. `onClose={done ? goToLeagues : onClose}` in `apps/web/src/components/JoinSheet.tsx`. | this PR |
| **5** | **The list brings the joined league into view.** | `/leagues` has four sections and a horizontal carousel, so a joined league can sit off screen. The exit carries the league id as router state, and `useRevealJoinedLeague` (`apps/web/src/hooks/`) scrolls its card into view. `tests/e2e/join.spec.ts` measures it at both widths. | this PR |

---

## 2026-09-18 — CerveFi: a round result reads the same on the lock screen and in the app

CerveFi put the two side by side. The panel said "You beat CRYPTOPUB, +8.3% to
+1.7%. PUB BAM BAM." The phone said "You beat CRYPTOPUB, 0.1 to 0. PUB BAM BAM".
A player reads both within minutes, so two wordings of one round read as two
rounds.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **The match-result push renders the same sentence as the notification panel, for every field the wire can tell is missing.** Two exceptions are pinned, not chased: an exact decimal tie in the score rounds differently in Go and JS (row 2 of the 2026-09-20 entry below), and a "score" of the wrong JSON TYPE fails to unmarshal before either surface's fallback runs, landing on the ordinary silent-push / generic-panel-copy contract every notification type already has. | `matchMessage` in `apps/api/pkg/push/push.go` is the one exception to that file's rule that push copy is not the inbox's copy. The score was the visible half: `score` is a fraction of portfolio movement, and `%.1f` turned +8.3% into "0.1" and +1.7% into "0". The push also dropped the league name's period. | this PR |
| **2** | **A shared list of cases pins the words; the code stays two implementations.** | `packages/core/src/notifications.matchCopy.json`. `notifications.matchCopy.test.ts` renders each case through `describeNotification`; `matchcopy_conformance_test.go` renders the same case through the push dispatcher. Change the wording on one side and the other side fails. The service worker that shows a push cannot import `packages/core` (`Message`'s own doc), so `matchMessage` and `describeMatchResult` are hand-written twice, verified against a shared fixture rather than sharing code — the same trade `OWNER_FEE_BPS`'s mirrors make (`apps/api/CLAUDE.md`). | this PR |
| **3** | **The other five push types keep their own lock-screen copy.** | CerveFi scoped the change to match results. A lock screen has no icon, no timestamp and no page around it, which is the reason `pkg/push` writes its own words. The `streak_at_risk` title is also a decision of its own (owner, 2026-09-03). | this PR |

A score carries its sign on both surfaces. A red round has a winner, and "-2.0%
to -5.0%" says which team it is. A bare number reports both teams as the same
figure.

### 2026-09-19 — review (Luscha): the parity claim needed hardening, not just wording

Row 2's first draft said "word for word" and "one home" — both overstated
what the fixture proves, and the review that follows named three real gaps
underneath the overstatement.

| # | Finding | Fix | Status |
|---|---|---|---|
| **1** | A missing `round_number`, `score`, or `league_id` made the two surfaces diverge: the panel falls back gracefully (`describeMatchResult`'s `null`-handling on an `unknown` wire payload), the push printed "Round 0 won" or a route to a nil-UUID league. | `roundLabel` and `leagueRoute` in `push.go` now apply the same fallback the panel does, for the two fields where Go can tell "the key was absent" from "the value is genuinely falsy" (a round is never legitimately 0; a league id is never legitimately `uuid.Nil`). `Score` cannot make the same distinction — it is a non-pointer `float64`, always populated by the one caller that constructs `MatchResultPayload` (`scheduler/matchmaker.go`) — so that gap is documented on the payload's own doc comment instead of closed by a type change wide enough to touch code outside this file's scope. | this PR |
| **2** | The league-name fallback read "...+9.0%. your league." — a lowercase word starting a sentence, on both surfaces, predating this feature. | Capitalized on both sides: `"Your league"` in `push.go`'s `leagueLabel` and in `notifications.ts`'s `describeMatchResult`. | this PR |
| **3** | Go's `%.1f` and JS's `toFixed` round an exact decimal tie differently (round-to-even vs round-away-from-zero) — `0.0825` prints `+8.2%` in Go, `+8.3%` in the panel. | Not reimplemented: a hand-rolled rounder in Go risks disagreeing with the panel somewhere the naive one didn't, to fix a tie a real (float-division) score is very unlikely to land on exactly. Pinned instead, on both sides, as an accepted skew — `TestFormatScore_TieBreakDiffersFromJS` (Go) and `format.test.ts`'s "ties away from zero" case (TS) — so a future accidental change to either rounding path is still caught. `formatScore`'s doc carries the reasoning. | this PR |
| **4** | `formatScore` printed "-0.0%" for a score of exactly negative zero; JS's `(-0).toFixed(1)` drops the sign. | `formatScore` normalizes `-0` to `0` before formatting. (A tiny non-zero negative score that rounds to zero at one decimal already printed "-0.0%" on both sides — that agreement is untouched.) | this PR |
| **5** | The "one home" and "word for word" phrasing in row 2 above, and in `apps/api/pkg/push`'s and `apps/api/pkg/notifications`'s package docs, claimed more than the fixture proves. | Reworded row 2 above; both package docs now name the exception without claiming a shared implementation. | this PR |
| **6** | The fixture's "at least 7 cases" guard would pass even if a case for a real branch were quietly removed; `apps/api/pkg/webpush`'s encryption round-trip test still quoted the pre-fix bare-number copy. | The guard is now a named list (`requiredCaseNames`) checked by name, in both languages. The stale webpush fixture now quotes current-style copy. | this PR |

`repoRoot()` was also deduplicated between `money.conformance.test.ts` and
`notifications.matchCopy.test.ts` into `repoRootForTests.ts` — genuinely
collapsible, unlike the equivalent Go helper, which is re-declared per test
package in every conformance test in this codebase (`pkg/gateway`'s included)
because Go test helpers do not cross a package boundary without an internal
package one layer removed from the thing under test.

### 2026-09-20 — review (Luscha), round 2: the last field, a second bug, and the headline itself

The first round fixed `round_number` and `league_id`; `score` was left out on
the grounds that a non-pointer `float64` can't tell "absent" from "an actual
zero". The review's answer: that's a reason to say so precisely, not a reason
to leave the field uncovered — and while re-reading the fallback code for the
missing-score fix, it found a second, unrelated bug the first round's fixture
couldn't see.

| # | Finding | Fix | Status |
|---|---|---|---|
| **1** | `score` still diverged: missing from the payload, the panel drops the scoreline entirely, the push printed "+0.0%" — indistinguishable from a real, scored 0% round. | A second, narrow unmarshal of the same bytes into a `*float64` (`scorePresent` in `push.go`) answers "was the key on the wire", without widening `MatchResultPayload.Score` itself — that field stays a plain `float64` for `matchResultType` and the scheduler, both outside this fallback's scope. `matchMessage` drops the scoreline when the key was absent, the same as the panel. Pinned by two new fixture cases, including one that also closes a latent bug the first round's ordering couldn't produce: a missing score defaulting to Go's zero value could equal a real opponent score of exactly 0% and read as a false draw. Reordered to check `scorePresent && equal` for the draw ahead of the win/loss branch, matching `describeMatchResult`'s own precedence, so the false-draw case is now structurally unreachable rather than merely untested. | this PR |
| **2** | **New bug, found in the same read:** `Tag` built its dedup key from the RAW `LeagueID`/`RoundNumber`, not the fallback-aware values `URL` and the title already used — a missing league id formatted a nil-UUID tag, which a second unrelated round missing the same field would collide with on the lock screen. Conformance only asserted title/body/url, so this passed green while leaking. | `matchTag` builds the key from the same "was this field present" signal as `roundLabel`/`leagueRoute`, spelled as words (`"leagueless"`, `"roundless"`) rather than the field's raw zero value — a real league id or round number can never collide with a fallback token, so two payloads missing DIFFERENT information can no longer format the same tag. `Tag` has no TypeScript counterpart (a push-service dedup key is a Go-only concept), so it's pinned in a Go-only test, `TestMatchTag_AvoidsRawFallbackValues`, rather than the shared fixture. | this PR |
| **3** | The fixture's typed `Payload notifications.MatchResultPayload` field was itself a hazard for exactly the case row 1 needed: `d.render` marshals it back to JSON before parsing it, and Go marshals every struct field, so a case meaning "score was never sent" was arriving at `render` as an explicit `"score":0` — the very ambiguity the fix exists to resolve, silently reintroduced by the test harness. | `matchCopyCase.Payload` is now `json.RawMessage`: the fixture file's own bytes reach `render` unchanged, the same as a stored notification row does in production. Caught before landing — proven by disabling `scorePresent`'s detection and confirming the new cases fail (they did; restored, they pass). | this PR |
| **4** | The headline "the same sentence" and "one home" language (row 1 above, and both packages' docs) still didn't name the two exceptions that are real: the decimal-tie skew (row 3 of the 2026-09-19 entry) and a wrong-TYPE `score` failing to unmarshal before either fallback runs. | Row 1 above now names both. `formatScore`'s doc corrected to cite the specific test that pins EACH difference — it previously named one test for both. `matchMessage`'s own doc corrected: it had claimed `formatScore` mirrors a "field missing" fallback like `roundLabel`/`leagueRoute`/`leagueLabel` do; it doesn't — it mirrors JS's number formatting, a different kind of thing, with its own accepted differences. `leagueLabel`'s doc had narrated "and is fixed in the same commit as this one" — this repo's own comment rule bans that shape (`CLAUDE.md`, "No history"); struck, keeping only the durable fact that `notifications.ts` applies the identical rule. `notifications.go`'s `Pusher` doc still stated the "push copy isn't the inbox's copy" rule with no exception; it now points at `MatchResultPayload`'s doc and `matchMessage`'s. The PR description itself was still describing `3ff0a85`'s tip after `88e2b44b` landed; rewritten to the current state. | this PR |
| **5** | No signoff existed on `88e2b44b`, and the coverage table in the PR body still named the SHA before it. | Fresh `dev/signoff.sh` run on this commit; the coverage block is regenerated by that run, not hand-edited. | this PR |

---

## 2026-09-19 — CerveFi: a stale coin price still shows, with no age check

Raised in review of #288 (the draft screen's move off CoinGecko onto
`GET /coins/simple/price`): the endpoint serves the latest tracked snapshot
with no maximum age, so if the scheduler's snapshot tick stops, every coin
keeps showing its last known price with nothing to mark it as old.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **Serve the latest tracked price with no age check, no as-of time, and no stale indicator.** | CerveFi: "in case CoinGecko goes down, let's just show the latest price that has been tracked - something is better than nothing here, and users would hardly ever notice that." A blank or an error is worse than an old number on a screen where prices are decoration, and the confirmed price at scoring time still comes from `coin_snapshots`, never from what the draft screen showed. Staleness cannot favor one player over another. Concurrent drafters read the same latest row for a coin, so an old price is shared, not selective. `HandleGetCoinPrices` (`apps/api/api/handlers/coins.go`), `coinMarketQuery` (`packages/core/src/coinMarket.ts`). | this PR |

A stuck tick is an operator's problem, not a player's, and it is detected where
it happens. The snapshot tick checks in to its cron monitor on every run
(`errtrack.MonitorRun(monitorSlug("snapshot"), ...)` in `apps/api/scheduler`)
and writes a `scheduler_heartbeats` row. A tick that stops misses its check-in,
and the monitor raises that. The client needs no as-of field to make it visible,
because the client is not who acts on it.

---

## 2026-09-23 — Owner: page translation stays available

Google Translate moves the text nodes React owns into `<font>` elements. React
then throws `NotFoundError`, and the error boundary shows the crash screen.
Sentry recorded this as LEAGUE-5 and LEAGUE-A, on the draft screen among
others.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **Do not set `translate="no"` on the app.** | It stops the crash, but it removes translation for every player. The owner ruled it out. | this PR |
| **2** | **A guard handles the moved text nodes.** It acts on text nodes only, so a misplaced element still reaches the error boundary. | `installTranslateGuard` (`apps/web/src/lib/translateGuard.ts`) runs in `main.tsx` before the first render. The guard is the one from facebook/react#11538. It removes a wrapped text node where it now sits. It inserts a node beside a moved text node and never drops it. A translated string can go stale after an update. | this PR |

---

## 2026-09-24 — Owner: auto-pick keeps a team that has picks

A player with a finished team clicked "Best 24h" or "Worst 24h" to look at the
24h movers. The click replaced the team with an auto-picked one. The owner
asked for the picks to stay.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **On a team with at least one pick, "Best 24h" and "Worst 24h" only sort the list.** The team does not change. On an empty team they still build a whole team. | Players use the buttons to browse the movers, and a browse must not discard a team. A partial team counts as a team, for the same reason. To auto-pick again, the player removes the picks first. `handleAutoPick` in `apps/web/src/pages/DraftPage.tsx`. | this PR |
| **2** | **The controls say which of the two a click does.** The row label reads "Sort by:" instead of "Auto-pick:", and the `title` and `aria-label` describe a sort that keeps the team. | `AUTO_PICKS` and `DraftToolbar` in `apps/web/src/pages/DraftPage.tsx`. | this PR |

---

## 2026-09-25 — Draft: count how often a player empties a full team

Requested after the review of PR #315. That PR made "Best 24h" and "Worst 24h"
only sort a team that has picks. A player who wants to auto-pick again must
remove every pick by hand: five removals for a full team. The developer who
requested this (CerveFi) approved the mechanism in a session on 2026-09-25.
It extends the Sentry ruling of 2026-09-02, so it needs the owner's review.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **Measure the removals with two Sentry counters.** `draft.team_completed` counts a full team. `draft.team_emptied_by_hand` counts a player who removed every pick right after a full team. | The rate between them is a proxy for wanting to rebuild. The detector is `observeDraftChange` in `packages/core/src/draftRebuild.ts`. The draft screen calls it in `commitDraft`, in `apps/web/src/pages/DraftPage.tsx`. | this PR |
| **2** | **Do not send the events to a backend endpoint.** | An endpoint stores per-player data and adds a table and a route for one number. The counters carry no player identity. | this PR |
| **3** | **Do not add a "Clear team" control yet.** The owner adds it only if the owner decides that the measured rate is high. | The rate has no threshold today. The owner sets one after the data exists. | open |
| **4** | **The metrics are the only product events the app sends. Each new name needs an entry in this file.** | `ALLOWED_METRICS` in `apps/web/src/lib/errorScrub.ts` drops every other name and every attribute except `removals` and `sentry.*`. | this PR |

---

## 2026-09-22 - Owner: signer-enforced applications and cross-chain Merkle refunds

The owner selected the membership and refund model for the independent-chain implementation.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **The backend voucher signer issues one application identity per deployment, league, and wallet.** Solana stores no per-member Position account. | This removes permanent per-league participant rent. The chain still verifies the voucher, wallet signature, nonce, payment, and append-only membership leaf. The database and signer own application uniqueness. `docs/protocol/league-ledger-v1.md` defines the boundary. | approved; implementation pending |
| **2** | **New Base and Solana leagues use Merkle refunds with the same user flow.** | Every refundable application or sponsorship payment becomes a chain-built funding leaf. Cancellation freezes the funding root. Existing funded Base obligations keep their current paths. | approved; implementation pending |
| **3** | **Sponsorship stays separate from application.** | Each sponsorship payment has its own payment nonce, funding leaf, and refund entitlement. Sponsorship never creates membership. | approved; implementation pending |

---

## 2026-09-23 - Owner: one Solana program version

The owner removed the second Solana league format after an audit of the branch plan.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **The Solana program has one league format and one instruction set.** The V1 format is deleted and the V2 items lose their suffix. | No Solana program was deployed outside a local validator, so no funds or accounts need the old format. `docs/superpowers/plans/2026-09-23-hands-on-implementation-status.md` WP1. | approved; implementation pending |
| **2** | **Base sponsorship is available on new-mode leagues only.** Leagues created before the upgrade finish without sponsors. This narrows 2026-09-12 and resolves review item I84. | Legacy leagues refund players through the legacy path, which cannot refund a sponsor. A hybrid refund mode would change live-fund code for leagues that end within weeks. | approved; implementation pending |
| **3** | **PRO is one entitlement per account. A purchase on any chain grants it on every chain.** XP and streaks are also shared per account. | The contract takes the payment and emits the purchase event. The backend grants the entitlement. Each chain's payment stays on that chain. | approved; implementation pending |
| **4** | **Solana launches with referrals and PRO purchase.** | A Solana launch is a complete mirror of the Base money rules, not a reduced scope. | approved; implementation pending |
| **5** | ~~**The League.fun fee payer pays the rent for each wallet's permanent Solana authorization account.**~~ **Superseded by #8: the program pays that rent from its own SOL vault.** | A player needs no SOL to join. The account holds the wallet's nonces and is never closed. | approved; implementation pending |
| **6** | **New leagues keep the current prize curve and compute each prize in atomic USDC units.** Existing leagues keep policy 0 and are never recalculated. | Basis points cannot give a positive share to more than 10,000 winners. The policy version is stored per league, so no migration moves money. | approved; implementation pending |
| **7** | **A Squads multisig holds the Solana upgrade authority and admin role. Locally it is a 1-of-1 Squads.** The production signers are not chosen yet. | Solana's loader performs upgrades, so the program cannot gate its own upgrade. Squads gives the same propose and approve flow as the Base Safe. | approved; production signers pending |
| **8** | **On Solana, Privy gas sponsorship pays transaction fees for embedded wallets, as on Base, and the program pays rent from a League.fun SOL vault it owns.** The vault pays the rent of accounts created by voucher-gated instructions (create, join) and by claims (claim bitmap pages~~, membership attestations~~). ~~Closing those accounts returns the rent to the vault.~~ **No instruction closes those accounts, so the rent they hold stays in them (2026-10-16). #9 removed the membership attestations.** A sponsorship pays its own rent. This replaces #5's co-signing fee-payer service. | Privy sponsors fees only, and the program charged rent to the user's wallet, so a wallet with no SOL failed. A program-owned vault needs no service that co-signs user-built transactions. Voucher gating and legitimate claim leaves bound what the vault can spend. | approved; as built; the close path is struck (2026-10-16, issue #401) |
| **9** | **The Solana program keeps no per-wallet account. The Authorization account (voucher and payment nonces) and the staged membership attestation are removed.** Create replay protection is the league address derived from its UUID. Join replay protection is the voucher expiry plus the backend's one application per wallet; a replayed join only makes the same wallet pay again, and the keeper records it as an incident. A sponsorship's identity is its funding-leaf index. The settlement authority is trusted to put only league members in the prize list, as it is already trusted with the ranking (review item I67). | The owner wants the program as simple as possible. The two guards protected against a wallet replaying its own join and against a dishonest settlement authority paying a non-member, and they cost a permanent account per wallet, three instructions, and a rent-vault drain vector. | approved; implementation pending |
| **10** | **Solana referrals mirror Base: the voucher sets the referrer's share of the flat 5% protocol fee, capped as on Base (`MAX_REFERRAL_BPS`), and the program keeps a per-referrer balance that the referrer claims.** When the referrer has no verified Solana wallet at voucher issuance, the share stays in the protocol fee and the backend records the attribution only. | The referral share is a per-voucher value on both chains, and the same pool-and-claim model keeps the two chains' rules identical. | approved; implementation pending |
| **11** | **A league schedule belongs to one deployment. The scheduler creates each schedule's leagues on that deployment only.** A schedule's sponsor amount is the treasury seed on that deployment: `initialPrizepool` on Base, `treasury_seed` on Solana. | One schedule that creates on both chains would split one product setting across two money systems that share no balance (requirement 2.1). A Solana schedule is a second schedule row. `docs/superpowers/plans/2026-09-23-hands-on-implementation-status.md` WP4e. | approved; implementation pending |
| **12** | **Schedules, league rows, API responses, admin pages and filters are per chain; chain family is an internal encoding detail only.** A chain is a network: Base mainnet, Base Sepolia, a Solana cluster. Every schedule names its deployment, and so its chain, with no NULL that means Base. Responses name the chain by a CAIP-2 key and a configured display name. Wallets stay per family, because an address is valid on every chain of its family. | Two chains of one family are separate money systems, so a family filter or a family-keyed row would merge them. The family only picks the address format, signer, voucher, and transaction encoder. `docs/superpowers/plans/2026-09-23-hands-on-implementation-status.md` WP4e. | approved; implementation pending |
| **13** | **Each box runs one Solana cluster, as it runs one Base chain.** Production uses Solana mainnet, test uses devnet, and the local stack uses the local validator. | The box has one `solana_rpc_url`, as it has one Base RPC URL. Two clusters on one box would need one RPC URL per deployment and new GitHub secrets, and no product need asks for it. | approved; as built |
| **14** | **WP6 user interface: one experience on both chains.** (a) Privy creates an embedded Solana wallet next to the EVM wallet at first login. (b) Lists show every chain together, with a chain badge and a chain filter. (c) The create form and the PRO purchase have a chain picker, preselected to the chain where the player holds more USDC. (d) Each chain shows its USDC balance and a deposit button that uses Privy funding. (e) Base Merkle create (`features.base_merkle_create`) is on for the local stack once the web join flow supports it. | The owner asked to keep today's experience as far as possible. `docs/superpowers/plans/2026-09-23-hands-on-implementation-status.md` WP6. | approved; as built; (a) amended by 2026-09-29, then restored by 2026-10-12 #1; (d) replaced by 2026-10-07 (deposit is a choice of network, then of method) and 2026-10-12 #3, and its card per chain removed from the profile and wallet pages by 2026-10-15 #1; the flag in (e) is removed, so every new Base league is Merkle |
| **15** | **Every player-facing page accepts an optional chain in its URL and then shows that chain only.** With the parameter set, the chain filter and the chain pickers are hidden and fixed to that chain. The Farcaster mini app opens with Base. | A chain-specific host, such as Farcaster or a Solana app, embeds the pages for its own chain. | approved; as built |
| **16** | **Claims keep today's journey: one claim card per wallet on each chain pays every prize and refund that wallet is owed.** Legacy Base leagues keep the one-call claim. For Merkle leagues on both chains, the app collects the proofs and sends as few transactions as the chain allows, with no prompt per league. | Today one on-chain call pays everything a wallet is owed (WHITEPAPER 6.3). Merkle claims need a proof per league, so the app hides that difference from the player. | approved; as built |
| **17** | **The server is trusted for prize and refund allocation. The chain enforces only that a league never pays more than it holds.** A cancelled league refunds like a prize: the server publishes one root and one total, and each player or sponsor claims with a proof. The chain keeps no member list and no funding list. Both chains use the OpenZeppelin standard Merkle tree. The Solana keeper runs in the server, reads `emit_cpi!` events, keeps a finalized cursor, catches up after every restart, and stops rather than skip history. | Scores are computed off chain, so the server already decides who wins. The on-chain lists and the chunked prize tree re-derived that decision at a large cost. `docs/superpowers/plans/2026-09-25-de-engineering.md`. | approved; as built |
| **18** | **Published trees live in Postgres, and every prize list is also a public file.** The server writes each prize list as a JSON file to public storage (Cloudflare R2), and the publish transaction carries the file's hash. A refund list needs no file: anyone can rebuild it from the chain's join and sponsorship events. | The chain verifies every claim against its stored root, so Postgres is not a point of trust. A public prize file lets anyone rebuild a proof if the server is gone. | approved; as built. The server writes a file for every list, refunds included, so the files alone rebuild the settlement tables (2026-09-26). |

## 2026-09-26 - Owner: the off-site copy does not gate a publish

The owner chose this after a review of the settlement file design.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| 1 | **A publish transaction does not wait for the settlement file's off-site copy.** The server stores the list in Postgres and publishes. A scheduler loop then copies the file to Cloudflare R2, reads it back, and sets `settlement_lists.offsite_at`. A failed copy is retried on the next pass. | Payouts must not depend on Cloudflare. The exposure is a lost database in the minutes before the copy; the chain still holds the root and the list hash, and a refund list can be rebuilt from chain events. `apps/api/scheduler/offsite.go`. | approved; as built |
| 2 | **Each file names its league and kind, at `settlements/<chain>/<reference on chain>/<league UUID>/<prize or refund>.json`, and `restore-settlements` rebuilds the tables from the bucket.** The command previews by default, writes only with `--apply`, and checks each file against the root on chain. | An operator can find a league's file by eye, and a lost database can be rebuilt without other context. `apps/api/cmd/restore-settlements`, `docs/DEPLOY-RUNBOOK.md` §4. | approved; as built |

## 2026-09-28 - Owner: settlement operations after the second review

The owner chose these after the second review of pull request #319.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| 1 | **The settlement files are served from a custom domain on the zone: `settlements.league.fun` on production, `settlements-test.league.fun` on test.** The deploy attaches the domain to the bucket if it is absent, and the API names each claim's file. | Decision 2026-09-23 #18 promises the files to anyone, and an R2 bucket is private by default. The `r2.dev` address is rate-limited and not for production. `.github/workflows/deploy-api.yml`, `docs/DEPLOY-RUNBOOK.md` §4. | approved; as built |
| 2 | **The Base publish keeps the backend signer and its lock.** | One publish per league takes one block. A second key needs a secret per box and a role grant through the Safe, for a small gain. | approved; documented limitation |
| 3 | **The Solana rent vault gets an admin-only withdrawal that keeps its rent-exempt reserve, and the scheduler alerts when the vault runs low.** | An empty vault makes creates, referral joins, and first claims on a page revert. The SOL in the vault belongs to League.fun. `withdraw_rent_vault` in the program. | approved; as built |
| 4 | **The Base mainnet fork rehearsal and its Python helpers stay until the mainnet upgrade is done, and run once on the final Gateway before it.** | It is the only test of the upgrade against real mainnet state, which ~~invariant 9~~ invariant 10 (the live Gateway proxy) requires. It sends no transaction. `packages/contracts/script/ops/rehearse-base-mainnet-fork.sh`. | approved |
| 5 | **The append-only layout gate compares against the live mainnet layout when `main` holds undeployed entries past it.** `scripts/check-storage-layout.sh` still compares against `main` otherwise. | `main` put two sponsor mappings at slots 16 and 17 that were never deployed. No proxy holds bytes there, so replacing them is safe, and the live-layout gate (`script/ops/check-layout.sh`) still guards the funded proxy. | approved; as built |

## 2026-09-28 — Owner: external-wallet login gets sponsored gas

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Email, X, and external-wallet users get one managed embedded Ethereum wallet.** | The embedded wallet signs on web, and League.fun sponsors its gas. ~~`createOnLogin: "all-users"` enables creation. The login plugin in `apps/web/src/host/walletCreationPolicy.ts` vetoes it.~~ **Superseded 2026-11-12** — see "the app is the only creator of the EVM wallet" below. The app creates the wallet, and `shouldCreateEmbeddedWallet` decides. | this PR |
| **2** | ~~**An account with a linked Farcaster account does not get an embedded wallet.** This covers Farcaster-first accounts. It also covers an external-wallet account that linked Farcaster before it had an embedded wallet. That account claims its old prizes from its linked external wallet.~~ | ~~Farcaster verified addresses arrive as linked wallets, some verified years earlier. Their timestamps cannot show which login came first. The Farcaster host wallet signs in the mini app and pays gas. On web, these accounts are read-only (2026-09-14 #4).~~ | **Replaced 2026-10-12** (one wallet model, step 1.3): the login plugin vetoes only when a managed EVM wallet exists (#3 and #5 stand). `walletCreationPolicy.ts`. |
| **3** | **Do not create a second managed wallet.** | ~~Privy recognizes an existing wallet only with client type `privy` at HD index 0.~~ **Superseded 2026-10-06** — see "Privy React SDK moves from 3.43.0 to 3.47.0" below. From 3.46.0, Privy recognizes a non-imported `privy` wallet at any HD index. ~~The plugin also vetoes when any managed wallet exists, including `privy-v2` and a wallet with no index.~~ **Since 2026-11-12** the app is the only creator, and `shouldCreateEmbeddedWallet` creates nothing when any managed wallet exists, including `privy-v2` and a wallet with no index. | this PR |
| **4** | ~~**Pin the Privy React SDK at 3.43.0 for the login plugin.**~~ **Superseded 2026-10-06** — the pin moved to 3.47.0, then to 3.51.0 on 2026-11-04. See "Privy React SDK moves from 3.43.0 to 3.47.0" below. The pin stays exact. | ~~The plugin is experimental.~~ The login plugin is gone since 2026-11-12. An SDK update can change wallet creation. Review that contract before upgrading. | this PR |
| **5** | **The web signs only from the managed wallet at HD index 0. It shows no signer until that wallet connects.** | Signing from another index splits the account's money. This applies to the accounts with a duplicate wallet (#272). | this PR |
| **6** | **The API logs a warning when an account holds more than one managed wallet.** | A duplicate strands prizes without an error. `warnIfDuplicateEmbedded` in `apps/api/pkg/privy/client.go` runs on every Privy user fetch (#182). | this PR |

## 2026-09-29 — Owner: Solana wallet under the login wallet policy

This amends 2026-09-23 #14(a).

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | ~~**Privy creates a Solana wallet after login only when the account has a managed EVM wallet and no Farcaster link.**~~ | ~~The EVM login policy determines whether League.fun manages the account's signing wallets. `useEnsureSolanaWallet` applies the same boundary after login.~~ | **Replaced 2026-10-12** (one wallet model, #1): every account gets an embedded Solana wallet at login, Farcaster accounts included. #2 and #3 stand. |
| **2** | **The web signs Solana only from the managed wallet at HD index 0.** It shows no signer until that wallet connects. | Signing from another index splits the account's money. This mirrors the EVM signer rule from 2026-09-28 #5. | this PR; amended 2026-12-08: a brought wallet also signs its own deposit into that wallet (Solana "Pay from your wallet", #1). No other managed index signs. |
| **3** | **A Base Merkle claim for a linked external wallet signs from that external wallet.** | Existing prizes stay claimable from their recipient. The managed wallet cannot authorize a claim for another address. | this PR |

## 2026-10-02 — Owner: Solana roles mirror the Base roles

This amends 2026-09-23 #7 for devnet.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The Solana roles mirror the Base Gateway roles.** The admin holds the Config admin and the program upgrade authority. The deployer stays the Config maintainer. One signer key is both the voucher signer and the settlement authority. | The team runs one operating model on both chains. The Base SIGNER signs vouchers and settles, so the Solana signer does both. The program and the server accept one key in both roles. | this PR |
| **2** | **The maintainer proposes a Solana upgrade and the admin approves it.** The maintainer writes the build to a buffer and hands the buffer to the admin. The admin checks the buffer and runs the upgrade. With Squads, the maintainer creates the proposal and the admin approves it. | Solana's loader performs upgrades, so the program has no propose step. The buffer handoff gives the same split as `proposeUpgrade` and `approveUpgrade` on Base. | this PR |
| **3** | **On devnet the admin may be a plain wallet. Production keeps a Squads multisig as admin and upgrade authority (2026-09-23 #7).** `deploy-cluster.ts --admin` hands both roles over after the setup. | A devnet rehearsal needs no multisig. The handover takes the same steps for a wallet and for a Squads vault. | this PR |

## 2026-10-06 — Owner: Privy React SDK moves from 3.43.0 to 3.47.0

The owner asked for this update on 2026-10-05. It amends decisions #3 and #4 of
"external-wallet login gets sponsored gas" above.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | ~~**Pin `@privy-io/react-auth` at exactly 3.47.0.**~~ **Superseded 2026-11-04**: the pin is 3.51.0. | It is the newest 3.47.x older than the 3-day `minimumReleaseAge`. It was published on 2026-10-02. | this PR |
| **2** | **Each future upgrade gets the same code review before the pin moves.** | ~~The login plugin is still experimental.~~ The login plugin is gone since 2026-11-12. An SDK update can change wallet creation or the signing wallet. | this PR |

### What the review compared

The review unpacked 3.43.0 and 3.47.0 from npm and compared the minified
`dist/esm` chunks. It normalized minified names before each comparison.

- **The Ethereum create-on-login predicate is stricter.** In 3.43.0, it skips
  creation when a non-imported `privy` wallet exists at HD index 0. In 3.47.0,
  it skips creation when such a wallet exists at any HD index. Both versions
  also skip for an imported `privy` wallet. A plugin answer of `false` vetoes
  creation in both, and `true` never forces it.
- **The plugin call sites are the same.** The custom-auth sync and the guest
  account in the index chunk, and `EmbeddedWalletOnAccountCreateScreen`, call
  `shouldCreateWallet({ user })` with the same arguments. The screen differs
  only in side-effect imports that 3.47.0 loads lazily.
- **The `create` guard is the same.** It still returns an existing wallet at
  the requested HD index instead of creating one.
- **`useWallets` is the same.** It still sorts by `connectedAt` and computes
  `ready` the same way. The app does not depend on that order:
  `listEmbeddedWallets` in `@leaguefun/core` sorts by HD index.
- **The embedded connector list is the same.** The code that builds
  `ethereumEmbedded` from `linkedAccounts` is identical after normalization.
- **External connectors can appear later.** WalletConnect and Coinbase Wallet
  now load lazily. This changes timing only. An external wallet signs only in
  the claim flow, and only after it shows as connected.
- **One signing input changes.** For a wallet with recovery method
  `privy-v2`, the SDK now takes the entropy ID from that wallet's own
  address, not from the primary wallet. This does not change which wallet
  the app picks.

The local gate signs in with anvil accounts, not Privy. It cannot prove that
Privy login works. The owner runs the manual login pass in the pull request.

## 2026-11-04 — Owner: Privy React SDK moves from 3.47.0 to 3.51.0

The owner named Privy in the wallet stack update on 2026-11-04. This entry
follows 2026-10-06 #2.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | ~~**Pin `@privy-io/react-auth` at exactly 3.51.0.**~~ **Superseded 2026-11-09**: the pin is 3.51.2. | It is the newest release older than the 3-day `minimumReleaseAge`. It was published on 2026-10-21. 3.51.1 was published on 2026-11-03. | this PR |
| **2** | **3.51.1 and later get their own review.** | 3.51.1 changes the create-on-login predicate, filters connectors on `userCanSign`, and moves the sign paths. An account with `user_can_sign: false` would get no connector, and so no signer. | this PR |

### What the review compared

The review unpacked 3.47.0 and 3.51.0 from npm and compared the `dist/esm`
chunks. It renamed locals by scope and resolved imports across chunks.

- **Wallet creation is the same.** This covers the Ethereum create-on-login
  predicate, the three `shouldCreateWallet({ user })` call sites, and the
  `create` guard. Both chains still share the plugin's one answer.
- **Wallet selection is the same.** `useWallets` keeps its sort and its `ready`
  computation. The embedded connector list keeps its filter.
- **Signing inputs are the same.** The new `userCanSign` field on a linked
  wallet is mapped and never read in 3.51.0.
- **Solana signing helpers change shape.** Three helpers become async with a
  lazy `@solana/kit` import. All seven callers await them. Which wallet signs
  does not change.
- **Solana WalletConnect loads later.** `UniversalProvider` is lazy from 3.48.0.
  This changes timing only.
- **Token refresh changes.** The check now compares the URL pathname, from
  3.48.0. It runs on authenticated requests.
- **One peer range is unmet.** `@privy-io/ethereum` 0.2.5 declares `viem`
  exactly 2.56.5, and 3.51.0 supplies 2.57.8. That package imports only `isHex`
  and `toHex`. 3.51.1 moves to 0.2.6.

The review read code and ran nothing. The local gate signs in with anvil
accounts, not Privy, so it cannot prove that Privy login works. The owner runs
the manual login pass in the pull request.

## 2026-11-09 — Owner: Privy React SDK moves from 3.51.0 to 3.51.2

The owner asked for this update on 2026-11-09, in the dependency pass
(League-fun/leaguefun#507). This entry follows 2026-10-06 #2 and 2026-11-04 #2.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | ~~**Pin `@privy-io/react-auth` at exactly 3.51.2.**~~ **Superseded 2026-11-16**: the pin is 3.51.4. | It clears the 3-day `minimumReleaseAge`. It was published on 2026-11-04. 3.51.3 is inert for this app, and it was less than a day past the window. | this PR |

### What the review compared

The review unpacked 3.51.0, 3.51.1, 3.51.2 and 3.51.3 from npm and compared
the `dist/esm` chunks. It renamed short identifiers and matched lines across
chunks.

- **Wallet creation gives the same result.** 3.51.1 rewrites the
  create-on-login predicate. It still skips creation when any `privy` wallet
  exists on that chain. It does not filter on `userCanSign`.
- **The plugin call sites are the same.** All three still call
  `shouldCreateWallet({ user })`.
- **The `create` guard reads a filtered list.** The guard code is the same.
  Its wallet list now drops `userCanSign: false`. The app's own predicate
  vetoes first, so the app never reaches it.
- **Privy drops wallets that the user cannot sign with.** From 3.51.1, the
  embedded connectors, `useWallets`, the Solana wallet and `user.wallet` skip
  a wallet with `userCanSign: false`. A missing field counts as true.
- **The app creates no such wallet.** The client creates every League.fun
  wallet, and the user owns it. The API creates no Privy wallet.
- **The sign paths moved, and the signer is the same.** Signing moved out of
  the provider context into internal hooks. Send and sign still pick the
  `privy` wallet by address, with no `userCanSign` filter.
- **3.51.2 changes only `@privy-io/js-sdk-core`.** Its react-auth code is the
  same as 3.51.1. Core 0.79.3 refreshes again when the session changes during
  a refresh. Before, it logged the user out.
- **3.51.3 is inert here.** Its currency check runs only on the fiat branch.
  Its core MFA retry is not reached from react-auth.
- **`@privy-io/api-base` 2.0.0 drops `zod`.** The zod audit note in
  `dev/ci-local.sh` changes in this PR.
- **The viem peer range is now met.** `@privy-io/ethereum` 0.2.6 declares
  `^2.57.8`.

The review did not prove one point: whether Privy's deposit wallet has
`user_can_sign: false`. If it has an HD index and that flag, 3.51.1 and later
drop its connector, and a sweep from it fails in the browser instead of at the
server. The owner checks this with the Privy REST API on the test box:
`GET /api/v1/users/{did}` for an account that made a deposit. The local gate
signs in with anvil accounts, not Privy, so it cannot prove that Privy login
works. The owner runs the manual login pass in the pull request.

## 2026-10-06 — Aurea: card purchases are server-signed only

Aurea's founder stated the provider contract on 2026-10-06. The owner relayed
it and asked for the card onramp to follow it.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The browser never calls `api.aureahub.com`.** It calls League.fun's API, and only the API talks to Aurea. | Aurea does not open CORS to external domains. | this PR |
| **2** | **The API signs each call with the tenant API key and secret.** The secret never reaches a browser. | Aurea signs these routes with the tenant key and secret. | this PR |
| **3** | **Use "Card Onramp for Your Own Wallets".** The player has no Aurea account and signs nothing. The API names the player by an `externalId` from the Privy DID, and names the wallet on each purchase. | This is Aurea's server-only flow. The earlier design registered an Aurea user per player and stored encrypted credentials. | this PR |
| **4** | **The API checks the wallet with the league-entry ownership check before it opens a purchase.** | The signed call is League.fun's statement to Aurea that the wallet serves the player. | this PR |
| **5** | **`customerIp` comes from a configured header, and only behind a firewall that admits Cloudflare alone.** | The player's IP decides provider eligibility. Port 80 is open, so the header is forgeable until the firewall step. | this PR; firewall is an operator step |

`docs/CARD-ONRAMP.md` carries the setup and the operator steps.

## 2026-10-06 — Owner: the invite gate waits for registration

A Privy session lives in one browser. A player who signs in on a second
device arrives with no local "gate passed" flag.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | ~~**The invite page offers "Already have an account? Sign in" to a signed-out visitor.**~~ Superseded the same day: the gate is removed (entry below). | `/login` was exempt from the gate, but no screen linked to it. A returning player on a new device had to find an invite code again. | this PR |
| **2** | ~~**The gate holds a signed-in player on a spinner until `POST /auth/register` answers.** A 409 lets the player through. `referral_code_required` sends them to `/invite`. Any other answer, a network failure included, lets them through.~~ Superseded the same day: the gate is removed (entry below). | A Privy identity cannot tell a returning player from a new one. Only the registration answer can. Without the wait, a new player saw the app before the gate sent them away. The cost: every signed-in page load waits one request before a gated route renders. `inviteGateDecision` in `packages/core/src/landing.ts` holds the rule. | this PR |
| **3** | ~~**A 200 or 409 from registration marks the device as gate passed. A device that has passed the gate skips the hold.**~~ Superseded the same day: the gate is removed (entry below). | Without this, every signed-in page load waited one request. The flag is per device and outlives sign-out. A different new player on that device can see the app briefly before the gate sends them to `/invite`. The backend still refuses their signup without a code. | follow-up PR |

## 2026-10-06 — Owner: sign-up is open, and the invite gate is removed

The owner's call: "It's time to remove blocking invite codes, finally!" A
player with no referral link signs up with no code. A player who arrives on a
referral link still carries its code into sign-up.

This ends the invite-only phase that `docs/WHITEPAPER.md` §7.2 describes. The
founders' rule of 2026-08-21 holds: the referral economy is separate from the
gate, and nothing in it changes.

The owner also rewrote the intent of `docs/WHITEPAPER.md` §7.2 to match:
sign-up is open, and the invite-only phase is a past fact, not a plan.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **The backend flag `features.require_referral_code` is deleted, not set to false.** | A flag that nothing turns on is a second way to run signup. Invariant 6 deletes it. `HandleRegister` in `apps/api/api/handlers/auth.go`; `TestHandleRegister_NewIdentityWithoutCodeRegisters`. | this PR |
| **2** | **The web app has no invite gate and no `/invite` screen.** | `RequireInvite`, `InvitePage` and the registration gate store are deleted. An old `/invite` link falls through to the catch-all and lands on `/leagues`. `AppRoutes.test.tsx`, "no invite gate". | this PR |
| **3** | **A signed-out visitor's "Sign in" and "Play now" go to `/login`.** | The invite screen sat in front of sign-in only to collect a code. `landingCtaTarget` in `packages/core/src/landing.ts`. | this PR |
| **4** | **The mini app sign-in latch is deleted.** | Its only reader was `RequireInvite`, which waited on it so a returning player did not see the invite screen. In a host, `/` already redirects to the public `/leagues`. | this PR |
| **5** | **The web app retries a refused registration for 19 minutes 40 seconds in one page load.** | The web deploy and the API deploy race, and an API from before this change refuses a sign-up with no code. Luscha measured the window from the Pages deploy to the API deploy on two pushes to `main`: 3 minutes 3 seconds on `5d2db0f7` (2026-10-07), and 9 minutes 13 seconds on `9f0e331a` (2026-10-12). API queue time is the variable, and `deploy-api.yml` queues a second push behind the first. The budget is about twice the longer window. `REGISTRATION_RETRY_DELAYS_MS` in `packages/core/src/signup.ts`. | League-fun/leaguefun#347. Since 2026-10-12 the Pages deploy waits for the API deploy (League-fun/leaguefun#364, entry below), so a deploy no longer opens this window. The retry stays for an API outage. |

This builds on League-fun/leaguefun#347 and League-fun/leaguefun#348, which
refined the gate the same day. Their gate rows above are superseded. One part
of #347 stays: `RegistrationBridge` drops a registration result only when the
DID changed, so StrictMode no longer loses it.

## 2026-10-06 — Owner: a player adds a referral code from the profile

The owner's call: a player who signs up with no referral link can "at any
point add a referral" from the profile.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **A referrer is set once.** A player with a referrer sees no field, and the server answers `409 referrer_already_set`. | The referrer earns from every later league, so a changeable referrer moves future fees between people. `SetReferrer` writes only a NULL `referrer_user_id`, so two racing requests cannot both win. `apps/api/pkg/store/gorm/referral.go`; `TestHandleSetReferrer_Refusals`. | this PR |
| **2** | **Attribution is forward-only** (owner: "yes of course"). | The voucher records the referral share at join time (`docs/WHITEPAPER.md` §7.2). Leagues joined before the code was added pay the new referrer nothing. This follows from the existing contract flow; it is not a new rule. | this PR |
| **3** | **The code is checked like a sign-up code.** | `checkReferrerCode` is shared with `POST /auth/register` and `GET /auth/referral/verify`: shape, unknown, own code, frozen. | this PR |
| **4** | **The referrer gets the same "referral signup" notification.** | From the referrer's side, a new player now counts as theirs. | this PR |
| **5** | **Two players may refer each other** (owner: "it's okay"). | A can add B's code after B signed up with A's code. Only a direct referrer earns, so this is the same arrangement two accounts can already make at sign-up. No guard. | this PR |

## 2026-10-07 — Aurea: the card payment form opens inside the deposit dialog

The owner asked for the card payment in a dialog, not a new page. Aurea's team
answered on 2026-10-07, and the owner relayed it. Aurea's hosted page refuses
every frame (`X-Frame-Options: DENY`), so the deposit dialog mounts the payment
provider's widget instead.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The API forwards the session's `clientSecret` and `publishableKey` to the player who opened it.** The tenant API secret still never leaves the API. This replaces "the browser receives only the hosted link" in `docs/CARD-ONRAMP.md`. | Aurea's guide mounts the widget with these two values in the browser. | this PR |
| **2** | **The client secret never goes into a League.fun URL, a log, browser storage or the query cache, and session replay blocks the widget.** | Aurea: the client secret exposes the wallet address. The provider's own iframe URL carries it, and replay keeps element attributes. | this PR |
| **3** | **The provider's scripts load from its own domains, on first use only.** | Aurea forbids a bundled or self-hosted copy. Loading on first use keeps them off every other page. | this PR |
| **4** | **The hosted page stays the fallback**: for a session with no client secret, when the scripts fail to load, and in the Farcaster mini app. | Aurea: a session served by a provider without an embeddable widget has `clientSecret: null`. | this PR |
| **5** | **`Permissions-Policy` allows the camera for Stripe's origins only.** | The widget's frame asks for the camera for identity checks. The header denied it to every frame. | this PR |

## 2026-10-07 — Owner: the card currency follows the player's country

Aurea opens a session in the currency the request names, or in the tenant
default when it names none. The player's location does not count. A player in
the UK received EUR.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The API sends `sourceCurrency`: `eur` for a request from the euro area, `usd` for every other country.** The euro area is the 21 member states, Bulgaria included, the 6 states that use the euro without membership, and the euro territories Cloudflare reports under their own codes. | Aurea sells this pair in `eur` and `usd` only. The first payment provider, whose widget opens in the deposit dialog, sells `usdc/base` in USD only, so a player outside the euro area gets the widget. | this PR. ~~Superseded by 2026-11-25 #1.~~ Restored on 2026-12-01 |
| **2** | **The country comes from Cloudflare's `CF-IPCountry` header.** An unknown country gets `usd`. | A forged header only picks between the two currencies, and Aurea still checks eligibility from `customerIp`, so it needs no trusted-proxy check. | this PR. ~~Superseded by 2026-11-25 #1.~~ Restored on 2026-12-01 |
| **3** | **When Aurea refuses a replay with `IDEMPOTENCY_KEY_REUSED`, the API retries once with the other currency.** | Aurea compares `sourceCurrency` when it replays a key. A retry after a lost answer, or a resume, can come from another country, and without the retry the player gets a payable purchase with no way to pay. The currency is the only field that can differ, so the other currency finds the request Aurea holds. | this PR. ~~Superseded by 2026-11-25 #1.~~ Restored on 2026-12-01 |

## 2026-10-07 — Owner: deposit is a choice of network, then of method

The deposit dialog stacked the card purchase above the address and QR code.
The owner asked for one choice at a time, and for a network step ahead of it,
because League.fun will also run on Solana.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The player picks a network first.** Base is selected. Solana shows as "Available soon" until it ships. | Money on one network does not pay for a league on another. | this PR; Solana shipped 2026-10-15: the tile is offered on a box that runs Solana, Solana first, and leads to the Solana wallet's address and USDC mint (`depositNetworkChoices` in `packages/core/src/deposit.ts`) |
| **2** | **The player then picks one of three methods: USDC on the network, a conversion from another network or token, or a card.** Only the chosen method shows. | The stacked dialog was too long. | this PR |
| **3** | **The conversion uses Privy's deposit window, crypto only.** | Privy's window converts many tokens and networks into USDC on Base. The card stays with Aurea, so Privy shows no card option. | this PR |
| **4** | **A league join shows the same methods without the network step. The network is the league's network.** Every league is on Base today. | The deposit must land where the league takes its fee. | this PR |
| **5** | **A PRO purchase shows the same dialog as the profile, network step included.** | PRO can be bought on either network once Solana ships. | this PR |

## 2026-10-12 — Owner, with the team: one wallet model for every login

The owner and the team approved the proposal on
<https://claude.ai/artifact/CRvx2MuZB231BBRKmfXca8>. The steps live in
`docs/plans/2026-10-12-one-wallet-model.md`.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Every account gets two Privy embedded wallets at login, one EVM and one Solana, whatever the login method.** Farcaster accounts included. | A wallet the player brings holds money on one chain only, and a host wallet cannot sign outside its host. One signer type gives one way to join, win, and show a balance. | this PR |
| **2** | **The embedded wallets sign every money action they own, with no Privy prompt. League.fun pays every fee.** Our own confirmation screen shows the amount first. A prize owed to a brought wallet stays with that wallet, because the current Gateway's `claim()` pays the caller. | The target player knows nothing about signatures or gas. A player with USDC and no ETH must still be able to win and withdraw. | this PR |
| **3** | **A brought wallet is a login and a funding source. It funds the embedded wallet with one signature: "pay from your wallet".** On Base, USDC's `receiveWithAuthorization` moves the money, and the embedded wallet submits it with sponsored gas. | Moving money before the first join was the friction to remove. The receiver submits the message, so League.fun needs no server key and nobody can redirect it. | this PR |
| **4** | **The work ships in two phases.** Phase 1 lands on `main` before Solana: both wallets, pay from your wallet on Base, no prompts. Solana shows as "coming soon". Phase 2 enables Solana money after PR #319. | Solana money needs PR #319's program and the Gateway upgrade. The wallet model does not. | approved |
| **5** | **Existing players migrate at their next login and next join, never in bulk.** Nothing moves without the player's signature. A prize already owed goes to the address that earned it. | A bulk move would need keys League.fun does not hold, and it would surprise players. | approved |

This replaces 2026-09-14 #1, #3, #4, and #5, 2026-09-15 #1, and 2026-09-28 #2,
in the steps the plan names. It keeps 2026-09-28 #5: the web signs only from
the managed wallet at HD index 0. ~~The Farcaster mini app keeps the host signer until a device test
confirms that Privy embedded wallets work inside Farcaster and Base App.~~ **Replaced
2026-10-13** (owner, below): the mini app moves to League.fun wallets now.

## 2026-10-12 — Owner: the Pages deploy waits for the API deploy

One push to `main` or `prod` can start both `deploy-api.yml` and
`deploy-pages.yml`, and the two raced. Luscha measured the window from the
Pages deploy to the API deploy on League-fun/leaguefun#347: 3 minutes 3
seconds on `5d2db0f7` (2026-10-07), and 9 minutes 13 seconds on `9f0e331a`
(2026-10-12). In that window a new web build talks to the old API. The owner
asked for the deploys to run in order.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Pages publishes only when the live API carries this commit's API code.** The live API is the head of the newest finished Deploy API run for the environment (row 4). Pages waits while such a run is queued or running, and while a Deploy API path differs between that commit and this one. | The old web build with a new API is the safe order. A new web build with the old API is not. Asking git, not the push event, treats a dispatch, a new branch and a push of any size the same way. `dev/deploy-order.sh`, a step before `publish web`. | this PR |
| **2** | **A failed API deploy blocks the web, admin and docs deploy.** There is no skip input. | The fix is to rerun Deploy API, then rerun Deploy Pages. A skip input is a way to publish the unsafe order by mistake. The cost: a web-only hotfix waits until the API deploys again, even when it needs no new API code. | this PR |
| **3** | **The gate reads Deploy API's `push.paths` from the workflow file.** `dev/lib/workflow-paths.sh` is the one parser, shared with `dev/deploy-paths-test.sh`. It refuses a pattern it cannot match the way GitHub does. | A second copy of the path list would drift. `dev/deploy-order-test.sh` runs on every signoff. | this PR |
| **4** | ~~**Only push runs of Deploy API count.** A manual dispatch of Deploy API does not change what the gate reads.~~ **The gate reads the environment from the run title.** Deploy API's `run-name` resolves it with the same expression the deploy uses, on every run. A push run titled for the environment counts whatever it concluded, and a dispatch counts only when it succeeded. The gate keeps no branch mapping of its own, and it takes the run that started last as live, because a rerun of an older run puts older code live. Revised twice on 2026-10-12 after Luscha's reviews. | A push-only rule had no exit after the dispatch recovery in `docs/DEPLOY-RUNBOOK.md` §9: the live API moved, the gate did not see it, and rerunning the older push run shipped older API code. A failed dispatch still does not count, because a refused one (prod from `main`) deployed nothing. A branch mapping in the gate would be a second copy of the deploy's own, and `feat/isolated-chain-settlement` already deploys a third environment (`solana`) that such a mapping sent to `main`. That branch needs this `run-name` line with its own environment expression; until it has one, its Pages deploy fails after the grace period, and the message names the remedy. `dev/deploy-order-test.sh` checks the `run-name` and the gate's title agree. | this PR |
| **5** | **When no Deploy API run is queued or running, and either no finished run exists or the live API predates this commit, the gate fails after 3 minutes, with the remedy in the message.** | Waiting cannot change that answer. The 3 minutes cover a run that GitHub has not created yet. The gate reads the last 200 runs, about four months of every environment's deploys on 2026-10-12. | this PR |

## 2026-10-13 — Owner: card fallbacks in the deposit chooser (PR #355)

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **In the join sheet, a card payment that cannot open in the embedded widget goes to Aurea's hosted page. The return lands on `/wallet`, not on the draft.** | The owner accepts the detour. The player's funds land in the League.fun wallet, and the join continues from there. | this PR |
| **2** | **In the Farcaster mini app, the card method in the join sheet opens the system browser.** | The owner accepts that the player leaves Farcaster to pay by card. | this PR |

## 2026-10-13 — Owner: referrals are bound to the user

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A referral belongs to the user, not to a wallet.** | Identity is the Privy DID (invariant 1). A wallet is a session attribute, and a user can stop using a wallet. | this PR |
| **2** | **New referral credit goes to the referrer's League.fun embedded EVM wallet.** The server stores it in `users.league_wallet_address` the first time the user is resolved as a referrer. When Privy reports no embedded wallet, times out, or fails, the older wallet sources still apply to that join. The server reuses a "no wallet" answer for 10 minutes and a failure for 30 seconds, so a referrer who creates the wallet inside that window earns on the older wallet until it ends. An address that is another user's League.fun wallet gets no credit. | `users.wallet_address` is fill-only and holds the Farcaster or MetaMask address for accounts that started there. Credit sent to it can land on a wallet the player no longer opens. `resolveReferrerWallet` in `apps/api/api/handlers/referral_issuance.go`. | this PR |
| **3** | **Old referral balances stay on the address that earned them.** The referral page lists each wallet with its own balance and claim. A claim from any of them mirrors to the same user. | The deployed Gateway's `claimReferral()` pays the caller. Nothing can move a balance without that wallet's signature. `GetByReferralWallet` in `apps/api/pkg/store/gorm/user.go`. | this PR |
| **4** | **Moving old balances into one wallet is a separate Gateway design.** It is not part of this change. | It needs a contract change and an upgrade through the Safe. | ~~open~~ decided: see "old balances move to the League.fun wallet" below |

## 2026-10-13 — Owner: the mini app uses League.fun wallets

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The Farcaster mini app uses League.fun wallets. The League.fun wallet signs every money action with no prompt, and League.fun pays the gas. The player never pays gas in the mini app.** | One wallet model for every login (2026-10-12). Under the host signer a Farcaster player needed ETH on Base to enter a free league. `VITE_MINIAPP_SIGNER` defaults to `embedded`. `host` stays as an escape hatch for production until the device test passes. | this PR |
| **2** | **The player deposits from the Farcaster wallet with one flow: "Use your Farcaster wallet balance".** The Farcaster wallet signs a `ReceiveWithAuthorization`, and the League.fun wallet submits it. If the wallet cannot sign typed data, or it is an undeployed smart wallet (ERC-6492), the Farcaster wallet sends a plain USDC transfer and pays the gas for that one transfer. | The Base App smart wallet may be undeployed, and USDC cannot verify an ERC-6492 signature. The app picks the path; the player sees one flow. `transferFallbackApplies` in `packages/core/src/payFromWallet.ts`. | this PR |
| **3** | **A prize or referral balance owed to the Farcaster wallet is claimed by that wallet, in the mini app, with its own prompt and gas.** A prize owed to the League.fun wallet is claimed silently. | `Gateway.claim()` pays `msg.sender`. `claimPlace` in `packages/core/src/claim.ts`, and the client-wallet route in `FarcasterHostAdapter`. | this PR |

This replaces 2026-09-14 #1 and #5, and limits 2026-09-14 #3 to the host
signer.

## 2026-10-13 — Owner: old balances move to the League.fun wallet

The design is plan step 2.4 in `docs/plans/2026-10-12-one-wallet-model.md`.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Anyone may push a prize or referral balance to the address that earned it.** The Gateway gets `claimFor(account)` and `claimReferralFor(account)`, which pay `account`, never the caller. In practice only the player's own League.fun wallet sends them, never a server. | PR #319's `claimSettlement` already pays the leaf's account from any sender. The change adds no storage and no signature check. | open (phase 2) |
| **2** | **A consolidated balance goes to the League.fun wallet only.** After the push, the old wallet signs one `ReceiveWithAuthorization` to the League.fun wallet, which submits it with sponsored gas. | `receiveWithAuthorization` pays only the wallet that submits it, so no one can redirect the money. The old wallet pays no gas. | open (phase 2) |
| **3** | **The change ships inside PR #319's Gateway upgrade.** | One Safe ceremony for Merkle settlement, Solana, and this change. | open (phase 2) |

This amends the reason clause of 2026-10-12 #2 and the 2026-10-13 referral
entry #3: an old balance can move to the League.fun wallet after the upgrade.

## 2026-10-14 — Owner: two limits for existing players

The existing-user check of the one wallet model found two limits. The owner
accepts both.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | ~~**A Farcaster-first account whose web session was restored from before the deploy gets no League.fun wallet until it signs in again.** The join and wallet screens say "sign out, then sign back in". The app does not create the wallet on a restored session.~~ **Superseded 2026-11-12** — see "the app is the only creator of the EVM wallet" below. A restored session gets its wallet on the next load. | ~~Privy creates the wallet only in its login screens. A second creator in the app would race Privy's login plugin into a second wallet. `walletNeedsNewSignIn` in `packages/core/src/host/embeddedWallet.ts`.~~ | ~~accepted~~ superseded |
| **2** | **On the web, a recorded wallet that no linked wallet matches keeps the note "Claim this in the League.fun mini app.", also for an account with no Farcaster link.** | It happens only after an external wallet was unlinked, which is rare. No funds are at risk: the prize stays on that wallet. `miniAppRecordedWallet` in `packages/core/src/claim.ts`. | accepted |

## 2026-10-14 — Owner: every view of the wallet shows both wallets

The owner tested the two wallets of the one wallet model on test.league.fun.
The owner's rule: "the idea is that you have one user, two wallets and every
time you see a wallet you should see both."

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Where the player's own wallet appears, both League.fun wallets appear: Base, then Solana.** The header dropdown, the profile balance card, and the wallet screen list both. The separate "Solana: coming soon" card is gone. | One user, two wallets. A second card for one wallet read as a second product. | this PR |
| **2** | **Every address and chain name carries its chain logo.** Base and Solana logos come from each brand kit. They color a logo, never a surface. | The player tells the two wallets apart at a glance. | this PR |
| **3** | **The profile balance is the total of both wallets, with one line per wallet.** If the Solana read fails, the total is the Base balance and the Solana line says "unavailable". | The total stays visible, and a failed Solana read never breaks the page. | this PR |
| **4** | **An action that runs on Base only today shows the Solana side with an "Available soon" pill: deposit, withdraw, prize claims and referral claims.** The Solana side is not hidden. | Solana money waits for phase 2 (2026-10-12 #4). | this PR; withdraw amended by 2026-10-15 #2; deposit offers Solana since 2026-10-15 (2026-10-07 #1) |
| **5** | **The deposit dialog is two steps: the network, then the method.** The join sheet skips the network step, and a saved card attempt opens the card view. | This applies 2026-10-07 "deposit is a choice of network, then of method" #1 and #4 as one step at a time. | this PR |
| **6** | **The total stays the large number.** ~~**When the Solana balance is read and above zero, one line under it says "Includes $X on Solana, not spendable yet."** Hide masks the amount.~~ The profile balance card and the wallet page show it. | ~~Only Base money pays today, so a total that includes Solana money must say how much of it cannot be spent. `unspendableSolana` in `packages/core/src/leagueWallets.ts`.~~ | this PR; the line replaced by 2026-10-15 #3 |
| **7** | **A mainnet build with no `VITE_SOLANA_RPC_URL` fails.** The owner set `TEST_VITE_SOLANA_RPC_URL` and `PROD_VITE_SOLANA_RPC_URL` as repository variables on 2026-10-14. | The public mainnet endpoint answers a browser with HTTP 403. ~~`apps/web/vite/solanaRpc.ts`.~~ `resolveSolanaRpcUrl` in `apps/web/src/solanaRpc.ts` enforces it, and it also refuses an empty test build (PR #319). | this PR |

## 2026-10-14 — Owner: all leagues by default, Solana first

The founders sent notes on Solana and Base on 2026-10-06. PR #351 built them
as one chain at a time, with a switch. The owner reviewed that build against a
new list and chose a different home. PR #351 closes. These calls cite this
section as "2026-10-14, all leagues".

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The leagues page shows every chain by default, with one checkbox per chain.** No box checked shows both chains, and so do both boxes. A filter never hides a league the player joined. A page that `?chain=` fixes still shows that chain only. | The owner's call. A player sees every league they can play. A league that holds the player's money stays in view. | this PR |
| **2** | **"Solana default" means order and preselection.** Pills, pickers and filters list Solana first. A picker's tie, or no balance, goes to Solana. `GET /chains` keeps Base first. | The owner's call. The server order stays because a league with no chain is on Base. | this PR |
| **3** | **A Solana wallet login works like a MetaMask login.** Phantom, Solflare, Jupiter and other Wallet Standard wallets log in as Solana wallets. Privy creates the managed EVM and Solana wallets, and the managed wallets sign. The brought wallet is the login and a deposit source. | Privy's default chain type is Ethereum only, so Phantom logged in as an EVM wallet and Solflare could not log in. One rule covers every brought wallet (2026-09-28). | this PR |
| **4** | **In active leagues, the leagues the player joined come first.** Each part keeps the phase and countdown order. | The owner's list. A player opens the app to check their own leagues. | this PR |
| **5** | **The Farcaster mini app plays Base only. A Solana league opened there says so and offers no join.** | 2026-09-23 #15 scopes the mini app to Base. A direct link could still reach a Solana league and a join step the mini app could not finish. | this PR |
| **6** | **The global leaderboard is one board across chains.** | The founders confirmed it on 2026-10-06. XP and streaks are per account (2026-09-23 #3). | as built |

## 2026-10-15 — Owner: one balance card on the profile

The owner tested the profile on solana.league.fun. The page showed the
Solana balance twice: once in the balance card, and again in a second card
for Solana. The owner's call: remove the duplicate. This overrides 2026-09-23
#14(d), one balance card per chain, on the profile and wallet pages.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The profile and the wallet page show one balance card for both wallets.** The card per chain beside Base is gone, also on a page that `?chain=` fixes to Solana. The card's title carries no chain badge, because the card covers both chains. | The balance card already lists each wallet with its balance, address, copy and explorer link (2026-10-14 #1 and #3). A second card repeated it. | this PR |
| **2** | **The card's Withdraw asks which wallet to spend: Base or Solana.** The withdraw dialog lists both wallets with their balances when the box runs Solana and the session holds a Solana wallet. It lists Solana first and starts on the picker's chain (2026-09-23 #14c and 2026-10-14, all leagues #2). | The removed Solana card held the only Solana withdraw button. One dialog keeps one implementation of a transfer that cannot be reversed (invariant 6). | this PR |
| **3** | **When the total adds money from both wallets, the line under it says "Each wallet pays for leagues on its own chain."** | Solana leagues are live (PR #319), so Solana money is spendable on Solana leagues. The two chains share no balance (2026-09-23 #11 and #12), so a total does not pay one league. `totalSpansChains` in `packages/core/src/leagueWallets.ts`. | this PR |

## 2026-10-15 — Owner: how the gate runs

The owner answered the three questions of `docs/plans/2026-10-15-faster-gate.md` (PR #391).

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The pre-push hook stays identical to CI's `pnpm check`, Solana validator tests included.** | A warm push measured 77 to 131 s on 2026-10-15 with the native image. Splitting the validator tests out saves under a minute and breaks hook-CI parity. | in force |
| **2** | **The Docker VM keeps 24 GB of memory.** | `dev/ci-local.sh` picks parallel lanes at 16 GiB or more. The VM showed 15.6 GiB and then 23.4 GiB on one day; 24 GB keeps it above the line and leaves room for an Agave compile. | owner's machine setting |
| **3** | **The signoff's lane mode stays `auto`, which runs parallel on the owner's machine. Agents stop forcing serial for code PRs.** | Four parallel signoffs on 2026-10-15 took 18 to 24 minutes with no flake, against 29 minutes serial. A browser timeout under load is a reading of load first: rerun before touching the spec. | in force |

## 2026-10-16 — Owner: the app checks a Solana transaction before it signs

The owner chose this after the review of PR #319 that issue #401 records.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Core decodes a Solana transaction that the API built, and checks it before the League.fun wallet signs.** It checks the program, the mint, the accounts that receive or pay, and the amount. Core still builds no Solana instruction data: decoding serves only this check. | The League.fun wallet signs a join, a withdraw, or a PRO purchase with no prompt (`signing: "auto"`), so this check is the only confirmation. On Base the join already checks the Gateway and the token. | approved |
| **2** | **A join on either chain refuses a voucher whose amount differs from the entry fee that the player saw.** | The voucher amount comes from the API. The fee on screen is what the player agreed to pay. | approved |
| **3** | **The deploy workflows keep repository secrets, and the risk is recorded on issue #401.** Anyone who can push to a branch can read the `PROD_*` secrets through a workflow on that branch. | Secrets scoped to an Environment with branch rules close this, and they need a paid plan for a private repository. Push access is the control until the plan changes. | accepted risk |
| **4** | **The account that Privy lists now owns a Solana wallet.** The API asks Privy before it trusts a stored wallet row. It deletes a row that Privy no longer lists, and the rows of other accounts for a wallet that Privy lists. Stored rows decide only while Privy does not answer. | Privy links a wallet to one account at a time, so its current answer is the owner. A stored row stays true only until the wallet moves. | approved |
| **5** | **The backend key does not cancel a Base league.** `POST /admin/leagues/:id/cancel` answers 501 for Base, and an operator cancels through the Safe. A Solana cancel stays on the scheduler's settlement key. | A backend key that holds the maintainer role is the custody model that issue #263 rejects for sponsorship. | approved |

## 2026-10-19 — Owner: a round closes on the price at its match time

A push said a 12:00 round was over at 11:57, while the Matches tab still said
"Result Pending". The cause was a 5-minute early window in `resolveRound`, and
a closing price that could be 10 minutes old.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **No round resolves before its match time.** It resolves 2 minutes after it. | A result and a push must not arrive before the round ends. | PR #402 |
| **2** | **The scheduler reads the price within 90 seconds after each round's match time and each league's end time, and stores it as the price at that time.** A round result and the final League Points use that price. | A large move in the last minutes before the match time must count. The final League Points carry 100 × the team performance, so the end time matters most. | PR #402 |
| **3** | **The scheduler also reads the price within 90 seconds after each league's start time, and stores it as the price at that time.** Team performance is measured from that price. | A stale start price moves every team's score by the market move in the minutes before the start. | PR #403 |

## 2026-10-20 — Owner: a payout prints the amount the claim pays

A winner saw "$13.40" in the standings and on "Expected winnings", and "13.39
USDC" on the claim. The on-chain amount was 13.39 and some sub-cent digits.
Payout views rounded with `formatUsdcRounded`. The claim cut with `formatUsdc`.

This entry narrows the 2026-09-09 entry "a dollar amount shows two decimals".
That entry let projections round, because nobody withdraws a projection. A
payout projection becomes the claim, so it must print the same figure.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Every payout cuts sub-cent digits with `formatUsdc`, on a running league and on a completed one.** This covers the standings, "Expected winnings", "Expected win" on a league card, "Total prize" in past leagues, and the share card. | The claim pays the cut amount. A rounded figure can promise a cent that never arrives. One rule on a running league too, so the figure does not change by a cent when the league ends. | this PR |
| **2** | **A prize pool still rounds to the nearest cent.** | The pool carries dust from the 5% fee cut, and nobody withdraws a pool. | this PR |

## 2026-10-22 — Owner: the Matches tab shows a bye before the round

A player in a 3-player Solana league on test saw "No match scheduled" in round
1. The matchmaker had given that player the bye. It writes no row for a bye
until the round resolves, so `GET /leagues/:id/next-match` answered 204.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **`next-match` answers 200 with `bye: true` and a null `opponent` for the player the pending round did not pair.** It does so only when exactly one participant is unpaired. Otherwise, and when no round is pending, it answers 204. | A bye is a win. The player must see it before the round, not only in the history after it. Two or more unpaired players mean the round is still being paired or a player joined late, and `resolveRound` gives only one of them the bye. | this PR |

## 2026-10-22 — Owner: the docs describe Solana as part of production

PR #319 merged Solana leagues on 2026-10-19. The docs still described a
Base-only product.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Write the docs as if Solana is deployed for production. The addresses come later.** No doc names a production Solana address until one exists. | Solana leagues are in the code since PR #319, and the docs must describe them before the production addresses exist. | PR #416 |

## 2026-10-25 — Owner: fixed prize splits for one to three places

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Admins and players can set a fixed prize split.** The one-off form, schedule form, and player custom-league form offer it. Every league-specific payout surface shows it. | A custom league needs a clear alternative to the default top-30% ladder. | this PR |
| **2** | ~~**A fixed split pays one to three places.**~~ **Superseded by 2026-10-27 below: it pays one to 100.** Each share is a whole percentage of at least 1%. Shares do not increase, and they total 100%. The quick fills are 100 and 50 / 30 / 20. The database stores basis points. A league without a split keeps the top-30% ladder at alpha 0.65. The API refuses an invalid split. Payout code clamps stored data. | The input stays flexible while storage matches the existing prize-shape units. Existing leagues do not change. | this PR |
| **3** | **Tied players share their occupied places equally.** A tie group stays whole across the last paid place. Empty places renormalize over filled places. A fixed split has no entry-fee floor. Allocation uses atomic-unit integer math. | The operator chose the shares. A tie or a small league must not discard a player or an unused share. | this PR |

## 2026-10-25 — Owner: Discord community leagues

The owner approved these decisions before the build. They govern the complete
Discord community-league flow.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **League.fun operators create and fund community leagues.** Communities do not create or fund them in this version. | The existing admin and treasury-seed paths work on mainnet. | this PR |
| **2** | **Discord eligibility is automatic.** A server member can join when they also hold one required role, if roles are set. | No operator approves players by hand. | this PR |
| **3** | **One shared League.fun bot serves every community.** A community manager invites it, then works with a League.fun admin. | Communities need no separate bot or credential. | this PR |
| **4** | **The admin selects the server, roles, and channel from Discord data.** The admin does not type Discord IDs. | The API can validate every selected object before save. | this PR |
| **5** | **Discord displays league information only.** Joining, drafting, and payment stay in the web app. | The bot posts cards and updates, but handles no game action. | this PR |
| **6** | **Round and result posts run beside the existing result emitters.** | A Discord failure must not delay scoring or settlement. | this PR |
| **7** | **The API and browser signoff suites cover the complete gate.** | The gate is blocking for the community plan. | this PR |
| **8** | **The pull request gives the owner the Discord Portal and box deployment steps.** | The feature is dormant until both applications and every box are configured. | this PR |
| **9** | **A Discord-gated league uses Merkle settlement.** | The live mainnet Gateway supports Merkle leagues and fixed prize splits. | this PR |
| **10** | **One Discord account enters a league once.** Relinking it to another League.fun account does not permit another entry. | The database stores the Discord ID that passed the gate. | this PR |
| **11** | **A gated league stays inside its community.** It creates no wave, does not count for streaks, gives normal XP, and sends no push or Telegram announcement. | Its Discord card is the only announcement. | this PR |
| **12** | **Unlisted is separate from Hidden.** Any league or schedule can stay off the web list while its direct link remains open. | Hidden returns 404 to non-participants, so it cannot carry a Discord card link. | this PR |

## 2026-10-27 — Owner: a fixed split pays as many places as the arithmetic allows

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The three-place ceiling is removed. A fixed split pays one place up to 100.** 100 is not a chosen number: a place takes a whole percent of at least 1% and the places total 100%, so it is the largest split the other rules admit. `MAX_FIXED_PRIZE_PLACES` and `distribution.MaxFixedPlaces` are both derived from those two rules rather than typed. | Community and KOL leagues want to pay a long tail, and three places cannot express it. Deriving the ceiling means it moves on its own if the 1% minimum ever does. | this PR |
| **2** | **A description lists up to four places and then states the ends and the count.** "Fixed place weights, 12 places: 1st 20%, 2nd 12%, down to 6% for 12th." | One sentence describes every split, and a player reads a payout by its top and its reach. Listing 100 places turns a sentence into a table. | this PR |

## 2026-11-02 — Owner: these two stacks carry one signoff per PR

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Each PR of the two stacks of 2026-11-02 carries its own signoff on its head:** #444, #441, #442, #443, #445 and #447, then #449 to #452. The owner's words: "do all the signoffs, one by one", and later "all 4, stacked, with signoff". | `CLAUDE.md` asks for one signoff on a stack's tip, which attests the state `main` reaches after the whole stack lands. A signoff per head also attests each intermediate merge, which the tip rule leaves unattested. The cost is one gate run per PR instead of one per stack. | Applied to these two stacks. The `CLAUDE.md` rule stands for other stacks until the owner changes it. |

## 2026-11-02 — Owner: sign in with Discord, and link Discord to an account

The owner turned on Discord in the test Privy app and asked for Discord
sign-in and linking ahead of the Discord community leagues (PR #421).

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Discord is a Privy login method on the web, beside email, wallet, X and Farcaster.** Privy shows every method in the app's `loginMethods`, whatever the dashboard says, and a method the dashboard has off fails when pressed (`@privy-io/react-auth` 3.47.0, its config merge). So the dashboard step comes before the deploy that reaches each environment. | Players in a Discord community can sign in with the account they already use there. | this PR |
| **2** | **The profile's "Connected accounts" card offers "Link Discord" and names the linked account.** It shows in the mini app too. | Privy answers an unlinked Discord sign-in with a new user. Linking first keeps a player who signs in with email today on the same DID when they sign in with Discord. | this PR |
| **3** | **The Discord account is not identity. Its username is a label.** | Invariant 1: identity is the Privy DID. | this PR |

## 2026-11-02 — Owner: no frame-ancestors CSP until the mini app's frame origins are confirmed

`apps/web/public/_headers` held two `/*` blocks, and Cloudflare Pages keeps
only the last block of a repeated path. From 2026-09-03 no response carried
HSTS, the frame-ancestors CSP, COOP or Permissions-Policy. The fix restores
one block. The deploy that carries it is the first since 2026-09-03 where
these headers change what a browser does.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Restore HSTS, COOP and Permissions-Policy. Leave out `Content-Security-Policy: frame-ancestors` for now.** It returns when every origin that frames the mini app is known: issue #459. | The rule allowed `farcaster.xyz` only, and it was live for 13 days, before the mini app launched. A client that frames the app from another origin, such as Base App on the web, would get a blank app. Mobile clients use a WebView and are not affected. | PR #455 |

## 2026-11-03 — Owner: agent memory is pruned to the minimum

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A `CLAUDE.md` file deletes a superseded line instead of striking it.** Other docs keep the strike rule. | Agents load every `CLAUDE.md` line into each session. Git keeps the history. | this PR |
| **2** | **The owner's agent-workflow rules live in root `CLAUDE.md`:** PRs open ready for review and never as drafts, agents never merge or push to `main`, and a running signoff is checked about every minute. A signoff stops at the first failed test: kill `dev/signoff.sh` and its `leaguefun-e2e-tools-run-*` container, then diagnose (owner, 2026-11-03). This is separate from the stuck case. | They are binding, so they must survive a new machine. A local memory file does not. A signoff is green only on a clean full run, so the run after the first failure is wasted. | this PR |
| **3** | **The signoff rule dates from 2026-08-19. The owner narrowed it on 2026-11-03, in chat, during review of PR #462:** nothing merges without a green `signoff` and `signoff/e2e` on the head commit. A PR opens ready for review before its signoff. | Recorded here because `CLAUDE.md` no longer carries the history. Copilot does not review a draft. | Shipped |
| **4** | **Majors split out of a deps pass go in stacked PRs, and each head gets its own signoff** (owner, 2026-10-26). | The owner merges the stack in one click and wants every head attested. | Shipped |

## 2026-11-03 — Owner: a free league asks for a follow of League.fun on X

The owner asked for it as urgent: "We want people to follow league.fun on
twitter before being able to join a free league." The owner then chose
twitterapi.io for the check: "Go ahead and build with https://twitterapi.io/".

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A free public league needs a follow of [@Leaguedotfun](https://x.com/Leaguedotfun) on X.** Free means an entry fee of 0. Public means no entry code. A private league is not gated: its entry code is the invitation, and it pays no treasury prize. | Free leagues are the growth surface, and the follow is the growth ask. | this PR |
| **2** | **The check runs on twitterapi.io, an unofficial X data vendor.** `GET /twitter/user/check_follow_relationship`, about $0.001 a call. It takes screen names only, so the API reads the handle Privy holds for the player. The official X API has no "does A follow B" call: reading League.fun's own follower list costs about $0.001 per follower per read, and reading a player's following list costs $0.01 per account they follow. | The owner accepted that the vendor reads X outside X's terms, and that X can block it. | this PR |
| **3** | ~~**The gate fails open.** A Privy error, a vendor error, a linked account with no handle, or an unknown handle lets the join through, and the error goes to Sentry, at most once a minute per cause. A player who renames the X account after linking it passes this way, because Privy keeps the old handle until the next X sign-in.~~ **Superseded 2026-11-06:** the gate fails closed and asks the player to try again. | The gate protects a follower count, not money: every join still needs a server voucher, and an alt X account follows for free. A free league that closes when a vendor is down costs more than one missing follower. | this PR |
| **4** | ~~**A Farcaster account with no X account passes.**~~ **Superseded 2026-11-06:** a Farcaster account needs a linked X account like any other. | ~~The mini app cannot run the X OAuth flow, so a mini app player could never meet the gate.~~ The mini app links X through a browser since 2026-11-05, and the pass stays. Any account that links Farcaster gets the same pass on the web. | this PR |
| **5** | **The draft page asks before the player builds a team**, through `GET /leagues/:id/x-follow`, and the join enforces the same rule. "Connect X" links the account. "Follow @Leaguedotfun" opens X in a new tab, and "I followed" asks again. The app cannot follow on the player's behalf. | ~~Linking X leaves the page, and a drafted team does not survive a reload.~~ Row 8 links X in a second tab, so the team stays. A player sees the gate before building a team either way. | this PR |
| **6** | **The gate is on wherever `twitterapi_io_api_key` is set**, and off where it is empty (docs/KEYS.md §2.20). | One switch, which is also the credential it needs. | this PR |
| **7** | **The vendor bill is bounded: each handle's answer is cached (a follow 10 minutes, a refusal 30 seconds), and vendor calls stop at 20,000 a UTC day.** ~~Past the cap the gate fails open until midnight UTC.~~ **Superseded 2026-11-06:** past either cap the gate asks the player to try again. "I followed" asks X again over a cached refusal older than 5 seconds, so a player who just followed is not answered from the cache. One handle makes at most ~~50~~ 10 vendor calls a day plus 10 "I followed" rechecks counted apart, ~~and then gets its last answer.~~ Spending the cap therefore takes ~~about 330~~ about 1,000 X accounts, not 7, and a player refused all day can still be seen to follow. | Spent credits fail the gate open, so without a bound a player could turn the gate off by asking for checks (Luscha's review of PR #466). | this PR |
| **8** | **The draft's join button runs the gate's next step, and is never disabled for it** (owner, 2026-11-03: "the bottom button should not be disabled, but it should connect X. Same for the next step when following"). It reads "Connect X to join", then "Follow @Leaguedotfun on X to join", which opens X in a new tab, then "I followed". "Connect X" opens the app in a second tab, which runs the X link there. Privy's `linkTwitter` only redirects the page it runs in. The first tab keeps the drafted team and refreshes the Privy user when the player comes back. A browser that blocks the tab links in the same tab. ~~The mini app cannot link X, so its button stays disabled.~~ The 2026-11-05 entry links X from the mini app, so the button works there too. | A disabled button gave the player no way forward from the footer, and a same-tab link lost the drafted team. | PR #470 |

## 2026-11-03 — Owner: external review seats

The review skill (`.claude/skills/review/SKILL.md`) runs a second stage on
money, game and infrastructure PRs. Luscha's review of PR #461 asked for the
trust boundary to be on record. The owner confirmed it, and chose Codex as a
fourth seat.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Stage 2 sends the repository to three outside vendors.** Muse runs on OpenCode, Grok runs on the Cursor `agent` CLI, and Codex runs on OpenAI. Each receives the review brief and reads the worktree it is given. | Models from other vendors find bugs the Opus seats miss. | PR #461 |
| **2** | **The Grok seat runs with `--trust`.** It runs commands with no confirmation, in plan mode. | Without `--trust` the CLI prints nothing or hangs. | PR #461 |
| **3** | **Codex is a fourth seat on a PR that touches money or a trust boundary, and it holds the Grok seat when the Cursor CLI is missing or rejects its model.** A diff under `deploy/`, `dev/` or `.github/workflows/` is a trust boundary. | The owner adds a Codex pass on a money-path PR. Without the fallback, a machine with no Cursor CLI reaches one outside vendor on a game or infrastructure PR (Luscha's review of PR #461). | PR #461 |

## 2026-11-06 — Owner: card purchases go live on Base and Solana

The owner asked to turn on production card purchases for both chains, on top
of PR #503. The owner confirmed that a Base sandbox purchase passed and that
Aurea's production setup is done. This supersedes row 2 of the entry below.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Production sets `card.enabled` and `card.solana_enabled` to `true`.** ~~Superseded on 2026-11-26: `card.enabled` is `false`.~~ Restored on 2026-12-01. | The owner's call. A Solana purchase has not run against Aurea in any environment. | this PR |
| **2** | **Production sets `card.client_ip_header` before the firewall exists. This replaces the order in `docs/CARD-ONRAMP.md`.** A client that reaches port 80 directly can forge the IP address that Aurea uses for eligibility. | The owner: "compliance is not now." An empty header refuses every purchase. A forger still passes identity checks and pays with their own card, so no player's money is at risk. | this PR; firewall open |

## 2026-11-06 — Owner: a card purchase delivers on the wallet's own chain

The owner asked to try Solana card purchases on test while Base purchases are
in rehearsal. A league's money stays on its chain, so a Base-only card left a
Solana player with USDC that a Solana league cannot take.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The destination wallet decides the pair: `usdc/base` for a `0x` address, `usdc/solana` for a base58 address.** The API refuses a provider session whose pair does not match the address family. | A wrong pair delivers money on a chain where the wallet cannot spend it. The request has no separate network field, so the two cannot disagree. | this PR |
| **2** | ~~**Solana purchases run in the sandbox only.** The owner asked for this on 2026-11-06. `card.solana_enabled` is on for test. The API refuses to start with it on for a live configuration, and the deploy check fails, so going live is a code change.~~ **Superseded 2026-11-06** — see "card purchases go live on Base and Solana" below. | Base purchases go live first, and no Solana purchase has run. | PR #503, superseded |
| **3** | **A Solana wallet passes the league-entry check, where Privy's list decides.** | The signed call is League.fun's statement that the wallet serves the player (2026-10-06 #4). | this PR |

## 2026-11-06 — Owner: the follow gate needs an X account of 3 days and 10 followers, and fails closed

A bot farm entered `Free money - #1` on 2026-11-05: 696 of the 766 entries came
from accounts that signed up in 11 minutes, and 693 of those used 7 lineups. Most
of their X accounts are suspended now. The owner: "to join a free league you need
to have a twitter account at least 3 days old, have at least 10 followers, follow
league." Then: "there shouldn't be an open fail. Farcaster people can now follow on
X after yesterday's PR. if twitterapi is down / doesn't respond, we ask people to
try again in a minute."

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A free public league refuses an X account younger than 3 days or with fewer than ~~10~~ **50 since 2026-11-26** followers, before it checks the follow.** The refusal is `x_account_not_eligible`. `MinAccountAge` and `MinFollowers` in `apps/api/pkg/xfollow`. | A farm creates its accounts in bulk. These limits raise the price of each entry, where a follow costs a farm nothing. | PR #495 |
| **2** | **A suspended, unavailable or unknown account gets the same refusal.** X gives no profile for it. This is an answer from the vendor. A player who renamed the X account after linking it gets this refusal until the next X sign-in, because Privy keeps the old handle. | A retry cannot change this answer soon, so "try again" would mislead the player. | PR #495 |
| **3** | **The gate fails closed.** A Privy error, a vendor error, a linked account with no handle, or a spent daily cap answers `x_check_unavailable`: "Try again in a minute." The join stops and the error goes to Sentry, at most once a minute per cause. A handle past its daily allowance gets the same answer, because an expired answer is no answer. An ineligible player who spends the allowance sees this answer too, until the next UTC day. A server with the vendor key and no Privy secret refuses every free public join and reports each refusal to Sentry (`NewClosedGate`). This replaces row 3 of the 2026-11-03 follow decision. | A free league pays treasury money, so the 2026-11-03 reason, that the gate protects only a follower count, no longer holds. The cost: a vendor outage closes joins to free public leagues until it ends. Spending the daily cap of 20,000 calls closes them until midnight UTC. | PR #495 |
| **4** | **One vendor read returns the age and the followers.** An account with enough followers is cached for 24 hours. Every cached answer, the follow included, is per player and handle, because a renamed handle can pass to a new account. One short of followers is cached for 30 seconds, because it can change; row 8 sets the time for a suspended account. The read counts against the same daily caps as a follow check. | Most handles cost one extra call a day. A farm's accounts join league after league, so a suspension must not stay unseen. A player who gains followers can pass within a minute. | PR #495 |
| **5** | **The join button reads ~~"Check again"~~ "Check my X account again" (superseded 2026-11-30, row 3) for this refusal.** ~~The notice names the rule and has no button.~~ **Superseded 2026-11-30:** the footer names the rule, directly above the button. | Row 8 of the 2026-11-03 follow decision keeps the button live, and the page has no other next step. | PR #495 |
| **6** | **A Farcaster account with no X account no longer passes.** It links X and meets the same rules. Accounts already in a league stay in it, because the gate runs on a fresh join only. This replaces row 4 of the 2026-11-03 follow decision. | The mini app links X through a browser since 2026-11-05, so the pass has no reason left. It was also a way around the X rules. | PR #495 |
| **7** | **The player sees no number.** The refusal reads "Free leagues need an active, established X account." The limits live in the API only, not in the web bundle, the public docs or the API response. The owner: "avoid stating how many days and how many followers you need in the UI, so scammers don't know exactly how much effort they need to put in." | A number tells a farm how much effort an account needs. A farm can still find the limits by trial, so this raises the cost and does not remove it. The whitepaper keeps the numbers, because the docs site does not publish it. | PR #495 |
| **8** | **A handle makes at most 10 vendor calls a UTC day, not 50, plus the 10 rechecks. A suspended account is cached for 1 hour.** "Check again" can still read a lifted suspension after 5 seconds. Spending the box's cap takes about 1,000 X accounts, more than the farm of 2026-11-05 has. This replaces the 50 in row 7 of the 2026-11-03 follow decision. | The gate fails closed, so anyone who spends the daily cap closes free public leagues until midnight UTC. Luscha's review of PR #495 measured 334 suspended handles spending it. A player who reaches the cap sees "try again" until midnight UTC, and a real player needs far fewer than 10 checks. Raising the cap was rejected: it raises the bill an attacker can run up. | PR #495 |

## 2026-11-05 — Owner: the mini app links X and Discord through a browser

The owner tested the mini app on the Farcaster desktop host. "Add X profile"
showed "x.com refused to connect". Privy's link redirects the page it runs in,
and X refuses framing. This entry supersedes rows 4 and 8 of the 2026-11-03
follow decision where they say that the mini app cannot link X.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **In a mini app, linking X or Discord opens `/profile` in a browser through `sdk.actions.openUrl`.** The link never runs in the mini app's page. The mini app refreshes the Privy user when the player returns. | X and Discord refuse framing. `window.open` is unreliable in a mini app. | PR #484 |
| **2** | **The browser has its own Privy session, so the player may sign in there first.** The link request waits in session storage and runs after the sign-in. The login page asks for Farcaster. | `RequireAuth` drops the query, and a modal sign-in finishes on `/login`. A Farcaster sign-in reaches the account that owns that Farcaster ID, which is the mini app's account. | PR #484 |
| **3** | **The request carries the mini app's Farcaster ID, and the browser links only on the account with that ID.** Any other account gets an error, and the request waits for the right sign-in. | A link on another account stays there, and the mini app's follow check never sees it. | PR #484 |
| **4** | ~~**A Farcaster account with no X account still passes the follow gate.** A mini app player who links X then needs the follow, like any player with a linked X account.~~ **Superseded 2026-11-06:** the pass is removed. | The owner has not changed the pass (row 4 of the 2026-11-03 follow decision). | PR #484 |
| **5** | **The app does not try to force the X app open.** The follow link stays a plain `https://x.com` link. X's `apple-app-site-association` and `assetlinks.json` files claim `/intent/follow`, so the OS opens the X app when a player taps the link in a browser. In a mini app the host opens the URL, and the host chooses how. `sdk.actions.openUrl` has no option for this. A `twitter://` link is not used: the host's handling of other schemes is undocumented, and a tap that does nothing is worse than a browser page. | The OS or the host decides, and the code cannot change it. | PR #484 |

## 2026-11-05 — Owner: Solana mainnet launch parameters

The owner deployed the `leaguefun-solana` program on mainnet on 2026-11-05
(`docs/releases/solana-mainnet.md`). These are the owner's calls for that
deploy.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The fee recipient is the admin Squads vault `4Gqdm9erzfspMCgUP59y5Gmr4uz1vFgWA5mLur1SCema`, not a second multisig.** | One multisig to operate. The program has no instruction that changes the fee recipient, and a vault keeps its address when its members change. This differs from Base, where the fee recipient is a Safe apart from the admin (`docs/KEYS.md` §2.4, §2.19). | Deployed |
| **2** | **The program data is the exact artifact size, 520,392 bytes.** A larger upgrade first needs an extend by the maintainer. | The 1 MiB option locks 5.33 SOL of rent, more than the 5 SOL budget. | Deployed |
| **3** | **The PRO price is 100 USDC**, as on the Base Gateway. | The same PRO on both chains. | Set by the maintainer |
| **4** | **The treasury starts empty, and the rent vault holds 2 SOL.** | No instruction withdraws the treasury, so it is funded only when seeds are planned. | Deployed |
| **5** | **The deploy-script fix (PR #489) merged without a signoff.** The PR with the deployment inventory carries the signoff for that code. | The deploy waited on it. | PR #489 |

## 2026-11-06 — Owner: production publishes the docs site with no Solana gate

The production docs site stayed on its Base-only text after Solana mainnet went
live. `deploy-pages.yml` held it until `GET /chains` listed a Solana cluster.
Cloudflare answers the GitHub runner with a challenge on every route to
`api.league.fun`, so the gate read a 403 and held the docs on the releases of
2026-11-06 00:39Z and 12:49Z. The run summary said that production lists no
Solana cluster, which was false.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A production deploy publishes the docs site with web and admin. The gate and its test are removed.** | Production serves Solana, and the owner does not expect it to stop. A runner cannot read the live API. A box-side read needs a new `lf-deploy` on each box by hand. Nothing now holds the docs if Solana is turned off. | Shipped with this entry |

## 2026-11-05 — Owner: XP-gated leagues

The request: "Public leagues with a sponsored prize pool. Entry requires at
least 100 points." The owner answered the open questions before the build.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The admin sets the minimum XP on each one-off league and each schedule.** Each league a schedule creates carries the schedule's value. 0 means no XP gate. | 100 is an example. Different leagues need different minimums. | PR #491 |
| **2** | **The gate reads lifetime XP (`users.xp`), the number on the global leaderboard.** | XP is the only progression score. It never decreases (whitepaper section 5.1). | PR #491 |
| **3** | **An XP-gated league keeps its wave unless the operator excludes it.** The admin form selects exclusion when the operator sets a minimum. The operator can clear it. Push, Telegram, and XP stay unchanged. | A player below the minimum could otherwise lose a streak to a league they cannot enter. | PR #491 |
| **4** | **The XP gate works with any settlement mode.** | Every join path checks eligibility before the API signs a voucher. | PR #491 |
| **5** | **A league can carry an XP gate and a Discord gate. The API checks XP first.** | The XP check is a local read. It spares a Privy and a Discord call for a player who fails it. | PR #491 |
| **6** | **A schedule or one-off can exclude its leagues from waves.** Excluded leagues have no wave. They do not count for streaks or send streak reminders. | The owner asked, "is there a way to exclude a 'scheduling' from the 'wave' concept? if not, add it in this pr". | PR #491 |
| **7** | **The player's XP uses two decimals and rounds down. The minimum stays a whole number.** For example: "You need 100 XP to enter this league. You have 99.90." | The minimum is a recorded exception to the 2026-09-01 row 4 formatting rule. Rounding down never shows a refused player at the minimum. | PR #491 |

## 2026-11-06 — Owner: PostgreSQL moves from 14 to 18 in one step

PostgreSQL 14 reaches end of life on 2026-11-12. The owner chose one direct move
to 18 and two pull requests, with a review and a signoff on each.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **One move from 14 to 18, with no stop on 15, 16 or 17.** | Each stop is a full dump and restore with its own outage. A dump is logical SQL, so a stop adds no safety. | approved |
| **2** | **Dev, CI and the tools image move first. Each box moves later, by an operator command.** | A tag change in a deploy file crash-loops the database on merge. The full suites on 18 are the evidence to move a box. | PR 1 of 2 |
| **3** | **`apps/api/db/schema-snapshot.sql` stays byte-identical on 14 and 18.** It casts `contype` to text, because `text \|\| "char"` is ambiguous from PostgreSQL 15. It leaves out `contype 'n'`, because PostgreSQL 18 stores NOT NULL in `pg_constraint` and the columns section already records it. | Equal output on both majors proves the schema is equal across the move. | as built |
| **4** | **While the boxes run 14, the signoff runs 18 only.** A migration merged in that window must work on both majors. `dev/restore-rehearsal.sh` also runs 18 only, so in that window it does not prove that a production dump restores into 14. | The window is short, and a CI matrix would be removed within days. | accepted risk |
| **5** | **Three keys in a box's `.env` select its database: `LF_DB_TAG`, `LF_DB_MOUNT` and `LF_DB_VOLUME`.** ~~Each compose file defaults them to today's values,~~ **Superseded 2026-12-08:** each compose file defaults them to the values its box selects. Only `lf-pg-upgrade` wrote them. A later PR removes them when every box runs 18. | A merge must restart nothing, and each box moves on its own day. The defaults give the same `docker compose config --hash` as before. A `compose.override.yaml` is invisible to `check-pins` and to tests. | PR 2 of 2 |
| **6** | **`lf-pg-upgrade` and `lf-deploy` share one `flock`, taken first, and `lf-deploy` also dies while `.maintenance` exists.** The `flock` serializes operations and stays with a child that outlives its parent. `.maintenance` is the persistent marker. | `up -d` restarts stopped services, and rows written on 14 after the dump never reach 18. A check made outside the lock can be stale when it is used. | PR 2 of 2 |
| **7** | **Rollback has three levels.** Before cutover, the command restarts 14 by itself. With no write on 18, `--rollback --discard-writes` returns to the original volume. After any write, `--rollback --carry-writes` restores 18 into a new 14 volume. | No step changes a row on 14, so each level has a whole server to return to. | PR 2 of 2 |
| **8** | **`--discard-writes` needs a byte-identical fingerprint, with no table left out.** A healthy 18 therefore always takes `--carry-writes`, because its proof is a scheduler heartbeat. | A paid join with no pending row is skipped (`playerapplied.go`), and a fire claimed on 18 mints again on 14. An exception list would be a judgment about which rows cost money. | PR 2 of 2 |
| **9** | **A failed `--carry-writes` leaves the writers stopped.** | The operator asked to leave 18, so only the operator restarts it. | PR 2 of 2 |
| **10** | **`--recover` is the one way out of a killed run, and it trusts `.env`.** A phase record names what the run created. Only those objects are removed, and never the selected volume. | A trap does not run after a kill, an out-of-memory stop or a reboot. `.env` moves only after its database was verified. | PR 2 of 2 |
| **11** | **`lf-deploy` refuses a compose file that resolves to another database than `.env` selects.** | Re-running a deploy from before the selector would start the writers on the stale 14 volume. | PR 2 of 2 |
| **12** | **The server being left stops before the selector moves, after a last client check and fingerprint.** | A late client is refused, not lost. A write in the seconds between that fingerprint and the stop stays possible, and nothing in the command can close it. | PR 2 of 2 |
| **13** | **The upgrade accepts one extra role: `lf_observer`, with exactly `default_transaction_read_only=on` and `statement_timeout=15s`.** Any other role or role setting still stops the preview. After go-live the command checks the role on 18, and reports it when it is absent or changed. | Both boxes hold the observer role (measured 2026-11-10). A dump carries no role and no grant, and `cmd/migrate` recreates both on the new cluster. The observer PR must merge before a box moves. The check runs after the lock is released, so the deploy that brings the role is not refused. | owner, 2026-11-10 |
| **14** | **The target is PostgreSQL 18.7, not 18.6.** The owner approved it on 2026-11-16. | 18.7 (2026-11-12) fixes about 50 CVEs, some in `pg_dump`, `pg_restore` and `psql`, and GIN and btree index corruption. A restore on 18.7 builds every index with the fixed code. Its only new server setting is `composite_type_mismatch`, at its safe default `error`; a diff of all 400 settings found nothing else. | PR 1 of 2 |

## 2026-11-09 — Owner: a Solana withdraw refuses a recipient with no USDC account

~~A player held 0.1 USDC and 0 SOL on Solana and could not withdraw. Privy gas
sponsorship pays the transaction fee. The withdraw also created the
recipient's USDC account, and that rent (1,488,440 lamports) came from the
player's wallet. A wallet with no SOL failed before the send.~~ Corrected the
same day: an attacker farmed SOL rent through the Solana withdraw. The withdraw created
the recipient's USDC account when it had none. Under Privy gas sponsorship,
Privy's fee payer paid that rent (1,488,440 lamports). The wallet
`E8vaRoeZGFBHdpiFaskBqeB7vY2fekSv8drkt2GdLM1F` made 102 sponsored withdraws of
0.001 USDC between 17:27 and 18:02 UTC. Each recipient sent the USDC back to
the hub wallet `G5ymBPrmZRAuWfVou3yCXJCkVs8EnQwMq14BuY75gTA1`, closed its
account, and the rent went to the hub.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A Solana withdraw refuses a recipient with no USDC token account. The API answers `recipient_token_account_missing`, and the form asks the player to open that account first.** The owner: "refuse new accounts, ask to create the rented ATA to enable withdrawals". | ~~It moves no League.fun money. A League.fun fee payer for the rent was rejected: anyone could withdraw a tiny amount to new wallets, close each account, and keep the rent. 2026-09-23 #8 already rejected a co-signing fee payer.~~ A transfer-only withdraw creates no account, so no rent exists to farm. The API also checks that the account is an initialized, unfrozen USDC account that the recipient owns: classic SPL Token lets an account change its owner, and the removed create checked that. Paying the rent from any League.fun account repeats the same farm. | PR #515; the owner check and this correction, PR #516 |
| **2** | ~~**A Solana join creates the wallet's USDC token account only when the wallet never had one.**~~ ~~A wallet whose account existed and is gone gets `solana_token_account_closed`, and reopens the account with its own SOL.~~ **The API records each wallet whose create it offers, in `solana_sponsored_token_accounts`, and offers it once. A wallet whose sponsored create landed and whose account is gone gets `solana_token_account_closed`. An account at the address that cannot pay gets `solana_token_account_unusable`. A plain address that holds only SOL gets the create: anyone can send SOL there, and the create still succeeds. A wallet whose create another league's live voucher offers gets `solana_token_account_pending`.** The owner chose "create once per wallet" over refusing every join without an account and over a program upgrade. The owner chose the API's own record over the RPC history after Luscha's review of #517: "yes, swap". | `join_league` requires the account even for a free league, and the program accepts a repeated join, so the join was the same rent farm as the withdraw. ~~A successful transaction at the account address means it existed, so the API needs no record of its own. The API pages back through the whole history, because anyone can add failed transactions on top of a success; a history over 10,000 signatures counts as used.~~ The RPC history was a weak record for two reasons. A node that prunes old history answers "never used", and the farm returns with no error. Any transaction can name an address for one fee, so anyone could block about 30 new wallets per transaction. The API's record has neither fault. The row is written when the API offers the create, so two leagues cannot both offer it. An offer that never landed frees again once the event reader passes its voucher expiry and `FinalityMargin`, so a failed or unsent join counts for nothing. A lagging reader keeps the offer, as it keeps a pending team. The event reader marks the row landed on every landed join. The migration backfills a landed row for each wallet with a confirmed Solana join. A new player with no USDC can still join a free league. ~~A wallet the player brought and emptied must reopen the account.~~ A wallet whose join landed and whose account is gone must reopen the account. A wallet with no landed join gets the create once, even if it held an account before. **Accepted risk:** for the five minutes a voucher lives, a player can re-send our create and join with fresh blockhashes, and the sponsor pays rent each time. ~~Anyone can also block a new wallet by naming its account address in a successful transaction first.~~ A player can also send our create without the join. No join lands, so the offer frees after each voucher, and the sponsor pays one rent each round of about 7 minutes. Neither case needs this API: Privy sponsors any transaction a signed-in player's wallet signs. Only a sponsorship policy at Privy or a server-side fee payer closes them. | PR #517 |
| **3** | **A user creates at most 3 Solana leagues per UTC day. A fourth create answers 429 `solana_create_limit`.** The owner chose a daily cap per user over gating creates on PRO or a paid join, and over a minimum entry fee. | Each Solana create draws about 0.0046 SOL of rent from the program's rent vault, and a free private league costs the creator nothing. At the 30 requests a minute the route allows, one account emptied the 2 SOL vault in about 15 minutes, and an empty vault blocks joins and claims. `solana_league_creates` counts the creates, because `pending_leagues` loses a row when its league confirms and `leagues` keeps no creation time. A replay of the same pending league does not count, since it creates no second account. A create that never lands gives its count back when the scheduler releases its pending league: it drew no rent. | PR #519 |
| **4** | **A scheduled league's treasury seed pays out with the whole pool, whatever the number of players. A lone player in a seeded league wins the seed.** The owner chose "always pay it" over paying the seed only at 5 or more players (2026-11-10). | The Fable review found that one player can join an empty seeded league and take the seed for 5% of the entry fee. The owner keeps the seed as a reward for showing up. The keeper prices the prize list over the whole pool, seed included (`scheduler/solana.go`), and nothing changes. | Decided; no code change |

## 2026-11-11 — Owner: session replay records the error code and message of failed Privy requests, nothing else

Some X and Discord sign-ups end with no Privy embedded wallet. A Sentry replay
showed three POST requests to Privy that returned 403, with an 81-byte JSON
body. Replay recorded no bodies, so the reason was unknown. A Privy error body
has the form `{"error":"Origin not allowed","code":"invalid_origin"}`.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Session replay records request detail for the Privy API host `auth.privy.io` only (`networkDetailAllowUrls`). For a response with a status of 400 or more, it keeps the `error`, `message`, `code` and `type` strings of the JSON body, each scrubbed and capped at 200 characters. It keeps the method, the status and the sizes.** | The error code says why Privy refused, for example an origin that is not allowed. Privy's own client reads an error body as `{type, message, error, code}`, so a body that uses `message` also shows its reason. The SDK builds each API URL from `https://auth.privy.io`, and neither Privy app sets `custom_api_url`. | Shipped with this entry |
| **2** | **Never recorded: any request header, any response header, any request body, any success body (status under 400), and every field of an error body other than `error`, `message`, `code` and `type`.** A body that is not JSON, or that has none of those fields as a string, is dropped. A frame that fails to scrub is dropped. A frame that carries a `request` or a `response`, whatever its tag or op, keeps only its known fields, so a later SDK shape records no body. | A Privy request body carries OAuth codes and PKCE verifiers. A Privy success body carries the access `token`, `refresh_token`, `identity_token` and the user's email. Prod runs Privy in `user-controlled-server-wallets-only` mode, where an access token can authorize wallet actions. The rule runs on every recorded request, so a host added to the allowlist alone records no body. | Shipped with this entry |
| **3** | **The app reports Privy's login, link and wallet-creation error callbacks as Sentry events. An event holds the flow and the `PrivyErrorCode` only. A player's own exit, such as `exited_auth_flow`, is not reported.** | Privy's callbacks pass a code, not a request, so the event carries no token and no email. A wallet that the create-on-login plugin fails to create emits no Privy callback; replay shows that request. | Shipped with this entry |

## 2026-11-09 — Owner: the signoff waits for a quiet host and seeds new worktrees

The owner reported that each signoff overloads the Mac and takes hours. On
2026-11-09 the host load read 23 to 41 with no League.fun gate running. The
browser suite fails on its 20s limit at a host load of 16 to 30, and passes at
3 to 5, on the 10-core host (2026-11-05). One failed test costs a full re-run.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **`dev/signoff.sh` runs on the host. It waits while the 1-minute load is over 6 tenths of the CPUs, for up to 45 minutes, then fails.** `LF_SIGNOFF_MAX_LOAD` and `LF_SIGNOFF_WAIT_MAX` change the limits. | The docker VM read a load of 0.4 while the host read 28, so a check in the container cannot see the cause. 6 on 10 cores sits between the passing and the failing readings. | Shipped with this entry |
| **2** | **A host entry point copies the main clone's `solana-target`, `solana-stack-target`, `forge-out` and `forge-cache` volumes into a new worktree's missing ones.** It skips a source volume that a running container uses. | Measured: the Solana program build went from 198s to 7s, and `cargo clippy` from 39s to under 1s. Each volume stays per worktree, so stack isolation holds. | Shipped with this entry |
| **3** | **Find failures with `dev/ci-local.sh fast` and the single suites. Run the signoff once, as the final check.** | A signoff is the slowest way to find a failure. | Owner rule |
| **4** | **The local Solana deploy confirms each step at `confirmed` and waits for `finalized` once at the end of each script.** `deploy-cluster.ts` and the API's reader stay at `finalized`. | With one validator, a confirmed slot cannot roll back. Finalized trails by about 31 slots, about 13s, and the scripts waited for it 18 times. Measured: the warm boot went from 215s to 92s. | Shipped with this entry |

## 2026-11-10 — Owner: read-only observer access through a forced command

The owner wants an agent to read production logs, journals and the database, to
check for abuse such as the recent spam attacks. The access must not be able to
change anything.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Observer access is an SSH key with a forced command, `dev/deploy/lf-observe`. There is no SSH tunnel to PostgreSQL.** | The `db` container sets `POSTGRES_HOST_AUTH_METHOD=trust`, so any client that reaches port 5432 can log in as `root`. The forced command names the role, and the caller cannot. `lf-deploy` uses the same pattern. | Shipped with this entry |
| **2** | **The database role `lf_observer` has `SELECT` on each table except `admin_users`, `admin_sessions`, `push_subscriptions`, `kpi_wallet_sync` and `kpi_recompute_requests`. `post_migrate.sql` lists each table on its grant line or its revoke line.** | The first three tables hold password hashes, TOTP secrets, session tokens and Web Push keys. The two KPI tables hold the reporter's raw error text, which can quote an RPC URL and its key. A test fails when a table is on neither line. | Shipped with this entry |
| **3** | **The guard is privileges, not `default_transaction_read_only`.** | A session can turn that setting off. The role has no write privilege, and PostgreSQL 14's default `CREATE` on `public` is revoked from `PUBLIC`. | Shipped with this entry |
| **4** | **`lf-observe` refuses SQL that contains a backslash.** | psql reads a backslash as a meta-command. `\c` reconnects as another role, and `\!` runs a shell in the `db` container. | Shipped with this entry |
| **5** | **Trust authentication on the box stays as it is.** Any process on the box can still log in to PostgreSQL as `root`. | A change to `pg_hba.conf` touches every service's connection on a live database. It is a separate decision. | Open |
| **6** | **Each migrate repairs the role's attributes, password and session settings when they drift.** The repair writes only on drift. | The role on both boxes was created by hand. The observer can also change its own settings and password with `ALTER ROLE`. An `ALTER ROLE` on every run, from two databases at once, fails with "tuple concurrently updated" (measured: 86 of 1800). | Shipped with this entry |
| **7** | **`PUBLIC` loses `EXECUTE` on `lo_creat`, `lo_create` and `lo_from_bytea`.** | A large object outlives the session, so the observer could write one. The application uses no large objects. | Shipped with this entry |
| **8** | **`lf-observe` runs psql under `timeout -s INT` inside the `db` container.** | The caller can `SET statement_timeout = 0`. A killed psql leaves its backend running, and three such backends fill the role's connection limit. On SIGINT, psql cancels the query. | Shipped with this entry |
| **9** | **The API error log omits the body of `POST /notifications/push/subscribe`.** | The body holds the Web Push keys that #2 withholds, and the observer reads the API log. | Shipped with this entry |

## 2026-11-10 — Owner: a Cloudflare Tunnel, not a firewall, closes the bare-IP path to the API

On 2026-11-10 the test box answered `GET /healthz` on its bare IP on port 80,
without Cloudflare. Prod does the same. A client can then forge the
`CF-Connecting-IP` header that the card on-ramp and the rate limiter trust
(issue #332 N-07, `docs/CARD-ONRAMP.md` step 1). A Hetzner firewall that allows
only Cloudflare's ranges was the first proposal. A firewall trusts any traffic
from those ranges, including another Cloudflare customer's zone, and the traffic
from the edge to the box stays plain HTTP (SSL mode Flexible). The owner: "no,
directly work on cloudflared".

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A remotely managed Cloudflare Tunnel carries the API's traffic. `deploy-api.yml` creates `leaguefun-api-<env>` if absent, sets its ingress on each deploy, and ships its token. `lf-deploy` installs it, and `cloudflared` runs in the compose profile `tunnel`.** | Only the owner's Cloudflare account can send traffic through the tunnel. The leg to the box is encrypted, and no address list needs upkeep. | This entry |
| **2** | **The owner moves the API DNS record to the tunnel by hand.** The workflow only reports where the record points. | The repo creates Cloudflare records if absent and never overwrites one. The API record is the switch that sends live traffic. | Owner choice, 2026-11-10 |
| **3** | **Two stacked PRs.** The first adds the tunnel with port 80 still public. The second binds port 80 to `127.0.0.1`. | ~~`lf-deploy` rolls back the image, not `compose.yaml`.~~ A deploy that closed port 80 before DNS moved would leave the API unreachable. A failed deploy restores the previous `compose.yaml` and `config.yaml` together. | Owner choice, 2026-11-10. The second PR closes port 80 on test only, and a deploy refuses it until the DNS record points at the tunnel. It merges only after runbook §17.1 step 6 passes on test. Step 7 runs after it deploys, because it needs `trusted_proxies` |
| **4** | **Test first. Prod turns on later by setting `PROD_API_TUNNEL_HOST`.** The temporary solana stack is out of scope. | Prod needs someone with root on the prod box to reinstall `lf-deploy`. The solana stack does not run. | Owner choice, 2026-11-10. Test runs through its tunnel since 2026-11-17: the API logs real client addresses, and the card on-ramp works. Prod closes port 80 in the same way once its DNS record points at its tunnel |

## 2026-11-11 — Owner: the Privy React SDK carries a patch for two sign-in bugs

The owner asked for this patch on 2026-11-11. Since 2026-11-05, 48 of 106 new
X sign-ups and 10 of 15 new Discord sign-ups ended the first login with no
embedded wallet. Email sign-ups: 2 of 158. Sentry replays show two bugs in
`@privy-io/react-auth` on the OAuth return. The same code is in 3.40.0 to
3.51.3, and the SDK is closed source, so no release and no upstream PR can fix
it now. This entry follows 2026-11-09 "Privy React SDK moves from 3.51.0 to
3.51.2".

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | ~~**`@privy-io/react-auth` 3.51.2 installs with `apps/web/patches/@privy-io__react-auth@3.51.2.patch`**~~ ~~**Superseded 2026-11-16: 3.51.4 installs with `apps/web/patches/@privy-io__react-auth@3.51.4.patch`.**~~ **Superseded 2026-11-30: 3.52.1 installs with `apps/web/patches/@privy-io__react-auth@3.52.1.patch`.** (`patchedDependencies` in `pnpm-workspace.yaml`). The patch changes ~~two~~ ~~three files~~ one file of the ESM build (2026-11-12 #7), which is the build the browser bundle uses. | A pnpm patch applies to the dev server, the build and the tests alike. | this PR |
| **2** | ~~**The login modal keeps a mounted screen when Privy's `ready` changes.**~~ **Superseded 2026-11-30: Privy 3.52 has its own fix, and the edit is removed.** | The modal's screen loader ran again when `ready` changed. A reload slower than 150 ms replaced `OAuthStatusScreen` with a spinner and mounted it again. The second mount ran the login again, showed "Authentication failed", and lost the step that opens the create-wallet screen. The player was signed in. | this PR |
| **3** | ~~**The create-wallet screen runs its create step when Privy's wallet proxy is ready, also when the proxy arrives after the screen.**~~ **Superseded 2026-11-30: Privy 3.52 has its own fix, and the edit is removed.** | The step ran once at mount and did nothing while the hidden wallet iframe was still loading. The modal stayed on "Creating your wallet". | this PR |
| **4** | **A new SDK pin needs the patch made again or removed.** pnpm fails the install when the patch names a version that is not installed (`ERR_PNPM_UNUSED_PATCH`). `apps/web/vite/privySdkPatch.test.ts` fails when the installed SDK does not carry every edit. Remove the two sign-in edits when a Privy release has both fixes. Keep the idempotency edit (2026-11-12 #7) for as long as the app calls `createWallet`, unless Privy's `createWallet` then sends the key itself. | The patch edits minified code, so it matches one version only. This adds to 2026-10-06 #2. | this PR |
| **5** | ~~**Not decided here: the repair of accounts that already have no wallet, and a retry on the web.** Privy creates the EVM wallet only at login, and the web creates none later.~~ | ~~The patch stops new misses from these two bugs. It does not create a wallet for a restored session.~~ | **Decided 2026-11-12**: see "the app is the only creator of the EVM wallet" below. |

### How it was measured

A production build ran in Chromium with every Privy response mocked: the app
config, the OAuth login, the session, the wallet API and the wallet iframe.

- Bug of #2, CPU throttled 16x and 32x, 10 sign-ins each: 12 of 20 showed the
  false "Authentication failed" on the unpatched SDK, and 0 of 20 on the SDK
  with this patch, installed by pnpm.
- Bug of #3, wallet iframe 5 seconds late: on the unpatched SDK the modal
  stayed on "Creating your wallet" and sent no create request (2 of 2). On
  the SDK with this patch, installed by pnpm, the wallet was created when the
  iframe loaded (2 of 2).

Privy's real service was not part of the test. CPU throttling stands in for a
slow device. Only the OAuth return in TEE mode was run.

## 2026-11-12 — Owner: the app is the only creator of the EVM wallet

The Privy patch of 2026-11-11 stops the two sign-in bugs. An account that
already had no wallet still needed a new sign-in, because Privy creates a
wallet only inside its login modal. On 2026-11-11 Privy support recommended
`createOnLogin: "off"` with a `createWallet` call from the app. The owner
asked for it on 2026-11-12, in the same PR as the patch. This supersedes
2026-10-14 "two limits for existing players" #1 and the reason clause of
2026-09-28 #1, and it closes #5 of the entry above. PR #526 proposed one
creator first, with lock timeouts; this entry does not take the timeouts.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Privy creates no wallet at login. The app config sets `createOnLogin: "off"` for both chains, and the web has no login plugin. `useEnsureWallet` in `apps/web/src/host/PrivyRuntime.tsx` creates the EVM wallet on the web and in the mini app, at sign-in and on a restored session.** A signed-in player with no wallet gets it on the next load, with no new sign-in. | Privy's login creation ran once, inside its modal. Every miss was permanent until a new sign-in. With one creator, Privy's login and the app cannot race each other into a second wallet. Two browsers on one account are covered by #7. | this PR |
| **2** | **On the web the EVM creator waits for `useWallets().ready`.** In a browser that never loads Privy's wallet iframe, an account with no wallet stays on "Setting up…". The app reports that state (#9). **The Solana creator does not wait for it.** It runs once the EVM wallet exists, as it did before this entry. | For an account with no Privy EVM wallet, `ready` is true only once the wallet iframe has answered. Without the iframe, Privy's `createWallet` waits 30 seconds and then opens its own create screen, ~~which the player cannot close~~ which since 3.52 waits 30 seconds more and then shows an error the player can close (2026-11-30). For an account that has an EVM wallet, `ready` also needs that wallet's connector, and Privy builds none for a wallet with no HD index, so the gate would hold its Solana wallet back for ever. The mini app's creator is not gated: that path was not measured. | this PR |
| **3** | **Each creation runs under a Web Lock per account and chain. It reads the user again first and creates only if the wallet is still missing. An error is retried twice.** | Two tabs of one account are two creators. This is `useEnsureWallet` as it was for the Solana wallet and for the mini app. | as built |
| **4** | **While the EVM setup has failed, the Solana row shows the failed state, and its retry is the EVM retry.** A failed setup ends with the session: a sign-out clears it. | The app creates the Solana wallet only after the EVM wallet. Without this the Solana row said "Setting up…" for ever. `PrivyBridgeSidecar` in `apps/web/src/host/PrivyRuntime.tsx`. | this PR |
| **5** | **The "sign in again" state and copy are removed:** `walletNeedsNewSignIn` in core, `useWalletNeedsNewSignIn` and `useEvmWalletSetup` in the web. | A new sign-in is no longer the remedy. A failed creation offers "Set up my wallet". | this PR |
| **6** | ~~**The Privy patch of 2026-11-11 stays.**~~ **Superseded 2026-11-30: Privy 3.52 fixes both sign-in bugs, and only the edit of #7 stays.** | Its fix #2 removes the false "Authentication failed", which this change does not. Its fix #3 now covers only the create screen that Privy opens as a fallback. | this PR |
| **7** | **The Privy patch gains a third edit: the SDK's public `createWallet` sends Privy one idempotency key per account and chain** (`generateWalletIdempotencyKey`, in `useWallets-B9UcmUgz.mjs`). | Privy's login screen sent this key, and the public `createWallet` sends none. A Web Lock covers the tabs of one browser only. Without the key, two browsers that load one account with no wallet at the same moment can each create an EVM wallet, and a second wallet splits the account's prizes (2026-09-28 #3). How Privy's server answers a repeated key was not tested. | this PR |
| **8** | **When every attempt to create a wallet has failed, the app reports one Sentry event: flow `create_wallet`, code `evm_setup_failed` or `solana_setup_failed`.** This adds two codes of the app's own to 2026-11-11 "session replay records the error code and message of failed Privy requests" #3. | Privy calls its wallet-creation error callback for its own checks only. A create request that fails emits nothing, and the app is now the only creator, so its last failure would otherwise reach no report. | this PR |
| **9** | **On the web, the app reports one Sentry event when a session needs the EVM wallet and `useWallets().ready` is still false after 30 seconds. The event has flow `create_wallet` and code `evm_creator_not_started`.** The app sends one event per sign-in and page load. It does not retry, and the screen does not change. The mini app sends none, because its creator does not wait. This adds a third code of the app's own to 2026-11-11 "session replay records the error code and message of failed Privy requests" #3. `useEvmCreatorNotStartedReport` in `apps/web/src/host/PrivyRuntime.tsx`. | In this state the creator never starts, so #8 reports nothing and no failed state shows (#2). The gate was measured in desktop Chromium only. An in-app browser or a blocked iframe would otherwise reach no report. Privy's own `createWallet` waits 30 seconds for the iframe. In the measurement below, an iframe that was 5 seconds late still got both wallets. An account with a managed EVM wallet sends none. `ready` can stay false for it, and the app creates no second wallet. The timer was tested in jsdom only, not in a browser. | follow-up to #532 |

### How it was measured

The same probe as for the patch: a production build in Chromium, with every
Privy response mocked. The build has the patched SDK and this change.

- A restored session with no wallet: both wallets were created in under a
  second, with no modal and no new sign-in (3 of 3).
- A sign-in or a restored session with the wallet iframe 5 seconds late: both
  wallets were created when the iframe loaded (3 of 3).
- The wallet iframe never loads, for an account with no wallet: no create
  request and no modal in 45 seconds, at sign-in and on a restored session
  (2 of 2). An account with an EVM wallet and no Solana wallet was not run in
  this case; its Solana creator is as it was before this entry.
- A sign-in with the CPU throttled 16x and 32x, 10 each: 20 of 20 got both
  wallets, and none showed "Authentication failed".

Privy's real service was not part of the test.

## 2026-11-12 — Owner: the daily KPI report

The owner, Matteo Roggia, decided these definitions with CerveFi on
2026-11-12. CerveFi clarified the definition of net deposits. The report gives
the Crypto Consulting Group (CCG) team one daily product and go-to-market key
performance indicator (KPI) row.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A report day is one UTC calendar day. History starts on the launch date, which defaults to 2026-10-01.** Base history starts at the first block at or after that date. Each metric has Base, Solana, and total values when a chain split exists. A total user count deduplicates users across chains. | A calendar and launch boundary make every backfill repeatable. The Base boundary avoids a genesis scan. | this PR |
| **2** | **An action is a league join, deposit, withdrawal, or PRO badge purchase.** Transacting DAU counts distinct users with an action that day. Transacting MAU counts distinct users with an action in the 30-day window ending that day. Both metrics have Base, Solana, and deduplicated total values. | These metrics have complete history from the launch date. | this PR |
| **3** | **A user is seen when the API serves a signed-in request for that user.** Seen data starts on the deploy day. Active DAU counts users seen or taking an action that day. Active MAU uses the 30-day window ending that day. Active DAU is missing before deploy. ~~Active MAU is missing until 30 days of seen data exist.~~ Row 16 defines the active metric boundaries. Both active metrics are total only. New signups count users created that day and are total only. | A login has no chain. The system stores no earlier signed-in request history. | this PR |
| **4** | **Deposits and withdrawals cover only League.fun accounts.** ~~A deposit enters a League.fun wallet from a non-League.fun address. A withdrawal leaves it for a non-League.fun address.~~ A deposit enters from an address outside all League.fun wallets and addresses. A withdrawal leaves for an address outside that same boundary. Entry fees, PRO purchases, and prize claims do not count. Net deposits equal deposits minus withdrawals of League.fun accounts. | Matteo Roggia and CerveFi confirmed this boundary. External wallet activity is outside the report. Row 20 clarifies transfers between player wallets. | this PR |
| **5** | **Protocol fee revenue is the retained fee for paid entries that day.** The fee uses `distribution.OwnerFeeBps` with value `500`, minus the referral share. Entries in later-cancelled leagues contribute zero. PRO badge revenue is the purchase volume that day. Total revenue is protocol fee revenue plus PRO badge revenue. | This reports revenue that League.fun keeps. Every money value stays in atomic USDC with 6 decimals. | this PR |
| **6** | **A free entry has a zero entry fee. All other entries are paid.** Free-to-paid conversion is cumulative through the report day. Its denominator is all users who ever joined free. Its numerator is those users who also joined paid. A per-chain conversion requires both joins on that same chain. Total conversion can combine chains. | The chain columns describe conversion within each chain. | this PR |
| **7** | **Revenue per active user is 30-day total revenue divided by that day's transacting MAU.** It has Base, Solana, and total values. Free-to-paid conversion and revenue per active user are missing when their denominator is zero. | A missing value does not estimate a result. Transacting MAU supports complete launch-date history. | this PR |
| **8** | **Site traffic reports page views and visits from Cloudflare. It does not report unique visitors.** Web Analytics visits are cookie-free browser sessions. ~~Zone Analytics visits are unique IP addresses.~~ The row records Web Analytics as its source. Traffic is total only. | Cloudflare does not provide a cookie-free unique-visitor count. `apps/web` has no Google Analytics tag. | this PR |
| **9** | **Transfers use block time. Joins use `league_participants.joined_at`. PRO purchases use `pro_purchases.purchased_at`.** Join and purchase times are observed index times, not block times. An outage across midnight can move them to the next day. A user with no wallet sync row also blanks transfer-backed metrics. A wallet-sync error blanks them only for users created in the seven days before the report day's end. Older errors add a count to the report notes. | The database stores no join or PRO purchase block time. One old Privy error must not blank every later day. | this PR |
| **10** | **The admin downloads one month as CSV, not `.xlsx`.** The existing browser CSV export is the only export path. Stored and JSON money stays in atomic USDC. The CSV formats money as USDC with two decimals. | Excel and Google Sheets open CSV files. A second export implementation is not needed. | this PR |
| **11** | **The reporter recomputes the last 7 days and then freezes each complete day.** It writes only `kpi_*` tables and never sends a transaction. A missing source value stays empty and includes a reason. | The restate window accepts late data without changing old forwarded reports. Reporting cannot block or move player funds. | this PR |
| **12** | **A day with a recoverable missing reason is recomputed regardless of age.** ~~Coverage gaps, wallet sync failures, indexer failures, and visits errors are recoverable.~~ Coverage gaps, wallet sync failures, and indexer failures are always recoverable. ~~Visits errors are recoverable only during the seven-day restate window. Cloudflare configuration, Cloudflare no-data, and early active metrics are not.~~ Visits errors and no-data retry only through the normal seven-day restate. Cloudflare configuration and early active metrics are not recoverable. | An incomplete first backfill must not freeze an old day with empty transfer values. Permanent Cloudflare errors must not recompute old days each hour. | this PR |
| **13** | **A new wallet scan starts one day before the user's creation time.** Base never starts before `base:start_block`. Solana applies the same cutoff by block time. | An embedded wallet has no history before its user exists. This keeps later wallet scans bounded. | this PR |
| **14** | **The reporter retries a user after 24 hours when either wallet family is missing.** Never-synced users run first. | A client can create an embedded wallet after the reporter's first Privy read. | this PR |
| **15** | **The Reports page defaults to the UTC month that contains yesterday.** An empty month input does not replace the current selection. | The daily workflow usually needs the current month. UTC matches report-day boundaries. | this PR |
| **16** | **Active metrics start after the first seen day.** Active DAU starts on the next day. Active MAU starts after 30 full days from that boundary. | The deployment day's seen data is partial. | this PR |
| **17** | **An admin can request a manual recompute for at most 92 days.** Only one request runs at a time. Each request records the admin audit entry. | An operator can repair frozen history without overlapping expensive reporter runs. | this PR |
| **18** | ~~**The test box uses Web Analytics only.** It sets the `test.league.fun` site tag and leaves its zone ID empty. Production uses Web Analytics with zone fallback.~~ ~~**Web Analytics uses one zone-wide site tag and filters by the configured host.** A successful day with no Web Analytics rows records zero. It does not use zone fallback. Zone fallback occurs only after a Web Analytics error or when Web Analytics is not configured.~~ **Web Analytics is the only traffic source. It filters one zone-wide site tag by host. A successful query with no rows leaves visits empty and flags no data.** | Test and production share one zone-wide site tag. The host keeps their traffic separate. Missing rows do not claim zero traffic. | this PR |
| **19** | **Protocol fee revenue counts one fee per paid seat. It subtracts only the earliest referral credit for each league and referee.** A repeated Solana payment inside the voucher window and a paid join without a seat are not counted. | The participant table stores one seat. It does not store every Solana payment event. This rule avoids subtracting several credits from one seat. | this PR |
| **20** | ~~**A USDC transfer between two League.fun player wallets is neither a deposit nor a withdrawal.** This rule applies on Base and Solana.~~ **A USDC transfer between two League.fun player wallets is neither a deposit nor a withdrawal.** The report uses wallets known when it computes the day. This rule applies on Base and Solana. | The transfer does not change the money held in League.fun wallets. | this PR |
| **21** | **Code does not provision Web Analytics.** The zone-wide `league.fun` site exists. Each configured API deploy checks its token, site tag, and host with a read-only query. | Cloudflare does not offer Web Analytics edit permission for this token type. | this PR |
| **22** | **A USDC mint into a League.fun wallet is a deposit on Base and Solana. A USDC burn from one is a withdrawal.** A mint or burn has no counterparty. | This keeps both chain families consistent. On Base, a mint is a `Transfer` from `0x0`. | this PR |
| **23** | **A user that Privy answers with 404 is wallet-synced with no wallets.** The sync records no error. The 24-hour retry still asks Privy again. | A user deleted from Privy has no Privy wallets. A failed sync kept seven days of transfer metrics missing and recomputed them every hour. The test box showed it on 2026-11-13. | #540 |
| **24** | **The reporter sends at most 4 Solana RPC requests a second. It retries an HTTP 429 or a `-32016` (node behind the requested slot) up to 4 times, waiting 1 s and then twice as long each time.** | The reporter shares the Solana endpoint with the API and the scheduler. Its first prod run sent requests back to back and got 304 HTTP 429 and 31 `-32016` answers, so the Solana index stayed at the launch date. | #541 |

## 2026-11-16 — Owner: health-check fixes for the cron monitors

The 2026-11-16 health check found that the Sentry cron monitors could not
report a provider outage. The owner asked for the P0 and P1 fixes.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A job sends at most one successful check-in pair per monitor slug a minute. A failed run always sends an error check-in.** After a failure, the next successful run sends its pair at once. | Sentry accepts 6 check-ins a minute per monitor environment and drops the rest (https://docs.sentry.io/product/crons/getting-started/http/). The Solana loops run every 10 s, so one pair per run sends 12 a minute. In 30 days Sentry dropped about 620 k check-ins as rate-limited. `checkInWindow` in `apps/api/pkg/errtrack/checkin.go`. | this PR |
| **2** | **A scheduler job that returns an error marks its cron run as failed, and still writes its heartbeat row.** The solvency check and the signer-health check return an error when they abort. A completed check that finds a deficit or a low runway returns nil, because its alert already reports it. | On 2026-11-16 the RPC answered HTTP 429 for 5.5 hours. Both checks aborted on every pass, and their monitors stayed green. The heartbeat answers "does the loop still tick", and the loop did tick. `trackedErr` in `apps/api/scheduler/main.go`. | this PR |

## 2026-11-16 — Owner: Sentry alerts are workflows on detectors

Sentry replaced project alert rules with detectors and workflows.
`GET /api/0/projects/leaguefun/<project>/rules/` answers 404, so the alert step
of `deploy/sentry/provision.sh` failed on every run. The cron and uptime
detectors had no workflow, so a missed check-in or a site outage notified
nobody. These facts were read from the Sentry API on 2026-11-16.

Rows 3 and 4 are implementation choices, so they need the owner's review.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The script creates alert workflows through `/organizations/<org>/workflows/`. It matches a workflow by name, with or without the environment suffix.** Each workflow attaches to the `issue_stream` detector of its project. | Sentry migrated the 7 old rules to workflows with the bare name and no environment. A match on the suffixed name only makes 7 duplicates. | this PR |
| **2** | **One workflow, "Monitor failures (`<environment>`)", holds ~~every `monitor_check_in_failure` and `uptime_domain_failure` detector of the org~~ every `monitor_check_in_failure` detector of the org.** **Superseded in part 2026-12-01: an `uptime_domain_failure` detector goes only to the workflow of its environment, and `--reconcile` removes one of another environment.** It triggers on `first_seen_event` and on `regression_event`. Each run adds the missing detector ids ~~and removes none~~. | A monitor issue is new on the first failure. Sentry resolves it on recovery, so the next failure is a regression. One workflow keeps the routing in one place. | this PR |
| **3** | **A spike workflow and a signer-runway workflow trigger on `every_event` and put the condition in the filter.** The filter is `event_frequency_count` or `tagged_event`. | `GET /organizations/<org>/data-conditions/?group=workflow_trigger` does not list `event_frequency_count`. The `action_filter` group lists both. | this PR. No create was sent to Sentry before the merge, so the first real run confirms the shape. |
| **4** | **To add detector ids, the script sends the whole workflow back with a PUT.** | Sentry does not document a partial PUT. A partial body that Sentry reads as the whole workflow removes the triggers and the actions without an error. A whole body that Sentry refuses fails the run. | this PR. Not confirmed against Sentry. |
| **5** | **A new workflow sends an email to the issue owners, and to the active members when there is no owner. It also posts to Discord when the repository variables `SENTRY_DISCORD_INTEGRATION_ID` and `SENTRY_DISCORD_CHANNEL_ID` are set.** The script does not contain the ids. A workflow that exists keeps its actions. | The ids differ for each Sentry org. Email works with no integration. | this PR |
| **6** | **`SENTRY_AUTH_TOKEN` for provisioning is a user auth token with `org:read org:write project:read project:write alerts:read alerts:write`.** An org auth token has the scope `org:ci` only, which is not sufficient. | The workflows and detectors endpoints need the `alerts` scopes. | this PR |

## 2026-11-16 — Owner: Privy React SDK moves from 3.51.2 to 3.51.4

The owner asked for this update on 2026-11-16, in a PR stacked on the
dependency pass (League-fun/leaguefun#547). This entry follows 2026-10-06 #2,
2026-11-11 and 2026-11-12.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | ~~**Pin `@privy-io/react-auth` at exactly 3.51.4.**~~ **Superseded 2026-11-30: the pin is 3.52.1.** | It cleared the 3-day `minimumReleaseAge` on 2026-11-15. It was published on 2026-11-12. | this PR |
| **2** | ~~**The patch of 2026-11-11 is made again for 3.51.4, with the same three edits** (`apps/web/patches/@privy-io__react-auth@3.51.4.patch`).~~ **Superseded 2026-11-30: one edit stays.** | 3.51.4 fixes neither sign-in bug, and its public `createWallet` still sends no idempotency key. The minified chunks have new names, so the 3.51.2 patch does not apply. | this PR |

### What the review compared

The review unpacked 3.51.2 and 3.51.4 from npm and compared the `dist/esm`
chunks. It renamed short identifiers and chunk hashes before each comparison.

- **The changelog fixes none of the three.** 3.51.3 and 3.51.4 list funding,
  card, OTP code screen and wallet export fixes.
- **The screen loader is the same.** The bug of 2026-11-11 #2 is still there.
- **The create-wallet screen has renames only.** The bug of 2026-11-11 #3 is
  still there.
- **The public `createWallet` is the same.** It still sends no idempotency
  key (2026-11-12 #7).
- **The key is the same.** `generateWalletIdempotencyKey` in
  `@privy-io/js-sdk-core` 0.79.5 has the same signature and body as in
  0.79.3, so one account keeps one key across the upgrade.
- **Each edit was ported by name.** For each edit, the review matched the
  unpatched 3.51.2 code to 3.51.4 token by token and renamed the edit to
  match. In 3.51.4, `P` is still the wallet proxy, `H` the create task and
  `V` the legacy-mode flag. `authenticated` is now `x`, and the screen-module
  map is now `ia`. `apps/web/vite/privySdkPatch.test.ts` pins the new names.
- **3.51.4 widens the MFA retry, and the changelog does not list it.**
  3.51.2 already retried signing. 3.51.4 moves the retry into a shared hook
  and also wraps transfer, wallet updates, session signers, swap and earn.
  It acts only when Privy answers `MISSING_MFA_ENROLLMENT` or
  `MFA_REQUIRED`. Both apps have no MFA
  method and no enforcement mode (public app config, 2026-11-16), so every
  call passes through. `createWallet` is not wrapped.
- **`farcaster.mjs` is the same.** `docs/FARCASTER.md` names 3.51.4.
- **The dependencies that move are Privy's own exact pins.** `js-sdk-core`
  0.79.5, `api-base` 2.1.0, `chains` 1.0.0, `routes` 0.5.1 and `urls` 0.0.6.
  Privy's `viem` stays at exactly 2.57.8.

The browser probe of 2026-11-11 was not run again: its files were in a
worktree that no longer exists. `privySdkPatch.test.ts` checks that pnpm
installed every edit, not that the edits work in a browser.

## 2026-11-16 — Owner: no weekly e2e run on main

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The stack suites run only in the signoff. There is no scheduled weekly run on `main`, and issue #428 closes.** | The owner's call: the signoff already runs the suites. The local task `leaguefun-weekly-e2e` was no longer scheduled, and its last post on #428 was for 2026-11-02. A merge that skips the signoff, or a signoff that skips the dual-chain suite (`CHAIN_PATHS`), now gets no stack run on `main`. | this PR |

## 2026-11-16 — Owner: GitHub Actions are pinned by commit SHA

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Every remote `uses:` in `.github/workflows/` and in a composite action under `.github/actions/` names a 40-character commit SHA. A trailing comment names the release, for example `# v7.0.1`.** A local `./` action is allowed. A `docker://` image is allowed only with a `sha256` digest. `dev/workflow-guards-test.sh` fails on any other ref. | The owner of an action repository can move a tag to new code. That code then runs with the deploy secrets. The 2026-11-16 health check found that every action was pinned by tag. Each pin is the commit that its major tag named on 2026-11-16, so no workflow runs different code. | this PR |

## 2026-11-16 — Owner: KPI reporter RPC cost

On 2026-11-15 the Alchemy account used about 6.8 M compute units (CU), about
$91 a month. Its limit is $70. The reporter used about 3.7 M CU of that day:
about 2.3 M on Solana and about 1.3 M on Base. The owner approved these
changes. They refine rows 11 to 14 and 24 of "2026-11-12 — Owner: the daily KPI
report".

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The reporter polls every Solana token account once for each UTC day, in the first run after the day closes. A manual recompute request also polls every account.** Each other run reads only the token accounts that have no cursor, so a new wallet is still read in the hour that wallet sync adds it. A run with no such account sends no Solana request. The key `solana:full_poll_through` in `kpi_cursors` holds the finalized time of the last successful poll of every account. The reporter polls every account when that time is before the start of the current UTC day. A failed poll does not move the key, so the next hourly run polls again. A poll whose finalized time is before midnight does not close the day, so the next run polls again. After a run that reads only new accounts, `solana:indexed_through` is the time of the last poll of every account. Wallet sync, the Base index and the 7-day recompute stay on each run. `reporter.interval: 24h` was rejected: it also moves wallet sync, the Base index and the retry after a failed run to 24 hours, and it ties the run to the boot time and not to the UTC day. | A report day is a closed UTC day (row 1 of the KPI report), so a poll inside the day adds no report value. The hourly poll sent one `getSignaturesForAddress` (40 CU) for each of about 2,400 accounts in each of 24 runs: about 2.3 M CU a day. One poll a day is about 0.1 M CU. A day is still complete only when `solana:indexed_through` is at or after its end. | this PR |
| **2** | **One Base `eth_getLogs` request covers at most 432,000 blocks, which is one day at 200 ms a block. `reporter.base_log_range` sets it.** The reporter halves a range that the endpoint refuses for its width or its answer size, down to one block. It also halves a range that gets no answer in the 30-second request limit, down to 2,000 blocks. The next range starts at the configured width again. A rate-limit answer, an ended step and a shutdown do not halve a range. | Alchemy bills `eth_getLogs` at 60 CU for each request, not for each block. With 2,000 blocks, one hour was 9 or 10 ranges and the hourly scan cost about 0.72 M CU a day. One range an hour is about 0.08 M CU a day. A new wallet goes from about 25,920 CU to about 120 CU. A full backfill goes from about 31 M CU to about 0.15 M CU. A read-only probe on 2026-11-16 got an answer for 432,000 blocks in under 3 s. The probe did not measure a large answer, so the halving stays. The timeout floor is 2,000 blocks because a timeout can also mean that the endpoint is down: 9 attempts take about 4.5 minutes of the 20-minute step. | this PR |
| **3** | **One Base `eth_getLogs` request names at most 1,000 wallets in its topic list.** When the endpoint refuses the request itself, the reporter halves the list, down to 100 wallets, and uses the smaller list for the rest of that block range. A refusal for the block range, the answer size or the time limit halves the block range (row 2), not the list. | Each block range needs 1 request for the fee recipients and 2 for each wallet list. With about 2,500 wallets, 100 wallets a list is 53 requests a range, and 1,000 is 7. With row 2 the hourly scan goes from about 0.08 M CU a day to about 0.01 M. The cost also stays flat as the wallet count grows. Alchemy documents no topic limit, and a probe on 2026-11-16 got an answer for 1,000 topics and 432,000 blocks in 2.7 s. No provider documents its answer for a list that is too long, so the reporter accepts HTTP 400, 413, 414 and 431, JSON-RPC `-32600` and `-32602`, and a message that names the topics or the request size. 100 wallets is the size that production used before this row. | this PR |

## 2026-11-16 — Owner: each deploy service limits its Docker log

The owner asked for this on 2026-11-16, after the PostgreSQL 18 move. Both
boxes run Docker's `json-file` log driver with no `max-size`, so every
container log grew without a limit. PostgreSQL 18 also logs every checkpoint.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Every service in `deploy/prod`, `deploy/test` and `deploy/solana` except `db` and `db-backup` uses `json-file` with `max-size: 10m` and `max-file: 5`.** One service holds at most 50 MB of log. | A daemon-wide limit in `/etc/docker/daemon.json` needs a hand edit and a Docker restart on each box, and it applies only to containers created later. A compose limit ships with the deploy and is tested in the repo. | this PR |
| **2** | **`db` and `db-backup` get the limit with the next change that restarts them anyway, such as a PostgreSQL minor bump.** | A log option changes their config hash, so a deploy would restart the database. ~~`dev/pg-upgrade-test.sh` fails on that (2026-11-06 row 5: a merge restarts nothing).~~ `dev/deploy-db-guard-test.sh` fails on that (2026-12-02 row 5). They log little: checkpoints add about 100 KB a day. | accepted |
| **3** | **`dev/workflow-guards-test.sh` fails when a deploy service has no log limit.** | A new service without one grows its log until the disk fills, and nothing else would notice. | this PR |

## 2026-11-17 — Owner: the referral mirror drift gets a code fix and no data repair

A health check found one referrer's database balance 1,750,000 atomic USDC
above the chain. Root cause: the mirror skipped accruals, recorded the claims
that paid them at a smaller amount, and a later replay added the skipped
accruals as pending money. No player loses money: the web claim reads the
chain. The owner made row 1 on 2026-11-17. Rows 2 and 3 were proposed in the
review of this PR, and the owner confirms them.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **No data repair. The 1,750,000 atomic USDC drift stays in the data.** No command or migration rewrites an existing `referral_credits`, `referral_claims` or `referral_balances` row. | The Gateway holds the full `referralPool()`, and a claim pays the chain amount. A repair changes existing claim rows, which 2026-09-12 #2 forbids ("never overwrites"). | owner, 2026-11-17 |
| **2** | **A referral claim is recorded at the chain amount in `claimed` and in the claim ledger. Pending never goes below 0.** A claim reduces pending by the smaller of the claim and the mirrored pending amount. The mirror carries no deficit: the pool check of row 3 reports any gap. | The chain pays the whole claimable amount, so a larger claim means that the mirror lacks an accrual. The old code recorded the smaller amount, so lifetime claimed was too low. A carried deficit was built and removed in review: it took real credits when no replay repaid it, and its row lock could deadlock two users who refer each other. `MirrorReferralClaimed` in `apps/api/pkg/store/gorm/referral.go`. | proposed in PR review; the owner confirms |
| **3** | **The referral mirror check compares the pool only. It alerts and never corrects.** Each reconcile tick compares the sum of the pending balances with `referralPool()`. Sentry gets a difference that two runs see once a day. There is no comparison for each referrer. | The chain keeps a balance for each wallet and the mirror keeps one for each user. The database cannot say which user owns a wallet that two users list, so a comparison for each referrer gives false alerts. The pool shows the known drift: 24,100,000 on chain against 25,850,000 in the database. A correction from one chain read can write a wrong balance, as the 2026-09-23 replay did. The drift of row 1 stays, so the check warns about it each day. `checkReferralMirror` in `apps/api/scheduler/referralmirrorcheck.go`. | proposed in PR review; the owner confirms |

## 2026-11-17 — Owner: the zone runs SSL mode Full (strict)

A Cloudflare review on 2026-11-17 found the `league.fun` zone on SSL mode
Flexible, so the edge reached each origin over plain HTTP (issue #582). The API
tunnels (2026-11-10) removed the last origins without HTTPS. Every proxied host
is now a tunnel, a Pages project ~~, an R2 custom domain or `maintenance.league.fun`,
whose Netlify origin serves a valid certificate for its hostname~~ or an R2 custom
domain. `maintenance.league.fun` moved to Pages on 2026-11-17 (entry below). The owner set
the mode to Full (strict) on 2026-11-17 at 12:59Z. Every host answered as before.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The zone runs SSL mode Full (strict).** | Under Flexible, a new origin outside a tunnel gets plain HTTP from the edge, and no check fails. Under Full (strict), the edge answers 526 for that origin instead. | owner, 2026-11-17 |
| **2** | **The owner sets the mode by hand. `deploy-api.yml` reads it on each deploy and fails on any mode other than `strict`.** Only a read that Cloudflare refuses for a missing permission warns. Any other unreadable answer fails the deploy. `dev/zone-ssl-test.sh` tests the step. | The mode is the switch for every proxied origin, so the owner sets it by hand, as with the API record (2026-11-10 row 2). The mode cannot be seen from outside, unlike the minimum TLS version. The warning keeps deploys going until the owner adds Zone Settings Read to the token. | this PR |
| **3** | **A rollback of one API host from its tunnel uses a Configuration Rule with SSL Flexible for that host. The zone stays Full (strict).** | The box serves no TLS, so an A record to it answers 526 under Full (strict). Changing the zone mode would fail every API deploy at the row 2 check. | this PR |

## 2026-11-17 — Owner: test and solana API deploys build from the Go cache

PR #588 caches the Go module cache and the Go build cache across runs of
`deploy-api.yml`. Review found that any job on a push to `main` can write the
cache that those deploys restore. The owner accepts that risk for now. Issue
#592 holds the risk and the options to revisit.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The test and solana deploys restore and inject the Go caches. Prod builds cold.** Every Go cache step in `deploy-api.yml` has `if: env.ENVIRONMENT != 'prod'`, and `dev/workflow-guards-test.sh` fails without it. | A cold build takes about 343s. Go does not check a cached build entry, so a poisoned entry reaches the binary. Prod holds the mainnet signer key and real USDC. The test and solana boxes hold testnet keys and vendor keys, and prod shares the twitterapi.io account. | owner, 2026-11-17 |

## 2026-11-17 — Owner: the temporary solana stack is torn down

The temporary solana stack (`docs/DEPLOY-RUNBOOK.md` §14) tested Solana and
Merkle settlement beside the test stack. The feature is now on `main` and
mainnet, and the test stack serves Solana devnet. The owner said on 2026-11-17
that the third environment is no longer needed (issue #590).

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **No workflow deploys a `solana` environment. `deploy/solana/` and the stack's Gateway manifest are deleted.** The deploy workflows map `main` to test and `prod` to prod only. | A third environment that nothing uses is a deploy path that can still run, and a set of secrets that can still leak. | owner, 2026-11-17 |
| **2** | **Its Cloudflare hosts, Pages projects, origin rule, R2 bucket and `SOLANA_*` repository settings are deleted.** The `TEST_SOLANA_*`, `PROD_SOLANA_*` and `*_VITE_SOLANA_*` settings stay: they serve the Solana feature on test and prod. | The old build at `solana.league.fun` called a dead API under the `league.fun` name. | owner, 2026-11-17 |
| **3** | **The stack's data is not kept.** The owner removes the stack from the test box with `docker compose down -v`. | It held devnet test data only. | owner, 2026-11-17 |

## 2026-11-17 — Owner: maintenance mode is a redirect rule, switched from the repo

The maintenance page lived on Netlify, outside the repo, and nothing could turn
it on. Before that, a Cloudflare Worker on the `league.fun` route served it, and
the owner removed the Worker: a Worker on a route is billed for every request,
in or out of maintenance. The owner chose the page on Cloudflare Pages and a
switch that both a workflow and a person can run.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The page is `apps/maintenance/`, a static page on Cloudflare Pages, deployed by `deploy-pages.yml` per environment.** | It must load while the boxes or the API are down, so it cannot live on a box. The other frontends already deploy to Pages with the same token and checks. | owner, 2026-11-17 |
| **2** | **Maintenance mode is a zone redirect rule: a 302 from the web host to the maintenance host. `dev/maintenance.sh` creates it, enables it and disables it. `.github/workflows/maintenance.yml` runs the script.** The owner rejected a Worker, for its per-request billing, and a Pages deploy of the page over `league.fun`, because a normal deploy would replace it and switching off needs a rollback. | A redirect rule costs nothing per request, and a disabled rule does no work. One script holds the rule, so the workflow and a person cannot disagree. | owner, 2026-11-17 |
| **3** | **The web app checks `/maintenance` with a HEAD once a minute, and navigates there when Cloudflare answers with a redirect. The service worker sends that path to the network.** | The service worker answers every page load from its cache, so without the check a returning player never reaches the redirect. The probe is a static path, which Pages does not bill. | owner, 2026-11-17 |
| **4** | **The page keeps its own colors and fonts, outside `packages/tokens`.** | It must render with nothing else up, so it imports nothing from the app build. `check-style.sh` scans TSX only, and this page has none. | owner, 2026-11-17 |
| **5** | **The admin panel and the API are not redirected.** | The operator works through both while players see the page. | owner, 2026-11-17 |

## 2026-11-17 — Owner: League.fun leaves Netlify

The static apps moved to Cloudflare Pages on 2026-09-03 (`docs/DEPLOY.md`).
The maintenance page was the last thing Netlify served, and it moved to Pages
on 2026-11-17 (entry above). Old frontend builds stayed live on Netlify at
`leaguefun-mainnet.netlify.app` and `leaguefun.netlify.app`, calling the live
API, and the prod API still allowed the first one.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The prod API allows no Netlify origin. The example config and the CORS test name no Netlify host.** | No League.fun frontend serves from Netlify. An allowed origin that serves an old build lets that build call the live API. | owner, 2026-11-17 |
| **2** | **`maintenance.league.fun` is a CNAME to `leaguefun-maintenance.pages.dev`. No DNS record in the zone points at Netlify.** Changed by hand on 2026-11-17 after the prod release, as `deploy-pages.yml` leaves an existing record alone. | Deleting the Netlify site while a CNAME still pointed at it would let another Netlify account claim the name. | owner, 2026-11-17 |
| **3** | **The owner deletes the Netlify sites and the Netlify domains in both Privy apps.** | Those are outside the repo and the CI token. | owner, 2026-11-17 |


## 2026-11-18 — Owner: four Alchemy applications replace the shared one

One Alchemy application served the backend and the web on all four networks
(issue #546). On 2026-11-16 its monthly limit stopped mainnet and testnet for
about 5.5 hours. Its key was also public: `PROD_VITE_SOLANA_RPC_URL` and
`TEST_VITE_SOLANA_RPC_URL` carried it into the web bundle. The owner made these
calls on 2026-11-18. `docs/DEPLOY-RUNBOOK.md`, "Alchemy applications", lists
the applications.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Each environment has a backend application and a web application, each with a new key. The shared application is deleted.** | Every place that held the shared key held the same key as the web bundle, so any copy of it could spend the budget. A new key everywhere makes the old one worthless. A deleted application cannot be charged. | done 2026-11-18; delete scheduled 2026-11-23 |
| **2** | **All four applications stay in the one `league.fun` team, with one spend limit and an alert.** When testnet uses up the budget, the alert fires and the owner raises the limit. A second team for testnet was rejected. | Alchemy sets the monthly limit per team, not per application, so the split does not stop testnet from using up mainnet's budget. The split shows where the traffic comes from (`--group-by app`). The owner accepts the shared budget for that. | owner, 2026-11-18 |
| **3** | **A web application allows only its environment's origin: `league.fun` on mainnet, `test.league.fun` on testnet.** `www.league.fun` redirects to `league.fun`, so it needs no entry. | A wildcard does not match the apex, and `*.league.fun` would let the test site spend the mainnet key. | done 2026-11-18 |
| **4** | **The owner accepts that a script can send any `Origin` and use a web key.** A proxy that holds the key is the fix if a web application's usage stops matching player traffic. | A key in a browser bundle is public. The allowlist stops other sites, and the team limit stops a runaway bill. A proxy adds a service and must also carry Solana WebSocket subscriptions. | owner, 2026-11-18 |
| **5** | **The web reads Base through its Alchemy application: `<P>_VITE_RPC_URL` moves from `sepolia.base.org` and `mainnet.base.org` to the web application's Base URL.** | Base rate-limits its public endpoints and does not offer them for production. A 429 there stops the join flow from reading a balance. The frontend key is now origin-locked, and the per-application usage shows the cost. | done 2026-11-18 |

## 2026-11-18 — Owner: the web falls back to the public Base endpoint

When the Alchemy team's monthly limit is used up, Alchemy answers every read
with HTTP 429 (issue #546). The owner asked for a fallback in the web for EVM
reads first. Solana comes later.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The web's EVM reads try `VITE_RPC_URL` first and the chain's public Base endpoint (`mainnet.base.org` or `sepolia.base.org`, from viem's chain data) when it fails.** The Alchemy endpoint gets one retry, not viem's three. A local chain has no fallback. | One browser stays under the public endpoint's per-IP limit, so a player keeps reading balances through an Alchemy outage. A used-up monthly limit does not recover in seconds, so more retries only delay the read. | this PR |
| **2** | **The backend gets no public fallback.** | The backend sends all its calls from one IP address and uses millions of compute units a day, mostly wide `eth_getLogs`. The public endpoints refuse that volume and limit the log range. A second node that lags the first can also move an indexer cursor wrongly. A second paid provider for HTTP reads is the option if one is needed. | owner, 2026-11-18 |
| **3** | **The first fallback of each page load counts one `rpc.evm_public_fallback` metric.** | A fallback hides the outage from players, so it must not hide it from the owner. One count per page load says how many players the outage reached. | this PR |
| **4** | **The Solana reads get a fallback in a later change.** `@solana/kit` has no fallback transport, and the web creates its Solana client in three places. | The owner chose EVM first. | owner, 2026-11-18 |

## 2026-11-18 — Owner: both boxes are protected, and mainnet has Hetzner backups

The 2026-11-16 health check found both servers without delete or rebuild
protection and without backups. Their primary IPs were set to auto-delete with
the server (issue #556). The owner set the protection on 2026-11-18.
`docs/DEPLOY-RUNBOOK.md` §19 records the state.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Both servers have delete and rebuild protection. All four primary IPs have delete protection and no auto-delete.** | One wrong `hcloud server delete` or rebuild lost the database, every dump on the box, and the IP that DNS and the tunnel config name. Protection costs nothing. | done 2026-11-18 |
| **2** | **Mainnet has Hetzner backups. Testnet has none.** | A daily whole-disk copy covers the loss of the mainnet box for 20 % of its price. The testnet database holds no real money. | done 2026-11-18 |
| **3** | **The laptop's default `hcloud` token stays Read-only. A change uses a separate Read & Write context.** | A session that reads the boxes cannot change them by mistake. | owner, 2026-11-18 |
| **4** | **Off-box database dumps stay open in issue #169.** | A Hetzner backup is a copy at Hetzner, of a whole disk, once a day. A dump in another store survives a Hetzner account problem, and it restores one database without a whole box. | open |

## 2026-11-18 — Owner: the security contact and its public policy

Cloudflare Security Center reports that `league.fun` has no `security.txt`
(issue #585, item 4). The owner chose the contact and where the policy lives.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The security contact is `devs@league.fun`.** `security.txt`, `SECURITY.md` §4 and the docs page all name it. | The owner named it on 2026-11-18. | this PR |
| **2** | **The policy is a public docs page, `https://docs.league.fun/security`, not `SECURITY.md` on GitHub.** | The repo is private, so a GitHub link is a 404 for an outside reporter. | this PR |
| **3** | **`llms.txt` on `league.fun` and `docs.league.fun` links `security.txt` and the policy page.** | The owner wants a crawler or an agent to find the contact from the site index. | this PR |

## 2026-11-18 — Owner: a cancel keeps the protocol fee

The docs guide and the app said a cancelled league refunds every entry.
`SECURITY.md` §3 said the 5% fee is kept. The owner confirmed the fee is kept.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A cancelled league refunds each entry minus the 5% protocol fee, and each sponsorship in full.** The docs guide, the whitepaper §2.7, the app's cancelled-league notice and the Discord cancel post say so. | On both chains the fee leaves the entry at join and never enters the prize pool. A legacy Base league credits each player's contribution; a Merkle or Solana refund list plus the treasury seed must equal the pool. The owner confirmed this is the intended rule. | this PR |

## 2026-11-20 — Owner: the landing page follows the CCG reference

CodeCraft Group (CCG), the go-to-market agency, sent a landing page reference
("Landing page — v3", a 3-page PDF). CerveFi asked for the page to follow it
exactly. The reference is the design for `/`. The Figma `Welcome` frame
(139:182) no longer is.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | ~~**The header carries four section anchors and one "Play now" hexagon.** The anchors are How to play, Leagues, Prizes and FAQ.~~ **Changed 2026-12-09:** the header carries three section anchors (How to play, Prizes and FAQ), a Leagues link to `/leagues`, and one "Play now" hexagon. See "one meaning per header link". A signed-in player reads "Dashboard" on the same button. | The reference draws it. The button is still one button, because Privy creates the account on first login. The reference shows no signed-in state, so "Dashboard" stays. `apps/web/src/components/LandingHeader.tsx`. | this PR |
| **2** | **The page shows live leagues: one featured league in the hero and up to four cards under "Pick your league".** It reads the anonymous league list for every visitor. The featured league is the joinable public league with the largest prize pool and no Discord or XP gate. Private and cancelled leagues are not shown. A gated league can appear as a card, with its gate badges. With no league, or no API, those pieces are absent and the pitch stands alone. | The reference draws real leagues with real prize pools. A marketing page must not print a prize pool that does not exist. A new visitor has no XP and no linked Discord, so the hero must not promise a gated league. `landingLeagues` in `packages/core/src/landing.ts`. | this PR |
| **3** | ~~**The backers are one line of text names, and Hashlabs is not in it.** The names are Perps.inc, noah, Limitless, aurea, Hyperoute, Superteam Italy, CodeCraft and blueshift.~~ **Superseded on 2026-11-23:** see "the backers band shows logos". Hashlabs stays out. | The reference draws that line and those eight names. The logo files stay in `public/partners/`. | this PR; CerveFi to confirm that Hashlabs leaves |
| **4** | **The copy is the reference's, word for word.** This includes "mates", "onchain", "Your first league is free", and "on Base and Solana". One exception: the first FAQ answer drops "and sponsored" from "free and sponsored leagues cost nothing to enter". | CerveFi asked for an exact follow. A sponsored league can keep its entry fee (`sponsor_amount_usdt` is independent of `entry_fee`), so the dropped words were untrue. The style rules of `CLAUDE.md` govern docs and comments, not this marketing copy. | this PR; the two product claims need CerveFi's confirmation **Changed 2026-11-23:** the page no longer mentions free leagues. See "Founder: the landing page does not mention free leagues". |
| **5** | **The FAQ has five questions.** The reference gives the answer to the first one only. The answers to "How is my team scored?" and "Which chains are supported?" are new, written from `docs/WHITEPAPER.md` §3.1, §3.3 and §3.4 and the 2026-09-23 chain decisions. The scoring answer names the Down direction and the swap. | The FAQ is also published as structured data (`apps/web/edge/faq.ts`), so each question needs an answer. | this PR; CCG or CerveFi to review the two answers |
| **6** | **The coin marquee, the wordmark row, the return-on-investment card, "This is league.fun", the three feature cards and the three-column footer are removed.** Their art files are deleted. | The reference has none of them. | this PR |
| **7** | **The two banners use existing league covers:** `cover/19.webp` behind "Your mates. Your rules." and `cover/9.webp` behind "League.fun is yours." | The reference uses those two images. | this PR |

## 2026-11-20 — Founder: Reward Hub v1 scope

@CerveFi answered 23 proposals for Reward Hub v1 (issue #435) on a sign-off
page on 2026-11-20. Rows 1 to 20 are his answers. Rows 21 to 26 are the
owner's engineering calls that follow from them. These rows replace the
earlier Reward Hub answers in plan v6 where they differ. The parked items are
in issue #611. The owner parked the privacy policy on 2026-11-20.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A free public league needs 100 XP and a live follow of @Leaguedotfun on X.** The follow check stays as the 2026-11-06 decision sets it. The founder: a player with 100 XP "still needs to follow League.fun's X account to join the free league". | The XP gate raises the cost of a farmed entry. The follow keeps the X account rules on every join. | PR 2 of the stack |
| **2** | **The follow quest pays 100 XP once.** It pays only when the 2026-11-06 X rules pass: an account at least 3 days old, with at least ~~10~~ **50 since 2026-11-26** followers, that follows League.fun. If X gives no answer, the quest pays nothing and the player tries again. | A follow from a new or empty account is free for a farm. | PR 2 |
| **3** | **Follow XP stays after an unfollow. A second follow pays nothing.** One X account pays one League.fun account. | XP never goes down (row 14). Row 1 still locks free leagues until the player follows again. | PR 2 |
| **4** | **On launch day, a player under 100 XP cannot join a free league until they do the follow quest.** | The gate and the Reward Hub ship in one stack, so the quest exists on day one. | PR 2 |
| **5** | **Free leagues ship without payout dedupe.** Dedupe needs account hashes, which wait for the privacy policy (issue #611). This replaces row 9 of plan v6, "ship in v1 with the gate". | The X rules and the 100 XP gate protect free prize pools until then. | Accepted risk |
| **6** | **An always-visible bar pays XP as a player completes paid leagues.** It replaces the "Play" quest. It adds to the XP each league already pays. | A suggestion the founders received: it rewards paid leagues and keeps the Reward Hub short. | PR 1 |
| **7** | **The bar counts completed leagues, not USDC volume.** A cancelled league does not count. | It rewards playing more, not spending more. | PR 1 |
| **8** | **Only scheduled public paid leagues count, on Base and Solana.** Public means no entry code, not unlisted, and no Discord gate. | Custom leagues pay no XP. A custom league with a tiny fee between alt accounts would fill the bar cheaply. | PR 1 |
| **9** | **The bar pays +50 XP for every 5 completed leagues, with no end.** `models.BarLeaguesPerMilestone` and `models.BarMilestoneXP`. | The founder accepted the proposed numbers. | PR 1 |
| **10** | **The bar starts at zero for every player on launch day.** Only leagues that finish after the deploy count. | Counting past leagues gives today's players a large payout on day one and moves the XP leaderboard. | PR 1 |
| **11** | **Bar XP arrives on its own, with a notification (`xp_awarded`).** A scheduler sweep pays it every 5 minutes, apart from league finalization, so a bar award can never delay a prize publish. Each run pays every milestone that is due, so a failed run is caught up by the next one. The notification row commits with the XP. | A claim button adds a step and pays the same XP. The review of PR #613 found that an award in the finalize path could hold the prize publish and was retried only at the player's next league. | PR 1 |
| **12** | **v1 quests: follow on X, join the Discord server, follow the founders, and win.** There is no daily post. A repost quest that resets to each new League.fun post replaces it. Its details wait for the founder's second round. | Posts have no fixed schedule. | PR 2; repost quest after round 2 |
| **13** | **Invite pays +100 XP to the inviter at the friend's first paid league, and +25 XP to the friend.** No reward is paid when the two accounts share a wallet funding source. The code rules wait for round 2. | The friend must spend before the inviter earns. | After round 2 |
| **14** | **XP never goes down.** There is no admin revoke. A ban stops new XP instead. This replaces row 2 of plan v6, "it can go down, the floor is 0". `chk_xp_ledger_delta_nonneg` refuses a negative ledger row. | Whitepaper section 5.1 and the XP-gated leagues decision of 2026-11-05 already say that XP never decreases. | PR 1 |
| **15** | **A free league pays XP at ×1.0 and counts for no streak.** A free schedule writes no wave (`ScheduledJob.ExcludedFromWaves`). | A free league costs the player nothing, so it must not build a badge. | PR 1 |
| **16** | **A player who joins only the free league in a wave that also has paid leagues loses the streak.** This replaces row 17 of plan v6, where that wave neither broke nor extended the streak. Free leagues created before the deploy keep their wave and keep counting. | One mechanism, the wave exclusion that #491 added, handles every league with no streak. | PR 1 |
| **17** | **The global leaderboard ranks total XP: league XP plus quest and bar XP.** | There is one XP. | PR 1 |
| **18** | **Admin: edit and pause quests, a Featured XP grant for every existing user, manual grants, ban and unban, and a CSV export of the XP history.** A banned player can still sign in, play and claim prizes. | The CSV export stores no new data, so it is not parked. | PR 2 |
| **19** | **The Reward Hub page shows the XP balance, a bar to 100 XP, the paid-league bar, quests, the XP history and the Invite list.** | No Figma frames exist (owner, 2026-10-30). | PR 3 |
| **20** | **A player gets a notification each time they get XP outside a league result.** League results keep `league_completed`. | One notification for each event. | PR 1 (bar), PR 2 (quests) |
| **21** | **Every XP change is a row in `xp_ledger`. `users.xp` grows by a row's delta in the same transaction, and only when the row is new.** Each finisher of a scheduled league gets a row, with delta 0 when the LP is 0 or less or the player is banned. | The bar counts these rows. A retry pays once. | PR 1 |
| **22** | **XP earned before the ledger has no rows.** The history shows it as one line: `users.xp` minus the sum of the player's rows. | A stored opening balance drifts if the old scheduler finalizes a league between the migration and its restart. | PR 1 |
| **23** | **A free league never gets a wave, even when an operator sets a minimum XP and clears the exclusion.** This overrides row 3 of the 2026-11-05 XP-gated leagues decision for free leagues only. | Row 15. | PR 1 |
| **24** | **A league that the old scheduler finalizes between the migration and the scheduler restart does not count toward the bar.** It has no ledger row. No repair command is built. | The deploy window lasts minutes, so at most one league per player is missed. A repair would need the migration time and off-chain inputs. | Accepted limit |
| **25** | **The league leaderboard serves the XP each finisher got, from the ledger, and the badge multiplier it was paid at. The reveal shows both.** The reveal names the badge the league paid, not the player's badge now. Between a league's end and its finalization, the board serves the XP the finalization will pay, from the same rule (`badges.LeagueMultiplier`). A league finalized before the ledger shipped serves none, and the reveal recomputes its XP with the badge rule it was paid under. | A free league finalized before the deploy paid the badge multiplier. A reveal that applied the new ×1.0 rule to it showed the wrong XP. | PR 1 |
| **26** | **The bar sweep looks back 7 days (`models.BarLookback`).** A milestone is lost only when every sweep fails for 7 days and the player finishes no league in that time. | Each failed sweep fails its cron monitor check-in, so an outage pages long before 7 days. A durable queue of pending awards was rejected as more machinery than the risk needs. | Accepted limit |

## 2026-11-20 — Reward Hub quests and the 100 XP gate

PR 2 of the Reward Hub stack (issue #435) builds rows 1 to 4, 12, 18 and 20 of
the 2026-11-20 founder entry. Rows 1 to 6 apply the founder's answers. Rows 7
to 13 are the engineering calls of this PR.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A free public league needs `max(min_xp, 100)` XP and the live follow of @Leaguedotfun.** Free public means an entry fee of 0 and no entry code (`xFollowRequired`). The API checks the XP first, then the follow. The league response serves the raised `min_xp`, so the draft page shows the XP lock before the player drafts. A free private league needs no XP. `FreeLeagueMinXP` in `api/handlers/x_follow.go`. | The XP check is local. The follow check is a paid vendor call. | this PR |
| **2** | **Each founder follow (@cervefi, ~~@samdotfi~~ @2140samuel since 2026-11-23) pays 100 XP under the same X account rules as the League.fun follow.** `pkg/xfollow` takes the target handle. A follow answer is cached per target. The account answer and the daily caps per X account are shared by every target. The caps are keyed on X's user ID, not the handle, so a player whose stale Privy handle another account now holds cannot spend the holder's allowance (security audit of PR #618). | One account check serves every quest. A League.fun follow must not pay a founder quest. | this PR |
| **3** | **The Win quest counts the player's whole history from `league_leaderboards`.** A counting league is a scheduled public paid league with 10 or more finishers that was not cancelled. A win is a paid place under that league's own prize shape (`distribution.WinsAtRank`, pinned to `WinnerCutoffFor`). 1, 6, 16 and 36 wins pay 50, 300, 700 and 1,600 XP. Each further 25 wins pay 2,000 XP, with no end. | Founder's rule. `users.leagues_won` also counts free and small leagues, so the quest does not read it. | this PR |
| **4** | **Five more quests ship: profile (15 XP), first free league (25), finish first (200), 3 wins in a row (250), and the 10 and 20 USDC fee tiers (50 and 100).** The fee tiers are seeded paused. Finish first, the streak and the fee tiers use the counting leagues of row 3. | Founder's list. | this PR |
| **5** | **One external account pays one League.fun account, across all quests of its network (`quest_accounts`).** The key is the network (`x` or `discord`) and the account's permanent ID: X's user ID (Privy's `twitter_oauth` subject) for every X quest, and the Discord user ID. A renamed X handle is the same account. | Founder row 3 of "Reward Hub v1 scope": one X account pays one League.fun account. A per-quest key let one X account bring three accounts over the 100 XP gate, one quest each, and a handle key let a renamed handle pay again (review of PR #615). | PR #615 |
| **6** | **At start-up the API checks that the bot sees the community server, and reports to Sentry when it does not.** Discord answers 404 for a server the bot is not in, and a member read maps that to "not a member", so no claim would report it (review of PR #615). **`discord.community_guild_id` names the League.fun server for the Discord quest.** Production commits `1501898244110946414` (from the public invite discord.gg/wChwkCryVJ). The test box takes `TEST_DISCORD_COMMUNITY_GUILD_ID` through `deploy-api.yml`. Empty leaves the quest unavailable. The bot must be a member of the server, or `GuildMember` cannot answer. The quest applies no Discord account age rule. | The server ID is public. Production has one server, so it needs no variable. | this PR; the owner adds the bot to the server |
| **7** | **The profile quest is complete when the player chose a profile icon above index 1.** Every account registers with a generated username and icon 1, and icon 0 shows no icon, so neither is a choice. | A rule that read the username would pass every account. | PR #615 |
| **8** | **Quest rows are seeded once in `post_migrate.sql` with `ON CONFLICT DO NOTHING`.** An operator can edit the title, description, URL, XP, levels and pause. What each quest verifies (its kind, its X target, its fee) is in `pkg/quests.Specs`, so an edit cannot point a quest at another account. A row with no spec is never served. | Admin edits survive a deploy. A typo in a URL must not move a payment. | this PR |
| **9** | **The Reward Hub read makes no Privy, vendor or Discord call.** An X or Discord quest shows `available` until a claim verifies it. A claim is the player's "I followed", so it asks X again over a cached refusal. The local refusals (unknown, paused, banned, claimed, locked) answer before any external call. | Every vendor call is paid. | this PR |
| **10** | **A claim pays in one transaction that locks the user row, re-reads the ban, records the external account, writes each level through `appendXP`, and writes the `xp_awarded` row.** The push goes after the commit. A ladder claim pays every reached level that the ledger does not hold. | Two claims by one player run one after the other, and a retried claim pays once. | this PR |
| **11** | **An operator grant is idempotent by its grant ID.** The grant commits an `xp_grants` row in the transaction that pays it, so a retry of the same ID pays nobody, not a player who registered or was unbanned since (review of PR #615). The panel makes one ID per form. A grant to every user (the Featured grant) skips banned players and writes nothing for them. A grant to one banned player is refused. Each paid player gets an `xp_awarded` row and a push (row 20 of the founder entry). The note goes to `admin_audit_log`, not the ledger. | The ledger has no note column, and the audit log already holds every operator action. | this PR |
| **12** | **The 3-in-a-row quest counts only counting leagues, in end-time order.** A free or small league between two wins neither breaks nor extends the run. | Row 3 defines the leagues the win quests read. | this PR |
| **13** | **A ladder level is keyed on its win count, not its position: `win:<at>` in the ledger.** An edit may add steps and change XP. It cannot remove or move a step, change the repeat interval, or add a step above the last one of a repeating ladder (the repeat levels count from it), because a moved win count would pay players who hold the old one again (review of PR #615). **A ladder's `quests.levels` is `{"steps":[{"at":N,"xp":X},...],"every":N,"every_xp":X}`.** `every` 0 ends the ladder at its last step. The admin edit validates it (`quests.ParseLevels`). | One shape holds the fixed steps and the endless tail. | this PR |
| **14** | **The 100 XP floor applies only where the X follow gate is on.** A box with no `twitterapi_io_api_key` keeps free public leagues open, and the Reward Hub serves `gate_xp` 0. | With no vendor key, the follow quests that pay the 100 XP are off, so the floor would lock every new player out with no way in (review of PR #615). | PR #615 |
| **15** | **An operator cannot pause the @Leaguedotfun follow quest or set its XP below 100.** The admin panel gets 409 `gate_quest_required`, whatever the gate's state. | It is the one way to the 100 XP a free league needs. A pause or a lower XP would lock every new player out, and a deploy can turn the gate on after an edit (review of PR #615). | PR #615 |
| **16** | **The X check compares the ID of the account that holds the handle now with the X user ID Privy linked.** A mismatch is refused as `x_account_not_eligible`, the refusal a renamed account already gets (2026-11-06, row 2). A profile with no ID is a vendor error, so the check fails closed. On a recheck (a quest claim, "I followed"), a passing profile is read again whenever the follow is read again, unless it is under 5 seconds old, because the follow endpoint takes a handle, not an ID: the account that passes the follow is then the account whose ID the quest pays. A passing profile is also read again once it is older than the 10-minute follow cache. An attempt that reads both spends two of the handle's 10 daily rechecks (2026-11-06 row 8), so about 5 such attempts a day; the owner may raise that cap; a young account keeps its cached refusal. Every cached profile and follow answer is keyed on the player, X's user ID and the handle, so the next holder of a handle inherits nothing. A plain join (no recheck) keeps the 24-hour profile cache of 2026-11-06 row 4: a join pays no XP, and a fresh read on every join would add a paid call to each one. | Privy keeps the handle from the last X sign-in. Another account can take a released handle, and the check would then verify that account while a quest paid under the linked one's ID (review of PR #615). | PR #615 |

## 2026-11-20 — The Reward Hub page

PR 3 of the Reward Hub stack (issue #435) builds row 19 of the 2026-11-20
founder entry. These rows are the engineering calls of this PR. No Figma frames
exist (owner, 2026-10-30), so the page uses the app's existing components.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The page is at `/reward-hub` and is public.** Signed out, it shows a pitch and a sign-in, as `/referral` does. Search engines do not index it. | The `xp_awarded` notification and the XP gate link open it. | this PR |
| **2** | **The bottom tab bar names the page "XP".** ~~The desktop account menu names it "Reward Hub". The header gets no third pill.~~ | Five tabs share 320px. ~~The header keeps the two pills of the design (`Nav.test.tsx`).~~ | this PR. **Superseded 2026-11-23** for the desktop: see "Founder: the Reward Hub is a header pill". |
| **3** | **The page shows XP with two decimals, rounded down** (`formatXpDown`), as the XP refusal of a gated league does. | A player with 99.999 XP must not see "100.00" while the gate refuses them. | this PR |
| **4** | **Only the XP gate of a free public league links to the Reward Hub.** An operator's XP gate on another league keeps its text. | The quests pay the 100 XP that free leagues need. Another gate can need more XP than the quests pay. | this PR |
| **5** | **A claim refetches every league's eligibility.** | A player who claims the follow quest and goes back to the free league must not see the old refusal. | this PR |
| **6** | ~~**The page has no invite list yet.**~~ | The invite rewards wait for the founder's second round (row 13 of the founder entry). | **Done 2026-11-21:** PR 4 builds the Invite list ("Reward Hub invites and the repost quest", row 24). |

## 2026-11-20 — Owner: the CCG mockup sets the app's look

CCG delivered a mockup of the leagues page ("Leagues page (app) — v3"). The
owner asked for the leagues page to follow it, and for every other screen to
take the same style. The mockup supersedes Figma 120:16 for the leagues page.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **A hero promotes one open league.** It shows the league's tags, its name, one sentence, "Pick your team", and three numbers. It replaces the "Welcome back" headline. | Core's `featuredLeague` picks a league the viewer can join now, a sponsored one first. `FeaturedLeague` in `LeaguesPage.tsx` draws it. Its cover is the page's LCP image. | this PR |
| **2** | **The pill row carries a count per section and gains "Completed".** "Active" reads "Live" and "Custom" reads "Private". The pills stay scroll-to anchors (decision of 2026-09-01). | A count tells a player what a section holds before the scroll. | this PR |
| **3** | **A league has three shapes.** An open or private league is a card: cover, tags, prize, the hexagonal CTA. A live league is a wide card inside one panel, and the carousel is removed. A completed league is a row. | `LeagueCard`, `LiveLeagueCard` and `CompletedLeagueRow` in `components/LeagueCard.tsx`. | this PR |
| **4** | **The private section offers both ways in, in place.** "Create league" opens the sheet. The invite-code form looks the league up without the sheet. | `useJoinByCode` is the one lookup, for the form and for the sheet's tab. | this PR |
| **5** | **Every league surface is a liquid pane, with glow and motion.** The owner asked for the mockup to keep the liquid glass of the current site (decision 2026-09-11). A league card, the live panel and the invite-code panel take the sheen, the lit edge and a blurred backdrop. The page carries an ambient light, because a blur over a flat ground shows nothing. The hero cover drifts, a live tag pulses, a list rises in item by item, and the hexagonal CTA shows a sheen under the pointer. | `leagueSurfaceClasses` in `@leaguefun/ui`; `--lf-ambient`, `--lf-panel-glass` and the `--lf-glow-*` values in `@leaguefun/tokens`; the `--lf-anim-*` recipes in `apps/web/src/index.css`. `glassSurface` is unchanged. | this PR |
| **6** | **The app bar floats from 640px.** It is a rounded panel with a hairline on every side. The account pill shows the player's name from 1280px. | `Layout.tsx`. `--lf-header-h` still reserves the space. | this PR |
| **7** | **The countdown label is "Starts in"**, not "League starts in". | The mockup's wording, and it fits a tag over a cover. Core's `countdownTarget`. | this PR |
| **8** | **The chain filter sits at the right of the pill row, and a card names its chain.** The filter, the badge and their rules are the ones of 2026-10-14: no checked box shows every chain, and a page fixed to one chain shows no filter and no badge. | `ChainFilter` and `ChainBadge`, with a `scrim` tone for a tag over a cover. | this PR |

Two parts of the mockup are **not built**, and each needs a decision:

- **The "My teams" nav item.** No route exists for it.
- **The pills as filters.** The mockup can be read both ways. The pills stay
  anchors until the owner says otherwise.


## 2026-11-21 — Reward Hub invites and the repost quest

PR 4 of the Reward Hub stack (issue #435) builds rows 12, 13 and 19 of the
2026-11-20 founder entry. @CerveFi answered the second round on 2026-11-20.
Rows 1 to 6 are his answers. The owner chose to build the funding check (row
13). Rows 7 to 24 are the engineering calls of this PR. Most follow the
design of the Fable advisor (2026-11-20). The Status column names each row
that applies a design default.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The repost quest finds each new League.fun post on its own, and an admin can set the post by hand.** It pays +25 XP on the claim, once per post. The claim checks no repost. | Founder, round 2. A repost check is a paid vendor call per player, and X shows no reliable repost list. | this PR |
| **2** | **A post that a newer post replaced can no longer be claimed.** The claim names the post the player saw (`post_id`). A claim for another post answers 409 `quest_post_replaced`, also when a newer post arrives during the claim. `ClaimQuest` holds an advisory lock shared and reads the current post again in its transaction. A post change holds the same lock exclusive, so it waits for a claim in flight. | Founder, round 2. | this PR |
| **3** | **There is no founders'-post quest.** | Founder, round 2. | this PR |
| **4** | **Every player gets a free invite code in the Reward Hub. It never earns a fee share.** A fee share comes only from a premium code (PRO or influencer), never from an invite code, also after the inviter gets PRO. The premium code stays on `/referral` and is not in the Reward Hub. | Founder, round 2. | this PR |
| **5** | **A new player signs up with one code.** The invite link is `league.fun/join?invite=CODE`. The premium link stays `/join?ref=CODE`. | Founder, round 2. | this PR |
| **6** | **The inviter gets +100 XP at the friend's first paid league. The friend gets +25 XP. There is no invite ladder.** No reward is paid when the two accounts share a wallet funding source. An admin can override. | Founder, round 2 (row 13 of the founder entry). | this PR |
| **7** | **An invite sets `users.invited_by_user_id`, never `users.referrer_user_id`.** Every fee path (the Base and Solana vouchers, the referral mirror, `CountReferees`) reads only `referrer_user_id`, so an invite cannot earn a fee share. `UserRepo.CreateInvited` writes the column in the signup INSERT. `users_one_signup_code` refuses a row with both columns, and `users_no_self_invite` refuses a self-invite. An invite sends no `referral_signup` notification. | A second writer of `referrer_user_id` is one bug away from paying a fee share. A separate column makes that bug impossible to write by accident. | this PR (design) |
| **8** | **The shape of a code says its kind: 8 characters is a premium code, 6 an invite code, both Crockford base 32.** `POST /auth/register` keeps its one `referrer_code` field, and `checkReferrerCode` looks the code up by its shape. `GET /auth/referral/verify` answers `kind` (`premium` or `invite`). An invite code has no frozen state. `TestInviteAndPremiumShapesNeverOverlap` keeps the shapes apart. | One field and one pending slot keep the signup flow as it is. The API must ship before the web, which sends `?invite=` codes. | this PR (design) |
| **9** | **The invite code is made on the player's first Reward Hub read.** There is no backfill. | Most accounts never open the Reward Hub. A backfill writes a code to every row for nothing. | this PR (design) |
| **10** | **An invited player cannot add a premium code later.** `POST /users/self/referrer` answers 409 `invited_player`, and its SQL refuses a row with `invited_by_user_id`. An invite code cannot be added later either. The self response serves `invited`, so the profile hides the field. | Row 5: one code per player. | this PR (design default) |
| **11** | **The inviter's +100 pays at the friend's first bar league:** a scheduled public paid league that was not cancelled, from the friend's ledger row. The bar, the Reward Hub count and the invite sweep share one SQL rule (`barLeague` in `pkg/store/gorm/xp.go`). | "First paid league" must mean what the paid-league bar counts, so a custom league between alt accounts pays nothing. | this PR (design default) |
| **12** | **The friend's +25 pays once the friend's League.fun follow quest is paid. It has no funding check.** | The follow quest holds the X account rules, so a farm cannot reach the +25 without an eligible X account. | this PR (design default) |
| **13** | **A banned friend gets the +25 row at 0 XP, so an unban does not pay it.** A banned inviter's reward is void (`banned`), and an admin can approve it only after the unban. | The design gave no rule for a banned friend. This follows the bar and the model rule that XP missed during a ban is not paid after the unban. A banned inviter needs a review, so it is a void, as the design sets. | this PR; owner to confirm |
| **14** | **The scheduler pays invites on its own sweep every 5 minutes** (`scheduler/rewardhub.go`, cron monitor `scheduler-invite-xp`). Each payee pays in its own transaction that locks the payee's user row, reads the ban again, and writes the ledger row, `users.xp` and the `xp_awarded` row together. The push goes after the commit. | The bar sweep has the same shape. Two sweeps, or a sweep and an approval, pay once. | this PR (design) |
| **15** | **The funding check reads only the KPI reporter's tables (`kpi_wallets`, `kpi_transfers`, `kpi_cursors`, `kpi_wallet_sync`) and makes no RPC call** (`pkg/invites`). An invite waits (pending) until both players have a clean wallet sync and the reporter's cursor for the friend's paying chain, and the other chain where it runs, is past the friend's join. The cursor counts only when the reporter wrote it after both players' last wallet sync: the reporter syncs wallets first and indexes them after, so an older cursor does not cover a wallet that the sync found later. The sweep pages by friend ID, so pending invites never fill every batch. The reporter syncs each `league_participants.wallet_address` into `kpi_wallets`, so a pay wallet that is not a Privy embedded wallet (a linked external wallet or a Farcaster-verified address) is indexed too. A player who joined from an untracked wallet after the last sync syncs again at the next run. A pay-wallet row is marked `pay_only` and fills no wallet family, so the 24-hour retry for a missing embedded wallet (2026-11-12, row 14) still asks Privy; a pay wallet that Privy later lists as embedded loses the mark. The invite waits until a sync after the join. A pay wallet that is still untracked after that sync is void (`untraced_wallet`): another player's `kpi_wallets` row holds it. | The reporter already indexes every USDC transfer of every known wallet. A trace of unknown wallets needs a paid RPC and was cut. | this PR (design) |
| **16** | **The check voids in this order: a shared wallet, a direct transfer between the two players in either direction at any time, a same funder, a banned inviter.** A same funder is the source of the friend's first deposit of at least 1 USDC on the pay wallet's chain, at or before the join, that also deposited to the inviter. Anyone can send USDC to any wallet, so a smaller deposit, a later one, or one on the other chain could let a stranger pick the funder and void an honest invite (security audit of PR #618). A mint is no funder. A transfer of 0 moves no USDC, so it counts as neither. A wallet set is `kpi_wallets`, `users.wallet_address`, `users.league_wallet_address` and every `league_participants.wallet_address`. | These are the cheap signs of one person behind two accounts. | this PR (design) |
| **17** | **`invites.shared_funders` in `config.yaml` lists funding sources that void no invite, such as an exchange hot wallet. It is empty in this PR.** The owner lists the top deposit sources by distinct players on production and seeds it before launch. | Until then, two friends funded from one exchange wallet are held for review, and an admin approves them. | Open: the owner seeds the list |
| **18** | **A void writes an `invite_voids` row with the reason and the address that caused it, and no ledger row.** Paid is the ledger row, void the `invite_voids` row, pending neither. The evidence never holds the reporter's sync error text, which can quote an RPC key. `lf_observer` cannot read `invite_voids`, because it ties two players to their wallets. | A void must stay reviewable, and a 0-delta row would read as paid. | this PR (design) |
| **19** | **An invite still pending 48 hours after the friend's league ended sends one Sentry warning a day, with one fingerprint (`invite_xp_pending`).** | A stalled reporter holds every invite. One issue says so; one per invite is noise. | this PR (design) |
| **20** | **Admin: `GET /admin/invites?status=void|approved` lists the voids, and `POST /admin/invites/:friend/approve` pays one.** The approval pays through the same store function as the sweep, refuses a banned inviter (409 `xp_banned`) and a paid or missing void (409 `invite_not_void`), and writes `admin_audit_log`. A paid invite cannot be voided. | Row 6: an admin can override. | this PR (design) |
| **21** | **The repost poll reads ~~`GET /twitter/user/last_tweets` every 15 minutes on both boxes~~ **(superseded 2026-12-02: a since_id search, every 15 minutes on prod and every hour on test)**, with the API's `twitterapi_io_api_key`** (docs/KEYS.md §2.20). It takes the highest post ID that is not a reply and not a repost. A quote counts. The pinned post comes in another field and is ignored. It records a post only when its ID is above every ID it has seen (row 22), so a deleted newest post never brings an older one back. A vendor error, a 402 or an empty page changes nothing. With no key there is no poll. | The design set 6 hours on the test box. One Sentry cron monitor has one schedule for every environment, so a 6-hour box would page for a missed check-in every 15 minutes. The test box costs about $0.29 a day more. | this PR; deviates from the design |
| **22** | **`PUT /admin/repost-post {url}` makes a post current now.** The URL must be a post on x.com or twitter.com. The stored link is built from the parsed handle and ID. The latest activation wins, so an admin can bring an older post back; the next newer post that the poll finds replaces it. The poll compares a post only with the posts it has seen (`repost_posts.polled`, which only the poll writes). So an admin ID typed too high does not stop the poll, and an admin override of a polled post keeps that post as the poll's mark. | An admin override must not link players to another site. | this PR (design) |
| **23** | **The repost quest stays locked until the League.fun follow quest is paid.** Its ledger reference is `repost:<tweet_id>`. A tweet ID exceeds 2^53, so the API sends it as a string (`post_id`) and compares it as an integer. The XP history shows the quest title and no level for a repost row. | The follow comes first, as for free leagues. A JSON number would reach the browser rounded. | this PR (design default) |
| **24** | **The Reward Hub page shows the Invite list: the code with copy and share controls, the XP each side gets, and each friend's status (joined, played, rewarded, in review).** It shows no void reason and no DID. The repost card offers "Open post", then the claim. | Founder row 19. A void reason tells a farm which signal to avoid. | this PR (design) |

Cut from this PR: a pin flag, a repost check, a search poll, an automatic
popular-funder exemption, and an RPC trace of external wallets. Deferred: a
rule for two friends with one funder, and a notification to the inviter at
the friend's signup.

## 2026-11-23 — Owner: the Reward Hub follows the CCG look

CodeCraft Group (CCG) sent two references: "Landing page — v3" and
"Leagues page (app) — v3". @CerveFi asked for the Reward Hub to follow them,
to be easy to use, and to bring players back. This entry replaces the note of
"The Reward Hub page" (2026-11-20) that the page uses the app's existing
components. Every mechanic of the 2026-11-20 and 2026-11-21 entries is
unchanged.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A compact hero opens the page.** It shows the title over the landing page's art, three numbers (quests done, quests to claim, friends), the XP balance, the bar to the free-league XP and the paid-league bar. | The references open each page with a hero and three numbers. The number of quests to claim tells a player what to do next. The owner asked on 2026-11-23 for less empty space, so the hero is one band of about 270px on a desktop. `HubHero`, `HubStats` and `XpSummary` in `apps/web/src/pages/RewardHubPage.tsx`; `questSummary` in `packages/core/src/rewardHub.ts`. | this PR |
| **2** | **The paid-league bar shows one step per league.** A block of more than 10 leagues keeps the continuous bar. | A player sees each finished league fill a step. `PaidLeagueSteps`. | this PR |
| **3** | **A quest is one row: an icon tile for its kind, the title, the XP it pays, and its controls at the right.** On a narrow screen the controls wrap under the text. A quest that a claim pays now carries the accent edge and glow. A completed quest shows a check. The order stays the server's order. | A first build drew a grid of tall cards. The owner found it dispersed (2026-11-23). A row holds the same content in about a third of the height. | this PR |
| **4** | **From 1024px the invite panel and the XP history sit in a column beside the quests.** Below that width they follow the quests. The invite panel shows what each side gets, the code with its controls, and the friends list. | The player sees the quests, the invite code and the history without a long scroll. | this PR |
| **5** | **The page adds no mechanic.** It has no daily streak, no countdown and no reordered quest list. | The founder set the mechanics on 2026-11-20. A new mechanic needs a founder decision. | this PR |
| **6** | **The CCG tokens that this page needs are in `@leaguefun/tokens`: `--lf-violet`, `--lf-violet-soft`, `--lf-panel-violet`, and the glows `--lf-glow-violet`, `--lf-glow-live`, `--lf-glow-tile` and `--lf-text-glow-accent`.** `SectionHeader` is a new primitive in `@leaguefun/ui`, and `Progress` has an `lg` size. | The names and values are the ones the leagues page redesign uses, so the two changes merge into one set. | this PR |
| **7** | **The second founder quest checks a follow of @2140samuel.** @samdotfi was the wrong account. The quest keeps the ID `follow_samdotfi`. A player who claimed it keeps the XP and cannot claim again. | @CerveFi, 2026-11-23: Samuel's X account is `x.com/2140samuel`. The ID is the ledger key, so a new ID pays a second 100 XP to each player who claimed. XP never goes down (2026-11-20, row 14). `pkg/quests.Specs` holds the target. `post_migrate.sql` seeds the new text and moves a row that still holds the seeded text. | this PR |

## 2026-11-23 — Founder: the Reward Hub is a header pill

@CerveFi reviewed the leagues page on the local stack on 2026-11-23. He asked
for the Reward Hub link in the header, not in the account dropdown. This entry
replaces row 2 of "The Reward Hub page" (2026-11-20) for the desktop header.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The header has three pills: Leagues, Leaderboard and Reward Hub.** The account dropdown no longer lists the Reward Hub. The bottom tab bar still names the page "XP". | Founder, 2026-11-23. `NavItem.headerLabel` in `Nav.tsx` holds the pill's text. | this PR |
| **2** | **Below 1024px the header is compact.** The logo is 34px tall and the pills are narrower. "Invite friends" shows from 1024px, not 768px. The player's name shows from 1280px, not 1024px. | An engineering call that follows from row 1. Three pills, the bell and the account pill fill the bar at 640px. `tablet.spec.ts` measures the gap at 640, 768, 1024 and 1280px. | this PR |

Between 640px and 1023px a player has no "Invite friends" control in the
header. The gap was 640px to 767px before this entry. The Reward Hub page
shows the invite panel at every width.

## 2026-11-23 — Founder: the landing page does not mention free leagues

@CerveFi reviewed the landing page on 2026-11-23. He said that free leagues
are being retired, and that "Your first league is free" misleads a new player:
it is true only while a free league is open. He asked for the page to stop
mentioning free leagues. This entry changes row 4 of "the landing page follows
the CCG reference" (2026-11-20).

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The closing banner reads "Draft five coins and see where you land."** The sentence "Your first league is free." is removed. | Founder, 2026-11-23. | this PR |
| **2** | **Step 1 reads "Sponsored leagues, Bronze, Silver and Gold tiers, or a private league with your mates."** Its two example rows are paid leagues. | The same decision. | this PR |
| **3** | **The first FAQ answer no longer says that free leagues cost nothing to enter.** `edge/faq.ts` feeds the page and the `FAQPage` structured data. | The same decision. | this PR |
| **4** | **A league that is free still shows "Free" and "Free entry" on its own card, hero and link preview.** | These labels state a fact about one league. They are not a promise to a new player. | unchanged |
| **5** | **The leagues page hero promotes a league with no gate first.** With no such league open, it promotes a gated one. | An engineering call. The hero's button goes to the draft, and a gate refuses a new player there. Core's `featuredLeague`. | this PR |

Not changed, and each needs a decision:

- ~~**The Reward Hub copy.** The page, its link preview (`edge/pageMeta.ts`) and
  the XP gate say that 100 XP unlocks free leagues.~~ **Decided 2026-11-23:**
  see "Founder: the Reward Hub does not mention free leagues".
- **`docs/WHITEPAPER.md`.** It labels free leagues Done. Only the owner changes
  that file's intent.

## 2026-11-23 — Owner: the backers band shows logos

CerveFi asked for partner logos in place of the text names, saw three
proposals (one static row, a moving band, a logo grid), and chose the moving
band.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The backers strip is a moving band of eight logos under the hero.** The label "Backed by" sits above it. The band stops on hover and on keyboard focus. A visitor who asks for reduced motion gets one static, wrapped row. The partners and their order do not change, and Hashlabs stays out. | CerveFi chose it over the reference's text line. This is the one place where the page departs from the CCG reference by the owner's choice. | PR 624, and this PR carries the same change |
| **2** | **The logo files in `public/partners/` are cropped to the artwork.** | The files were 512-pixel squares with different padding. One display width now gives an even row. `hashlabs.webp` is not cropped, because the page does not use it. | PR 624, and this PR carries the same change |

## 2026-11-23 — Founder: the landing page moves, where motion helps

@CerveFi asked for motion on the landing page on 2026-11-23, only where it
makes the page better. These rows are the engineering calls that follow.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The hero copy rises in once at load, one line after another, and the hero art drifts.** The art stays the LCP image and keeps its priority hints. | The first screen is the pitch. | this PR |
| **2** | **A block below the fold rises in once, when it first enters the viewport** (`Reveal`). It does not replay, and it does not follow the scroll position. | A block tied to the scroll position stays half-faded at the bottom of the first screen. | this PR |
| **3** | **The bars of the odds chart grow from their start, in order.** | The comparison is the point of the card. | this PR |
| **4** | **An FAQ's plus turns into a cross, and its answer fades in.** | It shows which question is open. | this PR |
| **5** | **A reader who asked for reduced motion gets every block at once.** A waiting block is hidden under `motion-safe` only. | `index.css` already ends every animation for that reader. | this PR |
| **6** | **Nothing else is added.** There is no parallax, no count-up number and no motion on the footer. The backers band keeps its own loop ("the backers band shows logos"). | Each motion above answers a question a reader has. More motion competes with the pitch. | this PR |

## 2026-11-23 — Founder: the Reward Hub does not mention free leagues

@CerveFi asked on 2026-11-23 for the Reward Hub to stop mentioning free
leagues, which are being retired. This entry changes row 19 of "Founder:
Reward Hub v1 scope" (2026-11-20): the page no longer shows a bar to 100 XP.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The page shows no bar toward the free-league XP.** The hero holds the XP balance and the paid-league bar. Core's `gateCopy` is removed. | Founder, 2026-11-23. The bar existed only to show progress toward free leagues. | this PR |
| **2** | **The signed-out pitch and the link preview say that XP ranks a player on the leaderboard.** | The same decision. | this PR |
| **3** | **The @Leaguedotfun follow quest reads "Follow @Leaguedotfun on X."** `post_migrate.sql` seeds the new text and moves a row that still holds the seeded sentence. An operator's edit stays. | The same decision. Quest text is data, so the repair is a migration. | this PR |
| **4** | **The API is unchanged.** A free public league still needs 100 XP and the follow, and the Reward Hub read still serves `gate_xp`. | The founder asked for the references to go, not for the gate to change. Free leagues that still open keep their rules. | unchanged |
| **5** | **The quest "Finish a free league" is paused.** A new database seeds it paused. `post_migrate.sql` pauses an existing row once: the line writes only while the row holds the seeded description and the admin audit log has no edit of the quest, and it replaces that description. An operator who turns the quest on again stays on, even after typing the seeded text back. A player who claimed it keeps the 25 XP. | Founder, 2026-11-23. A paused quest is not listed and cannot be claimed (`reward_hub.go`). A row an operator already edited in the admin panel is not paused: pause it there. | this PR |
| **6** | **`docs/WHITEPAPER.md` section 5.1.3 drops the bar to 100 XP from its intent.** The clause is deleted, not struck, and the label stays Done. | Owner (Lethale), 2026-11-23, in the review of PR 627. Only the owner changes the whitepaper's intent. | this PR |

Not changed, and each needs a decision:

- ~~**The quest "Finish a free league"** (`first_free_league`, 25 XP). An operator
  can pause it in the admin panel. A migration that pauses it would also undo
  an operator who turns it on again.~~ **Decided 2026-11-23:** row 5.
- **The XP gate on a free league's own page** still links to the Reward Hub
  with "Earn 100 XP in the Reward Hub".

## 2026-11-23 — Owner: the web reports app failures to Sentry, not player mistakes

The owner reviewed the open Sentry issues and asked what the app can do about
LEAGUE-X, LEAGUE-1A, LEAGUE-17 and LEAGUE-1M. This entry extends row 3 of
2026-11-11.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The web does not report two Chrome extension messaging errors: "A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received" and "Could not establish connection. Receiving end does not exist."** (`ignoreErrors` in `errorTracking.ts`). | Only an extension's own channel throws them. The app never calls the extension messaging API, and the events (LEAGUE-1M, LEAGUE-1J) have no in-app frame. | this PR |
| **2** | **The web does not report the Privy code `linked_to_another_user`. It keeps reporting `invalid_credentials` (LEAGUE-17).** | `linked_to_another_user` is an X, Discord or Farcaster account that another League.fun user holds (LEAGUE-1A). The app cannot change that outcome. Privy sends `invalid_credentials` for a wrong email code, and also for a failed X, Discord, Farcaster or wallet sign-in. The login callback does not name the method, so muting the code would hide a real sign-in failure (review of PR #629). | this PR |
| **3** | **A link refused with `linked_to_another_user` tells the player that another League.fun account holds the account, and to link a different one.** Other link failures keep "Couldn't link X. Please try again." | A retry cannot succeed, so "try again" sends the player in a loop. | this PR |
| **4** | **"Captcha failed" (LEAGUE-X) stays reported.** | Privy's captcha screen throws it. No content security policy blocks the captcha. The events show if the captcha starts to stop real players. | Decided; no code change |

## 2026-11-23 — Owner: the stuck-wallet warning leaves out dormant players with no embedded wallet

The owner said that the four users of Sentry BACKEND-1Q have not signed in for
a long time. This entry changes the warning of issue #362.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The hourly wallet sweep's stuck-wallet warning counts a user in the `no_embedded_wallet` bucket only when `user_seen_days` holds a day in the last 7 days.** Every other bucket counts as before. The sweep keeps retrying every user, and the admin wallets page still counts every stuck user. | The web tries to create the wallet on each signed-in load (`createOnLogin` is off, and the app creates it itself; 2026-11-12 #1). A player seen in the last 7 days who still has no wallet is a fault that the web may not have reported, for example when the browser blocks Sentry. A dormant player gets the wallet on their next visit, and the warning gives the owner no action. A last-sign-in column does not exist; `user_seen_days` records each day with a signed-in request (review of PR #630). | this PR |

## 2026-11-24 — Owner: "to claim" counts only a finished quest

The owner saw "1 to claim" in the Reward Hub for a repost they had not made.
The server marks the repost quest claimable as soon as the League.fun follow
quest is paid. The founder pays the click on "Open post" (2026-11-21, row 1),
so that click is the quest's condition. The owner's call: a quest is ready to
claim only when it is complete and not claimed yet.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Before the player opens the post on this visit, the repost quest is not ready to claim.** It is not in the "To claim" count or the "N to claim" chip. Its card shows "Open the post first", not "Ready to claim", and has no accent. After the click, it is ready to claim. `questAction` in `packages/core/src/rewardHub.ts` decides this from the posts the page saw opened (`questOpenKey`). The API is unchanged. | The server cannot see the click. A new post is a new key, so an open of an older post does not count for a newer one. | this PR |
| **2** | **The Reward Hub calls its friends "Invited", and the referral page calls its friends "referred".** The empty invite list says that friends from a PRO referral code do not count. | The two lists hold different players (2026-11-21, rows 4 and 7). Both said "friends", so a player with referral friends read "Friends 0" as a bug. The nav and both page headings keep "Invite friends". | this PR |

## 2026-11-25 — Owner: every card purchase opens in USD

The owner: "I only want USD onramp." Transak has failed for European players
for a long time. Aurea gives no way to choose the provider. It sends each
session to the provider that sells the pair in the session currency. Only
Transak sells EUR.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | ~~**The API opens every card purchase in `usd`, for every country.** It no longer reads `CF-IPCountry`. It never retries a refused replay in `eur`. This supersedes 2026-10-07 (the card currency follows the player's country), rows 1 to 3.~~ Superseded by 2026-12-01 #1. | Today only Transak sells the pair in EUR, so a USD session goes to the other provider. If Aurea adds USD at Transak, a USD session can reach Transak again. A European player keeps the card option and pays in USD; the card issuer converts. A retry in `eur` would replay a Transak session, so a purchase saved in `eur` stays readable and the player discards it to start again. | this PR |

## 2026-11-26 — Owner: card purchases are switched off

The owner: "disable onramp by cards." This supersedes 2026-11-06, row 1. The
code and the Aurea secrets stay in place, so the owner can switch purchases on
again with one line per environment.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | ~~**Production and test set `card.enabled: false`.** `GET /card/config` then answers `enabled: false` and `solana: false`. The deposit dialog shows no card option. The API refuses a new purchase with `card_unavailable`.~~ Superseded by 2026-12-01 #2. | The owner's call. Test matches production, so the test box shows what players see. | this PR |
| **2** | **A purchase that a player opened before the switch-off stays readable.** The deposit dialog keeps the card option for a saved attempt, so the player can finish or discard it. | A player can pay at Aurea after the switch-off. That player must still see the purchase status. `HandleGetCardPurchase` does not read `card.enabled`. | unchanged |
| **3** | ~~**Production changes at the next API deploy to the `prod` branch, not at the merge to `main`.** A merge to `main` deploys test.~~ Superseded by 2026-12-01 #2. | `deploy-api.yml` deploys `main` to test and `prod` to production. | open until the prod deploy |

## 2026-11-26 — Owner: the follow gate needs 50 followers

The owner raised the follower limit of the X follow gate from 10 to 50. The
account age limit stays at 3 days. This supersedes the follower number in
2026-11-06, row 1.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A free public league refuses an X account with fewer than 50 followers.** `MinFollowers` in `apps/api/pkg/xfollow` is 50. The refusal stays `x_account_not_eligible`, and the player's copy still names no number. The follow quest uses the same limit. | The owner's call. A higher limit raises the price of each farmed entry. | this PR |
| **2** | **A cached pass stays valid until it expires.** An account that passed with 10 to 49 followers keeps its pass for up to 24 hours. Its next read applies the new limit. | The cache keeps a pass for 24 hours (2026-11-06, row 4). No migration is needed. | this PR |

---

## 2026-11-26 — Owner: a player chooses the X handle or the username

A player who linked X was named by the X handle on every surface. The player
could not change that name. The owner asked for a choice between the two.

| # | Decision | Why, and where it lives | Status |
|---|---|---|---|
| **1** | **A player with a linked X handle chooses which name other players see: the X handle or the username.** ~~The default stays the X handle.~~ **Superseded 2026-12-04** — see "the X handle as the name is opt-in" below. The default is the username. This refines #61 B3. | The choice is `users.prefers_username`, ~~default `false`, so every existing account keeps its name~~ default `true` since 2026-12-04. ~~The profile sets it with a switch in the X row.~~ Edit profile sets it, under the username field. `displayIdentity` (`packages/core/src/identity.ts`) applies it. A username that was never chosen does not win over the handle. | this PR |
| **2** | **When the player chooses the username, other players do not receive the handle.** | `models.User.PublicXHandle` (`apps/api/pkg/models/models.go`) sends `x_handle` as null on the global leaderboard, the league leaderboard and `GET /users/:id`. Only the player's own `/users/self` keeps the handle, so the profile can show the link and the switch. A leaderboard search by that handle no longer finds the player. | this PR |

## 2026-11-26 — Owner: contests give PRO through single-use codes

CCG asked for contests whose prize is a PRO badge, at no cost to League.fun.
The owner (@CerveFi) set the rules below.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **An operator generates PRO codes on the admin panel, in batches of 5, 10, 20 or a custom count from 1 to 500.** Each batch carries a campaign name. The panel shows each code's state, and when and by whom it was redeemed. An unused code can be revoked. `apps/admin/src/pages/ProCodesPage.tsx`. | A contest needs one code per winner, and the operator must see which prizes were claimed. | this PR |
| **2** | **A code works once.** `POST /pro/redeem` stamps it with a conditional update in the transaction that grants the badge. One account redeems at most one code (`pro_codes_one_per_user`). | Two winners must not share one prize. A second code would grant nothing to an account that already has a permanent PRO. | this PR |
| **3** | **A redeemed code grants exactly what a purchase grants:** `claimed_badge = pro` and `pro_via_purchase = true`, so a broken streak never demotes it, plus a referral code. The player pays nothing. | The owner: the same characteristics as a PRO bought with the player's own money. | this PR |
| **4** | **A player whose PRO is already permanent (bought, from a code, or dev) cannot redeem a code. The code stays unused.** A player with an earned PRO can redeem one, and the badge becomes permanent. | An earned PRO can be lost to a broken streak, so the code still adds something. A permanent PRO gains nothing, and the code stays available for another winner. | this PR |
| **5** | **A player redeems a code in two places:** the contest link `/redeem?code=PRO-…`, which keeps the code across sign-in, and "Have a PRO code?" inside `BuyProModal`. The modal opens from the profile, the referral page and the draft. | A winner gets a link and needs no navigation. Every place that sells PRO also takes a code, and on the draft the dialog keeps the team the player built. | this PR |

## 2026-11-27 — Owner: a PRO grant never takes away a multiplier

The review of PR #648 (@lethaale) found that a PRO grant stamped `claimed_at`
with the grant time. `badges.LeagueMultiplier` gives x1.0 to a league that
ended before `claimed_at`. A grant after a league ended and before its
finalize therefore dropped the multiplier that the earlier badge earned. The
owner (@CerveFi): "obviously it must not lose the multiplier."

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A PRO purchase and a PRO code keep the time of a badge the player already holds.** Over a lower tier, the grant stamps `claimed_at` and puts the earlier time in `users.badge_since`. Over the same tier, it writes neither time. A player with no badge gets the grant time. `ClaimDecision.KeepBadgeSince`, set in `scheduler/probought.go` and `api/handlers/pro_code.go`. `badges.MultiplierSince` reads `badge_since`, else `claimed_at`. | A new PRO must never cost the player XP. A league that ends after the grant takes the PRO multiplier. A league that ended earlier, and is not yet finalized, also takes it. | this PR |
| **2** | **`claimed_at` stays the time of the current tier. Every other claim, and every clear, sets `badge_since` to NULL.** | The reveal of a league finalized before the XP ledger reads `claimed_at`. A kept `claimed_at` made it show PRO on a league that paid the earlier tier. The earlier tier is not stored, so that reveal shows no badge, as after an earned upgrade. Only a permanent PRO holds a `badge_since`, and no streak demotes it, so an API rollback leaves no stale value. | this PR |

## 2026-11-27 — Owner: an XP-only league card shows XP as its prize

A free public league with no sponsor paid no money, and its card opened on
"Total prize $0.00". The owner (@CerveFi) said that line makes the league look
worthless. The value of the league is the XP a player wins.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **An XP-only league card shows "Prize: XP" in place of "Total prize $0.00", with the line "Each league point you score is 1 XP."** `isXpOnlyLeague` in `packages/core/src/leagues.ts` decides: free, public, not sponsored, and a prize pool of 0. | A free league pays XP at x1.0 (`docs/WHITEPAPER.md` section 2.4). A private league pays no XP, so it keeps its own row. The pool check keeps "XP" off a league whose pool holds money that the sponsor amount does not show, such as a sub-cent sponsorship. The app names the score "League points" (LP), and XP is LP × 1.0. | this PR |
| **2** | **Every surface that names the league's prize names XP:** the league card, the live card, the featured league banner and its pitch line, the finished-league row, the league page, the profile's past leagues, the link preview text and the share image. The live card drops "Expected win" for that league. `leaguePrize` and `isXpOnlyLeague` in `packages/core/src/leagues.ts` decide. The marketing page is unchanged (`docs/DECISIONS.md`, 2026-11-23). | A player who opens a "Prize: XP" card must not land on "$0". The Telegram `league_published` post unfurls the link preview, and it goes out for public leagues only. | this PR |

## 2026-11-30 — Owner: Privy React SDK moves from 3.51.4 to 3.52.1, and the patch keeps one edit

The owner asked for this update on 2026-11-30, in a PR stacked on the
dependency pass (League-fun/leaguefun#656). The owner also asked to check
whether the patch is still needed. This entry follows 2026-11-11, 2026-11-12
and 2026-11-16.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Pin `@privy-io/react-auth` at exactly 3.52.1.** | It cleared the 3-day `minimumReleaseAge` on 2026-11-27. It was published on 2026-11-24. | this PR |
| **2** | **The patch keeps only the idempotency key** (2026-11-12 #7, `apps/web/patches/@privy-io__react-auth@3.52.1.patch`). The two sign-in edits (2026-11-11 #2 and #3) are removed, as 2026-11-11 #4 asks. | 3.52 fixes both sign-in bugs in its own code. Its public `createWallet` still sends no idempotency key. | this PR |
| **3** | **`apps/web/vite/privySdkPatch.test.ts` also pins Privy's own two fixes.** | A later SDK that drops a fix then fails the test, and the edit comes back. | this PR |
| **4** | **A Privy API request timeout stays a non-retryable timeout.** From `@privy-io/js-sdk-core` 0.81.0, the 20-second abort fails with "The request timed out. Please try again." The message names no call, so it is no warm-up evidence (2026-09-08 #1). | In 0.79.5 the same abort failed with an `AbortError`, which matched the warm-up pattern through "aborted" and stayed retryable. The new verdict is the cautious one: the player sees "may be on its way" and no retry. `packages/core/src/host/host.test.ts` pins it. | this PR |

### What the review compared

The review unpacked 3.51.4 and 3.52.1 from npm and compared every `dist/esm`
chunk, with short identifiers and chunk hashes renamed. Then it read each
patch site and each material change in the raw code.

- **The screen loader has Privy's fix.** A ref skips the import that
  remounted `OAuthStatusScreen`. The 3.52.0 changelog lists it: "OAuth login
  (Twitter, Discord) sometimes completing with no embedded wallet created due
  to a screen remount". Our edit also cleared the loading state when the same
  screen came back before `ready`. Privy's fix does not. That case needs a
  screen change away from `OAuthStatusScreen` and back before `ready`, and
  no flow of ours leaves that screen backwards.
- **The create screen has Privy's fix, and the changelog does not list it.**
  The create task waits up to 30 seconds for the wallet proxy
  (`initializeWalletProxy`), then shows "Failed to connect to your wallet.
  Please try again." with a Close button. Our edit would undo the wait, so it
  is removed, not ported.
- **The public `createWallet` is the same.** It still sends no key. The edit
  is the same text as for 3.51.4. `generateWalletIdempotencyKey` has the
  same body in `js-sdk-core` 0.79.5 and 0.81.0, so one account keeps one key
  across the upgrade.
- **`useWallets().ready` can turn true earlier.** External connectors now
  count as ready after 1.5 seconds, or at once when there are none. `ready`
  still needs the wallet proxy, so the gate of 2026-11-12 #2 still waits for
  the iframe.
- **No change** to the `createOnLogin` reader, the MFA wrappers, or the
  SIWS message text. `farcaster.mjs` differs only by a chunk hash.
  `docs/FARCASTER.md` names 3.52.1.
- **The dependencies that move are Privy's own pins.** `js-sdk-core` 0.81.0,
  `api-base` 2.1.1, `api-types` 0.25.0, `ethereum` 0.2.7, `routes` 0.5.3,
  `are-addresses-equal` 0.0.18. Privy's `viem` moves from 2.57.8 to 2.57.17.
  WalletConnect moves to 2.26.0, `styled-components` to 6.7.0, and `x402` is
  replaced by `@x402/core` and `@x402/evm`, which use zod 4.

The browser probe of 2026-11-11 was not run again. The fixes are Privy's
code, not ours, and `privySdkPatch.test.ts` checks that they are installed.

## 2026-11-30 — Owner: one exact line guards the dlx quarantine

The pnpm 12 PR (#659) sets `PNPM_CONFIG_MINIMUM_RELEASE_AGE: "4320"` in
`.github/workflows/deploy-pages.yml`. pnpm 12.23.0 still applies the
workspace quarantine to `pnpm dlx` inside the repo (measured), so this line
is a second guard for the wrangler deploy calls.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **`dev/check-pins.sh` (`dlx-age`) requires that line to be the only mention of the setting outside `pnpm-workspace.yaml`, with the workspace value. Any other mention fails, in any case or spelling.** | A check that parsed values let a second setting through in each of three review rounds: a step override, the lowercase and camelCase spellings, and a second value or an `-exclude` on the same line. An exact line needs no parsing. A second legitimate setting needs a check edit. | this PR |

## 2026-11-30 — Owner: pnpm in the image is pinned by a committed npm lockfile

Node 25 and later ship no Corepack, so the Node 26 PR (#660) needs another
way to put pnpm in the tools image. The review of #660 rejected `npm install`
followed by `npm audit signatures`: pnpm's install scripts ran before the
check, and the audit re-fetched the registry's answer instead of checking the
installed bytes.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **`dev/pnpm/package.json` and `dev/pnpm/package-lock.json` pin pnpm and each `@pnpm/exe.*` platform package by integrity hash. `dev/Dockerfile` installs them with `npm ci`.** | `npm ci --ignore-scripts` checks each tarball against the committed hash before it extracts it, and runs no install script. pnpm's own script only links the native binary from its `@pnpm/exe.*` package, so the image links that pinned binary itself (Luscha measured on #660 that pnpm needs no script). The trust anchor is a reviewed file in git, as `pnpm-lock.yaml` is for every other package. | this PR |
| **2** | **`dev/check-pins.sh` (`pnpm-npm`) holds the lock's pnpm version equal to `packageManager`, and each hash equal to the one pnpm records in the leading document of `pnpm-lock.yaml`.** | Two tools must agree on the bytes. A pnpm bump that moves one lockfile and not the other fails the gate. | this PR |
| **3** | **A pnpm bump regenerates the npm lock and checks its signatures** (`.claude/commands/update-deps.md`). | The signature and attestation check runs when the hash enters the repo, where a reviewer reads it, not at image build. | this PR |

## 2026-11-30 — Owner: an X gate refusal sits next to its button

Players pressed the "Check again" button many times and saw no change. The
refusal was in a notice at the top of the draft page, and the button was in the
footer. The owner (@lethaale): "the error message should be close to the CTA".

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A refusal with no remedy on the draft page shows in the footer, directly above the button.** These are `x_account_not_eligible` and `x_check_unavailable`. The top notice stays only for `x_not_linked` and `x_not_following`, because it holds the Connect X and Follow buttons. `DraftFooter` in `apps/web/src/pages/DraftPage.tsx`. | A player reads the reason where the player presses. On a phone, the top notice scrolls away while the footer stays. | this PR |
| **2** | **Each press of "Check my X account again" or "I followed" gets a reply in the footer: "Checked at <time>."** A failed request gets "We couldn't check your X account. Try again." The reply does not say whether the answer changed: the reason above it shows the current answer. `xRecheckReply` in `packages/core/src/identity.ts`. | A press with no visible reply looks broken. The time changes on each press, so the player sees that the check ran. | this PR |
| **3** | **The button reads "Check my X account again", not "Check again".** `xFollowBlock` in `packages/core/src/identity.ts` sets the label. It names no limit (2026-11-06, row 7). This supersedes the label in row 5 of 2026-11-06. | The owner: "check again is not readable". The new label says what the press checks. | this PR |

## 2026-12-01 — Owner: cross-spawn skips the quarantine, and pnpm 12.24.0 comes in the same PR

GitHub published GHSA-ghv9-86vm-4v8m (Critical) on 2026-12-01 at 02:58 UTC.
cross-spawn from 7.0.0 to before 7.1.0, and before 6.0.7, lets an argument run
a command when it spawns a batch file on Windows. `pnpm-lock.yaml` resolved 7.0.6 only through the
build of `apps/web`: `vite-plugin-pwa` > `workbox-build` > `glob` >
`foreground-child`. No build runs on Windows, so the exposure is none. The
advisory was not on the accepted list, so the audit lane failed every
signoff. The owner (@lethaale): "skip the quarantine for cross-spawn only",
and "pnpm 12.24 and cross spawn together in one PR".

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **`pnpm-workspace.yaml` excludes `cross-spawn@7.1.2`, and no other package or version, from `minimumReleaseAge`.** `minimumReleaseAge` stays 4320. Remove the entry after 2026-12-02 03:57 UTC, when 7.1.2 clears the 3-day window. | A version-specific entry admits no later cross-spawn release. 7.1.0 fixes this advisory but not GHSA-w3gc-668g-rf8f, which 7.1.1 fixes. 7.1.2 fixes a regression of 7.1.1 for batch files found in `PATH`. The published 7.1.2 tarball matches the GitHub source, and it adds no install script or dependency. | this PR |
| **2** | **The owner accepted the line's same-day hotfixes.** `.claude/commands/update-deps.md` defers such a line by default. | The fix closes a gate that fails every PR. Our build runs only on Linux, so a Windows regression cannot reach it. | this PR |
| **3** | **pnpm moves from 12.23.0 to 12.24.0 in the same PR.** `update-deps.md` puts `packageManager` out of scope for a deps pass. The owner chose this bump. 12.25.x waits for the quarantine, which ends on 2026-12-02 at 22:38 UTC. | 12.24.0 cleared the quarantine on 2026-11-29. It reads each tarball as npm does, or refuses it. When the npm lock was regenerated, `npm audit signatures` found a signature and an attestation on pnpm and its binary, for x64 and arm64. The image build checks only the committed hashes (2026-11-30, "pnpm in the image is pinned by a committed npm lockfile", row 3). | this PR |

## 2026-12-01 — Owner: the scheduler alerts when USDC blacklists the fee recipient

The Gateway pays the owner fee to `feeRecipient` inside each paid join and
each PRO purchase (`applyLeague`, `applyLeagueV2`, `buyPRO`). Circle can
blacklist an address on USDC. Then each of those transfers reverts, so every
paid join and every PRO purchase fails for every player. The player sends
these transactions from the browser, and the web reports no reverted
transaction to Sentry. Issue #304 asks for a pull-based fee in a later Gateway
upgrade. The owner asked for detection first.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The signer health pass also reads `feeRecipient()` and `paymentToken()` from the Gateway, then the token's `isBlacklisted(feeRecipient)`. On `true` it sends one Sentry event with the fingerprint `fee-recipient-blacklisted` and the tag `fee_recipient: blacklisted`.** `feeRecipientCheck` in `apps/api/scheduler/feerecipient.go`. | The fix is one `setFeeRecipient` call from the admin Safe. The cost of the outage is the time until someone knows. | this PR |
| **2** | **The check runs in the `signer_health` job, every 5 minutes, next to the runway check. A failed read in either check fails the run, and both checks run on every pass.** | The job already reads the Base chain every 5 minutes and has a cron monitor. A separate job would add a monitor and no coverage. Production and the test box both have a signer. | this PR |
| **3** | **`isBlacklisted` is a FiatToken view, not ERC-20. A token that reverts on it or does not answer one ABI bool is "unsupported": the check logs one line per process and sends no event.** The view lives in a one-function ABI in the scheduler, not in `erc20.abi`. | Base mainnet and Base Sepolia USDC both answer it (checked 2026-12-01). The local stack's `MockFiatToken` does not, and it must not fail the job every 5 minutes. | this PR |
| **4** | **The `backend` workflow "Fee recipient blacklisted" pages on every event with the tag and repeats every hour** (`deploy/sentry/provision.sh`). | A first-seen workflow notifies once per issue. The outage lasts until the Safe acts, so the page repeats like "Signer runway critical". | this PR |
| **5** | **Solana is out of scope.** A frozen fee token account on Solana has no check yet. | The request named the Base Gateway. | follow-up |

## 2026-12-01 — Owner: a Monitor failures workflow holds the uptime detectors of its environment only

On 2026-12-01 the prod `create` run of `provision-sentry` (Actions run
46641885265) added the 4 testnet uptime detectors (2682725 to 2682728) to
"Monitor failures (mainnet)" (1501378). The test run on 2026-11-21 had added
the 4 mainnet uptime detectors (2159265, 2159266, 2159267, 2159270) to "Monitor
failures (testnet)" (1501925). The cause: `deploy/sentry/provision.sh` attached
every cron and uptime detector of the org to each environment's workflow. A
workflow filters on its environment, and an uptime issue carries the
environment of its detector. Thus a detector of the other environment never
notifies there. It only hides which workflow notifies for which check. These
facts were read from the Sentry API on 2026-12-01.

Both workflows send to the one Discord channel (integration 506126). The owner
said on 2026-12-01 that this one webhook serves errors and uptime. 1501925 already held the 4 testnet uptime detectors, so a
testnet outage notifies through it. No testnet outage has happened since
2026-11-16, so no notification has proved it.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **"Monitor failures (`<environment>`)" holds every cron detector, and each uptime detector whose `config.environment` is that environment or empty.** A workflow with the bare name has no environment and holds every detector. | One cron monitor serves every environment, so its detector has no environment. An uptime check probes one host, and its detector has the environment of that host. Sentry's own uptime detector 2198082 has no environment. | this PR |
| **2** | **`--reconcile` removes each uptime detector of another environment from the workflow. A run without `--reconcile` reports it as drift and changes nothing.** The script never removes an id that is not a detector of the org. | `create` must not take anything away from an object that exists. A person can attach a detector in the dashboard, and the script cannot know why. | this PR |
| **3** | **The run stops before its first call when `LF_UPTIME_ENVIRONMENT` differs from `LF_ALERT_ENVIRONMENT`. `LF_UPTIME_ENVIRONMENT` defaults to `LF_ALERT_ENVIRONMENT`.** | Under rows 1 and 2, the uptime checks of such a run go to no workflow and notify nobody. `provision-sentry.yml` sets both to the same value. | this PR |

## 2026-12-01 — Owner: card purchases come back, with Transak

The owner: "Transak onramping finally works again." The owner asked to revert
PR #641 and PR #645.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The API opens a euro-area purchase in `eur` again, from `CF-IPCountry`, and retries a refused replay once in the other currency.** 2026-10-07 rows 1 to 3 apply again. This supersedes 2026-11-25 #1. | Transak works again for European players, so an `eur` session can go to Transak. | this PR |
| **2** | **Production and test set `card.enabled: true` again.** 2026-11-06 row 1 applies again. This supersedes 2026-11-26 rows 1 and 3. Row 2 stays in force: a purchase stays readable whenever `card.enabled` is `false`. | The owner's call. | this PR |
| **3** | **Production changes at the next API deploy from the `prod` branch.** A merge to `main` deploys test. | `deploy-api.yml` deploys `main` to test and `prod` to production. | open until the prod deploy |

## 2026-12-01 — Owner: a finished league's card shows the result and claims in place

The owner: "Now I see my completed leagues. For each one I must click Reveal
winners, go to another page, see that I did not win, and go back home." The
owner asked for the final position on the card, a View button for the final
standings, and a Claim button that claims on that page. Claim is disabled when
the player has nothing to claim. The owner called the claim the climax of
League.fun. It must feel like a scratch-card win, and the player must be able
to share it on X.

The owner chose each option below on 2026-12-01.

| # | Decision | Reason, and where it lives | Status |
|---|---|---|---|
| **1** | **The card shows "Final position" (`#2/40`) and a "Result": Prize to claim, Claimed, Paying out, or No prize. It does not show the amount.** | The rank costs the card's own leaderboard read, which a running league already pays (`useStanding` in `apps/web/src/components/LeagueCard.tsx`). The result comes from the account's reward list, with no request per card (`completedPrize` in `packages/core/src/completedLeague.ts`). The card's Claim and the dashboard's keep rule (2026-09-07 #2) read one predicate, `owesMoney`: not claimed and more than zero. Any owed row of a league wins over a claimed one, because the list can hold a row per wallet. A zero-amount row no longer keeps a league on the grid, because it owes nothing. The amount stays under the reveal's foil (row 4). | this PR |
| **2** | **The card's final position counts as the reveal.** The card records it when the position and a settled result (No prize, Prize to claim or Claimed) paint on screen. It does not record while the prize is paying out or the reward list is unknown: with no reward row yet, the record would hide a winner's card. The reveal sheet follows the same rule. Before finalization the standings are a live recompute, so a card can read a provisional "No prize" and record. If finalization then pays the player, the reward row brings the card back (2026-09-07, "A card revealed before distribution returns"). A lost league leaves the dashboard on the next visit. Cards that the page view has shown stay until then. | The owner chose this over a Dismiss button and over the 2026-09-07 rule, which cost one click per lost league. Completed is the last section, so the card records only when its row is on screen (`IntersectionObserver`). The `keep` argument of `visibleCompletedLeagues` holds the shown cards, so a card does not vanish while the player reads it. An unclaimed prize still keeps its card (2026-09-07 #2). | this PR |
| **3** | **View and Claim open the same winners reveal over the dashboard (`/leagues?reveal=<id>`).** Claim is a link while the prize is owed, or while the reward list is unknown. It is a disabled button otherwise, and the Result beside it says why. A cancelled league keeps its one "Claim refund" link to `/rewards`. | The owner chose the in-place sheet over a claim inside the card. The reveal already holds the final standings and the one claim implementation (invariant 6), so View needs no second leaderboard. `LeagueRevealSheet` is the one container, mounted by league detail and by `DashboardReveal`. The dashboard loads it lazily, because `LeaguesPage` is on first paint. A failed reward read must not lock a winner out, so an unknown list keeps Claim live. `/leagues/:id?reveal=1`, the notification target, does not change. **The sheet reads one wallet's row per league, and the card reads the account's list, which holds a row per wallet. When the sheet's own claim pays nothing, because its row reads claimed or it finds no prize, and the list still owes a prize from this league, the sheet adds a link to Rewards, which pays each wallet.** `owedBeyondReveal` in `packages/core/src/completedLeague.ts` decides it. The owner chose the link over a rework of the sheet's source (2026-12-01, PR #672 review). | this PR |
| **4** | **An unclaimed prize opens under a silver scratch foil.** The player scratches half of it away, or presses "Reveal your prize". Then the amount counts up and confetti falls. A second burst falls when the claim's receipt arrives, never on the press. | The owner chose the scratch step over a celebration with no scratch. The footer's button is the plain path for a keyboard, a screen reader, and reduced motion; reduced motion skips the count-up and the confetti. The foil also hides the player's own payout in the standings, and the claim button, which names the amount, appears only after the foil. The foil's latch is per tab, in memory (`lib/uncoveredPrizes.ts`). The drawing is canvas in `lib/celebration.ts`, because invariant 3 bans inline styles, and its colors are existing tokens. | this PR |
| **5** | **"Share on X" opens X's compose page with the rank, the prize when there is one, and the league's link.** It shows in the reveal once the foil is off, and on the claim receipt. | Nothing shared a result on X before. The profile's PnL card is an image to download. The league link unfurls through `apps/web/edge/pageMeta.ts`. The mini app has no new tab, so there the host opens the link. `leagueResultShareUrl` and `xPostUrl` in `packages/core`. | this PR |

## 2026-12-01 — Owner: a claim in flight survives the surface that started it

A claim's progress lived in the component that started it. A player who left
that surface mid-claim and came back got a new one with a live Claim. The
contract still reads the undrained balance until the first transaction
confirms, so the preflight passed and a second claim went out. It cannot pay
twice: a repeat `Gateway.claim()` reverts `NothingToClaim`, and a Merkle or
Solana run skips claimed leaves. It costs a failed transaction, its fee, and a
confusing second prompt. The PR #672 review found this, and the owner asked
for a separate PR.

| # | Decision | Reason, and where it lives | Status |
|---|---|---|---|
| **1** | **Core holds the claims in flight in this app session, one per kind, chain and wallet. A second claim on a key in flight fails with `in_flight` before its preflight, so it sends nothing.** | The registry outlives every surface. `runGuardedClaim` in `packages/core/src/claimFlight.ts` wraps the legacy claim (`useClaim`), the claim card (`useChainClaim`) and the Solana referral claim (`useSolanaReferralClaim`). `in_flight` is retryable: the next press after the first claim lands is a normal claim. | this PR |
| **2** | **While its key is held, every claim surface for that wallet shows the claim as busy, the one that started it included.** The claim notice offers no retry, and does not say "Nothing was sent", for a failure that may have broadcast. Every claim surface renders the notice, the Solana referral card included. | `useClaimFlight` reads the registry into each hook's `busy`, so the button shows "Claiming…" and stays disabled until the claim settles or its hold ends. `ClaimErrorNotice` reads `mayHaveBroadcast`: a claim card's failure stays retryable for later, but a retry during the hold only answers "still confirming". | this PR |
| **3** | **A legacy prize claim and a Base claim card on one wallet share one key.** | The card's run also pays the wallet's legacy accumulator (`runChainClaim`), so the two must not run at once. Both keys use the CAIP-2 chain id. A referral claim has its own key. | this PR |
| **4** | **A failure that may have broadcast holds the key for 10 minutes.** The error says so itself: `ClaimError.mayHaveBroadcast`. A legacy failure sets it when it is not retryable. A claim card or Solana referral failure takes it from the host's `nonRetryable`, and it stays retryable for the button. A preflight failure releases the key at once. | A send that may have gone out can still be pending, and the balance or the leaf bits still read unpaid, so a release at once would let a remounted surface send again. An RPC error after a broadcast is kind `unknown`, not `timeout`, so the guard reads the flag and not the kind. Ten minutes lets a slow transaction land or drop; a dropped one does not lock the wallet until a reload (`BROADCAST_HOLD_MS`). | this PR |
| **5** | **The registry is memory, not storage. A reload clears it.** | A stored latch would need a key per account and a rule for a latch that never clears. Neither is worth it for a failed transaction's fee. | this PR |

## 2026-12-02 — Owner: the repost poll searches from its mark, and the test box searches every hour

twitterapi.io usage for the 30 days to 2026-12-02 was 636,704 credits. The
repost poll's `GET /twitter/user/last_tweets` spent 434,160 of them (68%). The
spend started on 2026-11-21, when the poll went live. Each poll bills a full
page of 20 posts, about 300 credits, on both boxes every 15 minutes. That is
about 57,600 credits a day. @Leaguedotfun posts about once every 2 or 3 days,
so almost every poll paid for posts it had already seen. The owner asked to
cut the waste and chose two changes: "option 1, yes" and "option 3 for
testnet one poll every hour".

A live call on 2026-12-02 confirmed the search endpoint. `GET
/twitter/tweet/advanced_search` answers with top-level `tweets`, `has_next_page`
and `next_cursor`, and no status envelope. `since_id` excludes the given ID.
A search with nothing new answers HTTP 200 with an empty `tweets`. The vendor
bills 15 credits per post returned, with a 15-credit minimum per call.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The poll sends `GET /twitter/tweet/advanced_search` with `query=from:Leaguedotfun -filter:replies -filter:nativeretweets since_id:<mark - 1>` and `queryType=Latest`.** The mark is the highest tweet ID that the poll has seen (`repost_posts.polled`). An admin's post does not move the mark until the poll sees it. With no mark, the query has no `since_id`. The client still skips replies and reposts, and a quote still counts. This supersedes the endpoint in 2026-11-21 row 21. | A poll with nothing new costs the 15-credit minimum instead of about 300 credits. The prod box then spends about 1,440 credits a day. The timeline endpoint has no `since_id`. Native reposts come back without `-filter:nativeretweets`, and the vendor bills each one on every poll, because the mark moves only with an own post. A live search on 2026-12-02 with the operator dropped the 2 reposts and kept the 6 own posts. The operator is X search syntax; the vendor does not document it. A quote is not a native repost. | this PR |
| **2** | **The search starts one below an anchor post, so the anchor comes back. The anchor is the mark. When the anchor does not come back, the poll reads the newest page once. An empty page fails the run. A page that holds the anchor fails the run too, because the `since_id` search is then broken. Otherwise the anchor was deleted, and the newest surviving post at or below the mark becomes the anchor, in memory. With no mark, an empty page fails the run.** | An empty search looks the same as "no new post". Without the anchor, a broken query or an account hidden from search would check in green forever. The anchor costs nothing extra under the 15-credit minimum. A failed run goes to the cron monitor, which pages after two. A Sentry warning would notify only once: the `backend` project never resolves an issue, and a deleted post is routine. A re-anchor costs one page, at most 300 credits, after a delete or a restart. | this PR |
| **3** | **`repost.poll_interval` in `config.yaml` sets how often a box searches: `15m` on prod, `1h` on test.** It must be a whole number of 15 minutes; the scheduler refuses another value at boot. Empty means 15 minutes. | The test box shares the twitterapi.io account with prod. | this PR |
| **4** | **The ticker still fires every 15 minutes on both boxes, and every tick checks in to `scheduler-repost-poll`. A tick between two good searches checks in ok. A failed search is retried on the next tick.** | One Sentry cron monitor has one schedule for every environment (2026-11-21 row 21). With the retry, one blip fails one check-in, as on prod, and the monitor's threshold of two failed check-ins pages only on a lasting failure. A retry after a blip costs the 15-credit minimum. While the search stays blind or `since_id` stays broken, each tick retries and also bills the newest page, at most 300 credits, and the monitor pages. | this PR |

## 2026-12-02 — Owner: remove the PostgreSQL upgrade command and its test

Both boxes have run PostgreSQL 18.7 since 2026-11-16 (test at 16:09 UTC, prod
at 19:38 UTC). `dev/pg-upgrade-test.sh` drove `dev/deploy/lf-pg-upgrade`
against real 14 and 18 servers. A signoff ran it whenever a diff touched
`dev/ci-local.sh`, `deploy/` or the schema. It took about 18 minutes, and it
failed under host contention on 2026-12-02. The owner: "remove the upgrade
test, it's not actually needed, it's already upgraded". The owner chose to
remove the command and the test together.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The repo no longer holds `dev/deploy/lf-pg-upgrade` or `dev/pg-upgrade-test.sh`. The signoff loses the `PG_UPGRADE` gate, and `dev/check-pins.sh` loses its `pg-target` check.** | No box runs 14. A command with no test would drift from `lf-deploy` and the compose files with nothing to catch it. | this PR |
| **2** | **The `.env` selector keys (`LF_DB_TAG`, `LF_DB_MOUNT`, `LF_DB_VOLUME`) and their checks in `lf-deploy` and `dev/check-pins.sh` stay.** | Both boxes select 18.7 through them today. Their removal changes what a box runs, so it is its own change. | as built |
| **3** | **`lf-deploy` keeps its `flock` and its `.maintenance` refusal. Only its comments and one message change.** | Both still guard a manual operation on a box. A box keeps its current `lf-deploy` until the next copy. | this PR |
| **4** | **A future major upgrade needs a new procedure.** Git history holds the old command and `docs/DEPLOY-RUNBOOK.md` §15. | A 14-to-18 command does not fit 18-to-19 without changes. | open |
| **5** | **`dev/deploy-db-guard-test.sh` keeps the checks of the kept guards, and it runs on every signoff.** It runs `lf-deploy` with a docker shim against the `deploy/prod` and `deploy/test` compose files. A payload with no selector, a selected volume that does not back `db`, a partial selector, a selection with no `jq`, a `.maintenance` file and an orphan that holds the lock each stop the deploy. A deploy with the selection, and one with no `LF_DB_VOLUME`, keeps `.env` and the `db` config hash. A merge keeps the `db` and `db-backup` config hash of the three compose files, with no `.env` and with the selection. | `dev/pg-upgrade-test.sh` held these checks, so its removal removed them. The resolution uses the real compose CLI and needs no daemon and no database server, so the test takes about 5 seconds. A change that means to restart the database changes this test in the same PR. | this PR |

## 2026-12-03 — Owner: bot players fill XP-only leagues

The owner (Davide) wants each league to have rivals while the player base is
small. An operator sets a number of bots for one league in the admin panel.
The setting is per competition and carries a game mode, so FLY HIGH and The
Arcade can use it when their bot runners exist. Lethale signs off the pull
request.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A bot is a `users` row whose `privy_user_id` starts with `lfbot:`.** `models.IsBotUserID` and the SQL literal `models.BotUserIDLike` are the one test. Only the bot service writes the prefix. | A Privy DID starts with `did:privy:`, so no real player can hold the prefix. A marker that only the server can set is the whitelist. | this PR |
| **2** | **A bot never touches the chain.** It joins by a direct `league_participants` row with no voucher, no `applyLeague` and no gas. Its `wallet_address` is derived from its DID, and nobody holds the key. | Bot wallets with keys need key custody and gas, and a funder wallet on BaseScan shows every bot. | this PR |
| **3** | **A bot skips the X follow gate, the 100 XP gate and the Discord gate, because none of the join path runs for it.** Real players keep every gate. | The gates stop fake accounts from outside. A bot is an account the server made. | this PR |
| **4** | **Bots go only into XP-only leagues: free, public, with no sponsor, no requested sponsor and an empty prize pool.** A Discord-gated, hidden, cancelled or closed league refuses a raise. So does a league with fewer than 5 coins, or with less than 2 minutes of enrollment left. | No bot stands between a real player and money. A bot cannot pick a team from fewer than 5 coins. The join tick runs each minute, so a later join can miss the window. | this PR |
| **5** | **Every payout drops bot rows and re-ranks the real players among themselves.** `distribution.OnChainRows` runs in `distributeLeague` and in `prizeRows`. The leaderboard prices its payout column the same way, so a bot row shows 0. | The Gateway knows no bot address. A payout that names one reverts or pays an address nobody holds. If XP ever turns into value, the first real player takes the prize. | this PR |
| **6** | **A bot scores like any player and can win.** Its XP comes from the scoring engine, from the team it picked. There is no simulated XP and no cap. | The leagues pay XP only, which has no money value. | this PR |
| **7** | **The app does not tell players which accounts are bots. Only the admin panel marks them.** ~~Players are not told which accounts are bots.~~ The public API sends each player's user id, and a bot's id starts with `lfbot:`, so a client that reads the JSON can tell. Lethale accepted this in review on 2026-12-03 over masking the ids. | The owner's call: the prize is XP only. Hiding the prefix needs a second bot marker on the money path, or a new public id for every player. | owner |
| **8** | **A bot name follows the style of real usernames.** The draw measures the newest 5,000 real names: the share of sign-up defaults, the word fragments of custom names, case, `_` and digits. A name equal to an existing name, or one edit away from it, is refused. | A bot must read like the players beside it, and must not pass for a real player. | this PR |
| **9** | **A bot never gets an X handle.** | Any invented handle can be a real person's X account. | this PR |
| **10** | **Each bot is a new account with 0 XP when it is created. A later raise reuses a bot that is not in the league before it creates one.** | A real player builds a history across leagues. A one-off account per league fills the global table with dead accounts. | this PR |
| **11** | **Each bot has one of five styles, fixed by a hash of its DID: favorite, contrarian, momentum, random or loyal.** It picks a captain, 4 players and 0 to 2 shorts, with noise. In one league the picker tries 40 draws for a team that no other bot holds and a captain that leads at most 15% of the bots, rounded up, with a floor of 2. A short coin list can make both rules impossible, and the bot then keeps a team that breaks one. | Identical or clustered teams show players that they face bots. A join must not fail on a rule a real player does not follow. | this PR |
| **12** | **Bots join at spread-out times inside the enrollment window: 30% early, 50% even, 20% late.** The scheduler writes each join when its time comes, and the bot picks its team then, so it sees the picks made before it. When less than 3.5 minutes of the window are left, every join is due at once. | Real players join in a burst, a trickle and a rush. | this PR |
| **13** | **A lower count removes bots that have not joined first, latest first. A joined bot can be removed only before the league starts.** A save sends the bot count the operator saw. It locks the allocation row and checks the entries against that count. A join stamps its entry, matched on its join time, before it writes the participant row. A save from a stale read answers 409 `bots_changed`. | After the start a bot is in a match, and removing it breaks the round. The panel and the join tick are two processes. Without the checks, a bot removed during its join stays in the league with no entry, and no endpoint can remove it. | this PR |
| **14** | **Bots change no team after they join.** | A swap writes price segments through `UpdateTeamAtomic`. It is a follow-up, not part of this change. | open |
| **15** | **KPI metrics and the wallet sync leave bots out.** Notifications still reach a bot's inbox, and nobody reads it. | A bot is not a user to count. | this PR |
| **16** | **The admin Sponsor action refuses a league that holds bots, planned or joined, on Base and on Solana.** The operator removes the bots first, which works only before the start. A wallet outside the panel can still call the public `sponsorLeague` on the contract, and no API check stops it. Row 5's payout re-rank then keeps the money away from bots. | A sponsored league pays money. A bot that plays matches in it can cost a real player match points. Lethale chose the refusal in review on 2026-12-03. | owner |

## 2026-12-03 — Owner: a lead shows the league as upcoming, and the announcement waits for open

A scheduled league with a lead never showed under **Upcoming**: the
scheduler created it when enrollment opened. PR #684 creates it one lead
early. Every announcement says the league is joinable now ("A new league is
joinable", "CLICK AND JOIN NOW"), so an announcement at creation would send
players to a league that refuses their join.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The scheduler creates a league one lead before enrollment opens. It shows under Upcoming and refuses joins until enrollment opens.** | Players see the next league before they can join it. | this PR |
| **2** | **Every league is announced once, when enrollment opens. The lead does not move the announcement.** `leagues.announce_at` is no longer written or read. | The owner chose this over announcing early with new "opens at" text. The announcement is claimed once, so an early one is never repeated at open. | this PR |
| **3** | **The admin field reads "Upcoming before open". The column keeps its name, `announce_lead_ns`.** | A rename needs a migration and changes the API field for no change in behavior. | this PR |

## 2026-12-03 — Owner: the profile always shows the name switch

The switch from the 2026-11-26 entry "a player chooses the X handle or the
username" was hidden in three cases. The X account was not linked, X shared
no handle, or the username was never chosen. A player in those cases could
not find the choice.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | ~~**The X row of the profile always shows the switch "Show my X handle as my name".**~~ **Superseded 2026-12-04** — see "the X handle as the name is opt-in" below: Edit profile shows the switch, under the username field. It is disabled until X is linked, the API has stored the handle, and the username is chosen. A line under the switch names what is missing. ~~The checked state and the status line show the name that `displayIdentity` picks from the stored profile.~~ The checked state shows the name that `displayIdentity` picks from the draft. ~~`XLinkRow` in `apps/web/src/pages/ProfilePage.tsx`.~~ `nameSwitchState` in `apps/web/src/components/EditProfileModal.tsx`. | The owner: the player must always see the choice in the profile settings. | this PR |

## 2026-12-04 — Owner: a schedule can plant bots on each minted league

An XP-only schedule such as XP Rush mints every period. Setting bots on each
minted league by hand does not scale. The operator asked for the same bot
count on the schedule itself.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **`scheduled_jobs.bot_count` is how many bots each minted league should hold.** 0 means none. The admin schedules form edits it. The same 0..500 bound as `bot_allocations.target_count`. | Entry fee, sponsor, Discord and the rest already live on the schedule and copy at mint. Bot count is the same kind of default. | this PR |
| **2** | **A non-zero count is refused unless the schedule is XP-only: entry fee 0, sponsor seed 0, and no Discord gate.** | Same rule as the league bot panel (2026-12-03 #4): no bot stands between a real player and money, and a bot cannot hold a Discord role. | this PR |
| **3** | **The scheduler applies the count when the league is confirmed on chain** (`promoteLeague` → `applyScheduledBots`). Best-effort: a failure is logged and the league stays live. An existing allocation is left alone. The league detail Bot players card still edits one league. | Bots already require a live on-chain league. Confirm is the one place Base and Solana promotion share. | this PR |

## 2026-12-04 — Owner: the X handle as the name is opt-in

The owner moved the switch "Show my X handle as my name" into Edit profile,
under the username, and set it to off by default. This replaces the default
in row 1 of the 2026-11-26 entry "a player chooses the X handle or the
username". It also moves the switch from row 1 of the 2026-12-03 entry "the
profile always shows the name switch".

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The switch "Show my X handle as my name" sits in Edit profile, directly under the username field.** The X row of Connected accounts keeps the link and a status line that points to Edit profile. The switch is disabled with a hint on the same terms as before. A username typed in the modal counts as chosen at once. `nameSwitchState` in `apps/web/src/components/EditProfileModal.tsx`. | The owner: the name choice belongs next to the name. | this PR |
| **2** | **The switch is off by default: `users.prefers_username` defaults to `true`.** A new account is created with it set. | The owner: the player opts in to show the handle. | this PR |
| **3** | **Every existing account is set to the username.** Migration `061_x_handle_name_opt_in.sql` sets `prefers_username` to `true` on every row. A player who chose the handle before turns the switch on again. | The owner chose "off for all" over "off for new accounts only". The column cannot tell a choice from the old default. | this PR |
| **4** | **A username that was never chosen still does not win over the handle.** Such a player is shown by the X handle, and the switch shows on and locked. | Unchanged from 2026-11-26 row 1: a DID is never a name. | this PR |

## 2026-12-08 — Owner: serde_json 1.0.157 skips the quarantine

RustSec published RUSTSEC-2026-0659 on 2026-12-06. serde_json 1.0.105 to
1.0.155 can build a non-UTF-8 error message when it deserializes JSON text
into a map with a `bool` key. It was not on the accepted list of
`dev/check-rust-advisories.sh`, so the Rust gate failed every signoff. No code
here deserializes into a bool-keyed map, and the program never links
serde_json. The owner (@lethaale): "just update serde_json".

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **`packages/solana/Cargo.lock` moves serde_json from 1.0.151 to 1.0.157.** The Rust gate no longer accepts RUSTSEC-2026-0649, 0650 or 0659. | 1.0.157 fixes all three. The owner chose the update over a fourth accepted id. | this PR |
| **2** | **The owner accepted the line's same-day hotfixes.** 1.0.155, 1.0.156 and 1.0.157 shipped on 2026-12-06 and 2026-12-07. The update-deps quarantine and margin defer such a line until 2026-12-11 03:08 UTC. | The fix closes a gate that fails every PR. serde_json runs only in host builds and in the Anchor IDL proc-macro, not in the program. | this PR |
| **3** | **`programs/leaguefun-solana` drops its `serde_json` dev-dependency.** | No test or source file uses it. | this PR |

## 2026-12-08 — The decorative loops tick in steps, and controls drop their blur

The owner found the Android app sluggish on a Seeker (120 Hz, 3x density).
Chrome DevTools on the device showed GPU work, not script, as the cost. The
measurements are for `/leagues`, idle for 3 seconds and during a scroll.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **`--lf-anim-drift` ticks in 132 steps and `--lf-anim-breathe` in 24 steps per half cycle.** The motion of 2026-09-11 stays. Each drift step moves the cover by about 0.2px. `apps/web/src/index.css`. | A smooth infinite loop under the glass panes redraws the screen at 120 Hz. Idle GPU time fell from 1535 ms to 366 ms in 3 seconds. | this PR |
| **2** | **The hero stat tiles, the `scrim` badge, the `soft` button and the section pills on the leagues page have no backdrop filter.** Their fills are unchanged. | 2026-09-11 #1 already keeps controls flat. These had drifted from it. Scroll GPU time fell by about 18%. | this PR |
| **3** | **Panels keep their blur.** Removing the blur from every pane in `main` cut scroll GPU time from 2000 ms to 700 ms. | The liquid glass is the owner's call (2026-09-11). Asked on 2026-12-08, the owner chose to keep it on every device. | owner, 2026-12-08 |

## 2026-12-08 — Owner: League.fun is a skill game; no in-app account deletion yet

The dApp Store submission needs a terms of use page and a position on paid
leagues. The owner answered both on 2026-12-08.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **League.fun is a skill game. It is not gambling and not a prize draw.** The terms of use (`apps/docs/terms.md`, `https://docs.league.fun/terms`) state this position and the reasons: the player's decisions set the result, players compete against each other, and League.fun sets no odds. The store listing uses the same words. | The owner: "non è un gioco a soldi o gioco a premi, viene definito come skill game." | this PR |
| **2** | **No in-app account deletion for now.** A player asks for deletion by email, as the privacy policy and the terms say. If the dApp Store review asks for an in-app path, build it then. | The owner: "per ora non mettiamola questa feature, se viene espressamente richiesta allora si." | this PR |

## 2026-12-08 — Owner: the compose defaults name PostgreSQL 18

Both boxes have run PostgreSQL 18.7 since 2026-11-16, but each compose file
still defaulted to the 14 server. A box that lost its `.env` would start
18.7 against no data, or 14.24 against the old volume. The 2026-12-08 health
check found the gap. The owner: "Postgres version default => set to 18".

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **Each default names what its box selects: tag `18.7`, mount `/var/lib/postgresql`, and volume `db-data-pg18` on test or `v2-db-data-pg18` on prod.** `apps/api/compose.yaml` takes the test values. The owner read both boxes' `.env` on 2026-12-08. | A box without its `.env` then runs the same database. The selection in `.env` overrides each default, so a merge restarts no database. | this PR |
| **2** | **`dev/check-pins.sh` requires major 18 in the box files.** | Every box runs 18. A new major refuses an old volume, so the default moves only with a box upgrade. | this PR |
| **3** | **`dev/deploy-db-guard-test.sh` checks that, with no `.env`, each compose file resolves to the same `db` hash and volume names as its box's selection.** The merge check keeps only the selection shape. | `compose config --hash` leaves out a volume's top-level `name:`, so the volume names are compared too. A mutation of the tag, the mount or the volume each fails the check. | this PR |
| **4** | **The `.env` selector keys stay** (2026-12-02 row 2). | Their removal changes what a box runs, so it is its own change. | as built |

## 2026-12-08 — Owner: sign in with the Seeker wallet

The owner asked for a login with the phone's own wallet on a Seeker ("should
we just use MWA?"). Fable, Grok and Neon reviewed the plan. Mobile Wallet
Adapter (MWA) adds the phone's wallet to the Wallet Standard list that Privy
already reads (2026-10-14, all leagues #3).

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | ~~**The Seeker wallet is a login only.** It does not sign game actions and does not pay.~~ The Seeker wallet does not sign game actions. The League.fun wallets sign (2026-10-12 #1). It can pay a deposit (2026-12-08, Solana "Pay from your wallet"). | ~~A brought Solana wallet is a login only today: "Pay from your wallet" and the linked-wallet list are EVM only.~~ The owner asked for a deposit from the Seeker wallet without leaving the app. | this PR; amended by the next entry |
| **2** | **MWA registers on Android only, outside the Farcaster mini app, and never on the local stack.** It asks for `solana:devnet` on the test box and `solana:mainnet` on league.fun. No desktop QR wallet. `apps/web/src/host/seekerWallet.ts`. | Only Android has a local MWA wallet. A desktop QR flow needs a relay and is a separate decision. | this PR |
| **3** | **MWA loads beside the Privy chunk, and Privy waits for it.** A failure is reported and costs the Seeker wallet, not the login. | A wallet registered after Privy's modal opened could miss the first tap. The package (lit, qrcode, `@solana/kit` 8) stays out of first paint and out of the precache. | this PR |
| **4** | **The other wallets stay on Android.** MetaMask, Coinbase and Rainbow still show. | Hiding them would lock out Android players who sign in with an EVM wallet. | this PR |

## 2026-12-08 — Owner: "Pay from your wallet" on Solana

The owner wants the Seeker to work like MetaMask. The phone's wallet is the
login, and the two League.fun wallets sign. The owner asked one more thing:
"if I have USDCs on my seeker is there a way to move them to my league sol
wallet without leaving the app?" This is the unbuilt Solana step of
`docs/plans/2026-10-12-one-wallet-model.md` §2.2. Fable, Grok and Neon reviewed
the plan.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **A brought Solana wallet can send USDC to the League.fun Solana wallet.** This is the only transaction it signs. It never signs a join, a create or a claim. | The owner: "There's never any signing involved from the seeker", with this deposit as the one exception. | this PR |
| **2** | **The API builds the transfer at `POST /users/self/solana/deposit`, and core checks it (D4).** The transfer may create the League.fun wallet's USDC account first, with the create-idempotent instruction only. | The same split as the withdraw. A plain create fails when the account appears between the build and the send. | this PR |
| **3** | **The API reads the wallet roles from Privy only, and refuses when Privy does not answer.** `from` must be linked, not managed and not imported. `to` must be the managed wallet at HD index 0. | The stored wallet list cannot tell a managed wallet from a brought one. A fallback to it could let a managed wallet sign as a brought one. | this PR |
| **4** | **The brought wallet pays the fee and any rent in SOL. Privy never sponsors this send.** Core checks the SOL before the player taps: the fee, the rent of a new account less what its address already holds, and the wallet's own rent-exempt minimum. Core refuses a deposit with a compute budget, so the fee is the signature fee only. The copy never says "no network fee" on Solana. | A sponsor would pay for a wallet League.fun does not own. A priority fee would charge the wallet more than core checked and showed. | this PR |
| **5** | **The deposit panel offers it outside a join only.** A Solana join's shortfall shows receive and the card. | The Base join top-up resumes the join after the payment. A Solana version of that is a separate change. | this PR |
| **6** | **Core prepares and checks the transfer before the tap. The tap makes one RPC call, for the blockhash, and then opens the wallet.** The transfer leaves out the lookup tables, so the tap does not fetch them. The wallet signs, and the app sends the signed bytes. A wallet that cannot only sign sends the transfer itself. | A mobile wallet opens only from a user gesture, which lasts about 5 seconds in Chrome. A blockhash fetched before the tap could expire while the player reads. One send path keeps the confirmation the same as every other Solana send. | this PR |
| **7** | **A send failure that may have sent money blocks a new payment from that wallet for two minutes.** The block is in browser storage, by account and wallet, and is written before the wallet opens. So a send in flight, a reload, another tab, leaving the view or closing the dialog does not clear it. The check, the record and the outcome happen inside a browser lock for that wallet, and a tab that finds the lock taken opens no wallet. A browser that cannot store the block opens no wallet, because another tab could not see the send. One limit remains: a browser without Web Locks can let two tabs that tap at the same moment both send. A declined prompt (MWA code -3 at any depth), a refusal before the tap, and an RPC preflight refusal of bytes only the app holds block nothing. MWA code -4 always blocks, whatever the wallet's text says. | A transfer resent is money sent twice. Two minutes is longer than a blockhash lives, so after it the first transfer has landed or never will. The Base "Pay from your wallet" keeps its record in storage and takes the same lock. | this PR |

## 2026-12-09 — The page scrolls on the compositor, and a pane inside a pane does not blur again

The owner still found scrolling in the Android app laggy after the
2026-12-08 changes, and asked for smooth scrolling. The test used a Seeker
with Chrome 158 and real touch swipes (`adb shell input swipe`). Chrome's
frame reports in a DevTools trace gave the scroll thread and each frame's
outcome. "Dropped" counts frames that Chrome dropped or presented only in
part while the page scrolled.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The shell draws the ambient light as a `fixed` layer at `-z-10`, not as a fixed background attachment** (`Layout.tsx`). The light looks the same. `compositorScroll.test.ts` fails on `bg-fixed` or a fixed background attachment in `apps/web`, `packages/ui` or `packages/tokens`. | Chrome scrolls a page with a fixed background attachment on the main thread. Every scroll frame then waits for script and layout. Dropped frames fell from about 60% to 1-3% on `/leagues` and `/leaderboard`, and from 65% to 17% on `/profile`. | this PR |
| **2** | **A glass pane inside another glass pane has no backdrop filter** (`apps/web/src/index.css`). A positioned pane (`absolute`, `fixed`, `sticky`) keeps its blur, because it can leave its parent's box. A dialog panel (`role="dialog"`) keeps its blur. Every top-level pane keeps its blur (2026-12-08 #3). | The inner pane's backdrop is the outer pane, which is already blurred. A dialog inside the draft Overlay is not portalled. Its backdrop is the unblurred draft under a light scrim, so it keeps the blur. A screenshot diff on `/profile`, `/leagues` and `/leaderboard` found no pixel that changed by more than 4 of 255. On `/profile`, dropped frames fell from 17% to 2%. | this PR |
| **3** | **Write only `backdrop-filter` in a hand-written CSS rule.** The build adds the `-webkit-` copy. `#privy-dialog-backdrop` in `theme.css` follows the rule too. | When `backdrop-filter` comes before `-webkit-backdrop-filter` in a rule, the build keeps only the `-webkit-` spelling, and Chrome ignores that spelling. | this PR |

## 2026-12-09 — Owner and CerveFi: one meaning per header link, and the logo goes home

The owner asked for both changes. CerveFi approved them, including the change
to the CCG reference's header (2026-11-20, row 1).

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **"Leagues" in the landing header opens the `/leagues` page.** How to play, Prizes and FAQ stay in-page anchors. | The app header's "Leagues" opens `/leagues`. One label must not scroll on one header and change page on the other. `/leagues` is public, so a visitor can browse it signed out. `apps/web/src/components/LandingHeader.tsx`. | this PR |
| **2** | **The app header's logo goes to `/leagues` for a signed-in player and to `/` for a visitor.** The landing header's logo still goes to `/`. `/` still shows the marketing page to everyone. | A player's home is the dashboard. The marketing page pitches a product they already use, and its only way back is one more click on "Dashboard". A visitor still needs the logo as the way back to the pitch. `appHomePath` in `packages/core/src/landing.ts`. | this PR |

## 2026-12-09 — dApp Store review: the scroll lock and the profile name

The Solana dApp Store rejected release 1.0.0 with FUN-002, "Core functionality
needs attention". The reviewer found two faults. After a wallet sign-in, the
main screen did not scroll. On the profile, the size of the name changed with
no end. The scroll fault reproduced on a Seeker (Chrome 158) against
production. The name fault did not reproduce with default settings.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **One reference-counted page scroll lock for every dialog** (`packages/ui/src/scrollLock.ts`). The page scrolls again when the last open dialog closes, in any order. On release the lock clears only its own values, and never restores a value it found. | Each dialog saved the inline overflow it found and restored it on close. Privy's login modal (Headless UI) sets `overflow: hidden` on the root and clears it when it closes. A new account's first-run intro opened while that modal was still up, saved its `hidden`, and put it back after Privy had closed. The page then stayed locked with no dialog on screen. Two of our own dialogs that closed in the order they opened did the same. `scrollLock.test.ts` and `Overlay.test.tsx` cover both orders. | this PR |
| **2** | **The profile name's shrink-to-fit observes its parent's width, not its own box** (`apps/web/src/hooks/useShrinkToFitText.ts`). It measures again only when that width changes. | Each measurement resizes the name, so an observer on the name ran the measurement again on its own result. Where the browser also resizes text, as Chrome's text scaling on Android does, the size can change on every run. The parent's width does not depend on the name. A sibling that takes width from the name, such as the claimed badge's gem, does not change the parent's width, so the caller passes it as `layoutKey`. | this PR |

## 2026-12-10 — CCG: the PRO code form in the Reward Hub

CCG asked for both changes. CerveFi passed them on and approved them. The
form was hard to find: it was only in the "Become a PRO" dialog and on
`/redeem`.

| # | Decision | Reason | Status |
|---|---|---|---|
| **1** | **The Reward Hub shows a "Redeem PRO" box under the invite panel.** A player who holds PRO does not see it, the rule of the "Become a PRO" button. After a redeem the box shows the congrats state. | A player looks for rewards in the Reward Hub. The box renders the shared `RedeemProCodeForm`, so the hub, the dialog and `/redeem` cannot disagree. `RedeemProCode` in `apps/web/src/pages/RewardHubPage.tsx`. | this PR |
| **2** | **The text above the form names no perk.** It reads: "Enter the code you received. PRO unlocks more features, boosted XP and a special XP allocation." | CCG wanted a less specific pitch. `PRO_CODE_PITCH` in `packages/core/src/proCode.ts`, shared by the hub and `/redeem`. The congrats state and the purchase dialog keep their specific text. | this PR |
