package models

import (
	"time"

	"github.com/google/uuid"
)

type Voucher struct {
	ID            uuid.UUID  `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
	Selector      string     `gorm:"column:selector;not null"`
	Nonce         uint64     `gorm:"column:nonce;not null"`
	Deadline      time.Time  `gorm:"column:deadline;not null"`
	ExpectedValue string     `gorm:"column:expected_value;type:numeric(78,0);not null"`
	PrivyUserID   *string    `gorm:"column:privy_user_id"`
	WalletAddress *string    `gorm:"column:wallet_address"`
	LeagueID      *LeagueID  `gorm:"column:league_id;type:uuid"`
	Digest        string     `gorm:"column:digest;not null;uniqueIndex:vouchers_digest_key"`
	Signature     string     `gorm:"column:signature;not null"`
	IssuedAt      time.Time  `gorm:"column:issued_at;not null;default:CURRENT_TIMESTAMP"`
	ConsumedAt    *time.Time `gorm:"column:consumed_at"`

	// Referrer + ReferralBps are the on-chain referral split fields baked into
	// apply-league vouchers at issuance. They are part of the EIP-712 digest, so
	// the replay path MUST reproduce them exactly or a re-handed voucher
	// mismatches the digest the client holds and reverts on-chain. Nullable:
	// create-league vouchers and older rows leave them NULL (replayed as the zero
	// address / "0"). Referrer is the lowercased hex address.
	Referrer    *string `gorm:"column:referrer"`
	ReferralBps *int64  `gorm:"column:referral_bps"`
}

type ContractEvent struct {
	ID          uuid.UUID `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
	BlockNumber uint64    `gorm:"column:block_number;not null"`
	TxHash      string    `gorm:"column:tx_hash;not null"`
	LogIndex    int       `gorm:"column:log_index;type:integer;not null"`
	EventName   string    `gorm:"column:event_name;not null"`
	Payload     string    `gorm:"column:payload;type:jsonb;not null"`
	ObservedAt  time.Time `gorm:"column:observed_at;not null;default:CURRENT_TIMESTAMP"`
}

type ChainSyncState struct {
	ID                 bool      `gorm:"column:id;primaryKey;default:true"`
	LastProcessedBlock uint64    `gorm:"column:last_processed_block;not null"`
	UpdatedAt          time.Time `gorm:"column:updated_at;not null;default:CURRENT_TIMESTAMP"`
}

func (ChainSyncState) TableName() string {
	return "chain_sync_state"
}

// SchedulerHeartbeat records the last successful completion of each scheduler
// ticker / loop, one row per ticker keyed by TickerName. It is the
// liveness backbone: an operator probe flags any row whose LastRunAt has fallen
// further behind now() than that ticker's interval allows, so a wedged or
// crashed loop is detectable by timestamp without an HTTP /healthz surface.
// LastProcessedBlock is set only by the chain-sync loop (nil for the time-based
// tickers) so a stalled ingestion cursor is visible alongside its heartbeat.
type SchedulerHeartbeat struct {
	TickerName         string    `gorm:"column:ticker_name;primaryKey"`
	LastRunAt          time.Time `gorm:"column:last_run_at;not null;default:CURRENT_TIMESTAMP"`
	LastProcessedBlock *uint64   `gorm:"column:last_processed_block"`
}

func (SchedulerHeartbeat) TableName() string {
	return "scheduler_heartbeat"
}
