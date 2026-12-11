# Rank history, and the arrow it pays for

**Status: the global half is built; the league half needs one product decision
before it can be.** Issue #61 C1, founder 2026-08-21: *"Build them. This needs
rank history storage first; scope that work."* This is that scoping, written
after building the half that could be built without asking anything.

---

## 1. What was built

Two columns on `users`, one scheduler job, one field on two responses.

| Piece | Where |
|---|---|
| `previous_global_rank`, `rank_snapshot_at` | `apps/api/pkg/models/models.go` |
| `SnapshotGlobalRanks` — one guarded `UPDATE` | `apps/api/pkg/store/gorm/user.go` |
| Hourly ask, daily act | `apps/api/scheduler/ranksnapshot.go` |
| `rank_change` on `/leaderboard` and on `UserResponse` (so `GET /users/:id`, `self` included) | `apps/api/api/handlers/` |
| `rankMovement` / `RankDelta` | `packages/core/src/identity.ts`, `apps/web` |

Three decisions inside that are worth not re-litigating:

- **Two columns, not a history table.** The product needs one arrow — up, down,
  or nothing — which is a single previous value, not a series. A per-period rank
  row for every user grows without bound to answer a question nobody asked, and
  this repo has already rejected that exact shape once (the wallet-resolution
  attempt history, `models.User`).
- **The period lives in SQL, not in the ticker.** A ticker resets on every
  deploy, so a 24-hour ticker on a service that restarts twice a day fires
  roughly never at the right moment, and one that fired on every restart would
  quietly redefine "yesterday" as "since the last deploy". The job asks hourly
  and `SnapshotGlobalRanks` compares against `MAX(rank_snapshot_at)`.
- **Daily, because of what moves a global rank.** `users.xp` changes at exactly
  one moment — `FinalizeLeague` — so an hourly arrow would sit at zero for hours
  and then jump, which reads as broken rather than as calm.

And one that is really a rule: **null is not zero.** An account created since
the last snapshot has UNKNOWN movement and renders nothing. v1 had this arrow
and hardcoded its `trend` to `"flat"`, so every player was told the same thing
forever — which is precisely why the founder's answer was "build them" and not
"port it". `rankMovement` keeps four cases apart so no renderer can collapse
them back into three.

---

## 2. What was not built, and why it is not just more of the same

Issue #61 C1 says *both* leaderboards. The league-detail one cannot be built the
same way, and the reason is not effort — it is that **the league leaderboard has
no stored rank to snapshot.**

`GET /leagues/:id/leaderboard` computes rank **per request**
(`apps/api/api/handlers/participation.go`): it reads match points from the
database, reads the current price snapshots, computes each participant's team
strength, sorts, and assigns competition ranks on the way out. Nothing is
persisted. The `league_leaderboards` table looks like it should help and does
not: `buildLeagueLeaderboard` writes it **once**, at league completion, behind
an `ExistsByLeagueID` gate. A finished league has exactly one row per player and
no intermediate positions at all.

So a league-level arrow needs a genuinely new capture, and the capture has a
problem the global one does not:

> **What is a mid-league rank relative to?** The live rank moves for two
> unrelated reasons — a round resolving (match points change) and a price tick
> (team strength changes, every 10 minutes). "You moved up 3" means something
> different depending on which of those the period contains.

That is a product question, not an engineering one, which is why this note stops
here rather than guessing.

### The decision needed

**Which period should a league-detail arrow describe?**

1. **Since the previous round.** The most meaningful unit of competition —
   "you gained 3 places in that round" is a sentence about the game. Capture
   hangs off `resolveRound`, which already runs at exactly the right moment, so
   there is no new cadence to invent and no new ticker. Cost: the arrow is
   static between rounds, which with a 12-hour matchmaking interval is most of
   the time a player is looking at it.
2. **Since 24 hours ago**, matching the global arrow. Always moving, one
   explanation to teach players, symmetrical with the board they already know.
   Cost: a new periodic job over every in-progress league, and an arrow that
   mixes round results with price drift into one number that means neither.
3. **Since the league started.** Cheapest of all — the baseline is already
   captured (every player starts unranked/tied), no periodic job, no new
   cadence. Cost: it stops being *change* after day one and becomes a second
   rendering of the current standing.

### What each costs to build

Option 1 is the smallest and the most honest, and it is the one this note
recommends if the founder has no preference:

- `league_participants.previous_rank *int` (nullable — null until the first
  round resolves, and therefore no arrow, correctly).
- The ranking that `HandleLeaderboard` does inline must be **extracted into a
  shared function** so the scheduler computes rank on an identical basis. This
  is the real work and the real risk: comparing a rank captured one way against
  a rank rendered another way manufactures movement that never happened, and it
  would be invisible in tests that only check one side. `apps/api` is the code
  this repo says to change conservatively; a shared ranker is the change worth
  making carefully.
- `resolveRound` writes the pre-resolution rank before committing scores.
- `LeaderboardElem` gains `rank_change`; the web row already has `RankDelta` and
  `rankMovement` waiting for it.

Option 2 additionally needs a per-league ticker and a decision about leagues
with no activity. Option 3 needs no storage at all and, in exchange, is not
really the feature.

~~**B2 is waiting on this.** The founder's answer there was *"Mobile shows payout
only… Add LP next to it once C1 ships an arrow."* That sentence is about the
league-detail row, so mobile keeps payout-only until the option above is chosen
and built.~~ **B2 no longer waits on this (owner, 2026-09-10,
`docs/DECISIONS.md`).** A player reported the missing score as a bug, and the
mobile row shows LP under the player's name again. The arrow, when it ships,
joins that LP.
