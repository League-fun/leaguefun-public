package walletmembership

import (
	"context"
	"errors"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
)

type fakeFarcaster struct {
	calls int
	addrs []string
	err   error
}

func (f *fakeFarcaster) ClientWallets(context.Context, models.UserID) ([]string, error) {
	f.calls++
	return f.addrs, f.err
}

func privyWallets(addrs ...string) *fakeResolver {
	r := &fakeResolver{}
	for _, a := range addrs {
		r.wallets = append(r.wallets, privy.VerifiedWallet{Address: a, WalletClientType: "unknown"})
	}
	return r
}

func TestIsOwned_AcceptsAFarcasterVerifiedAddress(t *testing.T) {
	fc := &fakeFarcaster{addrs: []string{"0xBBB"}}
	c := New(&fakeUserReader{user: models.User{WalletAddress: strPtr("0xaaa")}}, privyWallets("0xaaa")).WithFarcaster(fc)

	owned, src := c.IsOwned(context.Background(), "did-1", "0xbbb")
	if !owned || src != SourcePrivy {
		t.Fatalf("got (%v, %s), want (true, privy)", owned, src)
	}
	set, ok := c.cache.get("did-1")
	if !ok || !contains(set, "0xaaa") || !contains(set, "0xbbb") {
		t.Fatalf("cached set = %v (ok=%v), want the Privy and Farcaster addresses", set, ok)
	}
}

func TestIsOwned_FarcasterFailureIsNeverCached(t *testing.T) {
	fc := &fakeFarcaster{err: errors.New("farcaster down")}
	c := New(&fakeUserReader{}, privyWallets("0xaaa")).WithFarcaster(fc)

	if owned, _ := c.IsOwned(context.Background(), "did-1", "0xaaa"); !owned {
		t.Fatal("a Privy wallet was refused while Farcaster was down")
	}
	if _, ok := c.cache.get("did-1"); ok {
		t.Fatal("an incomplete set was cached, which would refuse the Farcaster wallet for the whole TTL")
	}

	fc.err = nil
	fc.addrs = []string{"0xbbb"}
	if owned, _ := c.IsOwned(context.Background(), "did-1", "0xbbb"); !owned {
		t.Fatal("the Farcaster wallet was refused after Farcaster recovered")
	}
}

func TestIsOwned_FarcasterRunsWhenPrivyHasNoWallets(t *testing.T) {
	fc := &fakeFarcaster{addrs: []string{"0xbbb"}}
	c := New(&fakeUserReader{}, privyWallets()).WithFarcaster(fc)

	if owned, _ := c.IsOwned(context.Background(), "did-1", "0xbbb"); !owned {
		t.Fatal("a Farcaster wallet was refused for an account with no Privy-linked wallet")
	}
}

func TestIsOwned_PrivyOutageSkipsFarcaster(t *testing.T) {
	fc := &fakeFarcaster{addrs: []string{"0xbbb"}}
	resolver := &fakeResolver{err: &privy.StatusError{StatusCode: 503}}
	c := New(&fakeUserReader{}, resolver).WithFarcaster(fc)

	if owned, src := c.IsOwned(context.Background(), "did-1", "0xbbb"); owned || src != SourceNone {
		t.Fatalf("got (%v, %s), want (false, none)", owned, src)
	}
	if fc.calls != 0 {
		t.Fatalf("Farcaster was called %d times without a fid from Privy", fc.calls)
	}
}

func TestIsOwned_UnknownAddressStillRefused(t *testing.T) {
	fc := &fakeFarcaster{addrs: []string{"0xbbb"}}
	c := New(&fakeUserReader{}, privyWallets("0xaaa")).WithFarcaster(fc)

	if owned, _ := c.IsOwned(context.Background(), "did-1", "0xccc"); owned {
		t.Fatal("an address in neither set was accepted")
	}
}

func TestResolveSet_IncludesFarcasterAddresses(t *testing.T) {
	fc := &fakeFarcaster{addrs: []string{"0xbbb", "0xAAA"}}
	c := New(&fakeUserReader{}, privyWallets("0xaaa")).WithFarcaster(fc)

	set, src, err := c.ResolveSet(context.Background(), "did-1")
	if err != nil || src != SourcePrivy {
		t.Fatalf("got (%s, %v), want (privy, nil)", src, err)
	}
	if len(set) != 2 || !contains(set, "0xaaa") || !contains(set, "0xbbb") {
		t.Fatalf("set = %v, want exactly 0xaaa and 0xbbb", set)
	}
}
