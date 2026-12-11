package models

import "time"

// SolanaLeagueCreate counts one user's Solana league creates on one UTC day.
// The API caps them, because each create draws rent from the program's rent
// vault (docs/DECISIONS.md, 2026-11-09).
type SolanaLeagueCreate struct {
	UserID  UserID    `gorm:"column:user_id;type:text;primaryKey"`
	Day     time.Time `gorm:"column:day;type:date;primaryKey"`
	Creates int       `gorm:"column:creates;type:integer;not null"`
}

func (SolanaLeagueCreate) TableName() string { return "solana_league_creates" }
