package models

import "time"

// SolanaSponsoredTokenAccount records that the sponsor paid, or offered to pay,
// for one wallet's USDC token account on one deployment. The join creates
// each wallet's account once (docs/DECISIONS.md, 2026-11-09).
type SolanaSponsoredTokenAccount struct {
	DeploymentID  string `gorm:"column:deployment_id;type:text;primaryKey"`
	WalletAddress string `gorm:"column:wallet_address;type:text;primaryKey"`
	// LeagueID is the league whose join voucher carries the offered create.
	LeagueID     LeagueID  `gorm:"column:league_id;type:uuid;not null"`
	OfferedUntil time.Time `gorm:"column:offered_until;not null"`
	Landed       bool      `gorm:"column:landed;not null;default:false"`
}

func (SolanaSponsoredTokenAccount) TableName() string { return "solana_sponsored_token_accounts" }
