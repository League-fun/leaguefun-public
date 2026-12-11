# Scheduled leagues: what an operator owns

**Version 1.1.0** · 2026-12-01 · product specification

This document describes the scheduled-league product after issue #217. It says
what a scheduled league is, what an operator can set on one, and what changed
from the version this replaces.

It is a product document. It states behavior, not implementation. Where a rule
exists for a reason a reader cannot guess, the reason is given.
`docs/superpowers/specs/2026-09-09-scheduler-cron-design.md` is the design and
`docs/DECISIONS.md` is the register of owner calls.

---

## 1. What a scheduled league is

A **schedule** is a recurring league. It has a name, a calendar, and a set of
league settings. The scheduler reads the schedules every minute and opens the
leagues that are due. A league usually opens within a minute or two of its
scheduled time. A check waits while another check is still opening leagues.

A **league** is one run of a schedule. Its name is the schedule's name and a
run number: `Degen Summer - #17`.

A **wave** is the set of leagues that open together. A player's streak counts
waves, not leagues, so the leagues of one wave count once.

Production runs 3 schedules on one wave. Each opens 36 hours after the one
before it, and the pattern repeats every 108 hours.

---

## 2. What changed

### 2.1 A schedule is a database row, not a configuration file

Before, the calendar came from `config.yaml` and the scheduler worked out the
next league from the newest league in the table. An operator changed the
calendar by editing a file on the box and restarting the scheduler.

Now every schedule is a row in `scheduled_jobs`, and an operator changes it in
the admin panel. The scheduler reads the table every tick and holds no cache,
so a change takes effect on the next tick.

The old scheduler is deleted, not disabled. There is no configuration file that
names a league, no flag that chooses between two planners, and no way back
(owner, 2026-09-12). To pause the platform, disable the schedules; there is no
master switch, because a switch that pauses everything is a schedule table with
nothing enabled.

### 2.2 A league's identity is its schedule and its scheduled time

Before, the scheduler decided whether a league already existed by comparing
rendered names. Issue #217 minted a whole mainnet wave twice because of it: the
rows carried two naming generations, a read of one name returned nothing, and
the scheduler opened leagues that already existed.

Now every scheduled time has a row of its own, and the pair of schedule and
time is unique in the database. A second attempt at a time that already ran
finds the row and stops, whatever the league is called. Names are output. No
code reads one to make a decision.

### 2.3 An outage no longer moves the calendar

Before, a scheduler that came back after an outage anchored the next league at
the moment it restarted. The calendar drifted every time, and 25 waves are
missing from the test server's history because of it.

Now the calendar is fixed. An outage that crosses an opening leaves no joinable
league until the next scheduled one, and an operator opens that league by hand
with `scheduler mintfire`. This is deliberate (owner, 2026-09-10). **Read a
multi-day gap after an incident as this rule, not as a fault.**

### 2.4 A league can be hidden

An operator can take a league off the players' screens without deleting its
row. Before, deleting was the only tool, and it left three on-chain leagues
with no row at all: they can never be reconciled or guarded.

Hiding is display only. A hidden league still scores, still resolves, still
distributes and still pays. Filtering it out of the payout would strand real
money, which is worse than the problem hiding solves.

### 2.5 A sponsored league records what it asked for

Before, a league that was meant to carry a 50 USDC treasury seed and opened
with nothing looked exactly like a league that was never meant to carry one.

Now the league records the amount the schedule asked for beside the amount the
treasury covered, and the moment a seed landed. The leagues table marks a league
that came up short, because that is a state of that league: any league can be
topped up after it starts. On-chain behavior is unchanged — a short treasury
still opens the league unseeded rather than failing.

**An operator can top a league up**, from the league's own row in the leagues
table, for any league that is live on chain and has not ended (owner,
2026-09-12). The contract accepts a sponsorship only while a league is Active,
so the panel refuses an ended one rather than spending gas to be told no.

This is a different mechanism from the seed. A seed draws on the Gateway's own
excess balance and can only happen when the league is created; a top-up moves
the platform wallet's own tokens into a league that already exists.

The prize pool changes when the chain says it did, not when the panel sends the
transaction. Anyone can sponsor a league from their own wallet without going
through the panel, so the backend listens for the contract's own event and
credits the pool from that — which is the only way a sponsorship the platform
did not send still shows up.

