package models

import (
	"encoding/hex"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/crypto"
	"github.com/google/uuid"
)

// Bot players fill leagues that have few real players (docs/DECISIONS.md,
// 2026-12-03). A bot is an ordinary users row. It never touches the chain.

// BotUserIDPrefix starts the users.privy_user_id of every bot. A Privy DID
// starts with "did:privy:", so no real player can hold this prefix. The
// prefix is the bot marker: SQL filters use BotUserIDLike, Go uses IsBotUserID.
const BotUserIDPrefix = "lfbot:"

// BotUserIDLike matches every bot DID in a SQL LIKE. It holds no "_", so
// LIKE reads every character literally.
const BotUserIDLike = BotUserIDPrefix + "%"

// IsBotUserID reports whether id names a bot.
func IsBotUserID(id UserID) bool {
	return strings.HasPrefix(id, BotUserIDPrefix)
}

// NewBotUserID returns a fresh bot DID.
func NewBotUserID() UserID {
	return BotUserIDPrefix + uuid.NewString()
}

// BotWalletAddress is the league_participants.wallet_address of a bot. The
// column is NOT NULL and not empty. The address is derived from the DID, so it
// is stable, and nobody holds its key. Settlement never pays it: the
// scheduler drops bot rows before it builds a payout.
func BotWalletAddress(id UserID) string {
	sum := crypto.Keccak256([]byte("league.fun/bot/" + id))
	return "0x" + hex.EncodeToString(sum[12:])
}

// GameMode names a kind of competition that can hold bots. Only
// GameModeLeague has a runner today. The others are reserved, so an
// allocation row has one shape for every mode.
type GameMode string

const (
	GameModeLeague  GameMode = "league"
	GameModeFlyHigh GameMode = "fly_high"
	GameModeArcade  GameMode = "arcade"
)

// KnownGameMode reports whether m is a mode the bot_allocations CHECK accepts.
func KnownGameMode(m GameMode) bool {
	switch m {
	case GameModeLeague, GameModeFlyHigh, GameModeArcade:
		return true
	}
	return false
}

// BotAllocation is the number of bots an operator wants in one competition.
type BotAllocation struct {
	GameMode      GameMode  `gorm:"column:game_mode;primaryKey"`
	CompetitionID uuid.UUID `gorm:"column:competition_id;type:uuid;primaryKey"`
	TargetCount   int       `gorm:"column:target_count;type:integer;not null"`
	UpdatedBy     string    `gorm:"column:updated_by;not null"`
	UpdatedAt     time.Time `gorm:"column:updated_at;not null;default:CURRENT_TIMESTAMP"`
}

func (BotAllocation) TableName() string { return "bot_allocations" }

// BotEntry is one bot planned into one competition. JoinAt is when the bot
// joins. JoinedAt is set when the join is written. The bot picks its team at
// JoinAt, not at plan time, so it sees the picks made before it.
type BotEntry struct {
	GameMode      GameMode   `gorm:"column:game_mode;primaryKey"`
	CompetitionID uuid.UUID  `gorm:"column:competition_id;type:uuid;primaryKey"`
	BotUserID     UserID     `gorm:"column:bot_user_id;primaryKey"`
	JoinAt        time.Time  `gorm:"column:join_at;not null"`
	JoinedAt      *time.Time `gorm:"column:joined_at"`
}

func (BotEntry) TableName() string { return "bot_entries" }
