# Issue #6 — Adopt GORM AutoMigrate as the structural SSOT + clean up `pkg/models`

**Status:** design / read-only analysis. No code changed.
**Author target:** backend repo (`/home/marco/Documents/projects/lockedin/backend`), GORM v1.31.1, pg driver v1.6.0.
**Live schema reference:** `db/schema.sql` (17 tables) + `db/migrations/001..022`, deployed at `dedraft:/root/backend2` (git `91b0a82`; `main` is ahead).

---

## 0. Executive intent

Replace the hand-maintained `db/schema.sql` with **GORM models as the structural source of truth**, applied via **AutoMigrate**. Keep `db/migrations/` ONLY for destructive/transform changes AutoMigrate cannot do (drops, renames, narrowing, backfills, the enum `CREATE TYPE`). Aggressively clean `pkg/models` — but **never let a Go cleanup change the live DB shape implicitly**. The hard constraint: *the models must generate a schema byte-equivalent to the current live DB so the first AutoMigrate against prod is a near-noop.*

The originally-proposed structs in the issue are obsolete and ignored.

---

## 1. Current data-layer catalog

### 1.1 Custom Go types (in `pkg/models/models.go`)

| Type | Definition | Notes |
|---|---|---|
| `UserID` | `= string` (alias) | privy user id; PK of `users` |
| `LeagueID` | `= uuid.UUID` (alias) | |
| `CoinID` | `= string` (alias) | coingecko coin id |
| `BadgeTier` | `string` (named type) | maps to PG enum `badge_tier('rookie','expert','master','pro')` |
| `NotificationType` | `string` (named type) | discriminator; payload in JSONB |
| `SwapEvent` | struct | embedded as JSONB array inside `league_participants.swap_events` (stored as a Go `string` column, app marshals) |

Special storage idioms in play:
- **`pq.StringArray` + `type:text[]`** — `leagues/pending_leagues.supported_coins`; **`text[4]` / `text[3]`** fixed-length arrays — `*.players` (4) and `*.reserves` (3) on participations + match_participants.
- **decimal-as-string** for big uint256 amounts that overflow int64: `vouchers.expected_value` `NUMERIC(78,0)`, `league_rewards.amount_usdt` `NUMERIC(78,0)`, `pending_pro_purchases.amount` / `pro_purchases.amount` `NUMERIC(78,0)`, `leagues.prize_pool` **TEXT** (note: TEXT, not numeric — guarded by a regex CHECK).
- **int64 smallest-units** where bounded: `users.referral_earnings_*` BIGINT, `referral_credits.amount_usdt` BIGINT.
- **NUMERIC(20,4)** for LP/XP: `users.xp`, `league_leaderboards.lp_earned` (mapped to Go `float64`).
- **JSONB**: `league_participants.swap_events` (default `'[]'`), `contract_events.payload`, `notifications.payload` (default `'{}'`).
- **transient field**: `LeagueLeaderboard.Multiplier` `gorm:"-"` (not a column).
- **singleton row**: `chain_sync_state.id BOOLEAN PK CHECK (id = true)` + seed `INSERT ... VALUES (true,0) ON CONFLICT DO NOTHING`.

### 1.2 Table → struct map (17 tables + 1 embedded struct)

| # | Table | Struct (file) | `TableName()` override? |
|---|---|---|---|
| 1 | `users` | `User` (models.go) | no (gorm pluralizes → `users` ✓) |
| 2 | `leagues` | `League` (models.go) | no (→ `leagues` ✓) |
| 3 | `pending_leagues` | `PendingLeague` (models.go) | no (→ `pending_leagues` ✓) |
| 4 | `coin_snapshots` | `CoinSnapshot` (models.go) | no (→ `coin_snapshots` ✓) |
| 5 | `league_participants` | `LeagueParticipation` | **yes** |
| 6 | `pending_league_participants` | `PendingLeagueParticipation` | **yes** |
| 7 | `vouchers` | `Voucher` (gateway.go) | no (→ `vouchers` ✓) |
| 8 | `contract_events` | `ContractEvent` (gateway.go) | no (→ `contract_events` ✓) |
| 9 | `chain_sync_state` | `ChainSyncState` (gateway.go) | **yes** |
| 10 | `matches` | `Match` (models.go) | no (→ `matches` ✓) |
| 11 | `match_participants` | `MatchParticipant` (models.go) | no (→ `match_participants` ✓) |
| 12 | `league_leaderboards` | `LeagueLeaderboard` | **yes** |
| 13 | `league_rewards` | `LeagueReward` | **yes** |
| 14 | `referral_credits` | `ReferralCredit` | **yes** |
| 15 | `notifications` | `Notification` | **yes** |
| 16 | `pending_pro_purchases` | `PendingProPurchase` (pro_purchase.go) | **yes** |
| 17 | `pro_purchases` | `ProPurchase` (pro_purchase.go) | **yes** |
| — | (embedded) `SwapEvent` | JSONB element, not a table | n/a |

### 1.3 Constraints / indexes inventory (what AutoMigrate must reproduce)

**Named CHECK constraints** (must be reproduced by name so a re-run is a no-op):
- `users_xp_nonneg` `CHECK (xp >= 0)`
- `users_no_self_referral` `CHECK (referrer_user_id IS NULL OR referrer_user_id != privy_user_id)`
- `leagues_prize_pool_nonneg_int` `CHECK (prize_pool ~ '^[0-9]+$')`
- `leagues_entry_code_format` / `pending_leagues_entry_code_format` `CHECK (entry_code IS NULL OR entry_code ~ '^[A-Z]{4}[0-9]{2}$')`
- `leagues_custom_must_have_entry_code` / `pending_leagues_custom_must_have_entry_code`
- `leagues_custom_name_max_25` / `pending_leagues_custom_name_max_25`
- `league_type IN ('scheduled','custom')` (inline, **unnamed** in current schema)
- `entry_fee >= 0` (inline, unnamed)
- `amount_bps > 0 AND amount_bps <= 10000` (league_rewards, unnamed)
- `split_bps > 0 AND split_bps <= 10000` + `amount_usdt > 0` (referral_credits, unnamed)
- the 4-way time-ordering CHECK on leagues/pending_leagues (`enrollment_start < enrollment_end AND enrollment_end <= start_time AND start_time < end_time`) — **unnamed** in current schema.
- `chain_sync_state` `CHECK (id = true)` (unnamed)