**The button is switched off for now.** Sponsoring spends the platform's own
funds, and the backend holding a key that can spend is the wrong shape. The panel
should build the transaction and have an operator sign it from their own wallet;
that is [issue #263](https://github.com/League-fun/leaguefun/issues/263), and it
covers cancelling a league too, which needs a contract role no service holds.

~~**It does not work on mainnet either.** `sponsorLeague` is not on the deployed
implementation — it arrives with the v-next upgrade.~~ `sponsorLeague` is live on
mainnet since the 2026-10-22 upgrade, for Merkle leagues only. A league created
before that upgrade is a legacy league and refuses a top-up.

---

## 3. What an operator can set

Every setting below is a column on the schedule and a field in the admin panel.
Three settings are copied onto each league when it opens, and the league keeps
its copy for life: the round cadence and the two prize-ladder settings. An edit
must not re-shape a prize that somebody already entered for.

### 3.1 Identity

| Setting | Meaning |
|---|---|
| **Name** | The league name players read, without the run number. |
| **What it is** | A note for operators. Players never see it. The name has to be the league name, so it cannot also say what the schedule is for. |
| **Enabled** | Off pauses the schedule. It opens no league and keeps its history. |

The **run number** is not a field. It continues the numbering the name already
carries, across the current and the retired naming. Offering a field is how
`#1` lands beside an existing `#92`.

### 3.2 The calendar

A schedule states its calendar in one of two ways.

| Kind | Meaning |
|---|---|
| **Interval** | An anchor time and a period. Production uses this: no cron expression can say "every 108 hours from this moment". |
| **Cron** | A Quartz expression, in UTC. Use it for a calendar a person would describe in words, such as a short-format league every 6 hours. |

The panel has a **builder** for cron expressions. Pick a shape — every N hours,
once a day, twice a day, or weekly on chosen days — and it writes the
expression. Presets are also offered, and every one is checked by the scheduler
before it is shown. The expression stays editable by hand.

**Next runs** shows the next 6 openings for the schedule as it stands, with the
wave each one lands in. The dates come from the scheduler itself, so the panel
cannot promise a calendar the scheduler will not keep.

Only UTC is accepted. A second timezone needs a daylight-saving test first: a
job at 02:00 in a zone that skips 02:00 on one day a year has no valid time.

### 3.3 Durations

| Setting | Meaning |
|---|---|
| **Enrollment** | How long players can join, from the moment the league opens. |
| **League runs** | How long the league lasts after enrollment closes. |
| **Round every** | How often a round is played. |

A league starts the instant enrollment closes. There is no gap.

### 3.4 Money

| Setting | Meaning |
|---|---|
| **Entry fee** | In cents. 0 makes the league free. |
| **Sponsor seed** | In cents. The treasury amount the league asks for. The league opens unseeded when the treasury cannot cover it, and records the shortfall. |

### 3.5 The prize ladder

**New.** A schedule sets how much of the leaderboard is paid and how steeply.

| Setting | Meaning |
|---|---|
| **Winner share** | The share of the leaderboard that is paid, in basis points. 3000 is the top 30%. |
| **Payout steepness** | The power-law exponent, times 10000. 6500 is 0.65. A larger number pays rank 1 more and the last winner less. |

**Both are required.** The form refuses 0 and refuses a share below 1%, because
a default a form applies for you is a prize shape nobody chose (owner,
2026-09-11). The form renders the ladder in words as you type it — "Of 100
players, the top 30 are paid. Rank 1 takes 10.6% of the prize pool, and the
last winner 0.4%." — so the two numbers can be checked against the intent
rather than against each other.

Every league that existed before these settings keeps the platform ladder, the
top 30% at 0.65, and its shape does not change.

A short-format league pays a different slice of the table than a 72-hour league
(owner, 2026-09-11). That is why this is a setting and not a constant.

Two rules hold at every ladder. A tie that crosses the winner limit includes the
whole tie group. Every winner receives at least the entry fee back, except when
a tie expands the winner set to the whole league — then the pool is split
equally and every player takes a small loss, because the pool is 95% of the
entry fees.

### 3.6 The wave

| Setting | Meaning |
|---|---|
| **Wave key** | Schedules that share a key and a cadence form one wave. |

A player's streak counts waves. The panel refuses an edit that would take a
schedule out of its siblings' wave, and names the schedules it would separate.
An operator can confirm the split deliberately.

A free schedule (entry fee 0) has no wave, whatever its wave key or its
"exclude from waves" setting. Its leagues count for no streak
(`docs/DECISIONS.md`, 2026-11-20).

Schedules share a wave only when they agree on kind and period **and** their
anchors sit within one period of each other. A schedule that stopped running is
a wave behind, so turning it back on is a split, and the panel says so.

### 3.7 Other settings

| Setting | Meaning |
|---|---|
| **Upcoming before open** | Create the league this long before enrollment opens. In that time it shows under **Upcoming** on the leagues page, and nobody can join it. The announcement still goes out when enrollment opens (`docs/DECISIONS.md`, 2026-12-03). 0 creates the league when it becomes joinable. A lead longer than the enrollment window is refused: it would show two open leagues of one schedule at once. |
| **Coin pool size** | How many of the top coins the league draws from. 0 uses the platform default. |
| **Reserves** | Whether every player must submit 3 reserves. |
| **Discord gate** | Limit entry to members of one Discord server. Optional roles limit entry further. A channel receives the league posts. |
| **Unlisted** | Keep the league off the web list while its direct link stays open. |
| **Minimum XP** | The lifetime XP a player needs to enter. 0 means no XP gate. |
| **Exclude from waves** | Create each league without a wave. The league does not count for streaks or send streak reminders. |

The admin form selects wave exclusion when an operator sets a minimum XP. The
operator can clear the selection.

The Discord gate uses the shared League.fun bot. The admin selects a server,
roles, and a channel from the bot's lists. An empty role list means any server
member can join.

A Discord-gated league uses Merkle settlement. It gives XP, but creates no
wave and does not count for streaks. It sends no push or Telegram announcement.

Unlisted works with or without a Discord gate. It excludes the league from
waves, push, and Telegram announcements. A configured Discord channel still
receives its posts. Hidden instead returns 404 to a player who has not joined.

Minimum XP limits entry only. An XP-gated league keeps its wave, streaks, and
announcements unless the operator excludes it from waves. It works with any
settlement mode. With a Discord gate as
well, a player must pass both. League.fun checks XP first.

---

## 4. One-off leagues

An operator can open a single league that is not a schedule. It is on the
**Leagues** tab, called **New league**, and it asks for league settings only —
no calendar, because somebody opening one league is not writing one.

It is still a schedule row, with a flag that retires it after its one league.
That is deliberate: the scheduler's claim, voucher and transaction sequence are
what make opening a league safe, and a second path beside them is how two of
them come to disagree.

The form has one optional calendar field, **Opens**. The operator leaves it at
**Now**, or sets a date and a time. The time is typed in UTC or in Italian time
(CET in winter, CEST in summer). The form shows the opening, the start of play
and the end on both clocks before the operator saves.

The opening is the moment players can join. Play starts when the **Joinable
for** duration ends.

With **Now**, the operator waits about a minute, because the scheduler checks
the schedules every minute. With a set time, the league opens within about a
minute after that time. Until then the league is a row on the **Schedules**
tab, and the operator can delete it there.

The panel converts the time to UTC. The API accepts one instant and refuses a
past one. The form refuses an Italian time that the clocks skip in spring. This
does not change the UTC-only rule for a cron schedule in section 3.2: a single
instant has no daylight-saving case, and a recurring time does.

If the league fails to open, the scheduler retries it until its enrollment
window closes. The first retry goes on the next check, about a minute later.
Each later retry waits twice as long as the one before, from 1 minute up to
1 hour. It is not silently lost. Each retry takes a new
run number, so a league that needed retries leaves a gap in the numbers.

If no check runs while the enrollment window is open, the scheduler skips the
league and retires the row. Two causes are a paused row and a scheduler that is
down. The league does not open later.

---

## 5. Flash leagues

A flash league is a short-format league. It is on the roadmap for phase one and
nothing implements the format itself yet.

The scheduler can express and open one today. A schedule named `Flash League`
arrives with the deploy, **paused**, as the platform's only cron schedule:

| Setting | Seeded value |
|---|---|
| Calendar | cron, daily at 00:00 UTC |
| Enrollment | 2 hours |
| League runs | 6 hours |
| Round every | 1 hour |
| Entry fee | 100 cents |
| Winner share | 1000 (the top 10%) |
| Payout steepness | 10000 (1.0) |
| Wave key | `flash`, its own |

**Every one of those numbers is a draft.** The prize ladder in particular is a
placeholder, not a product decision. Set them and turn the schedule on
deliberately.

The wave key is its own on purpose. A schedule with a different cadence under a
shared key would collide with the other schedules' wave numbers at unrelated
times, and group leagues that share no wave.

---

## 6. What is not built

| Not built | Why |
|---|---|
| A cap on players per league | There is no column, no contract parameter and no enforcement. The product sets no cap. Every new league settles by Merkle, so no payout loop limits its size. A Base league created before the 2026-10-22 upgrade still pays in a loop near 700 players. Issue #201. |
| A manual coin pool | Every scheduled league draws from the top coins. Nobody has asked for a hand-picked list. |
| A second timezone | It needs a daylight-saving test first. |
| Cancelling a league on chain | It needs a contract role no service holds. |
| Sponsoring a league from the panel | ~~The action is built and works on every other network. `sponsorLeague` is not on the deployed mainnet implementation, so the panel reports that instead of failing on chain. It arrives with the v-next upgrade.~~ `sponsorLeague` is live on mainnet since the 2026-10-22 upgrade, for Merkle leagues. The button stays disabled until an operator's own wallet signs the transaction (issue #263). |

---

## 7. What an operator should know before changing a schedule

1. **The run number continues by itself.** Never try to set it.
2. **Check Next runs before saving.** It shows the openings and the waves.
3. **A wave split is refused, not prevented.** The panel names what it would
   separate. Confirm it only when you mean it.
4. **A schedule that has opened a league is paused, never deleted.** Its history
   is what refuses a repeat.
5. **The prize ladder a league opens with is the one it pays.** Changing the
   schedule does not change a league that is already running.
