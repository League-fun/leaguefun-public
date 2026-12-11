package models

import (
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/google/uuid"
)

// Schedule kinds. Production runs a 108-hour wave cadence (36h enrollment
// across 3 slots), and cron cannot express a period that does not divide 24
// hours. An interval job reproduces it exactly; a cron job expresses a calendar.
const (
	KindCron     = "cron"
	KindInterval = "interval"
)

// Fire statuses. A row exists for every decision, so an operator can answer
// "did this league get made, and if not why" from the database rather than from
// a container log.
const (
	FireClaimed = "claimed"
	FireMinted  = "minted"
	FireSkipped = "skipped"
	FireFailed  = "failed"
)

// ScheduledJob is one recurring league. An operator owns every column.
type ScheduledJob struct {
	ID          uuid.UUID `gorm:"type:uuid;primaryKey;default:gen_random_uuid()"`
	DisplayName string    `gorm:"uniqueIndex;not null"`
	// Comment is the operator's own note on what this schedule is for. The
	// display name has to be the league name players read, so it cannot also
	// carry "the sponsored one we pause between campaigns".
	Comment string `gorm:"not null;default:''"`
	Enabled bool   `gorm:"not null;default:false"`
	// DeploymentID is the one deployment, and so the one chain, this schedule
	// creates leagues on (docs/DECISIONS.md 2026-09-23 #11 and #12). It is set
	// at create and never edited: another chain is a second row.
	DeploymentID string `gorm:"column:deployment_id;type:text;not null"`

	Kind       string     `gorm:"not null"`
	CronExpr   *string    `gorm:"column:cron_expr"`
	Timezone   *string    `gorm:"column:timezone"`
	AnchorAt   *time.Time `gorm:"column:anchor_at"`
	IntervalNs *int64     `gorm:"column:interval_ns"`

	// WaveKey and WaveWindowNs derive wave_id. Streaks count consecutive waves
	// (docs/WHITEPAPER.md section 5.2), and with one schedule per league nothing
	// else groups them.
	WaveKey      string `gorm:"not null"`
	WaveWindowNs int64  `gorm:"not null"`

	// NextIndex renders the "#N" suffix. It is a counter, never parsed back out
	// of a name: issue #217 re-minted a mainnet wave because identity came from
	// a rendered string.
	NextIndex int `gorm:"not null;default:1"`

	EnrollmentDurationNs int64 `gorm:"not null"`
	LeagueDurationNs     int64 `gorm:"not null"`
	RoundDurationNs      int64 `gorm:"not null"`

	// AnnounceLeadNs mints the league this long BEFORE enrollment opens, so
	// it shows as upcoming. The announcement still goes out when enrollment
	// opens: every announcement says the league is joinable now
	// (docs/DECISIONS.md, 2026-12-03).
	AnnounceLeadNs int64 `gorm:"not null;default:0"`

	// CoinPoolSize is how many of the top coins this league draws from. 0
	// means the binary's CoinsCount.
	CoinPoolSize int `gorm:"not null;default:0"`

	// OneShot disables the job after its first successful mint. It is how an
	// operator opens ONE league without a second mint path beside the
	// engine's claim, voucher and nonce sequence.
	OneShot bool `gorm:"not null;default:false"`

	// WinnerShareBps and PayoutAlphaBps are the prize shape this schedule's
	// leagues are paid on, carried to each league at mint. 0 for both means
	// the platform default. A short-format league pays a different slice of
	// the table than a 72-hour one (owner, 2026-09-11), which is why this is
	// a column and not a constant.
	WinnerShareBps     int                 `gorm:"not null;default:0"`
	PayoutAlphaBps     int                 `gorm:"not null;default:0"`
	FixedPrizeSplitBps pgarray.IntArray    `gorm:"type:integer[];not null;default:'{}'"`
	DiscordGuildID     *string             `gorm:"column:discord_guild_id"`
	DiscordGuildName   *string             `gorm:"column:discord_guild_name"`
	DiscordRoleIDs     pgarray.StringArray `gorm:"column:discord_role_ids;type:text[];not null;default:'{}'"`
	DiscordRoleNames   pgarray.StringArray `gorm:"column:discord_role_names;type:text[];not null;default:'{}'"`
	DiscordChannelID   *string             `gorm:"column:discord_channel_id"`
	DiscordInviteURL   *string             `gorm:"column:discord_invite_url"`
	Unlisted           bool                `gorm:"column:unlisted;not null;default:false"`
	MinXP              int                 `gorm:"column:min_xp;not null;default:0"`
	// ExcludeFromWaves creates the schedule's leagues with no wave_id: no streak
	// counts them and no streak reminder names them.
	ExcludeFromWaves bool `gorm:"column:exclude_from_waves;not null;default:false"`
	// EntryFeeCents and SponsorAmountCents are payment-token minor units, the
	// same scale as leagues.entry_fee and leagues.sponsor_amount_usdt.
	EntryFeeCents      int  `gorm:"not null;default:0"`
	SponsorAmountCents int  `gorm:"not null;default:0"`
	SuperSubs          bool `gorm:"not null;default:false"`
	// BotCount is how many bots each minted league should hold. The scheduler
	// applies it when the league is confirmed on chain. 0 means none.
	// XP-only schedules only (docs/DECISIONS.md, 2026-12-04).
	BotCount int `gorm:"not null;default:0"`

	// LastFireAt is the catch-up cursor, and it only ever moves forward. A
	// rewind on failure would race the claim, so a failed fire is retried from
	// its own row instead.
	LastFireAt *time.Time

	CreatedAt time.Time `gorm:"not null;default:CURRENT_TIMESTAMP"`
	UpdatedAt time.Time `gorm:"not null;default:CURRENT_TIMESTAMP"`
	CreatedBy string    `gorm:"not null;default:''"`
	UpdatedBy string    `gorm:"not null;default:''"`
}

func (ScheduledJob) TableName() string { return "scheduled_jobs" }

// ScheduledJobFire records one decision for one scheduled time. The unique
// index on (job_id, fire_at) makes a mint idempotent: a replay finds the row
// and stops, whatever the league is called.
type ScheduledJobFire struct {
	ID     uuid.UUID `gorm:"type:uuid;primaryKey;default:gen_random_uuid()"`
	JobID  uuid.UUID `gorm:"type:uuid;not null;uniqueIndex:idx_fire_job_time"`
	FireAt time.Time `gorm:"not null;uniqueIndex:idx_fire_job_time"`

	Status string `gorm:"not null"`
	Reason string `gorm:"not null;default:''"`

	PendingLeagueID *uuid.UUID `gorm:"type:uuid"`
	LeagueID        *uuid.UUID `gorm:"type:uuid"`

	CreatedAt time.Time `gorm:"not null;default:CURRENT_TIMESTAMP"`
	UpdatedAt time.Time `gorm:"not null;default:CURRENT_TIMESTAMP"`
}

func (ScheduledJobFire) TableName() string { return "scheduled_job_fires" }

// ExcludedFromWaves reports whether the job's leagues get no wave. A free
// league never gets one, so it counts for no streak (docs/DECISIONS.md,
// 2026-11-20). An operator can exclude a paid schedule too.
func (j ScheduledJob) ExcludedFromWaves() bool {
	return j.ExcludeFromWaves || j.EntryFeeCents == 0
}
