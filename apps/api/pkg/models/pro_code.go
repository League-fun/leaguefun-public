package models

import (
	"time"

	"github.com/google/uuid"
)

// ProCode is one single-use code that grants the PRO badge. Code is the
// formatted form from pkg/procode.
type ProCode struct {
	Code       string     `gorm:"column:code;primaryKey"`
	BatchID    uuid.UUID  `gorm:"column:batch_id;type:uuid;not null;index:idx_pro_codes_batch"`
	BatchLabel string     `gorm:"column:batch_label;not null"`
	CreatedBy  string     `gorm:"column:created_by;not null"`
	CreatedAt  time.Time  `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP;index:idx_pro_codes_created_at,sort:desc"`
	RedeemedBy *UserID    `gorm:"column:redeemed_by"`
	RedeemedAt *time.Time `gorm:"column:redeemed_at"`
	RevokedBy  *string    `gorm:"column:revoked_by"`
	RevokedAt  *time.Time `gorm:"column:revoked_at"`
}

func (ProCode) TableName() string { return "pro_codes" }

// ProCodeStatus is the state a code is in. It is derived from the stamps.
type ProCodeStatus string

const (
	ProCodeFree     ProCodeStatus = "free"
	ProCodeRedeemed ProCodeStatus = "redeemed"
	ProCodeRevoked  ProCodeStatus = "revoked"
)

// Status derives the code's state from its stamps.
func (c ProCode) Status() ProCodeStatus {
	switch {
	case c.RedeemedAt != nil:
		return ProCodeRedeemed
	case c.RevokedAt != nil:
		return ProCodeRevoked
	default:
		return ProCodeFree
	}
}
