package models

import (
	"time"

	"github.com/google/uuid"
)

// XPSource names what paid an XP ledger row.
type XPSource string

const (
	// XPSourceLeague is the XP a scheduled league pays one finisher. RefID is
	// the league ID. A finisher who earns no XP still gets a row with delta 0,
	// because the paid-league bar counts these rows.
	XPSourceLeague XPSource = "league"
	// XPSourceBar is one paid-league bar milestone. RefID is the milestone
	// number, starting at 1.
	XPSourceBar XPSource = "bar"
)

// The paid-league bar pays BarMilestoneXP for each BarLeaguesPerMilestone
// completed scheduled public paid leagues, with no end. It counts leagues
// finished after the ledger shipped (docs/DECISIONS.md, 2026-11-20).
// BarLookback bounds the sweep to players who finished a league recently: a
// milestone can only become due when a league finishes.
const (
	BarLeaguesPerMilestone = 5
	BarMilestoneXP         = 50.0
	BarLookback            = 7 * 24 * time.Hour
)

// XPAwardedPayload is the xp_awarded notification payload. Source is bar,
// quest, grant or invite. Leagues is the paid-league count a bar reward reached. It
// lives here, not in pkg/notifications, because each award writes its
// notification row in its own transaction.
type XPAwardedPayload struct {
	Source  XPSource `json:"source"`
	XP      float64  `json:"xp"`
	Leagues int      `json:"leagues,omitempty"`
	// Quest is the title of the quest a quest reward paid.
	Quest string `json:"quest,omitempty"`
	// Friend is the username of the invited friend an inviter reward paid
	// for. The friend's own reward has none.
	Friend string `json:"friend,omitempty"`
}

// XPLedgerEntry is one append-only change to a user's XP. users.xp grows by
// Delta in the same transaction that inserts the row, and only when the row
// is new, so a retried write pays once. XP never goes down (docs/DECISIONS.md,
// 2026-11-20), so Delta is never negative.
//
// XP earned before the ledger has no rows. The history shows it as the
// difference between users.xp and the sum of the user's rows.
//
// idx_xp_ledger_ref_source serves a league's leaderboard (LeagueXP), and
// idx_xp_ledger_league_created serves the bar sweep's recent finishers.
type XPLedgerEntry struct {
	ID        uuid.UUID `gorm:"column:id;type:uuid;primaryKey;default:gen_random_uuid()"`
	UserID    UserID    `gorm:"column:user_id;not null;uniqueIndex:xp_ledger_user_source_ref_key,priority:1;index:idx_xp_ledger_user_created,priority:1"`
	Source    XPSource  `gorm:"column:source;type:text;not null;uniqueIndex:xp_ledger_user_source_ref_key,priority:2;index:idx_xp_ledger_ref_source,priority:2"`
	RefID     string    `gorm:"column:ref_id;type:text;not null;uniqueIndex:xp_ledger_user_source_ref_key,priority:3;index:idx_xp_ledger_ref_source,priority:1"`
	Delta     float64   `gorm:"column:delta;type:numeric(20,4);not null;check:chk_xp_ledger_delta_nonneg,delta >= 0"`
	CreatedAt time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP;index:idx_xp_ledger_user_created,priority:2,sort:desc;index:idx_xp_ledger_league_created,where:source = 'league'"`
}

func (XPLedgerEntry) TableName() string { return "xp_ledger" }