**Indexes (non-PK):**
- `idx_matches_league_id`, `idx_match_participants_user_id`
- `idx_leagues_wave_id` PARTIAL `WHERE wave_id IS NOT NULL`
- `idx_pending_leagues_wave_id` PARTIAL `WHERE wave_id IS NOT NULL`
- `leagues_contract_league_id_key` **UNIQUE PARTIAL** `WHERE contract_league_id IS NOT NULL`
- `idx_leagues_supported_coins` **GIN** on `supported_coins`
- `idx_league_leaderboards_league_id`, `idx_league_rewards_league_id`
- `idx_league_rewards_wallet_claimed` **EXPRESSION** `(LOWER(wallet_address), claimed)`
- `idx_users_referral_code` **UNIQUE PARTIAL** `WHERE referral_code IS NOT NULL`
- `idx_users_referrer_user_id` PARTIAL `WHERE referrer_user_id IS NOT NULL`
- `idx_users_xp_id` **COMPOSITE** `(xp DESC, privy_user_id ASC)`
- `idx_referral_credits_referrer_user_id`
- `idx_notifications_user_unread` **PARTIAL COMPOSITE** `(user_id, created_at DESC) WHERE read_at IS NULL`
- `idx_notifications_user_all` **COMPOSITE** `(user_id, created_at DESC)`
- `idx_pending_pro_purchases_wallet` **UNIQUE EXPRESSION** `(LOWER(wallet_address))`
- `idx_pro_purchases_user` on `(user_id)`

**UNIQUE constraints (non-index form):**
- `leagues.name`, `pending_leagues.name`, `vouchers.digest`
- `contract_events (tx_hash, log_index)`
- `match_participants (league_id, round_number, user_id)`
- `league_leaderboards (league_id, user_id)`, `league_rewards (league_id, user_id)`, `referral_credits (league_id, referee_user_id)`
- `pro_purchases.tx_hash`

**Foreign keys:** essentially every `*_user_id → users(privy_user_id)` (most `ON DELETE CASCADE`; `leagues.creator_user_id` / `users.referrer_user_id` are RESTRICT/no-action), `*_league_id → leagues(id) ON DELETE CASCADE`, `matches→`/`match_participants→matches`. **NOTE:** the current Go models do NOT declare any FK tags — GORM today does not manage these because nothing calls AutoMigrate. Reproducing FKs is a *new* responsibility (see §5.5 risk).

**Column defaults of note:** `gen_random_uuid()` on every UUID PK, `CURRENT_TIMESTAMP` on timestamps, `'0'`/`'[]'`/`'{}'`/`false`/`0` literals, `'custom'` on `league_type`, `true` on `chain_sync_state.id`.

---

## 2. Per-table proposed cleanup

**Legend:** *Cosmetic* = Go-side rename keeping the same `column:` → free, no DB change. *Destructive* = changes a real column name/type → needs a manual migration, NOT done by AutoMigrate, and deferred to a later phase.

### 2.0 Shared building blocks (new)

Promote the typed-ID layer and a timestamps mixin. Critical rule: **a mixin must reproduce the exact column set/types/defaults** — only use it where columns truly match.

```go
// pkg/models/types.go
type UserID = string          // unchanged (alias keeps 40 call-sites free)
type LeagueID = uuid.UUID      // unchanged
type CoinID = string           // unchanged
// Token amounts that overflow int64 — documented decimal-string alias.
// ALIAS (= string) so it's assignment-compatible everywhere today; the type
// is documentation + a single place to hang a Valuer/Scanner later if wanted.
type TokenAmount = string

// Timestamps: created_at + updated_at pair, NOT NULL, default now().
// ONLY embed where BOTH columns exist with these exact semantics — that is
// currently just `users`. Most tables have created_at ONLY (no updated_at),
// so they get a CreatedAt field directly, not this mixin.
type Timestamps struct {
    CreatedAt time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
    UpdatedAt time.Time `gorm:"column:updated_at;not null;default:CURRENT_TIMESTAMP"`
}
```

> A `CreatedOnly` mixin (just `created_at`) is tempting but GORM embedding + a 1-field mixin buys little and risks accidental `updated_at` creep. Recommend a plain field per table for created-only tables. Decision OD-3.

#### Coin / CoinID

`CoinID` is already an alias used widely (`captain`, array elements). A richer `Coin` value type (symbol+id) is **out of scope** for #6 — it would ripple into coingecko + scheduler scoring and touches no DB column. Keep `CoinID = string`. (OD-4.)

---

Below, each table gives the **proposed struct with the FULL gorm tag set** so AutoMigrate reproduces the current schema, then a current→proposed delta note.

### Table 1 — `users` / `User`

```go
type User struct {
    PrivyUserID UserID `gorm:"column:privy_user_id;primaryKey"`
    Username    string `gorm:"column:username;not null"`
    Timestamps         // created_at + updated_at  (users is the ONLY embedder)

    PfpIndex     int        `gorm:"column:pfp_index;not null;default:0"`
    Status       *string    `gorm:"column:status"`
    ClaimedBadge *BadgeTier `gorm:"column:claimed_badge;type:badge_tier"`
    ClaimedAt    *time.Time `gorm:"column:claimed_at"`

    XP float64 `gorm:"column:xp;type:numeric(20,4);not null;default:0;check:users_xp_nonneg,xp >= 0"`

    ReferralCode            *string `gorm:"column:referral_code;uniqueIndex:idx_users_referral_code,where:referral_code IS NOT NULL"`
    ReferrerUserID          *UserID `gorm:"column:referrer_user_id;index:idx_users_referrer_user_id,where:referrer_user_id IS NOT NULL"`
    IsInfluencerReferrer    bool    `gorm:"column:is_influencer_referrer;not null;default:false"`
    ReferralEarningsPending int64   `gorm:"column:referral_earnings_pending;not null;default:0"`
    ReferralEarningsClaimed int64   `gorm:"column:referral_earnings_claimed;not null;default:0"`
    LastClaimTxHash         *string    `gorm:"column:last_claim_tx_hash"`
    LastClaimAt             *time.Time `gorm:"column:last_claim_at"`

    LeaguesWon  int `gorm:"column:leagues_won;not null;default:0"`
    LeaguesLost int `gorm:"column:leagues_lost;not null;default:0"`

    LastNotifiedStreak int  `gorm:"column:last_notified_streak;not null;default:0"`
    ProViaDev          bool `gorm:"column:pro_via_dev;not null;default:false"`
}
// composite idx_users_xp_id is declared via a Migrator hook or struct-level
// index tags on XP+PrivyUserID (see note below); self-referral CHECK + FK
// likewise (see §2.18).
```

