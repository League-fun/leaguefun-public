package models

import (
	"time"

	"github.com/google/uuid"
)

// XPSourceQuest and XPSourceGrant extend the XP ledger sources in xp.go.
const (
	// XPSourceQuest is one paid quest level. RefID is "<quest_id>:<level>",
	// with level 1 for a one-time quest. Quest XP is never multiplied.
	XPSourceQuest XPSource = "quest"
	// XPSourceGrant is an operator's XP grant. RefID is the grant ID, so a
	// repeated grant pays once.
	XPSourceGrant XPSource = "grant"
)

// QuestKind names how the API verifies a quest.
type QuestKind string

const (
	QuestKindXFollow         QuestKind = "x_follow"
	QuestKindDiscordJoin     QuestKind = "discord_join"
	QuestKindProfile         QuestKind = "profile"
	QuestKindFirstFreeLeague QuestKind = "first_free_league"
	QuestKindWinLadder       QuestKind = "win_ladder"
	QuestKindFinishFirst     QuestKind = "finish_first"
	QuestKindWinStreak       QuestKind = "win_streak"
	QuestKindFeeTier         QuestKind = "fee_tier"
)

// Quest is one Reward Hub quest. post_migrate.sql seeds each row once, so an
// operator's edit survives a deploy. Its completions live only in the XP
// ledger (XPSourceQuest).
//
// XP is what a one-time quest pays. A ladder quest pays per level from
// Levels, a pkg/quests.Levels JSON object, and its XP is 0.
type Quest struct {
	ID          string    `gorm:"column:id;primaryKey" json:"id"`
	Kind        QuestKind `gorm:"column:kind;type:text;not null" json:"kind"`
	Title       string    `gorm:"column:title;not null" json:"title"`
	Description string    `gorm:"column:description;not null;default:''" json:"description"`
	URL         string    `gorm:"column:url;not null;default:''" json:"url"`
	XP          float64   `gorm:"column:xp;type:numeric(20,4);not null;default:0;check:chk_quests_xp_nonneg,xp >= 0" json:"xp"`
	Levels      string    `gorm:"column:levels;type:jsonb;not null;default:'{}'" json:"levels"`
	Enabled     bool      `gorm:"column:enabled;not null;default:false" json:"enabled"`
	SortOrder   int       `gorm:"column:sort_order;not null;default:0" json:"sort_order"`
	UpdatedAt   time.Time `gorm:"column:updated_at;not null;default:CURRENT_TIMESTAMP" json:"updated_at"`
}

func (Quest) TableName() string { return "quests" }

// QuestAccount ties an external account to the one League.fun account that
// quests paid for it: X's user ID for every X quest, a Discord user ID for
// discord_join. Kind is the account's network ("x" or "discord"), so one X
// account pays one League.fun account across all X quests, and a renamed
// handle is still the same account (docs/DECISIONS.md, 2026-11-20).
type QuestAccount struct {
	Kind      string    `gorm:"column:kind;primaryKey"`
	AccountID string    `gorm:"column:account_id;primaryKey"`
	UserID    UserID    `gorm:"column:user_id;not null"`
	CreatedAt time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
}

func (QuestAccount) TableName() string { return "quest_accounts" }

// XPGrantRecord is one operator grant. The grant pays in the transaction that
// inserts this row, so a retry of the same grant ID pays nobody: not a player
// who registered, nor one who was unbanned, between the two tries.
type XPGrantRecord struct {
	ID        uuid.UUID `gorm:"column:id;type:uuid;primaryKey"`
	XP        float64   `gorm:"column:xp;type:numeric(20,4);not null"`
	UserID    *UserID   `gorm:"column:user_id"`
	CreatedAt time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
}

func (XPGrantRecord) TableName() string { return "xp_grants" }

// QuestKindRepost is the repost quest: one claim per League.fun post on X.
// RefID is "repost:<tweet_id>".
const QuestKindRepost QuestKind = "repost"

// RepostSource says who made a post the repost quest's post.
type RepostSource string

const (
	RepostSourceAuto  RepostSource = "auto"
	RepostSourceAdmin RepostSource = "admin"
)

// RepostPost is one League.fun post that the repost quest offered. The
// current post is the row with the latest ActivatedAt, then the highest
// TweetID. A post that is not current can no longer be claimed.
type RepostPost struct {
	TweetID     int64        `gorm:"column:tweet_id;primaryKey;autoIncrement:false;check:chk_repost_posts_tweet_id,tweet_id > 0"`
	URL         string       `gorm:"column:url;not null"`
	Source      RepostSource `gorm:"column:source;type:text;not null;check:chk_repost_posts_source,source IN ('auto','admin')"`
	ActivatedAt time.Time    `gorm:"column:activated_at;not null;index:idx_repost_posts_activated,sort:desc"`
	// Polled is true once the poll has seen the post. Only the poll writes it,
	// so an admin override never moves the poll's high-water mark.
	Polled bool `gorm:"column:polled;not null;default:false"`
	// SetBy is the admin who set the post, empty for the poll.
	SetBy string `gorm:"column:set_by;not null;default:''"`
}

func (RepostPost) TableName() string { return "repost_posts" }
