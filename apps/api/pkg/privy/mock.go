package privy

import (
	"context"
	"strings"
	"sync"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// MockResolver is a WalletResolver for dev/test wiring. It answers from wallet
// maps that model each Privy wallet category:
//
//   - WalletSets: DID -> the user's FULL embedded-wallet set. This is
//     what GetEmbeddedWallet(s) consume, and it is mutable at runtime via
//     AddWallets so the dev seam POST /dev/user/wallets can seed a test user's
//     set mid-run. Guarded by mu because that seam writes from a request
//     goroutine while handlers read.
//   - Wallets: a single-wallet map; WalletSets wins when both hold the same
//     DID.
//   - SolanaWallets: DID -> the user's Solana embedded-wallet set.
//   - ExternalWallets: DID -> the user's linked EXTERNAL wallets —
//     wallet_client_type != "privy" (e.g. metamask,
//     wallet_connect). These never appear in GetEmbeddedWallet(s); they only
//     appear in GetVerifiedWallets, mirroring the real Client's embedded/
//     verified split. Mutable at runtime via AddExternalWallets so the dev
//     seam can declare "Privy says this user linked this external wallet".
//
// A DID absent from a method's wallet category yields ErrNoEmbeddedWallet.
//
// MockResolver contains a mutex and must always be used by pointer (never
// copied by value).
type MockResolver struct {
	mu              sync.RWMutex
	Wallets         map[models.UserID]string
	WalletSets      map[models.UserID][]string
	SolanaWallets   map[models.UserID][]string
	ExternalWallets map[models.UserID][]string
	// BroughtSolanaWallets is DID -> the Solana wallets the user linked from
	// outside Privy (Phantom, Solflare, a Mobile Wallet Adapter wallet). Only
	// GetSolanaLinkedWallets returns them.
	BroughtSolanaWallets map[models.UserID][]string
	// XHandles is DID -> the handle Privy would report for a linked X account
	// A DID absent from this map (docs/DECISIONS.md #61 A3) has no linked account and
	// yields ErrNoXAccount; a DID mapped to "" is linked but unnamed, which is
	// a real Privy state (`username` is `string | null`) and a different
	// answer. Mutable at runtime so a dev seam can declare either.
	XHandles map[models.UserID]string
	// FarcasterFIDs is DID -> the fid Privy would report. A DID absent from
	// this map has no linked Farcaster account.
	FarcasterFIDs map[models.UserID]uint64
	DiscordIDs    map[models.UserID]string
}

func (m *MockResolver) SetDiscordUserID(privyUserID models.UserID, discordUserID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if discordUserID == "" {
		delete(m.DiscordIDs, privyUserID)
		return
	}
	if m.DiscordIDs == nil {
		m.DiscordIDs = make(map[models.UserID]string)
	}
	m.DiscordIDs[privyUserID] = discordUserID
}

func (m *MockResolver) GetDiscordUserID(_ context.Context, privyUserID models.UserID) (string, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	id, ok := m.DiscordIDs[privyUserID]
	if !ok || id == "" {
		return "", ErrNoDiscordAccount
	}
	return id, nil
}

// SetFarcasterFID declares the Farcaster account Privy would report for a DID.
func (m *MockResolver) SetFarcasterFID(privyUserID models.UserID, fid uint64) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.FarcasterFIDs == nil {
		m.FarcasterFIDs = map[models.UserID]uint64{}
	}
	m.FarcasterFIDs[privyUserID] = fid
}

// GetFarcasterFID implements FarcasterFIDResolver.
func (m *MockResolver) GetFarcasterFID(_ context.Context, privyUserID models.UserID) (uint64, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	fid, ok := m.FarcasterFIDs[privyUserID]
	if !ok || fid == 0 {
		return 0, ErrNoFarcasterAccount
	}
	return fid, nil
}

// SetXHandle declares what Privy would report for a DID. Passing "" models a
// linked-but-unnamed account; use ClearXHandle to model "nothing linked".
func (m *MockResolver) SetXHandle(privyUserID models.UserID, handle string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.XHandles == nil {
		m.XHandles = map[models.UserID]string{}
	}
	m.XHandles[privyUserID] = handle
}

// ClearXHandle models a user with no linked X account.
func (m *MockResolver) ClearXHandle(privyUserID models.UserID) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.XHandles, privyUserID)
}

// GetXAccount implements WalletResolver. The mock's X user ID is derived
// from the handle, so a test that moves a handle moves the ID too.
func (m *MockResolver) GetXAccount(ctx context.Context, privyUserID models.UserID) (XAccount, error) {
	handle, err := m.GetXHandle(ctx, privyUserID)
	if err != nil {
		return XAccount{}, err
	}
	return XAccount{Handle: handle, ID: "mock-x:" + strings.ToLower(handle)}, nil
}

// GetXHandle implements WalletResolver.
func (m *MockResolver) GetXHandle(_ context.Context, privyUserID models.UserID) (string, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	handle, ok := m.XHandles[privyUserID]
	if !ok {
		return "", ErrNoXAccount
	}
	return handle, nil
}

// GetEmbeddedWallet implements WalletResolver. Returns Wallets[did] when
// present; otherwise the first entry of WalletSets[did]; otherwise
// ErrNoEmbeddedWallet — the same not-found signal the real client gives, so
// callers exercise the identical best-effort fallthrough.
func (m *MockResolver) GetEmbeddedWallet(_ context.Context, privyUserID models.UserID) (string, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if w, ok := m.Wallets[privyUserID]; ok && w != "" {
		return w, nil
	}
	if set, ok := m.WalletSets[privyUserID]; ok && len(set) > 0 {
		return set[0], nil
	}
	return "", ErrNoEmbeddedWallet
}

