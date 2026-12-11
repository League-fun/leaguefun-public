package walletmembership

import (
	"context"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
)

// fakeUserReader implements storedWalletReader with a call counter and a
// settable models.User / error.
type fakeUserReader struct {
	calls int
	user  models.User
	err   error
}

func (f *fakeUserReader) GetByPrivyID(_ context.Context, _ models.UserID) (models.User, error) {
	f.calls++
	return f.user, f.err
}

func strPtr(s string) *string { return &s }

// fakeResolver implements privy.WalletResolver with a call counter, a settable
// []privy.VerifiedWallet (what GetVerifiedWallets returns — the only method
// membership.go actually calls), and a settable error.
// GetEmbeddedWallet/GetEmbeddedWallets are implemented too (required by the
// interface) but derive from the same wallets field filtered to
// WalletClientType=="privy", and do NOT increment calls — no test in this file
// exercises them, since walletmembership never calls them.
type fakeResolver struct {
	calls   int
	wallets []privy.VerifiedWallet
	err     error
}

func (f *fakeResolver) embeddedOnly() []privy.EmbeddedWallet {
	var out []privy.EmbeddedWallet
	for _, w := range f.wallets {
		if w.WalletClientType == "privy" || w.WalletClientType == "" {
			out = append(out, privy.EmbeddedWallet{Address: w.Address, WalletIndex: w.WalletIndex})
		}
	}
	return out
}

func (f *fakeResolver) GetEmbeddedWallet(_ context.Context, _ models.UserID) (string, error) {
	if f.err != nil {
		return "", f.err
	}
	embedded := f.embeddedOnly()
	if len(embedded) == 0 {
		return "", privy.ErrNoEmbeddedWallet
	}
	return embedded[0].Address, nil
}

func (f *fakeResolver) GetEmbeddedWallets(_ context.Context, _ models.UserID) ([]privy.EmbeddedWallet, error) {
	if f.err != nil {
		return nil, f.err
	}
	embedded := f.embeddedOnly()
	if len(embedded) == 0 {
		return nil, privy.ErrNoEmbeddedWallet
	}
	return embedded, nil
}

// GetVerifiedWallets is what IsOwned/ResolveSet actually call — the only
// method that increments calls.
// GetXHandle implements privy.WalletResolver. Unused by this fake's
// subject — the X handle (issue #61 A3) is read only by HandleSyncXHandle.
func (r *fakeResolver) GetXAccount(ctx context.Context, id models.UserID) (privy.XAccount, error) {
	handle, err := r.GetXHandle(ctx, id)
	return privy.XAccount{Handle: handle, ID: handle}, err
}

func (r *fakeResolver) GetXHandle(context.Context, models.UserID) (string, error) {
	return "", privy.ErrNoXAccount
}

func (f *fakeResolver) GetVerifiedWallets(_ context.Context, _ models.UserID) ([]privy.VerifiedWallet, error) {
	f.calls++
	if f.err != nil {
		return nil, f.err
	}
	if len(f.wallets) == 0 {
		return nil, privy.ErrNoEmbeddedWallet
	}
	return f.wallets, nil
}

var _ privy.WalletResolver = (*fakeResolver)(nil)

func TestIsOwned_CacheHit(t *testing.T) {
	users := &fakeUserReader{}
	resolver := &fakeResolver{}
	c := New(users, resolver)
	c.cache.set("did-1", []string{"0xaaa"})

	owned, src := c.IsOwned(context.Background(), "did-1", "0xAAA")
	if !owned || src != SourceCache {
		t.Fatalf("expected (true, cache), got (%v, %s)", owned, src)
	}
	if users.calls != 0 {
		t.Fatalf("expected 0 store calls, got %d", users.calls)
	}
	if resolver.calls != 0 {
		t.Fatalf("expected 0 Privy calls, got %d", resolver.calls)
	}
}

func TestIsOwned_CacheHit_NotAMember(t *testing.T) {
	users := &fakeUserReader{}
	resolver := &fakeResolver{}
	c := New(users, resolver)
	c.cache.set("did-1", []string{"0xaaa"})

	// A set younger than RecheckFloor answers a miss itself.
	owned, src := c.IsOwned(context.Background(), "did-1", "0xbbb")
	if owned || src != SourceCache {
		t.Fatalf("expected (false, cache), got (%v, %s)", owned, src)
	}
	if resolver.calls != 0 {
		t.Fatalf("expected 0 Privy calls, got %d", resolver.calls)
	}
}

