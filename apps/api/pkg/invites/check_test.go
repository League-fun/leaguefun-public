package invites

import (
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

const (
	friendWallet  = "0x1111111111111111111111111111111111111111"
	inviterWallet = "0x2222222222222222222222222222222222222222"
	exchange      = "0x3333333333333333333333333333333333333333"
	otherFunder   = "0x4444444444444444444444444444444444444444"
	zeroAddress   = "0x0000000000000000000000000000000000000000"
	solFriend     = "So1Friend1111111111111111111111111111111111"
	stranger      = "0x9999999999999999999999999999999999999999"
	solStranger   = "So1Stranger11111111111111111111111111111111"
)

var joined = time.Date(2026, 11, 21, 12, 0, 0, 0, time.UTC)

// cursor is an indexed_through cursor written two hours after the join, after
// any sync in the fixtures.
func cursor(through time.Time) *Cursor {
	return &Cursor{Through: through, UpdatedAt: joined.Add(2 * time.Hour)}
}

// clean is an invite that pays: both players synced, the cursors past the
// join, no shared address and no shared funder.
func clean() Facts {
	return Facts{
		PayWallet:        friendWallet,
		JoinedAt:         joined,
		FriendKPIWallets: []string{friendWallet},
		BaseThrough:      cursor(joined.Add(time.Hour)),
		Friend: Party{
			Wallets: []string{friendWallet}, Synced: true,
			Transfers: []Transfer{{Counterparty: otherFunder, Direction: "deposit", Amount: 5 * MinFundingAtomic, BlockTime: joined.Add(-time.Hour)}},
		},
		Inviter: Party{Wallets: []string{inviterWallet}, Synced: true},
	}
}

func TestCheck(t *testing.T) {
	for _, tc := range []struct {
		name   string
		edit   func(*Facts)
		shared []string
		want   Outcome
		reason models.InviteVoidReason
	}{
		{"clean pays", func(*Facts) {}, nil, Pay, ""},
		{"a cursor written before the friend's last sync waits", func(f *Facts) {
			f.Friend.SyncedAt = joined.Add(3 * time.Hour)
		}, nil, Pending, ""},
		{"a cursor written before the inviter's last sync waits", func(f *Facts) {
			f.Inviter.SyncedAt = joined.Add(3 * time.Hour)
		}, nil, Pending, ""},
		{"friend sync error waits", func(f *Facts) { f.Friend.Synced = false }, nil, Pending, ""},
		{"inviter sync missing waits", func(f *Facts) { f.Inviter.Synced = false }, nil, Pending, ""},
		{"Base cursor missing waits", func(f *Facts) { f.BaseThrough = nil }, nil, Pending, ""},
		{"Base cursor before the join waits", func(f *Facts) { f.BaseThrough = cursor(joined.Add(-time.Minute)) }, nil, Pending, ""},
		{"Solana cursor behind waits", func(f *Facts) { f.SolanaThrough = cursor(joined.Add(-time.Minute)) }, nil, Pending, ""},
		{"Solana pay wallet with no Solana cursor waits", func(f *Facts) {
			f.PayWallet, f.FriendKPIWallets = solFriend, []string{solFriend}
		}, nil, Pending, ""},
		{"an untracked pay wallet waits for the friend's next sync", func(f *Facts) {
			f.FriendKPIWallets = nil
		}, nil, Pending, ""},
		{"an external pay wallet that the sync after the join added runs the check", func(f *Facts) {
			f.Friend.SyncedAt = joined.Add(time.Hour)
		}, nil, Pay, ""},
		{"a pay wallet still untracked after a sync past the join is void", func(f *Facts) {
			f.FriendKPIWallets, f.Friend.SyncedAt = nil, joined.Add(time.Hour)
		}, nil, Void, models.InviteVoidUntracedWallet},
		{"shared wallet compares normalized", func(f *Facts) {
			f.Inviter.Wallets = append(f.Inviter.Wallets, "0X1111111111111111111111111111111111111111")
		}, nil, Void, models.InviteVoidSharedWallet},
		{"inviter sent to the friend is void", func(f *Facts) {
			f.Friend.Transfers = append(f.Friend.Transfers, Transfer{Counterparty: inviterWallet, Direction: "deposit", BlockTime: joined})
		}, nil, Void, models.InviteVoidDirectTransfer},
		{"friend sent to the inviter is void", func(f *Facts) {
			f.Inviter.Transfers = append(f.Inviter.Transfers, Transfer{Counterparty: friendWallet, Direction: "deposit", BlockTime: joined.Add(-48 * time.Hour)})
		}, nil, Void, models.InviteVoidDirectTransfer},
		{"same first funder is void", func(f *Facts) {
			f.Inviter.Transfers = []Transfer{{Counterparty: otherFunder, Direction: "deposit", BlockTime: joined}}
		}, nil, Void, models.InviteVoidSameFunder},
		{"a shared funder in config pays", func(f *Facts) {
			f.Inviter.Transfers = []Transfer{{Counterparty: otherFunder, Direction: "deposit", BlockTime: joined}}
		}, []string{otherFunder}, Pay, ""},
		{"a later funder of the friend pays", func(f *Facts) {
			f.Friend.Transfers = append(f.Friend.Transfers, Transfer{Counterparty: exchange, Direction: "deposit", Amount: MinFundingAtomic, BlockTime: joined})
			f.Inviter.Transfers = []Transfer{{Counterparty: exchange, Direction: "deposit", BlockTime: joined}}
		}, nil, Pay, ""},
		{"a mint is no funder", func(f *Facts) {
			f.Friend.Transfers = []Transfer{{Counterparty: zeroAddress, Direction: "deposit", BlockTime: joined.Add(-2 * time.Hour)}}
			f.Inviter.Transfers = []Transfer{{Counterparty: zeroAddress, Direction: "deposit", BlockTime: joined}}
		}, nil, Pay, ""},
		{"a stranger's deposit after the join names no funder", func(f *Facts) {
			f.Friend.Transfers = []Transfer{
				{Counterparty: zeroAddress, Direction: "deposit", Amount: 5 * MinFundingAtomic, BlockTime: joined.Add(-2 * time.Hour)},
				{Counterparty: stranger, Direction: "deposit", Amount: MinFundingAtomic, BlockTime: joined.Add(10 * time.Minute)},
			}
			f.Inviter.Transfers = []Transfer{{Counterparty: stranger, Direction: "deposit", Amount: 1, BlockTime: joined.Add(11 * time.Minute)}}
		}, nil, Pay, ""},
		{"a deposit on the chain the friend did not pay from names no funder", func(f *Facts) {
			f.Friend.Transfers = append(f.Friend.Transfers,
				Transfer{Counterparty: solStranger, Direction: "deposit", Amount: MinFundingAtomic, BlockTime: joined.Add(-2 * time.Hour)})
			f.Inviter.Transfers = []Transfer{{Counterparty: solStranger, Direction: "deposit", Amount: 1, BlockTime: joined}}
		}, nil, Pay, ""},
		{"a deposit under 1 USDC names no funder, so the real funder still voids", func(f *Facts) {
			f.Friend.Transfers = append(f.Friend.Transfers,
				Transfer{Counterparty: stranger, Direction: "deposit", Amount: MinFundingAtomic - 1, BlockTime: joined.Add(-2 * time.Hour)})
			f.Inviter.Transfers = []Transfer{{Counterparty: otherFunder, Direction: "deposit", Amount: 1, BlockTime: joined}}
		}, nil, Void, models.InviteVoidSameFunder},
		{"the inviter's withdrawal to the funder pays", func(f *Facts) {
			f.Inviter.Transfers = []Transfer{{Counterparty: otherFunder, Direction: "withdrawal", BlockTime: joined}}
		}, nil, Pay, ""},
		{"banned inviter is void", func(f *Facts) { f.Inviter.Banned = true }, nil, Void, models.InviteVoidBanned},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := clean()
			tc.edit(&f)
			got := Check(f, SharedFunders(tc.shared))
			if got.Outcome != tc.want || got.Reason != tc.reason {
				t.Fatalf("Check = %s %s, want %s %s", got.Outcome, got.Reason, tc.want, tc.reason)
			}
			if got.Outcome == Void && got.Evidence == nil {
				t.Fatal("a void has no evidence")
			}
		})
	}
}