Notes / deltas:
- **NEW tags (no DB change if they match):** `type:numeric(20,4)` on XP (current Go omits it; the column is already numeric(20,4) in prod, so adding the tag makes AutoMigrate agree — *verify* it doesn't try to ALTER). `check:users_xp_nonneg`. The two partial indexes on referral_code/referrer. `default:0` on pfp_index (column already has it).
- **`idx_users_xp_id` (composite `xp DESC, privy_user_id ASC`)**: express with priority+sort:
  `XP gorm:"...;index:idx_users_xp_id,priority:1,sort:desc"` and
  `PrivyUserID gorm:"...;index:idx_users_xp_id,priority:2"`. **Flag to verify** the generated DDL has `xp DESC, privy_user_id` and the pg driver accepts `sort:desc`. Fallback: create it in the pre/post-migrate hook as raw SQL (idempotent `CREATE INDEX IF NOT EXISTS`).
- **`users_no_self_referral` CHECK** + **referrer FK** (`referrer_user_id → users(privy_user_id)`): self-referential FK on the PK + a 2-column-ish CHECK. Put both in the **pre-migrate hook as idempotent raw SQL** (cleaner than fighting tag syntax for a self-FK). Decision OD-5.
- Cosmetic only otherwise. **Zero column changes.**

### Table 2 — `leagues` / `League`

```go
type League struct {
    ID              LeagueID  `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
    Name            string    `gorm:"column:name;not null;uniqueIndex:leagues_name_key"`
    EntryCode       *string   `gorm:"column:entry_code"`
    CreatorUserID   *UserID   `gorm:"column:creator_user_id"` // FK via hook
    EnrollmentStart time.Time `gorm:"column:enrollment_start;not null"`
    EnrollmentEnd   time.Time `gorm:"column:enrollment_end;not null"`
    StartTime       time.Time `gorm:"column:start_time;not null"`
    EndTime         time.Time `gorm:"column:end_time;not null"`
    EntryFee        uint      `gorm:"column:entry_fee;not null;check:leagues_entry_fee_nonneg,entry_fee >= 0"`
    SupportedCoins  pq.StringArray `gorm:"column:supported_coins;type:text[];not null;index:idx_leagues_supported_coins,type:gin"`
    LeagueType      string    `gorm:"column:league_type;not null;default:'custom';check:leagues_league_type_enum,league_type IN ('scheduled','custom')"`
    SuperSubs       bool      `gorm:"column:super_subs;not null;default:false"`
    ContractLeagueID *uint64  `gorm:"column:contract_league_id;uniqueIndex:leagues_contract_league_id_key,where:contract_league_id IS NOT NULL"`
    PrizePool       string    `gorm:"column:prize_pool;not null;default:'0';check:leagues_prize_pool_nonneg_int,prize_pool ~ '^[0-9]+$'"`
    WaveID          *uuid.UUID `gorm:"column:wave_id;index:idx_leagues_wave_id,where:wave_id IS NOT NULL"`
    // table-level CHECKs (time order, entry_code_format, custom_must_have_entry_code,
    // custom_name_max_25) + creator FK declared in the pre-migrate hook (raw SQL),
    // because they are multi-column / conditional and named.
}
```

Notes:
- **Inline single-column tags work**: GIN index, contract_league_id unique-partial, wave_id partial, prize_pool CHECK, league_type CHECK, entry_fee CHECK.
- **Multi-column / conditional named CHECKs go in the hook** (time-order 4-way; entry_code_format; custom_must_have_entry_code; custom_name_max_25). Rationale: they reference 2+ columns or `char_length()`/regex with names that must match exactly; doing them as raw idempotent SQL is safer than per-field `check:` tags whose generated SQL text GORM stores in `pg_constraint` and might re-evaluate as different.
- **GIN tag caveat:** `index:...,type:gin` on a `text[]` column — *flag to verify* the pg driver emits `USING GIN`. Fallback: hook.
- The unnamed inline CHECKs in current schema (`entry_fee>=0`, time-order, league_type IN) — I propose **giving them names** in the new world. This is a Go-side decision but: AutoMigrate adding a *named* CHECK that is logically identical to an existing *unnamed* one will create a **duplicate** constraint on prod (not a conflict — Postgres allows two CHECKs with the same predicate). **This is the single biggest cutover hazard** → see §5.4. Mitigation: a one-time migration drops the old unnamed inline checks on prod before/with first AutoMigrate, OR we keep them unnamed (let GORM auto-name `chk_leagues_*`) and accept GORM's generated names. **Recommend: name them deterministically AND ship a tiny migration that drops the legacy unnamed/auto checks first** (OD-6).
- Cosmetic Go-side; **zero column changes.**

### Table 3 — `pending_leagues` / `PendingLeague`

Same field set as `League` minus `contract_league_id`/`prize_pool`, plus `created_at`. Apply the identical tags (names suffixed `pending_leagues_*`), the same partial wave_id index (`idx_pending_leagues_wave_id`), the same conditional CHECKs in the hook. `CreatedAt time.Time gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`. Keep the `ToLeague` method and the `models_test.go` parity test (it still guards the twin-table invariant — keep it). No DB change.

> **Open structural question (OD-7):** the twin League/PendingLeague duplication is exactly the kind of thing #6 invites cleaning. A shared embedded `leagueCore` struct would DRY it but breaks the `League{Name: ...}` literal ergonomics (the code comment calls this out) and ripples into ~27 `ContractLeagueID` + many field accesses. **Recommend: leave the duplication; keep the parity test.** This is a Go-only refactor with high ripple and zero DB payoff — explicitly out of scope unless the user wants it.

### Table 4 — `coin_snapshots` / `CoinSnapshot`

```go
type CoinSnapshot struct {
    Time      time.Time `gorm:"column:time;primaryKey" json:"time"`
    CoinID    CoinID    `gorm:"column:coin_id;primaryKey" json:"coin"`
    CoinValue float64   `gorm:"column:coin_value;type:double precision;not null" json:"value"`
}
```
Composite PK `(time, coin_id)` — already expressed via two `primaryKey` tags ✓. Add `type:double precision` for exactness (it's the GORM default for float64 on pg anyway — *verify* no ALTER). No change.

### Table 5 — `league_participants` / `LeagueParticipation`

```go
type LeagueParticipation struct {
    LeagueID       LeagueID       `gorm:"column:league_id;primaryKey"` // FK→leagues ON DELETE CASCADE via hook
    UserID         UserID         `gorm:"column:user_id;primaryKey"`   // FK→users  ON DELETE CASCADE via hook
    JoinedAt       time.Time      `gorm:"column:joined_at;not null;default:CURRENT_TIMESTAMP"`
    Captain        CoinID         `gorm:"column:captain;not null"`
    Players        pq.StringArray `gorm:"column:players;type:text[4];not null"`
    Reserves       pq.StringArray `gorm:"column:reserves;type:text[3]"`
    WalletAddress  string         `gorm:"column:wallet_address;not null"`
    SwapEvents     string         `gorm:"column:swap_events;type:jsonb;not null;default:'[]'"`
    ScoringVersion int16          `gorm:"column:scoring_version;not null;default:1"`
}
func (LeagueParticipation) TableName() string { return "league_participants" }
```

Notes:
- **`type:text[4]` / `text[3]`** fixed-length arrays — *flag to verify* AutoMigrate emits exactly `text[4]`/`text[3]` and not plain `text[]` (Postgres ignores the length anyway, but a type-string mismatch could trigger an ALTER attempt). If it mismatches, drop the length in the tag (`text[]`) and accept the cosmetic schema diff (harmless; Postgres stores arrays length-unconstrained) OR pin the type via hook.
- **Possible rename (DESTRUCTIVE, deferred):** the struct is `LeagueParticipation` but the table is `league_participants`. Cleaner would be to name the struct `LeagueParticipant` to match the table + the repo (`LeagueParticipantRepo`). That's a **Go-only rename** (TableName() override keeps the column/table) → *cosmetic, free*, but touches every `models.LeagueParticipation` reference. Phase 2 candidate. No DB change either way.

### Table 6 — `pending_league_participants` / `PendingLeagueParticipation`

```go
type PendingLeagueParticipation struct {
    LeagueID      LeagueID       `gorm:"column:league_id;primaryKey"`
    UserID        UserID         `gorm:"column:user_id;primaryKey"`
    CreatedAt     time.Time      `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
    Captain       CoinID         `gorm:"column:captain;not null"`
    Players       pq.StringArray `gorm:"column:players;type:text[4];not null"`
    Reserves      pq.StringArray `gorm:"column:reserves;type:text[3]"`
    WalletAddress string         `gorm:"column:wallet_address;not null"`
}
func (PendingLeagueParticipation) TableName() string { return "pending_league_participants" }
```
FKs via hook. No change.

### Table 7 — `vouchers` / `Voucher`

```go
type Voucher struct {
    ID            uuid.UUID  `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
    Selector      string     `gorm:"column:selector;not null"`
    Nonce         uint64     `gorm:"column:nonce;not null"`
    Deadline      time.Time  `gorm:"column:deadline;not null"`
    ExpectedValue TokenAmount `gorm:"column:expected_value;type:numeric(78,0);not null"`
    PrivyUserID   *string    `gorm:"column:privy_user_id"` // FK→users ON DELETE CASCADE via hook
    WalletAddress *string    `gorm:"column:wallet_address"`
    LeagueID      *LeagueID  `gorm:"column:league_id"`
    Digest        string     `gorm:"column:digest;not null;uniqueIndex:vouchers_digest_key"`
    Signature     string     `gorm:"column:signature;not null"`
    IssuedAt      time.Time  `gorm:"column:issued_at;not null;default:CURRENT_TIMESTAMP"`
    ConsumedAt    *time.Time `gorm:"column:consumed_at"`
}
```
- ADD `type:numeric(78,0)` to ExpectedValue (current Go has no type tag — string would default to `text`! But the live column is `numeric(78,0)`. **This is a latent bug masked only because nobody runs AutoMigrate today.** With AutoMigrate live, the tag is mandatory or it will try to widen the column. The string default would be `text`; widening numeric→text is not something AutoMigrate does silently — *flag*). `vouchers.league_id` has **no FK** in current schema (deliberately nullable, no constraint) — do NOT add one. No column change.

### Table 8 — `contract_events` / `ContractEvent`

```go
type ContractEvent struct {
    ID          uuid.UUID `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
    BlockNumber uint64    `gorm:"column:block_number;not null"`
    TxHash      string    `gorm:"column:tx_hash;not null;uniqueIndex:contract_events_tx_hash_log_index_key,priority:1"`
    LogIndex    int       `gorm:"column:log_index;not null;uniqueIndex:contract_events_tx_hash_log_index_key,priority:2"`
    EventName   string    `gorm:"column:event_name;not null"`
    Payload     string    `gorm:"column:payload;type:jsonb;not null"`
    ObservedAt  time.Time `gorm:"column:observed_at;not null;default:CURRENT_TIMESTAMP"`
}
```
Composite UNIQUE `(tx_hash, log_index)` via shared `uniqueIndex` name + priority ✓. No change.

### Table 9 — `chain_sync_state` / `ChainSyncState`

```go
type ChainSyncState struct {
    ID                 bool      `gorm:"column:id;primaryKey;default:true;check:chain_sync_state_singleton,id = true"`
    LastProcessedBlock uint64    `gorm:"column:last_processed_block;not null"`
    UpdatedAt          time.Time `gorm:"column:updated_at;not null;default:CURRENT_TIMESTAMP"`
}
func (ChainSyncState) TableName() string { return "chain_sync_state" }
```
- Add the `check:chain_sync_state_singleton` (current is unnamed inline — same dup-CHECK hazard as §2.2, handle in §5.4).
- **The seed row** `INSERT (true, 0) ON CONFLICT DO NOTHING` is **data, not schema** — AutoMigrate will NOT insert it. Must be done in the post-migrate hook (idempotent `FirstOrCreate`). Important: prod already has the row; dev/CI fresh DBs need it. (OD-8.)

### Table 10 — `matches` / `Match`

```go
type Match struct {
    ID             uuid.UUID `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
    LeagueID       LeagueID  `gorm:"column:league_id;not null;index:idx_matches_league_id"` // FK→leagues CASCADE via hook
    RoundNumber    int       `gorm:"column:round_number;not null"`
    MatchTime      time.Time `gorm:"column:match_time;not null;default:CURRENT_TIMESTAMP"`
    IsAutomaticWin *bool     `gorm:"column:is_automatic_win"`
}
```
Add `default:CURRENT_TIMESTAMP` to MatchTime (column already has it). No change.

### Table 11 — `match_participants` / `MatchParticipant`

```go
type MatchParticipant struct {
    MatchID     uuid.UUID `gorm:"column:match_id;primaryKey"` // FK→matches CASCADE via hook
    UserID      UserID    `gorm:"column:user_id;primaryKey;index:idx_match_participants_user_id"` // FK→users CASCADE
    Captain     CoinID    `gorm:"column:captain;not null"`
    Players     pq.StringArray `gorm:"column:players;type:text[4];not null"`
    Score       *float64  `gorm:"column:score;type:double precision"`
    Points      *float32  `gorm:"column:points;type:real"`
    LeagueID    LeagueID  `gorm:"column:league_id;not null;uniqueIndex:match_participants_league_round_user_key,priority:1"`
    RoundNumber int       `gorm:"column:round_number;not null;uniqueIndex:match_participants_league_round_user_key,priority:2"`
    // UserID also participates in that unique index at priority:3 — add a second
    // uniqueIndex tag to UserID for priority:3 (GORM allows one field in many indexes).
}
```
- The 3-col UNIQUE `(league_id, round_number, user_id)` needs UserID tagged into `match_participants_league_round_user_key,priority:3` as well. *Verify* GORM handles a field appearing in two different named indexes (PK helper + this unique) — it does.
- `type:double precision` / `type:real` added for exactness.
- No column change.

### Table 12 — `league_leaderboards` / `LeagueLeaderboard`

```go
type LeagueLeaderboard struct {
    ID            uuid.UUID `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
    LeagueID      LeagueID  `gorm:"column:league_id;not null;index:idx_league_leaderboards_league_id;uniqueIndex:league_leaderboards_league_user_key,priority:1"`
    UserID        UserID    `gorm:"column:user_id;not null;uniqueIndex:league_leaderboards_league_user_key,priority:2"`
    WalletAddress string    `gorm:"column:wallet_address;not null"`
    Rank          int       `gorm:"column:rank;not null"`
    TotalPoints   float32   `gorm:"column:total_points;type:real;not null"`
    LpEarned      float64   `gorm:"column:lp_earned;type:numeric(20,4);not null;default:0"`
    CreatedAt     time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
    Multiplier    float64   `gorm:"-"` // transient, never a column (#144)
}
func (LeagueLeaderboard) TableName() string { return "league_leaderboards" }
```
Add `type:real`, `type:numeric(20,4)`. `Multiplier gorm:"-"` keeps it out of migration ✓. No change.

### Table 13 — `league_rewards` / `LeagueReward`

```go
type LeagueReward struct {
    ID            uuid.UUID  `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
    LeagueID      LeagueID   `gorm:"column:league_id;not null;index:idx_league_rewards_league_id;uniqueIndex:league_rewards_league_user_key,priority:1"`
    UserID        UserID     `gorm:"column:user_id;not null;uniqueIndex:league_rewards_league_user_key,priority:2"`
    WalletAddress string     `gorm:"column:wallet_address;not null"`
    AmountBps     int        `gorm:"column:amount_bps;not null;check:league_rewards_bps_range,amount_bps > 0 AND amount_bps <= 10000"`
    AmountUSDT    TokenAmount `gorm:"column:amount_usdt;type:numeric(78,0);not null"`
    Claimed       bool       `gorm:"column:claimed;not null;default:false"`
    ClaimedAt     *time.Time `gorm:"column:claimed_at"`
    ClaimedTxHash *string    `gorm:"column:claimed_tx_hash"`
    BlockNumber   *uint64    `gorm:"column:block_number"`
    CreatedAt     time.Time  `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
}
func (LeagueReward) TableName() string { return "league_rewards" }
```
- ADD `type:numeric(78,0)` to AmountUSDT (same latent-bug note as vouchers — currently no type tag, live column is numeric(78,0)).
- **`idx_league_rewards_wallet_claimed` is an EXPRESSION index `(LOWER(wallet_address), claimed)`** — GORM `index:...,expression:...` is single-expression; a 2-key index where ONE key is an expression is awkward in tags. **Put it in the hook** as idempotent raw SQL. (OD-9.)
- Name the bps CHECK. No column change.

### Table 14 — `referral_credits` / `ReferralCredit`

```go
type ReferralCredit struct {
    ID             uuid.UUID `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
    LeagueID       LeagueID  `gorm:"column:league_id;not null;uniqueIndex:referral_credits_league_referee_key,priority:1"`
    RefereeUserID  UserID    `gorm:"column:referee_user_id;not null;uniqueIndex:referral_credits_league_referee_key,priority:2"`
    ReferrerUserID UserID    `gorm:"column:referrer_user_id;not null;index:idx_referral_credits_referrer_user_id"`
    AmountUSDT     int64     `gorm:"column:amount_usdt;not null;check:referral_credits_amount_pos,amount_usdt > 0"`
    SplitBps       int       `gorm:"column:split_bps;not null;check:referral_credits_split_range,split_bps > 0 AND split_bps <= 10000"`
    CreatedAt      time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
}
func (ReferralCredit) TableName() string { return "referral_credits" }
```
Note `amount_usdt` here is **BIGINT/int64** (deliberately, D-18) — different from the numeric(78,0) string elsewhere; do NOT unify. FKs via hook. No column change.

### Table 15 — `notifications` / `Notification`

```go
type Notification struct {
    ID        uuid.UUID        `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
    UserID    UserID           `gorm:"column:user_id;not null"` // FK→users CASCADE
    Type      NotificationType `gorm:"column:type;not null"`
    Payload   string           `gorm:"column:payload;type:jsonb;not null;default:'{}'"`
    CreatedAt time.Time        `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
    ReadAt    *time.Time       `gorm:"column:read_at"`
}
func (Notification) TableName() string { return "notifications" }
```
- Two composite indexes `idx_notifications_user_unread (user_id, created_at DESC) WHERE read_at IS NULL` and `idx_notifications_user_all (user_id, created_at DESC)`. The DESC + partial-where combo is doable via tags but fiddly across two indexes sharing `user_id`/`created_at`. **Recommend the hook** for both for clarity (OD-9). No column change.

### Table 16 — `pending_pro_purchases` / `PendingProPurchase`

```go
type PendingProPurchase struct {
    ID            uuid.UUID `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
    UserID        UserID    `gorm:"column:user_id;not null"` // FK→users CASCADE
    WalletAddress string    `gorm:"column:wallet_address;not null"`
    Amount        TokenAmount `gorm:"column:amount;type:numeric(78,0);not null"`
    CreatedAt     time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
}
func (PendingProPurchase) TableName() string { return "pending_pro_purchases" }
```
- **Current Go omits `not null` and `default` on user_id/wallet_address/amount/created_at** even though the live columns are NOT NULL / have defaults. Adding the tags makes AutoMigrate agree with prod — *but verify* AutoMigrate doesn't try to ADD a NOT NULL it thinks is missing (it should see it already NOT NULL on prod and no-op; on a fresh DB it creates it correctly). This closes another latent drift.
- `idx_pending_pro_purchases_wallet` UNIQUE on `LOWER(wallet_address)` — expression index → **hook**. No column change.

### Table 17 — `pro_purchases` / `ProPurchase`

```go
type ProPurchase struct {
    ID            uuid.UUID `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
    UserID        UserID    `gorm:"column:user_id;not null;index:idx_pro_purchases_user"` // FK→users CASCADE
    WalletAddress string    `gorm:"column:wallet_address;not null"`
    Amount        TokenAmount `gorm:"column:amount;type:numeric(78,0);not null"`
    TxHash        string    `gorm:"column:tx_hash;not null;uniqueIndex:pro_purchases_tx_hash_key"`
    BlockNumber   uint64    `gorm:"column:block_number;not null"`
    PurchasedAt   time.Time `gorm:"column:purchased_at;not null;default:CURRENT_TIMESTAMP"`
}
func (ProPurchase) TableName() string { return "pro_purchases" }
```
Same not-null/default tightening note as #16. No column change.

### 2.18 Foreign keys & multi-column constraints — the hook

Because no FKs are declared today and AutoMigrate *would* create them from `references`/`constraint` tags, the safest path is a **single explicit pre/post-migrate hook** with idempotent raw SQL (`ALTER TABLE ... ADD CONSTRAINT IF NOT EXISTS` is not supported pre-PG 9.6 style; use the `DO $$ ... IF NOT EXISTS (pg_constraint) $$` guard) for: every FK, the multi-column/conditional named CHECKs, and the expression/partial composite indexes that resist tags. This keeps the tag set readable and the constraint *names* under our exact control (matching prod). See §4.

---

## 3. Enum decision — `badge_tier`

**Recommendation: KEEP the native Postgres enum, created by an idempotent pre-migrate hook.**

```go
// runs BEFORE db.AutoMigrate(...)
const createBadgeTier = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'badge_tier') THEN
    CREATE TYPE badge_tier AS ENUM ('rookie','expert','master','pro');
  END IF;