func TestIsOwned_StoreFastPath(t *testing.T) {
	users := &fakeUserReader{user: models.User{WalletAddress: strPtr("0xaaa")}}
	resolver := &fakeResolver{}
	c := New(users, resolver)

	owned, src := c.IsOwned(context.Background(), "did-1", "0xAAA")
	if !owned || src != SourceStore {
		t.Fatalf("expected (true, store), got (%v, %s)", owned, src)
	}
	if resolver.calls != 0 {
		t.Fatalf("expected 0 Privy calls, got %d", resolver.calls)
	}
}

func TestIsOwned_PrivyFetch_SecondWallet(t *testing.T) {
	// Second embedded wallet: stored wallet A, request names B, Privy returns {A, B}.
	users := &fakeUserReader{user: models.User{WalletAddress: strPtr("0xaaa")}}
	resolver := &fakeResolver{wallets: []privy.VerifiedWallet{{Address: "0xaaa"}, {Address: "0xbbb"}}}
	c := New(users, resolver)

	owned, src := c.IsOwned(context.Background(), "did-1", "0xBBB")
	if !owned || src != SourcePrivy {
		t.Fatalf("expected (true, privy), got (%v, %s)", owned, src)
	}
	if resolver.calls != 1 {
		t.Fatalf("expected exactly 1 Privy call, got %d", resolver.calls)
	}
}

func TestIsOwned_PrivyFetch_NotAMember(t *testing.T) {
	users := &fakeUserReader{user: models.User{WalletAddress: strPtr("0xaaa")}}
	resolver := &fakeResolver{wallets: []privy.VerifiedWallet{{Address: "0xaaa"}, {Address: "0xbbb"}}}
	c := New(users, resolver)

	owned, src := c.IsOwned(context.Background(), "did-1", "0xccc")
	if owned || src != SourcePrivy {
		t.Fatalf("expected (false, privy), got (%v, %s)", owned, src)
	}
}

func TestIsOwned_PrivyResult_IsCached(t *testing.T) {
	users := &fakeUserReader{user: models.User{WalletAddress: strPtr("0xaaa")}}
	resolver := &fakeResolver{wallets: []privy.VerifiedWallet{{Address: "0xaaa"}, {Address: "0xbbb"}}}
	c := New(users, resolver)

	_, _ = c.IsOwned(context.Background(), "did-1", "0xbbb")
	if resolver.calls != 1 {
		t.Fatalf("expected 1 Privy call after first lookup, got %d", resolver.calls)
	}

	owned, src := c.IsOwned(context.Background(), "did-1", "0xbbb")
	if !owned || src != SourceCache {
		t.Fatalf("expected (true, cache) on second lookup, got (%v, %s)", owned, src)
	}
	if resolver.calls != 1 {
		t.Fatalf("expected still 1 Privy call (no second fetch), got %d", resolver.calls)
	}
}

func TestIsOwned_NegativeNotCached(t *testing.T) {
	users := &fakeUserReader{user: models.User{WalletAddress: strPtr("0xaaa")}}
	resolver := &fakeResolver{err: privy.ErrNoEmbeddedWallet}
	c := New(users, resolver)

	owned, src := c.IsOwned(context.Background(), "did-1", "0xbbb")
	if owned || src != SourceStore {
		t.Fatalf("expected (false, store) degraded reject, got (%v, %s)", owned, src)
	}
	if resolver.calls != 1 {
		t.Fatalf("expected 1 Privy call, got %d", resolver.calls)
	}

	// A subsequent call must fetch again (no negative caching).
	_, _ = c.IsOwned(context.Background(), "did-1", "0xbbb")
	if resolver.calls != 2 {
		t.Fatalf("expected a second Privy call (no negative caching), got %d", resolver.calls)
	}

	// Same with a transport error.
	resolver2 := &fakeResolver{err: privy.ErrTransport}
	c2 := New(&fakeUserReader{user: models.User{WalletAddress: strPtr("0xaaa")}}, resolver2)
	_, _ = c2.IsOwned(context.Background(), "did-1", "0xbbb")
	_, _ = c2.IsOwned(context.Background(), "did-1", "0xbbb")
	if resolver2.calls != 2 {
		t.Fatalf("expected 2 Privy calls with transport error (no negative caching), got %d", resolver2.calls)
	}
}

