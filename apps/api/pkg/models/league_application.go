package models

import (
	"time"

	"github.com/google/uuid"
)

// LeagueApplication is the one application identity the backend issues for a
// wallet in a deployment-bound league (docs/DECISIONS.md 2026-09-22 #1). The
// unique index is what makes the rule atomic: a second request for the same
// deployment, league, and wallet finds the stored row instead of a new one.
//
// WalletAddress is the canonical text form: lowercase hex for EVM, base58 for
// Solana. VoucherExpiresAt is the expiry of the latest voucher signed for it.
type LeagueApplication struct {
	ID               uuid.UUID `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
	DeploymentID     string    `gorm:"column:deployment_id;type:text;not null;uniqueIndex:league_applications_wallet_key,priority:1"`
	LeagueID         LeagueID  `gorm:"column:league_id;type:uuid;not null;uniqueIndex:league_applications_wallet_key,priority:2"`
	WalletAddress    string    `gorm:"column:wallet_address;type:text;not null;uniqueIndex:league_applications_wallet_key,priority:3"`
	UserID           UserID    `gorm:"column:user_id;type:text;not null;index:league_applications_user_idx"`
	ApplicationID    []byte    `gorm:"column:application_id;type:bytea;not null"`
	VoucherExpiresAt time.Time `gorm:"column:voucher_expires_at;not null"`
	// VoucherReferrer and VoucherReferralBps are the referral terms of the Solana
	// voucher VoucherExpiresAt dates, so a repeat request re-signs the identical
	// voucher rather than a second one that could also land.
	VoucherReferrer    []byte    `gorm:"column:voucher_referrer;type:bytea"`
	VoucherReferralBps uint16    `gorm:"column:voucher_referral_bps;type:integer;not null;default:0"`
	CreatedAt          time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
}

func (LeagueApplication) TableName() string { return "league_applications" }

// LeagueCancelRequest is an operator's cancellation of a Solana league. The
// scheduler holds the only server key that can send it, so the API records the
// request and the scheduler sends the cancel.
type LeagueCancelRequest struct {
	DeploymentID          string    `gorm:"column:deployment_id;type:text;primaryKey"`
	NativeLeagueReference []byte    `gorm:"column:native_league_reference;type:bytea;primaryKey"`
	LeagueID              LeagueID  `gorm:"column:league_id;type:uuid;not null"`
	RequestedBy           string    `gorm:"column:requested_by;type:text;not null"`
	RequestedAt           time.Time `gorm:"column:requested_at;not null;default:CURRENT_TIMESTAMP"`
}

func (LeagueCancelRequest) TableName() string { return "league_cancel_requests" }
