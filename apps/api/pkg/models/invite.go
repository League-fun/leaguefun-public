package models

import "time"

// XPSourceInvite is an invite reward. The inviter's row has RefID = the
// friend's DID. The friend's row has RefID InviteWelcomeRef.
const XPSourceInvite XPSource = "invite"

// The invite rewards (docs/DECISIONS.md, 2026-11-21). The inviter gets
// InviteInviterXP at the friend's first bar league. The friend gets
// InviteFriendXP once the friend's X follow quest is paid.
const (
	InviteInviterXP  = 100.0
	InviteFriendXP   = 25.0
	InviteWelcomeRef = "welcome"
)

// InviteVoidReason says why the funding check withheld an inviter reward.
type InviteVoidReason string

const (
	InviteVoidSharedWallet   InviteVoidReason = "shared_wallet"
	InviteVoidDirectTransfer InviteVoidReason = "direct_transfer"
	InviteVoidSameFunder     InviteVoidReason = "same_funder"
	InviteVoidUntracedWallet InviteVoidReason = "untraced_wallet"
	InviteVoidBanned         InviteVoidReason = "banned"
)

// InviteVoid holds an inviter reward that the funding check withheld. An
// invite is paid when the ledger holds the inviter's row, void when this row
// exists, and pending when neither exists. An admin approval sets
// OverriddenAt and pays in the same transaction. The row holds wallet
// addresses, so lf_observer cannot read it.
type InviteVoid struct {
	FriendUserID UserID           `gorm:"column:friend_user_id;primaryKey"`
	Reason       InviteVoidReason `gorm:"column:reason;type:text;not null"`
	Evidence     string           `gorm:"column:evidence;type:jsonb;not null;default:'{}'"`
	VoidedAt     time.Time        `gorm:"column:voided_at;not null;default:CURRENT_TIMESTAMP"`
	OverriddenAt *time.Time       `gorm:"column:overridden_at"`
	OverriddenBy string           `gorm:"column:overridden_by;not null;default:''"`
}

func (InviteVoid) TableName() string { return "invite_voids" }