func TestIsOwned_DegradedAllow(t *testing.T) {
	users := &fakeUserReader{user: models.User{WalletAddress: strPtr("0xaaa")}}
	resolver := &fakeResolver{err: privy.ErrTransport}
	c := New(users, resolver)

	owned, src := c.IsOwned(context.Background(), "did-1", "0xAAA")
	if !owned || src != SourceStore {
		t.Fatalf("expected (true, store) degraded allow, got (%v, %s)", owned, src)
	}
	// Store fast path should short-circuit before ever reaching Privy.
	if resolver.calls != 0 {
		t.Fatalf("expected 0 Privy calls (store fast path hit first), got %d", resolver.calls)
	}
}

func TestIsOwned_DegradedReject(t *testing.T) {
	users := &fakeUserReader{user: models.User{WalletAddress: strPtr("0xaaa")}}
	resolver := &fakeResolver{err: privy.ErrTransport}
	c := New(users, resolver)

	owned, src := c.IsOwned(context.Background(), "did-1", "0xbbb")
	if owned || src != SourceStore {
		t.Fatalf("expected (false, store) degraded reject, got (%v, %s)", owned, src)
	}
}

func TestIsOwned_TotalFailureRejects(t *testing.T) {
	users := &fakeUserReader{user: models.User{WalletAddress: nil}}
	resolver := &fakeResolver{err: privy.ErrTransport}
	c := New(users, resolver)

	owned, src := c.IsOwned(context.Background(), "did-1", "0xbbb")
	if owned || src != SourceNone {
		t.Fatalf("expected (false, none), got (%v, %s)", owned, src)
	}
}

func TestIsOwned_StoreErrorRejects(t *testing.T) {
	users := &fakeUserReader{err: context.DeadlineExceeded}
	resolver := &fakeResolver{err: privy.ErrTransport}
	c := New(users, resolver)

	owned, src := c.IsOwned(context.Background(), "did-1", "0xbbb")
	if owned || src != SourceNone {
		t.Fatalf("expected (false, none) on store error + Privy down, got (%v, %s)", owned, src)
	}
}

func TestIsOwned_NilResolverStillWorks(t *testing.T) {
	users := &fakeUserReader{user: models.User{WalletAddress: strPtr("0xaaa")}}
	c := New(users, nil)

	owned, src := c.IsOwned(context.Background(), "did-1", "0xAAA")
	if !owned || src != SourceStore {
		t.Fatalf("expected (true, store) on match, got (%v, %s)", owned, src)
	}

	owned, src = c.IsOwned(context.Background(), "did-1", "0xbbb")
	if owned || src != SourceStore {
		t.Fatalf("expected (false, store) on non-match, got (%v, %s)", owned, src)
	}
}

func TestIsOwned_NilResolverStillWorks_NoStoredWallet(t *testing.T) {
	users := &fakeUserReader{user: models.User{WalletAddress: nil}}
	c := New(users, nil)

	owned, src := c.IsOwned(context.Background(), "did-1", "0xbbb")
	if owned || src != SourceNone {
		t.Fatalf("expected (false, none), got (%v, %s)", owned, src)
	}
}

func TestIsOwned_CaseInsensitive(t *testing.T) {
	// Store tier
	users := &fakeUserReader{user: models.User{WalletAddress: strPtr("0xAAA")}}
	c := New(users, &fakeResolver{})
	owned, _ := c.IsOwned(context.Background(), "did-1", "0xaaa")
	if !owned {
		t.Fatal("expected store-tier match case-insensitively")
	}

	// Privy tier
	users2 := &fakeUserReader{user: models.User{WalletAddress: strPtr("0xzzz")}}
	resolver2 := &fakeResolver{wallets: []privy.VerifiedWallet{{Address: "0xBBB"}}}
	c2 := New(users2, resolver2)
	owned2, _ := c2.IsOwned(context.Background(), "did-2", "0xbbb")
	if !owned2 {
		t.Fatal("expected Privy-tier match case-insensitively")
	}

	// Cache tier
	c3 := New(&fakeUserReader{}, &fakeResolver{})
	c3.cache.set("did-3", []string{"0xccc"})
	owned3, _ := c3.IsOwned(context.Background(), "did-3", "0xCCC")
	if !owned3 {
		t.Fatal("expected cache-tier match case-insensitively")
	}
}

