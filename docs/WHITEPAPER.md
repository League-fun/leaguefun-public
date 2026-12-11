# League.fun whitepaper

**Version 16.1.0** · 2026-12-08 · see [Changelog](#changelog) and
[How to version this document](#how-to-version-this-document)

This document describes how the game works. It lists each mechanic and gives the
build status of that mechanic.

**Scope: product only, plus one roadmap appendix.** This document covers
leagues, teams, scoring, prizes, progression, and money. It explains how each
mechanic works today, and how this repository's code differs from the intent
behind it.

It does not cover growth targets, user numbers, go-to-market plans, funding,
the team, or partners, with one exception. The appendix at the end carries a
6-month roadmap. The owner added it on 2026-09-02, written for a reader outside
the company. Nobody outside the company reads it yet: the file is internal, and
the appendix waits for the day the file is published. Keep every other mention
of those subjects in the business deck.

This document also does not track planned fixes or open product decisions.
The open issues hold those.

The owner wrote the source document in Italian on 2026-08-20. This is the
translated and adapted version. The prose gives the product intent. The **Status**
label on each mechanic gives what the code does. Each status is verified against
`apps/api`, `apps/web`, `packages/core`, `packages/contracts`, and the deployed
Gateway contract.

**This document is internal. League.fun does not publish it yet.** The founders
reviewed the whole document on 2026-08-21. A sentence that says "the founders
confirmed" carries that date.

## Language rules for this file

This document follows ASD-STE100 (Simplified Technical English) and the
[Google developer documentation style guide](https://developers.google.com/style).
When you edit this file, obey these rules:

- Write one idea per sentence. Keep sentences to 20 words or fewer.
- Use the active voice and the present tense.
- Use the same word for the same thing every time. See [Terms](#terms).
- Do not use idioms, slang, or figures of speech.
- Write short paragraphs of 6 sentences or fewer.
- Use American spelling.

## Terms

This document uses these terms with these meanings only.

| Term | Meaning | Name in the code |
|---|---|---|
| Coin | A cryptocurrency that a player puts in a team. | `coin` |
| Token | The USDC payment token. Never a coin in a team. | `paymentToken` |
| Public league | A league that League.fun creates automatically. | `scheduled` |
| Private league | A league that a player creates. | `custom` |
| Match | One head-to-head pairing between two players. | `match` |
| Round | One 12-hour cycle that creates a match for each player. | `round` |
| Substitute | A coin on the bench that a player can swap in. | `reserve` |
| Direction | The side that a player selects for one coin: Up or Down. A Down coin scores the inverse of its price change. | `short_coins` (the set of Down coins) |
| Match points | The points that a player wins from matches. | `total_points` |
| Team performance | The price change of the 5 starting coins. | `strength` |
| League Points (LP) | The final score for one league. | `lp_earned` |
| Experience points (XP) | The lifetime score on the global leaderboard. | `xp` |

## Status labels

| Label | Meaning |
|---|---|
| **Done** | The code implements this mechanic. |
| **Differs** | The code implements this mechanic in a different way. The section gives the difference. |
| **Blocked** | The code implements this mechanic. An outside dependency cannot run it yet: the deployed Gateway contract, or a provider setting. The section names the dependency. |
| **Not built** | No code implements this mechanic. |
| **Removed** | The founders removed this mechanic. The section keeps the record. |

Update each label and its status text in the same commit as the code change. Do
not change the intent prose. Only the owner changes intent.

The founder review on 2026-08-21 moved 4 mechanics from **Differs** to **Done**.
The code was right and the source document was wrong.

This document describes the live v1 product. This repository holds the rebuild.
The rebuild is not yet in production. See `docs/CUTOVER.md`.
Therefore **Done** means done in this repository, not live for players.

## How to version this document

This document has a version. The version is in the title block at the top of
this file. Bump it in the same pull request that changes the document. Add a
changelog entry in the same pull request. The changelog is the last section of
this file.

The version has 3 numbers: `MAJOR.MINOR.PATCH`.

| Bump | When | Example |
|---|---|---|
| **MAJOR** | A player experiences the game differently. Money, scoring, eligibility, or a mechanic that goes away. A reader of the previous version now holds a wrong belief. | The payout curve changes. A league type is removed. A badge stops expiring. |
| **MINOR** | A mechanic is added, or a status label moves. Every earlier statement stays true. | Sponsored leagues move from **Blocked** to **Done**. A new notification type ships. |
| **PATCH** | The words change and the meaning does not. | A typo. A clearer sentence. A section moves. A link is fixed. |

Three rules decide the bump when you are unsure:

- **Ask what a reader of the old version now believes.** If that belief is
  wrong, the bump is MAJOR. If it is merely incomplete, the bump is MINOR.
- **A label that moves toward Done is never MAJOR.** It adds a fact. It
  contradicts none. A label that moves the other way can be MAJOR, because the
  status text under it then describes behaviour the reader did not expect.
- **An added mechanic is MINOR even when an earlier sentence stops being
  universal** (owner, 2026-09-06). The earlier sentence described every team.
  After the addition it describes every team that does not use the mechanic. A
  reader who does not use it holds no wrong belief.

Bump once per pull request, at the highest level that applies. Two PATCH changes
and one MINOR change in the same pull request are one MINOR bump.

**Every entry names the pull request that caused it.** The changelog answers
"why does the document say this" without a reader having to walk the git log.

---

## 1. What the game is

League.fun is fantasy sports for crypto. It runs on Base and Solana. A Base league keeps its money on Base. A Solana league keeps its money on Solana.

A player builds a team of 5 coins. The player selects one coin as captain. The
player then competes against other players in a league with a fixed end time.
The winners share a prize pool. A smart contract settles the prize pool.

The game uses no leverage and has no liquidations. The entry fee sets the risk
before the league starts. A player cannot lose more than the entry fee.

The product makes 3 changes to how a person takes market risk:

| Instead of | League.fun gives |
|---|---|
| A leveraged trade on one asset | A team of coins, with no leverage and no liquidation |
| The loss rate of directional trading | By default, a structure in which the top 30% of players make a profit |
| Private groups with no transparency | A game that friends and communities play together |

The product has 3 pillars:

- **Accessible.** There is no leverage and no liquidation. The maximum loss is
  the entry fee.
- **Gamified.** The game uses captains, head-to-head matches, streaks, and
  leaderboards.
- **On-chain.** Smart contracts on Base and the program on Solana settle the entry fees and the prize pools in USDC. Each league lives on one chain.

---

## 2. Leagues

### 2.1 Public leagues — Done

League.fun creates public leagues automatically. The scheduler creates them in
waves at a fixed cadence. Each wave contains several entry-fee tiers.

Each wave creates one league for each configured entry. The scheduler names each
league `{name} - #{run}`. The run number continues across waves. Different names let 2 leagues with the same entry
fee run at the same time. Each league can start at an offset inside the wave.

### 2.2 Private leagues — Done

A player creates a private league. The player sets the duration, the entry fee,
and the team rules. The player then invites friends with an entry code.

The entry code has 6 characters. The server limits the maximum entry fee.

**A private league gives no XP.** The league ranks its players and stores real
standings. It stores no experience points and no win or loss counts. This rule
stops players from farming XP in leagues that they control. A streak also counts
public leagues only. The source document does not state this rule. **The founders
confirmed it on 2026-08-21.**

### 2.3 Entry window and duration — Done

Each schedule sets its own entry window. Production opens enrollment 36 hours before a league starts. A player builds a team
in this window. A player who misses the window cannot join that league.

A public league runs for 3 days. The creator of a private league chooses 1, 2,
3, or 7 days.

Each schedule holds the entry window, the public league duration, and
the round cadence.

### 2.4 Free leagues — Done

League.fun supplies a USDC prize pool. Players enter and pay no entry fee. Free
leagues bring in new players. They also give sponsors a place to fund a prize.

**What the code does:** the code supports an entry fee of zero. The code also
binds a prize seed from the treasury into the creation of the league. The example
configuration file contains one free league.

**This mechanic carried the status Blocked until a mainnet contract upgrade.**
The prize seed used a voucher field that the deployed Gateway contract did not
have. The live contract accepted 8 fields. This repository signs 9. A mainnet
upgrade added the field around 2026-08-27, and a check on 2026-09-01
reconfirmed it on-chain. See `packages/contracts/CLAUDE.md` and
`docs/KEYS.md`. Free leagues now pay a prize on the live contract, the same
as in this repository.

**The founders confirmed free leagues on 2026-08-21, before the upgrade
shipped.** The mechanic no longer waits on anything.

**A free public league asks for a follow of League.fun on X** (owner,
2026-11-03). A player links an X account and follows
[@Leaguedotfun](https://x.com/Leaguedotfun) before the join. A free private
league asks for neither, because its entry code is the invitation. A
Farcaster player links X too. The mini app links X through a browser (section
7.5). The API checks the follow through twitterapi.io. When that check gets no
answer, the join stops and the player is asked to try again in a minute. The
check is on wherever the server has a twitterapi.io key. See
`docs/DECISIONS.md`, 2026-11-03 and 2026-11-06.

**The X account must be at least 3 days old and have at least 50 followers**
(owner, 2026-11-06; the owner raised the follower limit from 10 to 50 on
2026-11-26). The API reads the account before it checks the follow. A
suspended account is refused the same way. The app does not show the player
these numbers. See `docs/DECISIONS.md`, 2026-11-06 and 2026-11-26.

**A free public league also needs 100 XP** (founder, 2026-11-20), wherever
the follow check is on. A box without the check needs no XP for a free
league, because the follow quests that pay the 100 XP are off there too. The
API checks the XP first, then the follow. A player under 100 XP sees the XP lock
on the league, and the follow quest pays the 100 XP (section 5.1.2). A player
who unfollows keeps the XP, and the follow check still locks the league until
they follow again. An operator's higher minimum XP stays in force (section
2.9). A free private league needs no XP. See `docs/DECISIONS.md`, 2026-11-20.

**A free league pays XP at ×1.0 and counts for no streak** (founder,
2026-11-20). The badge multiplier does not apply. A free league has no wave,
so it cannot continue or break a streak. Free leagues created before the
deploy of PR #618 keep their wave. See section 5.2 and `docs/DECISIONS.md`,
2026-11-20.

### 2.5 Sponsored leagues — Done

A partner supplies the prize pool for a league. Sponsored leagues use the private
league mechanics.

**What the code does:** the code goes further than the source document describes.
An on-chain function lets any address add USDC to the prize pool of an active
league. The contract records each sponsor separately. If League.fun cancels the
league, each sponsor gets their own money back. The money does not go to the
admin. For the procedure, see `packages/contracts/docs/SPONSOR_RECIPE.md`.

**This mechanic carried the status Blocked until a mainnet contract upgrade.**
The deployed contract did not have the function. The upgrade on 2026-10-22
added it. The function works on a league that settles by Merkle, and every new
league does. A league created before the upgrade refuses a sponsorship.

### 2.6 League size — Done

**The product sets no cap on the number of players in a league.**

**What the code does:** a league can grow past the point that the contract can
pay out. ~~The contract pays each winner in a loop. The loop hits the gas limit
near 700 players. Treat 500 players as the practical limit until Merkle claims
ship.~~ Since the mainnet upgrade on 2026-10-22, every new league settles by
Merkle. Each winner claims a prize in a separate transaction, so no loop limits
the size of a league. A league created before the upgrade still pays in a loop.
The loop hits the gas limit near 700 players, and the largest such league has
23 players.

### 2.7 League cancellation — Differs

A maintainer can cancel a league before it pays out. This is not a player
action.

**What the code does:** the contract refunds every player their own entry fee
minus the 5% protocol fee, and every sponsor their whole sponsorship,
individually. The fee leaves the entry when the player joins and never enters
the prize pool, so a cancel does not return it. See section 2.5 for the
sponsor case. The contract emits a `LeagueCancelled` event.

The backend reads that event on Base and the program's event on Solana, and
it records when the league was cancelled. The app then shows the league as
cancelled, says that entries are refunded minus the fee and sponsorships in
full, and links to
the Rewards page. The refund appears there as a claim. For a Merkle league on
Base and every Solana league, it also appears in the reward history.

**Why the status is Differs:** a cancelled league gets no notification.
**A player's joined wave still counts toward their streak, even when the
league is cancelled and never resolves.**

### 2.8 Discord community leagues — Done

League.fun can fund a league for members of one Discord community. A player
must link Discord and belong to that community's server. A league can also
require one of several server roles.

**What the code does:** an admin selects the server, roles, and post channel.
League.fun checks Privy and Discord before it signs a join voucher. One Discord
account can enter each league once, even after it links to another account.

A gated league uses Merkle settlement. It gives XP, but creates no wave and
does not count toward streaks. It sends no push or Telegram announcement.

Discord receives the league card, round updates, results, and cancellation
notices. Joining, drafting, and payment stay in the web app.

An admin can mark any admin league or schedule as unlisted. An unlisted league
stays off the league list, but its direct link stays open.

### 2.9 XP-gated leagues — Done

League.fun can run public leagues with a sponsored prize pool that only
experienced players can enter. Entry requires a minimum of XP, for example
100 XP.

**What the code does:** an admin sets a minimum XP on a one-off league or on a
schedule. Each league that a schedule creates carries the schedule's minimum.
0 means no XP gate. League.fun compares the player's lifetime XP (section 5.1)
with the minimum before it signs a join voucher. A player with less XP gets a
refusal that names the minimum and the player's own XP. The minimum is a whole
number. The player's XP uses two decimals and rounds down.

A paid XP-gated league keeps its wave unless the operator excludes it. A free
one never has a wave (section 2.4). An excluded
league has no wave and does not count toward streaks. It sends no streak
reminder. It still gives XP and gets the push and Telegram announcement.

A league can also carry a Discord gate (section 2.8). Then the player must pass
both gates.

---

## 3. The team

### 3.1 Five coins and one captain — Done

A team has 5 starting coins. The player selects the coins from the coin pool of
the league. A player can use each coin one time in a team.

The player selects one of the 5 coins as captain. The captain scores double
points. The double applies to gains and to losses.

**What the code does:** the code stores a captain and 4 players. The code
multiplies a signed price change by 2. Therefore a captain that loses value also
doubles the loss. A player can name a new captain mid-league. The old captain
takes the new captain's slot. The coin pool of a public league holds the top coins by market
capitalization that the scheduler tracks. The coin pool of a private league
holds the coins that its creator selects.

### 3.2 ~~Credit cost and budget cap~~ — Removed

**The founders removed this mechanic on 2026-08-21.** The source document
described a credit cost for each coin, a budget cap, and a penalty for an
overspend. That text is an error in the source document. The mechanic never
existed. League.fun does not build it.

Any 5 coins from the pool of the league make a valid team. There is no credit
cost, no budget cap, and no penalty.

### 3.3 Substitutes — Done

The source document says that a PRO player replaces coins before each round. The
code gives the player more freedom than that sentence. **The founders confirmed
the code rules on 2026-08-21.** These are the rules:

- A player can make a swap at any time before the league ends. The code does not
  limit swaps to the start of a round.
- A bench has exactly 3 substitutes or no substitutes. A bench of 1 or 2 is not
  valid. The league type sets who gets a bench:

  | League type | Bench |
  |---|---|
  | Public | A PRO player submits exactly 3 substitutes. Other players submit none. |
  | Private, substitutes on | Every player submits exactly 3 substitutes. |
  | Private, substitutes off | No player submits substitutes. This includes PRO players. |

- A swap moves coins inside the 8 coins that the player selected at join time. A
  substitute becomes a starter. A starter goes to the bench. A player cannot add
  a new coin during a league.
- A player can name a new captain at any time before the league ends. The old
  captain takes the new captain's slot, among the starters or on the bench.

A coin that comes in scores from the time of the swap. Both sides of a captain
switch restart scoring from the switch. The team keeps the points
that it scored before the swap.

### 3.4 Direction: Up or Down — Done

The player selects a direction for each coin on the team: Up or Down. Up is the
default. A coin that is Up scores its price change. A coin that is Down scores
the inverse of its price change. Section 4.1 gives the formula.

**The owner set these rules on 2026-09-06:**

- Every coin on the team carries a direction. This includes the substitutes.
- The player selects the direction at draft time. The direction does not
  change during the league. A swap moves a coin between the bench and the
  starting five with its direction.
- A coin can appear one time in a team. Therefore a team cannot hold the same
  coin as Up and as Down.
- Every league offers both directions. There is no per-league switch.
- Every view of a team shows the direction of each coin.

**What the code does:** the API stores the set of Down coins for each team in
`short_coins`. The scoring code multiplies the price change of a Down coin by
-1 before the captain doubles it. The swap endpoint does not write that set.

**Money risk does not change.** A Down coin has no lower bound on its score: a
coin that doubles gives a Down slot -100%. The score can go below zero, and
section 4.3 already allows a negative League Points total. The player still
cannot lose more than the entry fee.

---

## 4. Scoring

### 4.1 Team performance — Done

Each coin scores its price change since the start of the league, or since the
swap or switch that brought it into the team, in the direction that the
player selected for it (section 3.4). An Up coin scores
`(current - start) / start`. A Down coin scores `(start - current) / start`.
The captain scores double. The team performance is the average across the 5
starting coins.

The code scores each slot as its own timeline. The double belongs to the captain
slot. When a swap or a captain change moves a coin, the slot closes one segment
and opens the next at the price of that moment. Points from earlier segments
keep their weighting.

The scheduler stores a price snapshot every 10 minutes. Therefore the scoreboard
updates during the league.

**A league starts, and a round and a league close, on the price at their own
time** (owner, 2026-10-19). The scheduler reads the price of every coin in the
league within 90 seconds after 3 times: the league's start time, each round's
match time, and the league's end time. It stores that price as the price at
that time. The start time price is the price that team performance is measured
from. The round result and the final League Points use the price at their own
time. A round resolves 2 minutes after its match time, so its result and its
notification never arrive before the round ends. If a price read fails,
scoring uses the last 10-minute snapshot before that time.

A substitute scores no points. A substitute scores only after a swap puts it in
the team. Both sides of a captain switch restart scoring from the switch.

### 4.2 Matches — Done

The scheduler pairs each player against one other player every 12 hours. A
standard 3-day league has 6 rounds. The matches make a second competition inside
the league.

**What the code does:** the scheduler pairs players at random each round. It
does not seed the pairing by rank. It avoids a rematch against the previous
round's opponent only, on a best-effort basis. Two players can still meet
again after an intervening round, and a 2-player league cannot avoid a
rematch at all. The bye rule below is the other exception to random pairing.

A win and a draw give points. A loss gives no points.

| Result | Match points |
|---|---|
| Win | 1 |
| Draw | 0.5 for each player |
| Loss | 0 |
| Bye | 1 |

A bye occurs when the league has an odd number of players. The scheduler gives
the bye to the player with the lowest total match points. Therefore a bye does
not increase an existing lead.

### 4.3 Final standings — Done

At the end of a league, the scheduler calculates League Points for each player:

```text
LP = match points + (team performance × 100)
```

LP can be negative. A player whose coins lose more value than the match points
add finishes below zero. The scheduler ranks players by LP. Players with equal
LP share a rank.

---

## 5. Progression

### 5.1 Experience points — Done

**Only public leagues give experience points.** A private league stores real
standings. It gives no XP and no win or loss counts. See section 2.2.

The source document says that every league gives XP. That sentence is an error in
the source document. **The founders confirmed the code rule on 2026-08-21.**

The scheduler calculates XP from positive LP and the badge multiplier of the
player:

```text
XP = XP + (max(LP, 0) × badge multiplier)
```

The scheduler limits each contribution to zero or more. Therefore **XP never
decreases** (founder, 2026-11-20). A free league uses a multiplier of 1.0
(section 2.4).

A badge multiplies a paid league only when the player claimed the badge
before the league ended. A PRO purchase or a PRO code over a badge that the
player already holds keeps the time of the earlier badge. Thus a new PRO never takes
away a multiplier that the earlier badge earned (owner, 2026-11-27). A league
that ended before the grant and is not yet finalized pays the PRO multiplier.

**What the code does:** every XP change is a row in an append-only ledger. The
player's XP grows by the row's amount in the same transaction that writes the
row, and only once for each row. XP earned before the ledger shipped has no
rows. A ban stops new XP, and XP missed during a ban is not paid later. See
`docs/DECISIONS.md`, 2026-11-20.

### 5.1.1 Paid-league bar — Done

A bar rewards the player for completing paid leagues (founder, 2026-11-20).
**Every 5 completed paid leagues pay 50 XP, with no end.** The XP adds to the
XP each league pays. The scheduler pays the reward within about 5 minutes of
the league's results. The player gets a notification for each reward.

Only a scheduled public paid league counts, on Base and on Solana. Public
means no entry code, not unlisted, and no Discord gate. A cancelled league
does not count. The bar counts only leagues that finished after the deploy of
PR #618, so every player started at zero.

### 5.1.2 Reward Hub quests — Done

The Reward Hub lists quests that pay XP once or in levels (founder,
2026-11-20). The player claims each quest. The claim checks the condition, then
pays. Quest XP takes no badge multiplier. The player gets a notification for
each claim. A banned player cannot claim.

| Quest | XP | Condition |
|---|---|---|
| Follow League.fun on X | 100 | The X account follows @Leaguedotfun and passes the X account rules of section 2.4. |
| Follow CerveFi on X | 100 | The same rules, for @cervefi. |
| Follow Samuel on X | 100 | The same rules, for @2140samuel. |
| Join the League.fun Discord | 15 | The linked Discord account is a member of the League.fun server. |
| Make your profile yours | 15 | The player chose a profile icon other than the one every account starts with. |
| Finish a free league | 25 | The player finished a free public league. Paused on 2026-11-23, because free leagues are being retired. A paused quest is not listed and cannot be claimed. |
| Win paid leagues | levels | 1, 6, 16 and 36 wins pay 50, 300, 700 and 1,600 XP. Each further 25 wins pay 2,000 XP, with no end. |
| Finish first | 200 | First place in a counting league. |
| Win 3 in a row | 250 | 3 wins in a row among the counting leagues the player finished. |
| Play a 10 USDC league | 50 | The player finished a counting 10 USDC league. Paused at launch. |
| Play a 20 USDC league | 100 | The player finished a counting 20 USDC league. Paused at launch. |
| Repost the latest League.fun post | 25 | The player opened the newest League.fun post on X. Each new post is a new quest. The player follows League.fun on X first. |

A counting league is a scheduled public paid league with 10 or more players
that was not cancelled. A win is a paid place in that league. The win quests
count the player's whole history, also leagues from before the Reward Hub
shipped.

**One X or Discord account pays one League.fun account.** A second player who
claims with the same account gets nothing. An operator can edit the copy and
the XP of each quest, and pause it. See `docs/DECISIONS.md`, 2026-11-20.

**The repost quest pays the click** (founder, 2026-11-20). The claim checks no
repost. The server finds each new League.fun post on X on its own, about every
15 minutes, and an admin can set the post by hand. A post that a newer post
replaced can no longer be claimed. See `docs/DECISIONS.md`, 2026-11-21.

### 5.1.3 Reward Hub page — Done

The Reward Hub page shows the player's XP, the paid-league bar (section
5.1.1), the quests (section 5.1.2),
the XP history and the Invite list (founder, 2026-11-20). The app navigation opens it. A free
league that refuses a player for XP links to it.

The XP shows with two decimals and rounds down, as the XP refusal of section
2.9 does. Each quest shows its XP, its state and its action. An X follow quest
opens the account on X, and "I followed" claims it. The Discord quest links the
Discord account if needed and opens the League.fun server, and "I joined"
claims it. The repost quest opens the post on X, and then the player claims
it. A quest with a count shows the progress, for example "4 of 6 wins".
A banned player sees that XP is paused, and gets no claim button.

The history lists each XP change, newest first. A league row shows the league,
the LP and the badge multiplier. The XP from before the ledger is one line.

The Invite list shows the player's invite code with a copy control and a
share control, the XP that each side gets (section 5.1.4), and each invited
friend with a status: joined, played, rewarded or in review. It shows no reason
for a review.

The page does not mention free leagues (founder, 2026-11-23). The rule of
section 2.4 is unchanged: a free public league still needs 100 XP and the
follow. See `docs/DECISIONS.md`, 2026-11-23.

### 5.1.4 Invites — Done

Every player has a free invite code in the Reward Hub (founder, 2026-11-20).
The player shares it as a link: `{app origin}/join?invite={code}`. A friend who
signs up with it is the player's invited friend.

- **The inviter gets 100 XP when the friend finishes a first paid league.** The
  paid league counts as for the paid-league bar (section 5.1.1). The friend
  gets 25 XP after the League.fun follow quest. There is no ladder.
- **An invite code never earns a share of the fee.** Only a referral code does
  (section 7.2). This stays true when the inviter later gets PRO.
- **No reward is paid when the two accounts share a wallet funding source.**
  The server compares the two players' wallets and USDC transfers. It holds
  the reward when they share a wallet, sent USDC to each other, or got their
  first USDC from the same source. An admin reviews a held reward and can pay
  it. A list of large shared sources, such as an exchange, is exempt.
- A player signs up with one code: an invite code or a referral code.

The scheduler pays the rewards within about 5 minutes. Each one sends a
notification. A banned player gets no invite XP. See `docs/DECISIONS.md`,
2026-11-21.

### 5.2 Streaks and badges — Done

Consecutive leagues build a streak. The streak multiplies leaderboard points. It
also gives faster access to PRO.

**Only the number of leagues counts.** A streak is the number of consecutive
public league waves that a player joins. A missed wave ends the streak. Among
paid leagues, the entry-fee tier and the league type have no effect. A free
league has no wave (see below). The source document says that
the tier and the type change the weight. **The founders confirmed the code rule
on 2026-08-21.**

| Badge | Streak | XP multiplier |
|---|---|---|
| Rookie | 2 waves | ×1.2 |
| Expert | 4 waves | ×1.4 |
| Master | 8 waves | ×1.6 |
| PRO | 16 waves | ×2.0 |

A player must claim a badge. The badge applies only to leagues that end after the
claim. A late claim does not change the XP of earlier leagues.

A wave counts as closed 2 hours after its last known league stops enrolling. The
next league of a wave appears a short time after the previous one stops
enrolling. Without the delay, a player who has not joined yet loses the streak
and the badge until that league exists.

A public league excluded from waves does not count toward a streak. It cannot
continue or break a streak.

**A free league never counts toward a streak** (founder, 2026-11-20). A
player who joins only the free league of a wave that also has paid leagues
misses that wave, and the streak ends. See section 2.4.

**A broken streak revokes an EARNED badge, at any tier.** The scheduler
re-checks every claimed badge each time a wave closes. A player whose streak no
longer meets the threshold loses that badge.

A badge that the player bought is exempt. Only PRO can be bought, so PRO is the
only tier with an exempt case. See section 5.3.

### 5.3 PRO — Differs

A player gets PRO from a streak of 16 waves. A player can also buy PRO on-chain.
The price on mainnet is 100 USDC. **The founders confirmed this price on
2026-08-21.**

**What the code does:** PRO unlocks 2 features. It unlocks the substitutes bench
in public leagues. It also makes the referral code of the player work. See
section 7.2. The code does not implement the exclusive partner leagues that the
source document describes.

**A bought badge is permanent. An earned badge is not.** A broken streak revokes
an earned badge at any tier. It does not revoke a badge that the player bought.

The referral code of a buyer is therefore permanent too, because section 7.2
ties an active referral code to PRO status.

**A player can also redeem a PRO code.** An operator generates single-use
codes on the admin panel for contests. A redeemed code grants the same badge as
a purchase, and the player pays nothing. The badge is permanent, and the player
gets a referral code. Each code works once, and one account redeems at most one
code. A player whose PRO is already permanent cannot redeem a code. A player
redeems a code from a contest link (`/redeem?code=`) or from the PRO purchase
dialog. See `docs/DECISIONS.md`, 2026-11-26.

### 5.4 Leaderboard rewards — Not built

*Intent:* the players with the most XP unlock rewards. The rewards include free
entries to other leagues and early access to future rewards.

**What the code does:** nothing. The only rewards are the badge multiplier and
the 2 PRO features above. The code cannot give a free entry to one player. In the
app, "Free entry" means a league with an entry fee of zero for all players.

**The founders deferred this mechanic on 2026-08-21.** League.fun does not build
leaderboard rewards now. Free leagues give a player the free entry experience
instead. See section 2.4.

### 5.5 Global leaderboard — Done

XP ranks every player on one board, across every public league a player has
joined. The board is separate from any single league's standings.

**What the code does:** the board loads in pages, 50 players at a time, and a
player can search the players already loaded. A podium highlights the top 3.
A pinned row shows the reader's own rank, at any page. The board also shows a
rank-change arrow for each player. The scheduler takes one daily snapshot of
every rank, and the arrow compares the current rank against that snapshot.

---

## 6. Prizes and fees

### 6.1 The split — Done

By default, the top 30% of teams share 95% of the entry fees.
League.fun keeps a protocol fee of 5%.

**What the code does:** the contract stores the 5% fee as a constant. No
configuration file can change it. The scheduler calculates the number of winners
as `ceil(0.30 × N)`. If a tie crosses that limit, the scheduler includes the
whole tie group. A league can instead store a fixed split for up to 100 places.

**The 30% is the default, and a schedule can set its own.** A short-format
league pays a different slice of the table than a 72-hour league. Each schedule
carries a winner share; a league copies that share when it is minted, and keeps
it for its whole life. A schedule that sets no share pays the top 30%, which is
every league that exists today. The operator sets the share in the admin panel.
See `docs/DECISIONS.md`, 2026-09-11.

### 6.1.1 Fixed paid places — Done

An admin or a player can replace the default ladder with up to 100 paid
places. Each place uses a whole percentage. The percentages decrease or stay
the same, and they total 100%. The quick options are 100% for rank 1 and
50% / 30% / 20% for the top 3.

A tie group shares the percentages of all places that the group occupies.
The group stays whole when it crosses the last paid place. If fewer players
finish, the filled places receive the unused share in proportion. A fixed
split has no entry-fee minimum.

The league stores the split in basis points. A scheduled league copies the
split when it is minted. A league without a fixed split keeps the power-law
ladder in sections 6.1 and 6.2.

### 6.2 The payout curve — Done

Inside the top 30%, the payout follows a power-law curve, not a linear one.
Rank 1 earns an exponentially larger share than rank 2, and so on down the
list. **Every winner receives at least the entry fee back.** The calculation
enforces this minimum.

**What the code does:** the calculation weighs each rank `r` by `1 / r^0.65`,
then scales the weights to fill the prize pool.

**0.65 is the default, and a schedule can set its own exponent.** A larger
exponent pays rank 1 more and the last winner less. A league copies the
exponent from its schedule when it is minted. A schedule that sets no exponent
uses 0.65. The minimum, the tie smoothing and the exception below hold at every
exponent.

**The minimum has one exception.** A tie can expand the winner set until every
player in the league is a winner. The calculation then splits the pool equally
and drops the minimum. The pool is 95% of the entry fees, so each player
receives 0.95 of their own entry. Every player takes a small loss. The code
treats this as normal operation and not as an error.

The source document does not describe the curve or the minimum. Both support the
default claim in section 1 that the top 30% of players make a profit. The
all-player tie above and a fixed split without a minimum are the exceptions.

### 6.3 Claims — Done

At the end of a league the player sees the rank and the prize. The player then
claims the prize on-chain. The player withdraws the money or plays another
league. **The founders confirmed this behavior on 2026-08-21.**

The claim does not work for one league at a time. One on-chain call pays the
player everything that the contract owes that wallet. This includes prizes from
all leagues.

**Merkle leagues keep the same journey on each chain.** A league created on
the Merkle Gateway, and every Solana league, pays each prize and each refund
from its own proof. The app shows one claim card per wallet per chain. One
press pays everything the wallet is owed on that chain, the legacy balance
included, with no prompt per league. The app sends as few transactions as the
chain allows: one per league on Base, and several leagues per transaction on
Solana (`docs/DECISIONS.md`, 2026-09-23 #16).

**"That wallet" matters: a claim is per wallet, not per account.** A past
signup defect let some accounts end up with 2 embedded wallets on one Privy
account. The defect is closed for a new signup today; the code no longer has
the path that created a second wallet. A player from before the fix can still
hold a prize on the wallet the app no longer uses. The app reads claimable
balance across every wallet on the account and shows one claim card per
funded wallet, so that player needs 2 claims, not one. A separate recovery
flow sweeps stranded USDC from the unused wallet into the active one, in one
direction only, and only once no unclaimed prize remains on the unused
wallet.

Each chain's balance card has a withdraw. On Solana the API builds the
transfer and the player's wallet signs it. ~~The transfer creates the
recipient's USDC account when it has none.~~ The recipient must already have a
USDC account. The app refuses an address without one, and tells the player to
open that account first. Opening it costs a small rent in SOL (about 0.0015
SOL on 2026-11-09). ~~Gas sponsorship pays the network fee only, so a wallet
with no SOL could not pay the rent.~~ When the withdraw created the account,
the gas sponsor paid that rent, and an attacker closed each account to keep
it. The account must also belong to the recipient.

**The code has no reinvest function.** To enter another league, the player makes
a normal join. That join needs its own approval and payment.

The scheduler calculates the prizes off-chain. The contract distributes and pays
them on-chain. Chain events are the source of truth.

### 6.4 Entry fees — Done

Leagues use an entry fee of 5 USDC. Tiers of 10 USDC and 20 USDC are planned.
More 5 USDC leagues are also planned. More leagues give players more chances to
play.

**What the code does:** each league takes its entry fee from configuration, in
whole tokens. A new tier is one configuration line. It is not a code change. The
example configuration file already contains three 5 USDC leagues.

Two items need a cleanup. A constant in the scheduler still lists 10, 20, and 50
as the supported tiers. The tutorial in the app still calls the tiers Bronze,
Silver, and Gold.

### 6.5 Custody — Differs

Smart contracts on Base hold the prize pools. **The backend holds no treasury
key. The backend cannot move the money of a player.** The backend only signs
permissions. Use this statement instead of "audited smart contracts". It is
accurate and it is stronger.

An earlier audit produced 13 findings. The rebuild fixed 3 of them. One fix
closed a defect that let an admin withdraw the money of a sponsor after a
cancelled league. **The live contract still has open findings.** See
`docs/MAINNET.md`.

**The founders confirmed on 2026-08-21 that a second audit comes.** Until that
audit reports, use the custody sentence above and not the words "audited smart
contracts".

---

## 7. Access, identity, and money

### 7.1 Sign-in — Done

A player selects **Play Now** and signs in through Privy. The player can use an
email address, a wallet, X, Discord, or Farcaster. A player who signed in one
way links the others from the profile, so every sign-in reaches the same
account.

**The app gives the player a username.** It draws a two-word name from a curated
list, for example "Gino Diamond Hands". The player does not choose a name at
sign-up. The player changes the name later, in the profile editor.

Privy creates an embedded wallet for the player. The player needs no crypto
knowledge. League.fun pays the gas fees.

The Privy account is the identity. The wallet is an attribute of the account. The
Farcaster mini app uses the same League.fun wallet, and League.fun pays its gas
there too.

**Display name — Differs.** *Intent:* the app always shows the player's
username. If the player links an X account, the app shows the X handle too,
at a secondary level, next to the username. **What the code does:** the app
shows the username. A player who links an X account can turn on "Show my X
handle as my name" in Edit profile. The app then shows the X handle in place
of the username. The switch is off by default. A player whose username was
never chosen is shown by the X handle. The app never shows both names
together. This needs a fix.

### 7.2 Referrals — Done

The source document does not describe this mechanic. The code implements it
fully.

A referral belongs to the user. New referral credit goes to the referrer's
League.fun wallet. A balance earned earlier stays on the wallet that earned
it, and the referral page lists each such wallet with its own claim. **The
owner decided this on 2026-10-13.**

- **Sign-up is open to everyone.** A referral code is optional. League.fun
  started invite-only, and the owner opened it on 2026-10-06. Nothing in the
  app or the server asks for a code before a player can browse or sign up.
- A player shares a referral code as a link, not as bare text:
  `{app origin}/join?ref={code}`. Opening that link captures the code into the
  browser right away. The capture survives the sign-in redirect. The app
  submits the stored code automatically at registration. This path needs no
  typing.
- **A player who signed up without a code can add one later**, from the
  profile. A player who signed up with an invite code (section 5.1.4) cannot
  add a referral code later. The server sets a referrer once and never changes it. Attribution
  starts from the next league the player joins, because the voucher records
  the share at join time. Earlier leagues pay the new referrer nothing. **The
  owner confirmed this on 2026-10-06.**
- Two players can refer each other: one signs up with the other's code, then
  the other adds the first one's code later. Each then earns from the other's
  leagues. **The owner accepted this on 2026-10-06.** Only a direct referrer
  earns, so two accounts gain nothing they could not arrange at sign-up.
- A player gets a referral code when they claim PRO. An appointed influencer
  also gets one. ~~No other account has a code at all.~~ Every player also
  has a free invite code (section 5.1.4). It earns XP, never a share of the
  fee.
- A referrer earns a share of the 5% protocol fee. The referrer earns this share
  on every league that a referred player joins. The share depends on how many
  players the referrer has brought in:

  | Referred players | Referrer's share of the fee |
  |---|---|
  | 0 to 9 | 30% |
  | 10 to 19 | 35% |
  | 20 to 49 | 40% |
  | 50 to 99 | 45% |
  | 100 or more | 50% |

  An appointed influencer always earns 50%, at any referred-player count.
- The voucher records the share at join time. The contract accrues the share. The
  referrer claims it on-chain. A recorded share never changes later.

**The founders confirmed this section on 2026-08-21 and added one rule.** The
referral program must stay active after the public phase starts. Opening
sign-up must not stop referral earnings. The two are separate in the code.

### 7.3 Fiat on-ramp — Done

**What the code does:** a player buys USDC with a card, from the deposit
panel. A Base wallet receives USDC on Base. A Solana wallet receives USDC on
Solana. The player signs nothing. The League.fun API checks that the
wallet belongs to the player, then opens the purchase at Aurea for that wallet.
Only the API talks to Aurea. Aurea's hosted page runs identity checks and the
card payment. The USDC goes to the player's own wallet. League.fun never holds
the funds or a provider wallet key. A card status never creates game credit.
Only the on-chain USDC balance pays an entry fee.

`docs/CARD-ONRAMP.md` gives the setup and the recovery steps.

The test deployment runs sandbox purchases, and they do not fund the game. An
operator must still firewall the API to Cloudflare. Until then, a client that
reaches the API directly can forge the IP address that decides eligibility.
v1 had no on-ramp.

### 7.4 Notifications — Done

The app tells a player about events in a league, without the player opening
the app first.

**What the code does:** the backend defines 9 notification types. Every type
always writes a row that the player sees inside the app. A push notification
sits on top of that row. A push reaches only a player who granted permission
and holds a live push subscription. The in-app row exists either way.

| Type | The player learns |
|---|---|
| League published | A league they can join now exists. |
| Streak at risk | Their entry window for the current wave closes soon. |
| Match won / Match lost | Their match result for a round. A draw counts as Match lost, but the copy says "drawn." |
| League completed | Their league ended, and a prize might be ready to claim. |
| Referral signup | Someone joined with their referral code. |
| Badge promotion / Badges lost | Their badge tier changed, up or down. |
| XP awarded | They got XP outside a league result, for example from the paid-league bar (section 5.1.1). |

**A third channel reaches players outside the app.** The backend also announces
a new public league to every Telegram group that the bot belongs to. The
message names the league, says that it is public, and gives the entry fee. A
free league reads "Free entry". Under that text is a join button. The button
opens the leagues list. The message also unfurls the league's own page as a
card. The card shows the entry fee, the prize pool, the player count, and the
start date. Only `league_published` uses this channel. The other 8 types do
not.

A private league sends no League published notification. The entry code is the
invitation. Section 2.7 names the one gap in this list: the app does not tell a
player when their league is cancelled.

### 7.5 Farcaster mini app — Done, not launched

League.fun runs as a mini app inside Farcaster.

**What the code does:** the mini app is complete. The League.fun wallet signs
every money action with no prompt, and League.fun pays the gas. The player
moves USDC in from the Farcaster wallet (section 7.7). A prize that an earlier
mini app join credited to the Farcaster wallet is claimed by that wallet, in
the mini app, and that wallet pays the gas for the claim. The contract pays the
address that sends the claim. The app also ships the security header that
Farcaster needs. Production keeps the earlier signer, where the Farcaster wallet
signs and pays gas, until a test on a phone passes.

The mini app links X and Discord through a browser, because X and Discord
refuse to run inside the mini app. The player signs in there with the same
Farcaster account, and the browser links only on that account (owner,
2026-11-05).

The mini app has 1 known limit. The app advertises a webhook to Farcaster. No
code implements that webhook.

---

### 7.6 Deposit from another network — Blocked

**What the code does:** the deposit panel offers its methods one at a time.
The player sends USDC on Base to their wallet address, pays from a wallet they
linked (section 7.7), converts funds from another network, or buys USDC by
card (section 7.3). The conversion opens Privy's deposit window. The player
sends USDC, USDT or ETH from another network, and Privy delivers USDC on Base
to the player's own wallet. League.fun never holds the funds. Only the
on-chain USDC balance pays an entry fee.

The panel for a Base wallet names the network first. Its network step shows
Solana as "Available soon", and the conversion offers no Solana token. A
Solana balance card has its own deposit view instead. It shows the Solana
address and opens Privy's funding window. A league join skips the network
step and uses the league's network.

**Why the status is Blocked:** the method is off until an operator turns on
Privy crypto deposits and sets `VITE_PRIVY_DEPOSITS`.
`docs/DEPLOY-RUNBOOK.md` names the steps. The method is not offered in the
Farcaster mini app, because Privy delivers only to a Privy wallet.

---

### 7.7 Pay from your wallet — Done

**What the code does:** a web player who linked a wallet, such as MetaMask,
can pay from it. The linked wallet signs one USDC `ReceiveWithAuthorization`
message (EIP-3009). The League.fun wallet submits it, so the player pays no
network fee. In a league join this method comes first and moves only the
shortfall, then the join continues. Elsewhere the player enters an amount.
The linked wallet never signs a join. A smart wallet that is not deployed on
Base yet cannot pay this way. A reload after the signature offers to finish
the payment.

In the Farcaster mini app the method is "Use your Farcaster wallet balance".
The Farcaster wallet signs the same message. If it cannot sign that message,
or it is a smart wallet that is not deployed yet, it sends a plain USDC
transfer instead and pays the gas for that one transfer.

On Solana, a player who signed in with a Solana wallet, such as the Seeker
wallet or Phantom, can pay from it into the League.fun Solana wallet. The
player enters an amount and reviews the transfer. The brought wallet then asks
for one approval and sends the USDC. It pays the network fee in SOL. Its first
payment also pays the rent that opens the USDC account of the League.fun
wallet. This method is not offered in a Solana league join. The brought wallet
never signs a join.

## 8. Closing

Every mechanic above carries a status that says whether the code builds it,
and how.

A player who reads this document knows the real rules. The rules cover the
team, the captain, the matches, the badges, the prize split, and the fee.

The **Status** label is the point of this document. Intent describes what the
game should do. Status describes what the code does. The 2 do not always
match. This document names every place where they differ.

This document holds mostly that record, and one exception. It does not hold a
roadmap or a launch date, except for the appendix below. The open issues and
`docs/NIGHTLOG.md` hold the rest of that material.

---

## Appendix: 6-month roadmap

This appendix is different from the rest of this document. It states intent
and target dates, not verified code behavior. It carries no **Status** label,
because no code implements a future date. The sections above keep their
contract: every claim there traces to a specific package, or to the deployed
Gateway contract. This appendix does not.

```mermaid
timeline
    title League.fun roadmap, September 2026 to February 2027
    section Phase zero (2026-09-01 to 2026-10-01)
        Ships : Free leagues, up/down tokens, more 5 USDC leagues
        Community : Chefpino, Jacoos, Italian KOLs, LatAm and APAC via Cryptosintesi
    section Phase one (2026-10-01 to 2026-11-15)
        Ships : Farcaster and Base App mini app, Flash League, xStocks
        Explore : Base ecosystem fund, Limitless collaboration
        Harden : Security audit, AI plus audit firm
    section Phase two (2026-11-15 to 2027-02-15)
        Ships : Third-party integrations, multichain transition
        Explore : Co-revenue product, Limitless or other
```

### Phase zero (2026-09-01 to 2026-10-01, 4 weeks)

Ships: free leagues, up/down tokens (a coin slot that can go long or short),
and more 5 USDC leagues. Free leagues carry the status Done in section 2.4
today. Up/down tokens carry the status Done in section 3.4. The mainnet upgrade
this phase needed already shipped.

Community push: Chefpino, Jacoos, and a set of Italian KOLs (key opinion
leaders). Cryptosintesi manages LatAm and APAC creators.

### Phase one (2026-10-01 to 2026-11-15, 4 to 6 weeks)

Ships: the Farcaster and Base App mini app launch, with a social announcement
and a co-marketing campaign. The mini app itself already ships in this
repository; see section 7.5. This phase is the launch push: the account
association and the remaining Privy checks. It also ships Flash League
integration (a short-format league) and an xStocks integration (tokenized
stocks as a coin pool).

Explore: apply to the Base ecosystem fund, and a possible collaboration with
Limitless.

Harden: a security audit, combining an AI review and an audit firm.

### Phase two (2026-11-15 to 2027-02-15, 8 to 12 weeks)

Ships: a co-revenue product, with Limitless or another partner, third-party
app integrations, and the multichain transition.

### Targets by phase

| Metric | Phase zero | Phase one | Phase two |
|---|---|---|---|
| Monthly active users | 500 | 1,000 | 2,500 to 5,000 |
| Users per 5 USDC league | 20 | 50 to 100 | 250 to 500 |
| Users per free league | 100 | 250 | Occasional, sponsor-funded |
| Users per Flash League | — | — | 50 |
| X (Twitter) followers | 1,000 | 5,000 | 10,000 |

Phase zero also targets the first community-run custom leagues.

---

## Changelog

Newest first. Every entry names the pull request that caused it. See
[How to version this document](#how-to-version-this-document) for what each
level means.

### 16.1.0 — 2026-12-08 (PR #708)

MINOR. Section 7.7 adds "Pay from your wallet" on Solana. A brought Solana
wallet sends USDC to the League.fun Solana wallet and pays the fee in SOL. It
is not offered in a join. The label stays **Done**.

### 16.0.0 — 2026-12-04 (PR #694)

MAJOR. Section 7.1: the X handle as the name is opt-in. Every player, existing
players included, starts on the username. A reader of 15.0.0 believes that
linking X shows the handle by default. The switch moves from the X row of the
profile to Edit profile. The label stays **Differs**.

### 15.0.0 — 2026-12-01 (PR #670)

MAJOR. Section 1 names Solana next to Base. A reader of 14.3.0 believes the game runs on Base only. Section 2.1 names leagues by run number, not wave. Section 2.3 sets the entry window per schedule, with 36 hours in production. A reader of 14.3.0 believes the window is always 48 hours.

### 14.4.0 — 2026-12-01 (PR #669)

MINOR. Section 7.3 moves from **Differs** back to **Done**: the owner switched
card purchases on again, because Transak works again.

### 14.3.0 — 2026-11-27 (PR #651)

MINOR. Section 5.1 adds that a PRO purchase or a PRO code keeps the time of a
badge that the player already holds, so it never takes away a multiplier.

### 14.2.0 — 2026-11-27 (PR #648)

MINOR. Section 5.3 adds a way to get PRO: a single-use code from a contest. A
redeemed code grants the same permanent badge as a purchase, at no cost.

### 14.1.0 — 2026-11-27 (PR #647)

MINOR. Section 7.1: a player with a linked X account can choose to be shown by
the username instead of the X handle. The label stays **Differs**, because the
app still does not show both names together.

### 14.0.0 — 2026-11-26 (PR #649)

MAJOR. Section 2.4 raises the follower limit for free public leagues from 10
to 50. A reader of 13.0.0 believes that an X account with 10 followers can
join a free public league. That belief is now wrong.

### 13.0.0 — 2026-11-26 (PR #645)

MAJOR. Section 7.3 moves from **Done** to **Differs**: the owner switched card
purchases off. A reader of 12.0.0 believes that a player can buy USDC with a
card from the deposit dialog. That belief is now wrong.

### 12.0.0 — 2026-11-23 (PR #627)

MAJOR. Section 5.1.2: the quest "Finish a free league" is paused, so it is not
listed and pays nothing. A reader of 11.0.0 believes that a finished free
league pays 25 XP. Section 5.1.3: the owner removed the bar to 100 XP from
the intent, and the page does not mention free leagues. The 100 XP rule for a free public league
does not change.

### 11.0.0 — 2026-11-23 (PR #625)

MAJOR. Section 5.1.2: the second founder quest checks a follow of @2140samuel,
not @samdotfi. A reader of 10.0.0 believes that a follow of @samdotfi pays the
quest.

### 10.0.0 — 2026-11-21 (PR #618)

MAJOR. Section 7.2: every player now has a free invite code, and a player who
signed up with one cannot add a referral code later. A reader of 9.1.0
believes that no account other than PRO or an influencer has a code, and that
any player without a referral code can add one later. Both beliefs are now
wrong. Section 5.1.4 adds the invites with the label **Done**. Section 5.1.2
adds the repost quest. Section 5.1.3 moves from **Differs** to **Done**: the
page shows the Invite list.

### 9.1.0 — 2026-11-20 (PR #618)

MINOR. Section 5.1.3 adds the Reward Hub page with the label **Differs**: the
Invite list ships with the invite codes. Every earlier statement stays true.

### 9.0.0 — 2026-11-20 (PR #618)

MAJOR. Section 2.4: a free public league needs 100 XP as well as the follow of
League.fun on X. A reader of 8.0.0 believes the follow is enough, and that
belief is wrong. Section 5.1.2 adds the Reward Hub quests with the label
**Done**.

### 8.0.0 — 2026-11-20 (PR #618)

MAJOR. Section 2.4: a free league pays XP at ×1.0 and counts for no streak. A
reader of 7.0.0 believes a free league builds a streak and takes the badge
multiplier, and that belief is wrong. Section 5.2 states that joining only the
free league of a wave ends the streak. Section 5.1 states that XP never
decreases and adds the ledger. Section 5.1.1 adds the paid-league bar with the
label **Done**. Section 7.4 adds the XP awarded notification.

### 7.0.0 — 2026-11-18 (PR #610)

MAJOR. Section 2.7 states that a cancel refunds each entry minus the 5%
protocol fee, and that the app says so. The text said a player got back their
own entry fee. A reader of
6.0.1 believes the refund is the whole fee, and that belief is wrong. The code
did not change.

### 6.0.1 — 2026-11-09 (PR #516)

PATCH. Section 6.3 states the cause of the change correctly: the gas sponsor
paid the rent, and an attacker closed each new account to keep it. It adds
that the recipient's account must belong to the recipient.

### 6.0.0 — 2026-11-09 (PR #515)

MAJOR. Section 6.3: a Solana withdraw no longer creates the recipient's USDC
account. The app refuses an address without one. ~~A player with USDC and no
SOL could not withdraw to a new address, because the rent came from their
wallet.~~ Corrected in 6.0.1.

### 5.4.0 — 2026-11-09 (PR #491)

MINOR. Section 2.9 adds XP-gated leagues with the label **Done**. An admin
sets a minimum lifetime XP on a one-off league or a schedule. Every league
without a minimum keeps its existing rules. An operator can exclude any
scheduled or one-off league from waves. The refusal shows the player's XP with
two decimals and rounds it down.

### 5.3.0 — 2026-11-09 (PR #421)

MINOR. Section 2.8 adds Discord community leagues with the label **Done**.
Privy and Discord membership gate each join. The section records roles,
single-entry Discord accounts, community-only announcements, and unlisted
links. Every earlier league type keeps its existing rules.

### 5.2.0 — 2026-11-06 (PR #504)

MINOR. Section 7.3 moves the fiat on-ramp from **Blocked** to **Done**.
Production purchases are on for Base and Solana wallets. The firewall stays
open work, so a client that reaches the API directly can forge its IP address.

### 5.1.0 — 2026-11-06 (PR #503)

MINOR. Section 7.3 adds card purchases for Solana wallets, in the sandbox on
the test deployment only. The label stays Blocked, and production purchases
stay off.

### 5.0.0 — 2026-11-06 (PR #495)

MAJOR. Section 2.4 adds an eligibility condition to free public leagues: the
linked X account is at least 3 days old, has at least 10 followers, and is not
suspended. A Farcaster
account with no X account no longer passes. A failed check now stops the join
and does not let it through. A reader of 4.1.0 believes that any follower or
Farcaster player can join. The labels do not change.

### 4.1.0 — 2026-11-05 (PR #484)

MINOR. Section 7.5 adds linking X and Discord from the mini app through a
browser. Section 2.4 drops the statement that the mini app cannot link X. The
pass for a Farcaster account with no X account stays. The labels do not change.

### 4.0.0 — 2026-11-03 (PR #466)

MAJOR. Section 2.4 adds a condition to free public leagues: the player follows
League.fun on X first. A reader of 3.9.0 believes any player can join a free
league, and that belief is now wrong. The label stays **Done**.

### 3.9.0 — 2026-11-02 (PR #454)

MINOR. Section 7.1 adds Discord as a sign-in method and says a player links the
other methods from the profile. The section also names Farcaster, which shipped
earlier, and calls Twitter by its current name, X. The label stays **Done**.

### 3.8.0 — 2026-10-27 (PR #420)

MINOR. Section 6.1.1 adds fixed paid places with the label **Done**. An admin
or a player can pay up to 100 places with whole percentages. 100 is the largest
split the other rules admit, because a place takes at least 1% and the places
total 100%. The section records tie sharing, boundary ties, renormalization,
and the absence of an entry-fee floor. A league without this option keeps the
earlier payout ladder.

### 3.7.0 — 2026-10-22 (PR #417)

MINOR. Section 2.5 moves sponsored leagues from **Blocked** to **Done**. The
mainnet upgrade on 2026-10-22 added the sponsorship function, for leagues that
settle by Merkle. Every new league settles that way. Section 2.6 keeps the label
**Done** and changes its status text: no loop limits a new league, and only a
league created before the upgrade still pays in a loop. Every earlier statement
stays true, so a reader of 3.6.0 is out of date but not wrong.

### 3.6.0 — 2026-10-19 (PR #319)

MINOR. Section 6.3 records how a claim pays a Merkle league on Base and on
Solana: one claim card per wallet per chain, as before, with one transaction
per league on Base and packed transactions on Solana. Section 6.3 adds the
withdraw on each chain's balance card. Section 2.7 records that the app now
shows a cancelled league and its refund. The label stays **Differs**, because
a cancelled league sends no notification and still counts toward a streak.
Every earlier statement stays true for a legacy league, so a reader of 3.5.0
holds a belief that is incomplete rather than wrong.

This entry replaces the 2.1.0 entry that PR #319 carried before it merged
`main`. That entry moved section 7.3 to Done through Privy's funding flow.
Section 7.3 keeps its 2.2.0 status: card purchases go through Aurea, and the
conversion from another network is section 7.6.

PR #319 carried this entry as 3.4.0 before it merged `main` again. PR #402
and PR #403 took 3.4.0 and 3.5.0 first.

### 3.5.0 — 2026-10-19 (PR #403)

MINOR. Section 4.1 adds that a league starts on a price read within 90 seconds
after its start time. Team performance is measured from that price. Before
this change, the start price could be a snapshot up to 10 minutes old. A price
move in those minutes counted toward every team's score. Section 4.1 already
said that a coin scores its change since the start of the league, so that
statement stays true and is now more exact.

### 3.4.0 — 2026-10-19 (PR #402)

MINOR. Section 4.1 adds when a round and a league close: on a price read
within 90 seconds after the round's match time or the league's end time. A
round resolves 2 minutes after its match time. Before this change, a round
could resolve and notify 5 minutes before its match time, on a price up to 10
minutes old. The earlier text did not state the closing time, so no earlier
statement becomes false.

### 3.3.0 — 2026-10-13 (PR #380)

MINOR, by the owner's call for this pull request. The section 7.2 change
moves where new referral credit lands, which the versioning rule would class
as MAJOR. The owner chose MINOR because no balance moves and every old balance
stays claimable where it is. This is not a precedent: a later change to where
money lands follows the rule. Sections 7.1 and 7.5: the
Farcaster mini app uses the League.fun wallet, and League.fun pays its gas.
A prize that an earlier mini app join credited to the Farcaster wallet is
claimed there by that wallet. Section 7.7 adds "Use your Farcaster wallet
balance", with a plain transfer when the Farcaster wallet cannot sign the
message. Section 7.2: a referral belongs to the user, and new referral credit
goes to the referrer's League.fun wallet. A balance earned earlier stays on
the wallet that earned it.

### 3.2.0 — 2026-10-12 (PR #380)

MINOR. Section 7.7 adds "Pay from your wallet" with the label Done. Section
7.6 lists it as a deposit method and drops SOL and the Solana sources from the
conversion. No reader of 3.1.0 holds a wrong belief about money, scoring, or
eligibility.

### 3.1.0 — 2026-10-12 (PR #380)

MINOR. Section 7.6 adds a deposit from another network, with the label
Blocked: the code converts funds through Privy, and it waits for an operator
to turn on Privy crypto deposits. The deposit panel now names the network
first. No reader of 3.0.0 holds a wrong belief about money, scoring, or
eligibility.

### 3.0.0 — 2026-10-06 (PR #347)

MAJOR. Section 7.2 ends the invite-only phase. Sign-up no longer needs a
referral code, and the invite screen is gone. A reader of 2.2.0 believes that a
new player needs a code, which is now wrong about eligibility. The referral
economy does not change: the founders' rule of 2026-08-21 keeps it separate
from sign-up. Section 7.2 drops the two invite gates and the manual entry page.
Section 5.3 drops the sentence about invite capacity. Section 7.2 also adds a
mechanic: a player who signed up without a code adds one later, from the
profile, once. It states that two players can refer each other.

### 2.2.0 — 2026-10-06 (PR #345)

MINOR. Section 7.3 keeps the label Blocked and changes its status text. The
player no longer signs a message: the League.fun API opens the purchase for a
wallet that it checks belongs to the player. The dependency changes from
Aurea's browser settings to Aurea's tenant-wallet switch and an operator
firewall step. Production purchases stay off, and test runs sandbox purchases
that move no money, so no reader holds a wrong belief about money, scoring, or
eligibility.

### 2.1.0 — 2026-10-05 (PR #337)

MINOR. Section 7.3 moves the fiat on-ramp from Not built to Blocked: PR #321
built card purchases through Aurea, and production waits for provider setup.
The **Blocked** label now covers a provider setting as well as the Gateway
contract, and each Blocked section names its dependency. Section 2.5 already
names the Gateway. A reader of 2.0.0 holds a belief that is out of date, not
wrong about money: no player can buy with a card in production yet.

### 2.0.0 — 2026-09-28 (PR #316)

MAJOR. Section 5.2 moves the effective wave close to 2 hours after its last
known league stops enrolling. A reader of 1.4.0 would expect a missed wave to
break a streak at enrollment end. The delay changes when a player can lose a
streak and an earned badge. It also bridges the mint gap between wave slots.

### 1.4.0 — 2026-09-12 (issue #217)

MINOR. Sections 6.1 and 6.2 record that the prize ladder is per schedule. The
winner share and the power-law exponent are columns on a schedule; a league
copies both when it is minted and keeps them for its whole life, because a
payout must not change under people who already joined. An operator sets both
explicitly — the panel refuses to leave either unset — and every league that
existed before the columns keeps the platform ladder, the top 30% at an
exponent of 0.65. The owner asked for this because a short-format league pays a
different slice of the table. See `docs/DECISIONS.md`, 2026-09-11. It moves no
status label and removes no mechanic, so a reader of 1.3.0 holds a belief that
is incomplete rather than wrong.

### 1.3.0 — 2026-09-10 (PR #187)

MINOR. Adds the direction mechanic: a coin can score in the Down direction.
Every Up coin scores as before, so a reader of version 1.2.0 holds a belief
that is incomplete, not wrong. The owner made that call on 2026-09-06. Adds
section 3.4 with the owner's rules, the Down formula in section 4.1, the
Direction row in the terminology table, and moves up/down tokens to Done in
the roadmap.

### 1.2.0 — 2026-09-09 (PR #227)

Section 7.4 records the fixed Telegram announcement layout: the message now
names the league, its type and its entry fee, and carries a join button to the
leagues list. The card still unfurls the league's own page. The status label
stays Done. See `docs/DECISIONS.md`, 2026-09-09. This adds facts to the
channel and removes no mechanic, so this is a MINOR bump.

### 1.1.0 — 2026-09-08 (PR #209)

Sections 3.1, 3.3, and 4.1 record the mid-league captain switch that PR #208
shipped: a player names a new captain at any time before the league ends, and
both slots restart scoring at the switch. The status labels stay Done. This
adds a fact and contradicts none, so this is a MINOR bump.

### 1.0.1 — 2026-09-06 (PR #196)

Section 3.1 states no size for the coin pool. The owner decided on 2026-09-06
that the size is not a rule of the game. See `docs/DECISIONS.md`. The rules of
the game do not change, so this is a PATCH.

### 1.0.0 — 2026-09-05 (PR #50)

The first edition. It carries the founder review of 2026-08-21 and a status check
against the code on 2026-09-05.
