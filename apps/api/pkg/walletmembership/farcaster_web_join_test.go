package walletmembership

import (
	"context"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
)

// A Farcaster account that joined in the mini app keeps its Farcaster address
// in users.wallet_address. On the web it joins with its League.fun wallet, so
// the voucher request names that wallet and the check must accept it
// (docs/DECISIONS.md, 2026-10-12).
func TestIsOwned_FarcasterAccountJoinsOnTheWebWithItsEmbeddedWallet(t *testing.T) {
	const (
		recorded = "0x73907cd7720f87e81ef94ad8c00151c72474edde"
		embedded = "0x00000000000000000000000000000000000000ee"
	)
	users := &fakeUserReader{user: models.User{WalletAddress: strPtr(recorded)}}
	resolver := &fakeResolver{wallets: []privy.VerifiedWallet{
		{Address: embedded, WalletClientType: "privy", WalletIndex: new(int)},
	}}
	fc := &fakeFarcaster{addrs: []string{recorded}}
	c := New(users, resolver).WithFarcaster(fc)

	owned, src := c.IsOwned(context.Background(), "did-fc", embedded)
	if !owned || src != SourcePrivy {
		t.Fatalf("embedded wallet: got (%v, %s), want (true, privy)", owned, src)
	}
	// The mini app wallet stays the account's own.
	owned, src = c.IsOwned(context.Background(), "did-fc", recorded)
	if !owned || src != SourceCache {
		t.Fatalf("recorded wallet: got (%v, %s), want (true, cache)", owned, src)
	}
	// A Solana address never enters the set: privy.GetVerifiedWallets drops it.
	owned, _ = c.IsOwned(context.Background(), "did-fc", "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin")
	if owned {
		t.Fatal("a Solana address was accepted as a voucher wallet")
	}
}