func TestIsOwned_EmptyAddressRejects(t *testing.T) {
	users := &fakeUserReader{}
	resolver := &fakeResolver{}
	c := New(users, resolver)

	owned, src := c.IsOwned(context.Background(), "did-1", "   ")
	if owned || src != SourceNone {
		t.Fatalf("expected (false, none), got (%v, %s)", owned, src)
	}
	if users.calls != 0 || resolver.calls != 0 {
		t.Fatalf("expected zero store/Privy calls for empty address, got store=%d privy=%d", users.calls, resolver.calls)
	}
}

// --- ResolveSet ---

func TestResolveSet_CacheHit(t *testing.T) {
	c := New(&fakeUserReader{}, &fakeResolver{})
	c.cache.set("did-1", []string{"0xaaa", "0xbbb"})

	set, src, err := c.ResolveSet(context.Background(), "did-1")
	if err != nil || src != SourceCache || len(set) != 2 {
		t.Fatalf("unexpected result: %v %s %v", set, src, err)
	}
}

func TestResolveSet_PrivySucceeds_CachesResult(t *testing.T) {
	resolver := &fakeResolver{wallets: []privy.VerifiedWallet{{Address: "0xaaa"}, {Address: "0xbbb"}}}
	c := New(&fakeUserReader{}, resolver)

	set, src, err := c.ResolveSet(context.Background(), "did-1")
	if err != nil || src != SourcePrivy || len(set) != 2 {
		t.Fatalf("unexpected result: %v %s %v", set, src, err)
	}
	if resolver.calls != 1 {
		t.Fatalf("expected 1 Privy call, got %d", resolver.calls)
	}

	// second call hits cache
	_, src2, _ := c.ResolveSet(context.Background(), "did-1")
	if src2 != SourceCache {
		t.Fatalf("expected cache on second ResolveSet, got %s", src2)
	}
	if resolver.calls != 1 {
		t.Fatalf("expected still 1 Privy call, got %d", resolver.calls)
	}
}

func TestResolveSet_PrivyFails_StoredWallet_NotCached(t *testing.T) {
	users := &fakeUserReader{user: models.User{WalletAddress: strPtr("0xaaa")}}
	resolver := &fakeResolver{err: privy.ErrTransport}
	c := New(users, resolver)

	set, src, err := c.ResolveSet(context.Background(), "did-1")
	if err != nil || src != SourceStore || len(set) != 1 || set[0] != "0xaaa" {
		t.Fatalf("unexpected result: %v %s %v", set, src, err)
	}

	// Not cached: a subsequent call must hit Privy again.
	_, _, _ = c.ResolveSet(context.Background(), "did-1")
	if resolver.calls != 2 {
		t.Fatalf("expected 2 Privy calls (degraded result not cached), got %d", resolver.calls)
	}
}

func TestResolveSet_PrivyFails_NoStoredWallet_Errors(t *testing.T) {
	users := &fakeUserReader{user: models.User{WalletAddress: nil}}
	resolver := &fakeResolver{err: privy.ErrTransport}
	c := New(users, resolver)

	set, src, err := c.ResolveSet(context.Background(), "did-1")
	if err == nil || src != SourceNone || set != nil {
		t.Fatalf("expected (nil, none, err), got (%v, %s, %v)", set, src, err)
	}
}

// --- Invalidate ---

func TestInvalidate_ForcesReResolution(t *testing.T) {
	resolver := &fakeResolver{wallets: []privy.VerifiedWallet{{Address: "0xaaa"}}}
	c := New(&fakeUserReader{}, resolver)

	_, _ = c.IsOwned(context.Background(), "did-1", "0xaaa")
	if resolver.calls != 1 {
		t.Fatalf("expected 1 Privy call, got %d", resolver.calls)
	}

	c.Invalidate("did-1")

	_, _ = c.IsOwned(context.Background(), "did-1", "0xaaa")
	if resolver.calls != 2 {
		t.Fatalf("expected a second Privy call after Invalidate, got %d", resolver.calls)
	}
}

