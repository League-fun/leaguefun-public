// Package invites decides whether an inviter reward pays, waits or is void
// (docs/DECISIONS.md, 2026-11-21). It is pure: the store reads the wallets
// and the transfers that the KPI reporter indexed, and this package decides.
//
// The check reads only kpi_wallets and kpi_transfers. It makes no RPC call,
// so it sees only the USDC transfers of wallets that League.fun knows.
package invites

import (
	"sort"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// Outcome is what the sweep does with one invite.
type Outcome string

const (
	Pay     Outcome = "pay"
	Void    Outcome = "void"
	Pending Outcome = "pending"
)

// Transfer is one kpi_transfers row of a player. Counterparty is normalized
// (wallet.Normalize).
type Transfer struct {
	Counterparty string
	Direction    string
	// Amount is in atomic USDC (6 decimals).
	Amount    int64
	BlockTime time.Time
}

// MinFundingAtomic is the smallest deposit that can name the friend's funder:
// 1 USDC. Anyone can send USDC to any wallet, so a smaller deposit, a deposit
// after the join, or a deposit on the other chain could let a stranger pick
// the funder (docs/DECISIONS.md, 2026-11-21, row 16).
const MinFundingAtomic = 1_000_000

// Party is one side of an invite.
type Party struct {
	// Wallets is every address the player is known by: kpi_wallets,
	// users.wallet_address, users.league_wallet_address and each
	// league_participants.wallet_address.
	Wallets   []string
	Transfers []Transfer
	// Synced is true when kpi_wallet_sync has a row with no error.
	Synced bool
	// SyncedAt is when the reporter last synced the player's wallets.
	SyncedAt time.Time
	Banned   bool
}

// Cursor is one indexed_through cursor: the time the index covers, and when
// the reporter wrote it.
type Cursor struct {
	Through   time.Time
	UpdatedAt time.Time
}

// Facts is what the store reads for one invite.
type Facts struct {
	// PayWallet is the wallet the friend joined the first bar league from.
	PayWallet string
	// JoinedAt is when the friend joined that league.
	JoinedAt time.Time
	// FriendKPIWallets is the friend's kpi_wallets addresses.
	FriendKPIWallets []string
	// BaseThrough and SolanaThrough are the reporter's indexed_through
	// cursors, nil when the reporter has not written one.
	BaseThrough   *Cursor
	SolanaThrough *Cursor
	Friend        Party
	Inviter       Party
}

// Verdict is the decision for one invite. Evidence names the address that
// voided it. It never holds a sync error, which can quote an RPC key.
type Verdict struct {
	Outcome  Outcome
	Reason   models.InviteVoidReason
	Evidence map[string]string
}

// isMint reports whether a counterparty is a mint: the zero address on Base,
// no source account on Solana.
func isMint(counterparty string) bool {
	return counterparty == "" || counterparty == wallet.Normalize(common.Address{}.Hex())
}

func isEVM(address string) bool {
	return common.IsHexAddress(address)
}

func set(addresses []string) map[string]bool {
	out := make(map[string]bool, len(addresses))
	for _, a := range addresses {
		if a = wallet.Normalize(a); a != "" {
			out[a] = true
		}
	}
	return out
}

// Check decides one invite. sharedFunders is the config list of funding
// sources that many players share, such as an exchange hot wallet. A shared
// funder voids no invite.
func Check(f Facts, sharedFunders map[string]bool) Verdict {
	if v, ok := coverage(f); !ok {
		return v
	}
	friend, inviter := set(f.Friend.Wallets), set(f.Inviter.Wallets)
	for _, a := range sortedKeys(friend) {
		if inviter[a] {
			return void(models.InviteVoidSharedWallet, "address", a)
		}
	}
	if v, ok := directTransfer(f.Friend.Transfers, inviter); ok {
		return v
	}
	if v, ok := directTransfer(f.Inviter.Transfers, friend); ok {
		return v
	}
	if v, ok := sameFunder(f, sharedFunders); ok {
		return v
	}
	if f.Inviter.Banned {
		return Verdict{Outcome: Void, Reason: models.InviteVoidBanned, Evidence: map[string]string{}}
	}
	return Verdict{Outcome: Pay}
}

// coverage waits until the reporter has indexed both players up to the
// friend's join. The reporter adds each pay wallet to kpi_wallets at its next
// sync of the friend, so a pay wallet that is absent waits for a sync after the
// join. A pay wallet that is still absent after that sync belongs to another
// player's kpi_wallets row and can never be traced, so it is void, and an admin
// can approve it.
func coverage(f Facts) (Verdict, bool) {
	pending := Verdict{Outcome: Pending}
	if !f.Friend.Synced || !f.Inviter.Synced {
		return pending, false
	}
	pay := wallet.Normalize(f.PayWallet)
	if !set(f.FriendKPIWallets)[pay] {
		if !f.Friend.SyncedAt.After(f.JoinedAt) {
			return pending, false
		}
		return void(models.InviteVoidUntracedWallet, "wallet", pay), false
	}
	payCursor, other := f.SolanaThrough, f.BaseThrough
	if isEVM(pay) {
		payCursor, other = f.BaseThrough, f.SolanaThrough
	}
	if !covers(payCursor, f) {
		return pending, false
	}
	if other != nil && !covers(other, f) {
		return pending, false
	}
	return Verdict{}, true
}

// covers reports whether a cursor's index reaches the friend's join and was
// written after both players' last wallet sync. The reporter syncs wallets
// before it indexes them, and indexed_through counts only wallets it has
// indexed, so a cursor written before a sync can miss a wallet that sync
// found, and that wallet's transfers.
func covers(c *Cursor, f Facts) bool {
	if c == nil || c.Through.Before(f.JoinedAt) {
		return false
	}
	return c.UpdatedAt.After(f.Friend.SyncedAt) && c.UpdatedAt.After(f.Inviter.SyncedAt)
}

func directTransfer(transfers []Transfer, other map[string]bool) (Verdict, bool) {
	for _, t := range transfers {
		if other[t.Counterparty] {
			return void(models.InviteVoidDirectTransfer, "counterparty", t.Counterparty), true
		}
	}
	return Verdict{}, false
}

// sameFunder voids an invite when the friend's funder also deposited to the
// inviter. The funder is the source of the friend's first deposit of at least
// MinFundingAtomic on the pay wallet's chain, at or before the join. Address
// shapes differ by chain, so one address can only match on its own chain.
func sameFunder(f Facts, sharedFunders map[string]bool) (Verdict, bool) {
	payEVM := isEVM(wallet.Normalize(f.PayWallet))
	deposits := make([]Transfer, 0, len(f.Friend.Transfers))
	for _, t := range f.Friend.Transfers {
		if t.Direction == "deposit" && !isMint(t.Counterparty) && isEVM(t.Counterparty) == payEVM &&
			t.Amount >= MinFundingAtomic && !t.BlockTime.After(f.JoinedAt) {
			deposits = append(deposits, t)
		}
	}
	if len(deposits) == 0 {
		return Verdict{}, false
	}
	sort.SliceStable(deposits, func(i, j int) bool { return deposits[i].BlockTime.Before(deposits[j].BlockTime) })
	funder := deposits[0].Counterparty
	if sharedFunders[funder] {
		return Verdict{}, false
	}
	for _, t := range f.Inviter.Transfers {
		if t.Direction == "deposit" && t.Counterparty == funder {
			return void(models.InviteVoidSameFunder, "funder", t.Counterparty), true
		}
	}
	return Verdict{}, false
}

func void(reason models.InviteVoidReason, key, value string) Verdict {
	return Verdict{Outcome: Void, Reason: reason, Evidence: map[string]string{key: value}}
}

func sortedKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// SharedFunders normalizes the config list.
func SharedFunders(addresses []string) map[string]bool {
	return set(addresses)
}