// GetEmbeddedWallets implements WalletResolver. Returns the full WalletSets[did]
// set (normalised, nil WalletIndex on every entry) when present; otherwise a
// one-element set from Wallets[did]; otherwise ErrNoEmbeddedWallet.
func (m *MockResolver) GetEmbeddedWallets(_ context.Context, privyUserID models.UserID) ([]EmbeddedWallet, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if set, ok := m.WalletSets[privyUserID]; ok && len(set) > 0 {
		out := make([]EmbeddedWallet, len(set))
		for i, addr := range set {
			out[i] = EmbeddedWallet{Address: wallet.Normalize(addr)}
		}
		return out, nil
	}
	if w, ok := m.Wallets[privyUserID]; ok && w != "" {
		return []EmbeddedWallet{{Address: wallet.Normalize(w)}}, nil
	}
	return nil, ErrNoEmbeddedWallet
}

// GetSolanaEmbeddedWallets returns the managed Solana wallets for a user.
func (m *MockResolver) GetSolanaEmbeddedWallets(_ context.Context, privyUserID models.UserID) ([]string, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	set := m.SolanaWallets[privyUserID]
	if len(set) == 0 {
		return nil, ErrNoEmbeddedWallet
	}
	out := make([]string, len(set))
	copy(out, set)
	return out, nil
}

// GetSolanaLinkedWallets returns SolanaWallets[did] as managed wallets, at HD
// indexes 0, 1 and so on, then BroughtSolanaWallets[did].
func (m *MockResolver) GetSolanaLinkedWallets(_ context.Context, privyUserID models.UserID) ([]SolanaLinkedWallet, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	var out []SolanaLinkedWallet
	for i, address := range m.SolanaWallets[privyUserID] {
		index := i
		out = append(out, SolanaLinkedWallet{Address: address, Embedded: true, WalletIndex: &index})
	}
	for _, address := range m.BroughtSolanaWallets[privyUserID] {
		out = append(out, SolanaLinkedWallet{Address: address})
	}
	return out, nil
}

// AddWallets unions addrs into WalletSets[did] — normalised via wallet.Normalize,
// empties skipped, duplicates de-duplicated, insertion order preserved for
// genuinely new addresses. Safe to call concurrently with reads and other
// AddWallets calls. Returns a copy of the resulting set, so a caller cannot
// mutate the mock's internal state through the return value. The maps are lazily
// created, so a zero-value MockResolver{} works without panicking.
func (m *MockResolver) AddWallets(did models.UserID, addrs ...string) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return unionInto(&m.WalletSets, did, addrs)
}

// AddExternalWallets unions addrs into ExternalWallets[did] — same
// normalise/dedupe/union/insertion-order semantics as AddWallets, but into the
// external-wallet map that only GetVerifiedWallets consumes. Safe to call
// concurrently with reads and other Add*Wallets calls. Returns a copy of the
// resulting set. The map is lazily created, so a zero-value MockResolver{} works
// without panicking.
func (m *MockResolver) AddExternalWallets(did models.UserID, addrs ...string) []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return unionInto(&m.ExternalWallets, did, addrs)
}

// unionInto is the shared normalise/dedupe/union/insertion-order-preserving
// logic behind AddWallets and AddExternalWallets, so the two cannot drift
// apart on semantics. Caller must hold m.mu.
func unionInto(dst *map[models.UserID][]string, did models.UserID, addrs []string) []string {
	if *dst == nil {
		*dst = make(map[models.UserID][]string)
	}
	existing := (*dst)[did]
	seen := make(map[string]struct{}, len(existing))
	for _, a := range existing {
		seen[a] = struct{}{}
	}
	for _, a := range addrs {
		norm := wallet.Normalize(a)
		if norm == "" {
			continue
		}
		if _, ok := seen[norm]; ok {
			continue
		}
		seen[norm] = struct{}{}
		existing = append(existing, norm)
	}
	(*dst)[did] = existing

	out := make([]string, len(existing))
	copy(out, existing)
	return out
}

// GetVerifiedWallets implements WalletResolver. Returns the union of the embedded
// set (WalletSets[did], falling back to the one-element Wallets[did] when
// WalletSets has no entry — mirroring GetEmbeddedWallets' own fallback exactly)
// tagged wallet_client_type "privy", PLUS ExternalWallets[did] tagged
// wallet_client_type "metamask" — insertion order embedded-then-external. Every
// entry's WalletIndex is nil (the mock carries no HD-index fixture data).
// ErrNoEmbeddedWallet when the union is empty — the same not-found signal the
// real client gives.
func (m *MockResolver) GetVerifiedWallets(_ context.Context, privyUserID models.UserID) ([]VerifiedWallet, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()

	var out []VerifiedWallet
	if set, ok := m.WalletSets[privyUserID]; ok && len(set) > 0 {
		for _, addr := range set {
			out = append(out, VerifiedWallet{Address: wallet.Normalize(addr), WalletClientType: "privy"})
		}
	} else if w, ok := m.Wallets[privyUserID]; ok && w != "" {
		out = append(out, VerifiedWallet{Address: wallet.Normalize(w), WalletClientType: "privy"})
	}
	for _, addr := range m.ExternalWallets[privyUserID] {
		out = append(out, VerifiedWallet{Address: wallet.Normalize(addr), WalletClientType: "metamask"})
	}
	if len(out) == 0 {
		return nil, ErrNoEmbeddedWallet
	}
	return out, nil
}

var (
	_ WalletResolver       = (*MockResolver)(nil)
	_ FarcasterFIDResolver = (*MockResolver)(nil)
	_ DiscordIDResolver    = (*MockResolver)(nil)
)