END $$;`
```
Then `User.ClaimedBadge` keeps `gorm:"type:badge_tier"`; AutoMigrate sees the type exists and creates/keeps the column as `badge_tier`.

Why not text+CHECK:
- The prod column is **already `badge_tier`**. Converting it to `text` is a **destructive ALTER** (`ALTER COLUMN ... TYPE text USING ...`) with a `DROP TYPE` — pure risk for zero functional gain, and AutoMigrate won't do it anyway (it'd need a manual migration).
- The native enum already gives DB-level value safety equivalent to a CHECK.
- The hook is 6 lines, idempotent, identical to what `schema.sql` already does (lines 2-7). Net: **lowest-risk, prod-noop.**

The hook also future-proofs: adding an enum value later is a one-line `ALTER TYPE ... ADD VALUE IF NOT EXISTS` migration (the only enum op AutoMigrate can't do).

---

## 4. Migration mechanism design

### 4.1 Where AutoMigrate runs — `cmd/migrate` explicit entrypoint (NOT startup)

**Recommendation: a dedicated `cmd/migrate` Go binary, run as an explicit step. Do NOT auto-migrate inside `NewStore`/at API/scheduler boot.**

Rationale:
- **Two services share one DB** (api + scheduler). Auto-migrate-at-boot means a race on first deploy (both call AutoMigrate concurrently → duplicate-DDL / lock contention). An explicit single-runner step avoids it.
- **AutoMigrate takes DDL locks**; doing it inside request-serving boot couples migration latency/failure to service availability. An explicit step fails loudly and independently (matches the existing `apply-migrations.sh` mental model and the `cmd/influencer` precedent).
- **Prod control**: the user wants to *inspect* the first run against prod. A separate `cmd/migrate --dry-run` (log generated DDL, see §4.4) is only possible with an explicit entrypoint.

```
cmd/migrate/main.go:
  cfg := config.LoadAPI()
  db := gorm.Open(...)
  runPreMigrateHook(db)      // CREATE TYPE badge_tier; (optionally) drop legacy unnamed checks
  db.AutoMigrate(allModels...)
  runPostMigrateHook(db)     // FKs, multi-col CHECKs, expression/partial indexes, seed chain_sync_state row
  // optional: --check mode → fail if a second AutoMigrate would emit DDL (drift gate)
```

`allModels` lives in one slice in `pkg/store/gorm` (or `pkg/models`) so `cmd/migrate`, tests, and the drift-check all share it. `NewStore` stays migration-free (just opens the pool).

> **Tradeoff acknowledged:** startup-automigrate is more convenient for pure dev loops. We get that convenience back by having `reset-db.sh`/`restart-everything.sh` call `cmd/migrate` (§4.3), so the dev never runs it by hand.

### 4.2 Pre/post-migrate hooks (the escape hatch)

- **Pre:** `CREATE TYPE badge_tier` (idempotent). Optionally: drop legacy *unnamed* CHECKs that our newly-named CHECKs would duplicate (§5.4).
- **Post:** all FKs, the conditional/multi-column named CHECKs (leagues/pending time-order, entry_code_format, custom_*), expression indexes (`LOWER(wallet_address)` ones, `idx_league_rewards_wallet_claimed`), DESC/partial composite notification indexes if the tags prove insufficient, the composite `idx_users_xp_id` fallback, and the `chain_sync_state` seed row (`FirstOrCreate`). Every statement guarded `IF NOT EXISTS` / `DO $$ ... pg_constraint ... $$` so re-runs are no-ops.

All hook SQL is idempotent → the migrate binary is safe to run any number of times, mirroring the current `apply-migrations.sh` philosophy.

### 4.3 `db/migrations/`, `reset-db.sh`, compose, bootstrap

- **DROP `db/schema.sql`.** Replace its role with `cmd/migrate`.
- **`db/migrations/` is RETAINED but its charter narrows**: it holds ONLY destructive/transform migrations (drops, renames, type-narrowing, data backfills, `ALTER TYPE ... ADD VALUE`). New additive changes (new table/column/index/CHECK/FK) go in the models + are applied by AutoMigrate; they do NOT get a `.sql` file. Add a `db/migrations/README.md` stating this rule. Existing 001..022 stay as historical record (a fresh DB no longer replays them — it's built by `cmd/migrate`).
- **`reset-db.sh`**: replace the `\i /tmp/schema.sql` line with running the migrate binary against the fresh DB. Two options:
  - (a) `docker compose run --rm migrate` (add a `migrate` one-shot service to compose), or
  - (b) build+exec the binary in the api/scheduler image (`docker compose exec api /usr/local/bin/migrate`).
  Recommend (a): a dedicated one-shot `migrate` service with `depends_on: db`, mirroring the existing one-shot `deploy` service pattern in `compose.local.yaml`.
- **`compose.yaml`**: remove the `./db/schema.sql:/tmp/schema.sql` mount on `db`. Add the `migrate` one-shot service. `restart-everything.sh` already calls `reset-db.sh`, so it inherits the new bootstrap.
- **Local/test/CI fresh DB** = empty Postgres + `cmd/migrate`. Single code path for every environment (dev, CI, prod) — a major win over "schema.sql for fresh + migrations for prod" duality today.

### 4.4 CI drift-check (the keystone of trust)

Add a Go test / CI job: **`make migrate-check`**:
1. Spin a throwaway empty Postgres (CI service container, or the existing compose db reset).
2. Run `cmd/migrate` (pre-hook + AutoMigrate + post-hook).
3. Run AutoMigrate **again** and assert **zero DDL emitted**. Implement via GORM's `Migrator().HasTable/HasColumn/HasConstraint/HasIndex` for each model, OR capture the SQL with a session logger and assert no `CREATE`/`ALTER` fired on the second pass. (GORM doesn't expose a native "diff" — the practical assertion is: for every model field/index/constraint, `HasColumn/HasIndex/HasConstraint` is true after run #1.)
4. (Stretch) dump the resulting schema (`pg_dump --schema-only`) and golden-compare to a checked-in `db/schema.expected.sql` regenerated by the same job — this gives a human-readable diff in PRs when models change. This *replaces* hand-maintained `schema.sql` with a *generated* artifact (optional but recommended; OD-10).

This job is what makes "models are the SSOT" trustworthy: a model change that doesn't round-trip fails CI.

---

## 5. Prod cutover & safety plan

The schema is live (`dedraft:/root/backend2`). AutoMigrate **never drops** — so the danger is **unwanted ADDs/ALTERs**: a duplicate constraint, a type-widen, or an index it thinks is missing. The plan is to drive that drift to **provably zero** before going near prod.

### 5.1 Build models so AutoMigrate output == current schema
Done in §2: every type tag (`numeric(78,0)`, `numeric(20,4)`, `double precision`, `real`, `text[]`), every NOT NULL, every default, every named constraint/index. The latent gaps found (no `type:numeric` on `expected_value`/`amount_usdt`/`amount`; missing NOT NULL/default on pro_purchase tables) are exactly what must be tightened so AutoMigrate agrees with prod.

### 5.2 Two-way verification before prod
1. **Fresh empty DB** → `cmd/migrate` → second AutoMigrate emits nothing (§4.4). Also `pg_dump` it and eyeball-diff vs current `schema.sql` (the dump should be schema-equivalent modulo constraint *naming* — reconcile names until the diff is empty or explained).
2. **Clone of real schema** → `pg_dump --schema-only` from `dedraft` test server (read-only, allowed) → load into a throwaway local DB → run `cmd/migrate` against it → **assert it emits ZERO `CREATE`/`ALTER`/`ADD CONSTRAINT`**. This is the money test: it proves the first prod run is a no-op. Capture the generated SQL with a logging session to inspect every statement.

### 5.3 Rollout sequence
1. Land Phase 1 (models + `cmd/migrate` + drift-check) on `main`; CI green.
2. Run step 5.2(2) against a dump of prod locally; iterate model tags until zero drift.
3. On the test server (with explicit user permission, per CLAUDE.md): `cmd/migrate --dry-run` (log-only) → review the (expected empty) DDL → then real run. Because it's a no-op, this is safe.
4. Switch the deploy runbook (`apply-migrations.sh` successor) to call `cmd/migrate` after the legacy `.sql` migrations; once verified, `cmd/migrate` becomes the primary applier and `schema.sql` is deleted.

### 5.4 The duplicate-CHECK hazard (enumerate what to check)
Current schema has several **unnamed inline CHECKs** (time-order, `entry_fee>=0`, `league_type IN`, `amount_bps`, `split_bps`, `amount_usdt>0`, `id=true`). Postgres auto-named them `*_check`/`chk_*`. If our models introduce **named** equivalents, AutoMigrate will ADD a *second* logically-identical CHECK (Postgres permits duplicates). Checklist before prod:
- [ ] Enumerate existing constraint names on prod: `SELECT conname, conrelid::regclass FROM pg_constraint WHERE contype IN ('c','f','u');`
- [ ] For each named CHECK/FK/UNIQUE our models declare, confirm the **name already exists** on prod → AutoMigrate no-ops. Where prod has an unnamed/auto-named twin, either (a) name our constraint to MATCH the existing auto name, or (b) ship a one-time migration dropping the legacy unnamed one. **Recommend (b) for the handful of inline checks** — a single `db/migrations/023_rename_inline_checks.sql` that drops old + lets AutoMigrate add the named ones. This is the ONE genuinely destructive bit of Phase 1 and must be reviewed line-by-line.
- [ ] Confirm no type-widen: every numeric/array/float column has an exact `type:` tag so AutoMigrate sees a match.
- [ ] Confirm GIN / partial / expression / DESC indexes already exist by the EXACT name our tags/hooks use, else AutoMigrate creates a duplicate under a different name (harmless but messy).

### 5.5 Rollback story
- AutoMigrate is additive; if a run misbehaves it has only ADDED things. Rollback = drop whatever it added (the run is logged, so the inverse DDL is known) — no data loss possible (it never drops/narrows).
- Keep a `pg_dump --schema-only` snapshot taken immediately before the first prod run; if anything is off, the diff against it is the exact remediation list.
- The `--dry-run` gate means the prod run is reviewed before execution, so rollback should never be needed in practice.

---

## 6. Blast radius & phasing

`pkg/models` is imported by **59 Go files** (store, handlers, scheduler). Highest-ripple field names if renamed: `PrivyUserID` (40), `WalletAddress` (36), `ContractLeagueID` (27); `AmountUSDT` (11), `SupportedCoins`/`LpEarned` (7), `SwapEvents` (6). **None of these need renaming for #6** — they keep their `column:` mappings. The struct-name rename `LeagueParticipation → LeagueParticipant` is the single largest *cosmetic* ripple (every `models.LeagueParticipation` ref) but is mechanical and DB-neutral.

### Phasing (each phase independently shippable + testable: `go build/vet/test` + the orchestrator-run deno suite)

**Phase 1 — AutoMigrate reproduces current schema exactly; NO model field renames.**
- Add exact type/constraint/index tags to existing structs (§2) — column names unchanged.
- Add `cmd/migrate`, pre/post hooks (enum, FKs, multi-col CHECKs, expression indexes, seed row).
- Add the CI drift-check (§4.4) and the prod-dump zero-drift test (§5.2).
- Migrate `reset-db.sh`/compose to `cmd/migrate`; narrow `db/migrations/` charter; (optionally) the one `023_rename_inline_checks.sql`.
- Delete `schema.sql` only after 5.2(2) proves zero drift.
- **Ship gate:** drift-check green; prod-dump diff empty; deno suite green.

**Phase 2 — cosmetic Go cleanup, ZERO column changes.**
- `LeagueParticipation → LeagueParticipant` rename (+ all refs); `TokenAmount` alias adoption; `Timestamps` mixin on `User`; consistent typed-ID usage; move `Voucher`/`ContractEvent`/`ChainSyncState` into well-named files; doc tidy.
- Re-run drift-check to PROVE no schema moved (this is the safety net that makes cosmetic refactors fearless).
- **Ship gate:** drift-check still emits zero DDL; build/vet/test + deno green.

**Phase 3+ — any real column rename/restructure, each behind its OWN migration.**
- e.g. if the user later wants the League/PendingLeague `leagueCore` embed, or to rename a column. Each is: write the destructive `db/migrations/NNN_*.sql` + update the model + update the drift-check baseline. One per PR, `Closes #...`. Not required by #6's core goal.

---

## 7. Risks & open decisions

| # | Decision / risk | Recommended default |
|---|---|---|
| OD-1 | AutoMigrate at startup vs explicit `cmd/migrate` | **Explicit `cmd/migrate`** (two services share DB; controllable dry-run; matches `apply-migrations.sh` model). |
| OD-2 | Keep `db/migrations/` or delete | **Keep, narrowed charter** (destructive/transform only) + README + keep 001..022 as history. |
| OD-3 | `Timestamps` mixin scope | Embed **only on `User`** (only created+updated table); plain `CreatedAt` field elsewhere. |
| OD-4 | Rich `Coin` type | **No** — out of scope; keep `CoinID = string`. |
| OD-5 | self-referral FK + CHECK on users | **Pre-migrate hook (raw idempotent SQL)** rather than tags. |
| OD-6 | Unnamed inline CHECKs → named (dup hazard) | **Name them + one `023_rename_inline_checks.sql`** dropping legacy unnamed twins. Review line-by-line. (The one destructive bit of Phase 1.) |
| OD-7 | DRY League/PendingLeague via embed | **No** (high ripple, zero DB payoff, breaks struct-literal ergonomics). Keep parity test. |
| OD-8 | `chain_sync_state` seed row | **Post-migrate hook `FirstOrCreate`** (AutoMigrate won't seed data). |
| OD-9 | Expression / DESC / partial-composite indexes | **Hook (raw idempotent SQL)** for `LOWER(wallet)` indexes, `idx_league_rewards_wallet_claimed`, notification indexes; try tags first, fall back to hook if DDL mismatches. |
| OD-10 | Generated `schema.expected.sql` golden file | **Yes (recommended)** — `pg_dump` after migrate, golden-compare in CI for human-readable PR diffs. |
| Risk-A | GORM tag → wrong DDL for GIN / `text[4]` / DESC / numeric type | Mitigated by drift-check; any mismatch → move to hook. Verify at build. |
| Risk-B | Latent type drift (no `type:numeric` on string amounts; missing NOT NULL on pro tables) | The exact bug Phase 1 closes — these tags are mandatory. |
| Risk-C | FKs never managed before → first AutoMigrate could ADD them under GORM-chosen names | Declare all FKs in the post-hook with explicit prod-matching names; never via tags. |
| Risk-D | deno suite load-flakiness masking a real break | Re-verify any failure in isolation before blaming (per MEMORY). |
