package models

import (
	"time"

	"github.com/google/uuid"
)

// PendingProPurchase binds an authenticated user to the wallet they're about
// to send buyPRO from. Inserted by POST /pro/purchase/init right before the
// frontend broadcasts the on-chain tx. The scheduler reads this row when it
// observes ProBought to map the buyer address to a Privy user.
//
// Amount is stored as a NUMERIC(78,0) decimal string (same pattern as
// vouchers.expected_value, league_rewards.amount_usdt) — buyPRO takes a
// uint256 on-chain, which overflows int64 above 2^63.
//
// DeploymentID is the deployment that takes the payment. A wallet holds one
// open purchase per deployment.
type PendingProPurchase struct {
	ID            uuid.UUID `gorm:"primaryKey;column:id;type:uuid;default:gen_random_uuid()"`
	DeploymentID  string    `gorm:"column:deployment_id;type:text;not null"`
	UserID        UserID    `gorm:"column:user_id;not null"`
	WalletAddress string    `gorm:"column:wallet_address;not null"`
	Amount        string    `gorm:"column:amount;type:numeric(78,0);not null"`
	CreatedAt     time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
}

func (PendingProPurchase) TableName() string { return "pending_pro_purchases" }

// ProPurchase is the confirmed/audit row written by the scheduler when it
// processes a purchase event. (DeploymentID, TxHash) is the UNIQUE key that
// makes the handler idempotent on event replay.
type ProPurchase struct {
	ID            uuid.UUID `gorm:"primaryKey;column:id;type:uuid;default:gen_random_uuid()"`
	DeploymentID  string    `gorm:"column:deployment_id;type:text;not null;uniqueIndex:pro_purchases_deployment_tx_hash_key,priority:1"`
	UserID        UserID    `gorm:"column:user_id;not null"`
	WalletAddress string    `gorm:"column:wallet_address;not null"`
	Amount        string    `gorm:"column:amount;type:numeric(78,0);not null"`
	TxHash        string    `gorm:"column:tx_hash;not null;uniqueIndex:pro_purchases_deployment_tx_hash_key,priority:2"`
	BlockNumber   uint64    `gorm:"column:block_number;not null"`
	PurchasedAt   time.Time `gorm:"column:purchased_at;not null;default:CURRENT_TIMESTAMP"`
}

func (ProPurchase) TableName() string { return "pro_purchases" }