func TestInvalidate_UnknownDID_NoPanic(t *testing.T) {
	c := New(&fakeUserReader{}, &fakeResolver{})
	c.Invalidate("nobody-here")
}

// --- trust set widened to every Privy-verified wallet ---
//
// These use the REAL privy.MockResolver (not fakeResolver) so the fixtures
// exercise the same embedded/external split the production Client and dev
// seam use. The case: a user's league join uses a linked MetaMask address
// that is NOT their recorded embedded wallet — under embedded-only membership
// that join would be rejected.

const (
	regressionEmbedded = "0x2841beec802817773354954b6196de5dfa4925ce"
	regressionExternal = "0x0a61ab26dbe3f63ba1cf7a1f530fd0a0ca15ae34"
)

// TestIsOwned_AcceptsLinkedExternalWallet proves the core behaviour:
// a linked external (metamask) wallet is ACCEPTED by IsOwned, via the tier-3
// GetVerifiedWallets path, exactly like a second embedded wallet already was.
func TestIsOwned_AcceptsLinkedExternalWallet(t *testing.T) {
	mock := &privy.MockResolver{}
	mock.AddWallets("did-1", regressionEmbedded)
	mock.AddExternalWallets("did-1", regressionExternal)

	users := &fakeUserReader{user: models.User{WalletAddress: strPtr(regressionEmbedded)}}
	c := New(users, mock)

	// The recorded wallet still resolves via the store fast path (tier 2).
	owned, src := c.IsOwned(context.Background(), "did-1", regressionEmbedded)
	if !owned || src != SourceStore {
		t.Fatalf("expected (true, store) for the recorded embedded wallet, got (%v, %s)", owned, src)
	}

	// The linked external wallet was NOT the tier-2 short circuit, so this
	// exercises tier 3 — and must still be accepted.
	owned2, src2 := c.IsOwned(context.Background(), "did-1", regressionExternal)
	if !owned2 || src2 != SourcePrivy {
		t.Fatalf("expected (true, privy) for the linked external wallet, got (%v, %s)", owned2, src2)
	}
}

// TestGetEmbeddedWallets_StillExcludesTheSameExternalWallet proves
// GetEmbeddedWallets' embedded-only semantics hold: the exact external wallet
// IsOwned just accepted above must never appear in the embedded-only method
// wallet resolution depends on.
func TestGetEmbeddedWallets_StillExcludesTheSameExternalWallet(t *testing.T) {
	mock := &privy.MockResolver{}
	mock.AddWallets("did-1", regressionEmbedded)
	mock.AddExternalWallets("did-1", regressionExternal)

	got, err := mock.GetEmbeddedWallets(context.Background(), "did-1")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got) != 1 || got[0].Address != regressionEmbedded {
		t.Fatalf("got = %+v, want exactly the embedded wallet only, never the external one", got)
	}
}

// TestIsOwned_DifferentUsersWalletStillRejected proves the widened trust SET
// is still scoped per-DID: a wallet that IS a real Privy-verified wallet, but
// belongs to a DIFFERENT caller, must still be rejected.
func TestIsOwned_DifferentUsersWalletStillRejected(t *testing.T) {
	otherWallet := "0xdddddddddddddddddddddddddddddddddddddddd"

	mock := &privy.MockResolver{}
	mock.AddWallets("did-1", regressionEmbedded)
	mock.AddExternalWallets("did-1", regressionExternal)
	mock.AddWallets("did-2", otherWallet)

	users := &fakeUserReader{user: models.User{WalletAddress: strPtr(otherWallet)}}
	c := New(users, mock)

	// did-2 naming did-1's linked external wallet must be rejected.
	owned, src := c.IsOwned(context.Background(), "did-2", regressionExternal)
	if owned || src != SourcePrivy {
		t.Fatalf("expected (false, privy) — did-2 does not own did-1's wallet, got (%v, %s)", owned, src)
	}
}
