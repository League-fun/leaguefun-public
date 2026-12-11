package walletmembership

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
)

// In the mini app the League.fun wallet joins. A mini-app-first account has
// no recorded wallet yet, and Privy lists the wallet the mini app just
// created (docs/DECISIONS.md, 2026-10-13).
func TestIsOwned_MiniAppFirstAccountJoinsWithItsNewEmbeddedWallet(t *testing.T) {
	const (
		client   = "0x73907cd7720f87e81ef94ad8c00151c72474edde"
		embedded = "0x00000000000000000000000000000000000000ee"
	)
	users := &fakeUserReader{}
	resolver := &fakeResolver{wallets: []privy.VerifiedWallet{
		{Address: embedded, WalletClientType: "privy", WalletIndex: new(int)},
	}}
	c := New(users, resolver).WithFarcaster(&fakeFarcaster{addrs: []string{client}})

	owned, src := c.IsOwned(context.Background(), "did-mini", embedded)
	if !owned || src != SourcePrivy {
		t.Fatalf("embedded wallet: got (%v, %s), want (true, privy)", owned, src)
	}
}

// The mini app creates the League.fun wallet after sign-in, so a set cached
// before that, for example by the referral guard, lacks it. Misses inside
// RecheckFloor cost no fetch; after the floor the new wallet is accepted.
func TestIsOwned_WalletCreatedAfterTheSetWasCachedIsAccepted(t *testing.T) {
	const (
		client   = "0x73907cd7720f87e81ef94ad8c00151c72474edde"
		embedded = "0x00000000000000000000000000000000000000ee"
	)
	users := &fakeUserReader{user: models.User{WalletAddress: strPtr(client)}}
	resolver := &fakeResolver{}
	c := New(users, resolver).WithFarcaster(&fakeFarcaster{addrs: []string{client}})
	now := time.Now()
	c.cache.now = func() time.Time { return now }

	if _, _, err := c.ResolveSet(context.Background(), "did-mini"); err != nil {
		t.Fatalf("ResolveSet: %v", err)
	}
	resolver.wallets = []privy.VerifiedWallet{
		{Address: embedded, WalletClientType: "privy", WalletIndex: new(int)},
	}

	for i := 0; i < 5; i++ {
		if owned, _ := c.IsOwned(context.Background(), "did-mini", embedded); owned {
			t.Fatal("a miss inside the floor was accepted without a fetch")
		}
	}
	if resolver.calls != 1 {
		t.Fatalf("misses inside the floor: %d fetches, want 1", resolver.calls)
	}

	now = now.Add(RecheckFloor)
	owned, src := c.IsOwned(context.Background(), "did-mini", embedded)
	if !owned || src != SourcePrivy {
		t.Fatalf("new embedded wallet: got (%v, %s), want (true, privy)", owned, src)
	}
	// Someone else's address is still refused.
	owned, _ = c.IsOwned(context.Background(), "did-mini", "0x00000000000000000000000000000000000000dd")
	if owned {
		t.Fatal("an address outside the set was accepted")
	}
}

// gatedResolver holds every fetch until release closes, to make concurrent
// callers overlap.
type gatedResolver struct {
	*fakeResolver
	calls   atomic.Int32
	release chan struct{}
}

func (g *gatedResolver) GetVerifiedWallets(context.Context, models.UserID) ([]privy.VerifiedWallet, error) {
	g.calls.Add(1)
	<-g.release
	return g.wallets, nil
}

// noUsers is a store reader with no recorded wallet, safe for concurrent use.
type noUsers struct{}

func (noUsers) GetByPrivyID(context.Context, models.UserID) (models.User, error) {
	return models.User{}, nil
}

func TestIsOwned_ConcurrentMissesShareOneFetch(t *testing.T) {
	const embedded = "0x00000000000000000000000000000000000000ee"
	g := &gatedResolver{
		fakeResolver: &fakeResolver{wallets: []privy.VerifiedWallet{{Address: embedded}}},
		release:      make(chan struct{}),
	}
	c := New(noUsers{}, g)

	var wg sync.WaitGroup
	results := make([]bool, 8)
	for i := range results {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			results[i], _ = c.IsOwned(context.Background(), "did-burst", embedded)
		}(i)
	}
	// Let every caller reach the fetch before it returns.
	time.Sleep(50 * time.Millisecond)
	close(g.release)
	wg.Wait()

	if n := g.calls.Load(); n != 1 {
		t.Fatalf("concurrent misses: %d fetches, want 1", n)
	}
	for i, owned := range results {
		if !owned {
			t.Fatalf("caller %d was refused", i)
		}
	}
}
