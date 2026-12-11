package privy

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

const mockDID = models.UserID("did:privy:mock1")

// The dev-mode resolver must give the real client's signals: a normalized set
// with nil WalletIndex, or ErrNoEmbeddedWallet when the DID is unknown.
func TestMockResolver_GetEmbeddedWallets(t *testing.T) {
	for _, tc := range []struct {
		name string
		m    *MockResolver
		want []string
	}{
		{"WalletSet", &MockResolver{WalletSets: map[models.UserID][]string{
			mockDID: {"0xAbC0000000000000000000000000000000000001", "0xdef0000000000000000000000000000000000002"},
		}}, []string{"0xabc0000000000000000000000000000000000001", "0xdef0000000000000000000000000000000000002"}},
		{"LegacyFallback", &MockResolver{Wallets: map[models.UserID]string{
			mockDID: "0xAbC0000000000000000000000000000000000001",
		}}, []string{"0xabc0000000000000000000000000000000000001"}},
		{"NotFound", &MockResolver{}, nil},
	} {
		got, err := tc.m.GetEmbeddedWallets(context.Background(), mockDID)
		if tc.want == nil {
			if !errors.Is(err, ErrNoEmbeddedWallet) || got != nil {
				t.Errorf("%s: got (%+v, %v), want (nil, ErrNoEmbeddedWallet)", tc.name, got, err)
			}
			continue
		}
		if err != nil {
			t.Errorf("%s: unexpected error: %v", tc.name, err)
			continue
		}
		var addrs []string
		for _, w := range got {
			addrs = append(addrs, w.Address)
			if w.WalletIndex != nil {
				t.Errorf("%s: WalletIndex = %v, want nil", tc.name, *w.WalletIndex)
			}
		}
		if !slices.Equal(addrs, tc.want) {
			t.Errorf("%s: got %v, want %v", tc.name, addrs, tc.want)
		}
	}
}

// TestMockResolver_GetEmbeddedWallet_Singular: the singular method still
// prefers Wallets[did], then falls back to the first entry of WalletSets[did],
// then ErrNoEmbeddedWallet.
func TestMockResolver_GetEmbeddedWallet_Singular(t *testing.T) {
	m := &MockResolver{
		Wallets:    map[models.UserID]string{mockDID: "0xaaa0000000000000000000000000000000000001"},
		WalletSets: map[models.UserID][]string{mockDID: {"0xbbb0000000000000000000000000000000000002"}},
	}
	got, err := m.GetEmbeddedWallet(context.Background(), mockDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != "0xaaa0000000000000000000000000000000000001" {
		t.Errorf("got = %q, want Wallets[did] to win", got)
	}

	m2 := &MockResolver{WalletSets: map[models.UserID][]string{mockDID: {"0xbbb0000000000000000000000000000000000002"}}}
	got2, err := m2.GetEmbeddedWallet(context.Background(), mockDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got2 != "0xbbb0000000000000000000000000000000000002" {
		t.Errorf("got2 = %q, want first entry of WalletSets", got2)
	}

	m3 := &MockResolver{}
	if _, err := m3.GetEmbeddedWallet(context.Background(), mockDID); !errors.Is(err, ErrNoEmbeddedWallet) {
		t.Fatalf("err = %v, want ErrNoEmbeddedWallet", err)
	}
}

// AddWallets and AddExternalWallets share one contract: a zero-value resolver
// accepts the first call, addresses are normalized and deduplicated, new ones
// append in insertion order, and the returned slice is a copy.
func TestMockResolver_AddWalletsAndAddExternalWallets(t *testing.T) {
	const (
		a      = "0xaaa0000000000000000000000000000000000001"
		aMixed = "0xAAA0000000000000000000000000000000000001"
		b      = "0xbbb0000000000000000000000000000000000002"
	)
	for _, tc := range []struct {
		name string
		add  func(*MockResolver, models.UserID, ...string) []string
	}{
		{"AddWallets", (*MockResolver).AddWallets},
		{"AddExternalWallets", (*MockResolver).AddExternalWallets},
	} {
		m := &MockResolver{}
		if got := tc.add(m, mockDID, aMixed); !slices.Equal(got, []string{a}) {
			t.Errorf("%s ZeroValueNoPanic: got %v, want [%s]", tc.name, got, a)
		}
		if got := tc.add(m, mockDID, a); !slices.Equal(got, []string{a}) {
			t.Errorf("%s Dedup: got %v, want [%s]", tc.name, got, a)
		}
		got := tc.add(m, mockDID, b)
		if !slices.Equal(got, []string{a, b}) {
			t.Errorf("%s Union: got %v, want [%s %s]", tc.name, got, a, b)
		}
		got[0] = "0xcorrupted"
		if again := tc.add(m, mockDID); again[0] != a {
			t.Errorf("%s ReturnsCopy: mutating the returned slice changed the set: %v", tc.name, again)
		}
	}
}

// TestMockResolver_Race: concurrent AddWallets and GetEmbeddedWallets on the
// same MockResolver reports no data race under `go test -race`. This matters:
// the dev HTTP seam mutates the mock from a request goroutine while handlers
// read it.
func TestMockResolver_Race(t *testing.T) {
	m := &MockResolver{}
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(2)
		go func(n int) {
			defer wg.Done()
			m.AddWallets(mockDID, "0xaaa0000000000000000000000000000000000001")
			_ = n
		}(i)
		go func() {
			defer wg.Done()
			_, _ = m.GetEmbeddedWallets(context.Background(), mockDID)
			_, _ = m.GetEmbeddedWallet(context.Background(), mockDID)
		}()
	}
	wg.Wait()
}

// ---------------------------------------------------------------------------
// GetVerifiedWallets / AddExternalWallets
// ---------------------------------------------------------------------------

// GetVerifiedWallets returns the embedded set first, tagged "privy" (the
// legacy Wallets entry when WalletSets has none), then the external set,
// tagged "metamask". An empty union is ErrNoEmbeddedWallet.
func TestMockResolver_GetVerifiedWallets(t *testing.T) {
	const (
		embedded = "0xabc0000000000000000000000000000000000001"
		external = "0xdef0000000000000000000000000000000000002"
	)
	both := []VerifiedWallet{{Address: embedded, WalletClientType: "privy"}, {Address: external, WalletClientType: "metamask"}}

	seeded := &MockResolver{}
	seeded.AddWallets(mockDID, "0xAbC0000000000000000000000000000000000001")
	seeded.AddExternalWallets(mockDID, "0xDeF0000000000000000000000000000000000002")

	legacy := &MockResolver{Wallets: map[models.UserID]string{mockDID: "0xAbC0000000000000000000000000000000000001"}}
	legacy.AddExternalWallets(mockDID, "0xDeF0000000000000000000000000000000000002")

	for _, tc := range []struct {
		name string
		m    *MockResolver
		want []VerifiedWallet
	}{
		{"EmbeddedAndExternal", seeded, both},
		{"LegacyWalletsFallback", legacy, both},
		{"NotFound", &MockResolver{}, nil},
	} {
		got, err := tc.m.GetVerifiedWallets(context.Background(), mockDID)
		if tc.want == nil {
			if !errors.Is(err, ErrNoEmbeddedWallet) || got != nil {
				t.Errorf("%s: got (%+v, %v), want (nil, ErrNoEmbeddedWallet)", tc.name, got, err)
			}
			continue
		}
		if err != nil || !slices.Equal(got, tc.want) {
			t.Errorf("%s: got (%+v, %v), want %+v", tc.name, got, err, tc.want)
		}
	}
}

// TestMockResolver_GetVerifiedWallets_ExternalOnlyStillExcludedFromEmbedded:
// a DID with ONLY an external wallet (no embedded) is accepted by
// GetVerifiedWallets but still yields ErrNoEmbeddedWallet from
// GetEmbeddedWallets — proving the split holds even in the degenerate case.
func TestMockResolver_GetVerifiedWallets_ExternalOnlyStillExcludedFromEmbedded(t *testing.T) {
	m := &MockResolver{}
	m.AddExternalWallets(mockDID, "0xDeF0000000000000000000000000000000000002")

	got, err := m.GetVerifiedWallets(context.Background(), mockDID)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got) != 1 || got[0].WalletClientType != "metamask" {
		t.Fatalf("got = %+v, want exactly the external wallet", got)
	}

	if _, err := m.GetEmbeddedWallets(context.Background(), mockDID); !errors.Is(err, ErrNoEmbeddedWallet) {
		t.Fatalf("GetEmbeddedWallets err = %v, want ErrNoEmbeddedWallet (external-only DID)", err)
	}
}

