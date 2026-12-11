package models

import "time"

// Settlement list kinds. A league publishes exactly one list.
const (
	SettlementKindPrize  uint8 = 1
	SettlementKindRefund uint8 = 2
)

// SettlementList is the one list a Merkle league publishes: prizes after
// completion, or refunds after cancellation. The row is written before the
// publish transaction is sent; PublishTx is set from the chain's event.
type SettlementList struct {
	LeagueID    LeagueID   `gorm:"column:league_id;type:uuid;primaryKey"`
	Kind        uint8      `gorm:"column:kind;type:smallint;not null"`
	Root        []byte     `gorm:"column:root;type:bytea;not null"`
	Total       string     `gorm:"column:total;type:numeric(78,0);not null"`
	ListHash    []byte     `gorm:"column:list_hash;type:bytea;not null"`
	PublishTx   *string    `gorm:"column:publish_tx"`
	PublishedAt *time.Time `gorm:"column:published_at"`
	// OffsiteAt is when the list's file was stored off-site and read back.
	OffsiteAt *time.Time `gorm:"column:offsite_at"`
	CreatedAt time.Time  `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
}

func (SettlementList) TableName() string { return "settlement_lists" }

// SettlementLeaf is one row of a list. Account is the chain's native text: a
// lowercase 0x address on EVM chains, base58 on Solana.
type SettlementLeaf struct {
	LeagueID  LeagueID   `gorm:"column:league_id;type:uuid;primaryKey"`
	LeafIndex uint64     `gorm:"column:leaf_index;primaryKey;autoIncrement:false"`
	Account   string     `gorm:"column:account;type:text;not null;index:settlement_leaves_account"`
	Amount    string     `gorm:"column:amount;type:numeric(78,0);not null"`
	ClaimTx   *string    `gorm:"column:claim_tx"`
	ClaimedAt *time.Time `gorm:"column:claimed_at"`
}

func (SettlementLeaf) TableName() string { return "settlement_leaves" }
