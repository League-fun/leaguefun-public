package models

import (
	"time"

	"github.com/google/uuid"
)

type UserSeenDay struct {
	UserID UserID    `gorm:"column:user_id;type:text;primaryKey"`
	Day    time.Time `gorm:"column:day;type:date;primaryKey"`
}

func (UserSeenDay) TableName() string { return "user_seen_days" }

type KPIWallet struct {
	UserID   UserID    `gorm:"column:user_id;type:text;not null;index:idx_kpi_wallets_user_id"`
	Family   uint8     `gorm:"column:family;type:smallint;primaryKey"`
	Address  string    `gorm:"column:address;type:text;primaryKey"`
	SyncedAt time.Time `gorm:"column:synced_at;not null"`
	// PayOnly marks a wallet the reporter knows only from a league join, not
	// from Privy. The retry for a missing embedded wallet counts Privy rows
	// alone, so a pay wallet cannot stand in for one.
	PayOnly bool `gorm:"column:pay_only;not null;default:false"`
}

func (KPIWallet) TableName() string { return "kpi_wallets" }

type KPIWalletSync struct {
	UserID   UserID    `gorm:"column:user_id;type:text;primaryKey"`
	SyncedAt time.Time `gorm:"column:synced_at;not null"`
	Error    string    `gorm:"column:error;type:text;not null"`
}

func (KPIWalletSync) TableName() string { return "kpi_wallet_sync" }

type KPITransfer struct {
	Family       uint8     `gorm:"column:family;type:smallint;primaryKey"`
	TxID         string    `gorm:"column:tx_id;type:text;primaryKey"`
	Idx          int       `gorm:"column:idx;type:integer;primaryKey"`
	UserID       UserID    `gorm:"column:user_id;type:text;not null"`
	Wallet       string    `gorm:"column:wallet;type:text;primaryKey"`
	Counterparty string    `gorm:"column:counterparty;type:text;not null"`
	Direction    string    `gorm:"column:direction;type:text;not null;check:chk_kpi_transfers_direction,direction IN ('deposit','withdrawal')"`
	Amount       int64     `gorm:"column:amount;type:bigint;not null"`
	BlockTime    time.Time `gorm:"column:block_time;not null;index:idx_kpi_transfers_block_time"`
}

func (KPITransfer) TableName() string { return "kpi_transfers" }

type KPICursor struct {
	Key       string    `gorm:"column:key;type:text;primaryKey"`
	Value     string    `gorm:"column:value;type:text;not null"`
	UpdatedAt time.Time `gorm:"column:updated_at;not null"`
}

func (KPICursor) TableName() string { return "kpi_cursors" }

type KPIDay struct {
	Day        time.Time `gorm:"column:day;type:date;primaryKey"`
	Row        string    `gorm:"column:row;type:jsonb;not null"`
	Missing    string    `gorm:"column:missing;type:jsonb;not null;default:'{}'"`
	ComputedAt time.Time `gorm:"column:computed_at;not null"`
}

func (KPIDay) TableName() string { return "kpi_days" }

type KPIRecomputeRequest struct {
	ID          uuid.UUID  `gorm:"column:id;type:uuid;primaryKey;default:gen_random_uuid()"`
	FromDay     time.Time  `gorm:"column:from_day;type:date;not null"`
	ToDay       time.Time  `gorm:"column:to_day;type:date;not null;check:chk_kpi_recompute_requests_range,to_day >= from_day"`
	RequestedBy string     `gorm:"column:requested_by;type:text;not null"`
	RequestedAt time.Time  `gorm:"column:requested_at;not null;default:CURRENT_TIMESTAMP"`
	StartedAt   *time.Time `gorm:"column:started_at"`
	FinishedAt  *time.Time `gorm:"column:finished_at"`
	Error       string     `gorm:"column:error;type:text;not null;default:''"`
}

func (KPIRecomputeRequest) TableName() string { return "kpi_recompute_requests" }