// TestMockResolver_AddWallets_And_AddExternalWallets_DoNotCrossContaminate:
// adding the same address to both maps keeps them independent — WalletSets
// and ExternalWallets are never merged or deduplicated against each other.
func TestMockResolver_AddWallets_And_AddExternalWallets_DoNotCrossContaminate(t *testing.T) {
	m := &MockResolver{}
	addr := "0xAbC0000000000000000000000000000000000001"
	m.AddWallets(mockDID, addr)
	m.AddExternalWallets(mockDID, addr)

	embedded, err := m.GetEmbeddedWallets(context.Background(), mockDID)
	if err != nil {
		t.Fatalf("GetEmbeddedWallets: %v", err)
	}
	if len(embedded) != 1 {
		t.Fatalf("GetEmbeddedWallets got = %+v, want 1 (WalletSets entry only)", embedded)
	}

	verified, err := m.GetVerifiedWallets(context.Background(), mockDID)
	if err != nil {
		t.Fatalf("GetVerifiedWallets: %v", err)
	}
	// Same address in both maps -> two distinct VerifiedWallet entries, one
	// per map, both with the same Address but different WalletClientType.
	if len(verified) != 2 {
		t.Fatalf("GetVerifiedWallets got = %+v, want 2 (one per source map)", verified)
	}
}

// The dev stack serves the deposit's role lookup: managed wallets by HD
// index, then brought wallets, in base58 as given.
func TestMockGetSolanaLinkedWallets(t *testing.T) {
	const did models.UserID = "did:privy:mock-solana"
	m := &MockResolver{
		SolanaWallets:        map[models.UserID][]string{did: {"9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"}},
		BroughtSolanaWallets: map[models.UserID][]string{did: {"7EYnhQoR9YM3N7UoaKRoA44Uy8JeaZV3qyouov87awMs"}},
	}
	got, err := m.GetSolanaLinkedWallets(context.Background(), did)
	if err != nil || len(got) != 2 {
		t.Fatalf("wallets = %+v, err = %v", got, err)
	}
	if got[0].Address != "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" || !got[0].Embedded || got[0].WalletIndex == nil || *got[0].WalletIndex != 0 {
		t.Errorf("managed wallet = %+v", got[0])
	}
	if got[1].Address != "7EYnhQoR9YM3N7UoaKRoA44Uy8JeaZV3qyouov87awMs" || got[1].Embedded || got[1].Imported || got[1].WalletIndex != nil {
		t.Errorf("brought wallet = %+v", got[1])
	}
	if none, err := m.GetSolanaLinkedWallets(context.Background(), "did:privy:nobody"); err != nil || len(none) != 0 {
		t.Errorf("unknown user = %+v, %v; want none", none, err)
	}
}
