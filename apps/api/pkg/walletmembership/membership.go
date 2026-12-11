// Package walletmembership answers exactly one question: "may authenticated
// caller X bind this address?" It is the single implementation of the check
// that the three voucher-issuing sites and the self-referral guard all
// consume, so that a false-open bug can only exist once, in one place, instead
// of drifting across three copies.
//
// The caller's wallet set is every Privy-VERIFIED wallet — embedded
// (Privy-custodied) AND linked external (MetaMask, WalletConnect, ...) — plus,
// when WithFarcaster is set, the wallet the caller's Farcaster client holds. This package is the ONLY caller of
// privy.WalletResolver.GetVerifiedWallets; it deliberately never calls the
// embedded-only GetEmbeddedWallets, because canonical-wallet selection and
// fill-only resolution both need the embedded-only semantics preserved
// elsewhere. Widening the SET here does not widen the
// trust MODEL: Privy requires a cryptographic signature to link an external
// wallet, so a linked external address is exactly as provably the caller's as
// an embedded one — an attacker still cannot link a victim's address without
// the victim's key, so slot hijack and self-referral farming stay closed.
//
// Farcaster adds one address on the same terms: the client wallet, whose
// verification is a signature by the address over the fid. The fid comes from
// Privy, which signed the caller in with that Farcaster account. A mini app
// signs with that wallet, and Privy does not always link it. Older
// verifications do not count: a verification proves control when it was made,
// not today (docs/DECISIONS.md, 2026-09-14).
//
// This is an AUTHORIZATION control (OWASP ASVS V4 — access control), not input
// validation: the caller is already authenticated (their DID came from a
// verified Privy JWT), and this package decides what THAT caller may bind an
// address to. It must NEVER fail open. Every error path — a store failure, a
// Privy or Farcaster transport error, a nil resolver, an unresolvable DID —
// returns false, never true. The only two ways to get an allow are (1) a fresh
// or cached wallet set that contains the address, or (2) the address matching
// the caller's own recorded users.wallet_address (an allow-only fast path —
// see IsOwned's doc comment for why that asymmetry is safe).
//
// The only thing this package may ever log about a Privy failure is a
// walletresolve.Bucket code — never the raw error text and never the resolved
// wallet set. A Privy error response body can carry the user's DID, and
// echoing/logging a caller's real wallet set would turn any log sink into an
// enumeration oracle.
package walletmembership

import (
	"context"
	"errors"
	"log/slog"

	"golang.org/x/sync/singleflight"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletresolve"
)

// errNoResolution is returned by ResolveSet when no tier could produce a
// wallet set at all (no cache, Privy unreachable/unconfigured/empty, no
// stored wallet). It carries no Privy-originated text.
var errNoResolution = errors.New("walletmembership: could not resolve any wallet for this caller")

// Source records which tier answered a lookup. LOGGING ONLY — a Source is
// never returned to a client and carries no address or wallet-set data.
type Source string

const (
	SourceCache Source = "cache"
	SourceStore Source = "store" // the users.wallet_address tier (fast path or degraded)
	SourcePrivy Source = "privy" // a live fetch: Privy's set, plus Farcaster's when configured
	SourceNone  Source = "none"  // nothing resolved -> reject
)

// storedWalletReader is the narrow store slice this package needs.
// store.UserRepo satisfies it implicitly.
type storedWalletReader interface {
	GetByPrivyID(ctx context.Context, privyID models.UserID) (models.User, error)
}

// FarcasterWallets returns the wallet the caller's Farcaster client holds: nil
// and no error when no Farcaster account is linked.
// farcaster.AccountWallets satisfies it.
type FarcasterWallets interface {
	ClientWallets(ctx context.Context, did models.UserID) ([]string, error)
}

// Checker implements the locked three-tier resolution order. Construct with
// New. Safe for concurrent use.
type Checker struct {
	users     storedWalletReader
	resolver  privy.WalletResolver // may be nil (Privy unconfigured) — never a panic
	farcaster FarcasterWallets     // may be nil — the set is Privy's alone
	cache     *cache
	// flight runs one live fetch per DID at a time; concurrent callers share it.
	flight singleflight.Group
}

type liveResult struct {
	set []string
	ok  bool
}

// sharedLiveSet is liveSet with concurrent calls for one DID collapsed into one.
func (c *Checker) sharedLiveSet(ctx context.Context, did models.UserID) ([]string, bool) {
	v, _, _ := c.flight.Do(string(did), func() (any, error) {
		set, ok := c.liveSet(ctx, did)
		return liveResult{set: set, ok: ok}, nil
	})
	r := v.(liveResult)
	out := make([]string, len(r.set))
	copy(out, r.set)
	return out, r.ok
}

// New builds a Checker. users must be non-nil. resolver may be nil (Privy
// unconfigured), which restricts every lookup to the store tier: allow on a
// match with the caller's recorded wallet, reject otherwise.
func New(users storedWalletReader, resolver privy.WalletResolver) *Checker {
	return &Checker{
		users:    users,
		resolver: resolver,
		cache:    newCache(),
	}
}

// WithFarcaster widens every live set with the caller's Farcaster client
// wallet. Call it before the Checker serves requests.
func (c *Checker) WithFarcaster(f FarcasterWallets) *Checker {
	c.farcaster = f
	return c
}

func contains(set []string, addr string) bool {
	for _, s := range set {
		if s == addr {
			return true
		}
	}
	return false
}

func appendUnique(set []string, addr string) []string {
	if addr == "" || contains(set, addr) {
		return set
	}
	return append(set, addr)
}

// liveSet fetches the caller's wallet set. ok is false when the set is empty
// or Privy could not answer.
//
// Farcaster runs only when Privy answered, because the fid comes from Privy. A
// Privy answer of "no wallets" still runs it: a Farcaster account can hold no
// Privy-linked wallet at all. A set is cached only when every source answered,
// so a Farcaster outage cannot pin a rejection for the cache TTL.
func (c *Checker) liveSet(ctx context.Context, did models.UserID) ([]string, bool) {
	ws, werr := c.resolver.GetVerifiedWallets(ctx, did)
	if werr != nil {
		// Never log the raw error text here: a Privy error response body can
		// carry the user's DID. Log only the classified bucket.
		slog.Warn("walletmembership: Privy fetch failed", "user", did, "bucket", string(walletresolve.Classify(werr)))
		if !errors.Is(werr, privy.ErrNoEmbeddedWallet) {
			return nil, false
		}
	}

	set := make([]string, 0, len(ws))
	for _, w := range ws {
		set = appendUnique(set, wallet.Normalize(w.Address))
	}

	complete := true
	if c.farcaster != nil {
		verified, ferr := c.farcaster.ClientWallets(ctx, did)
		if ferr != nil {
			complete = false
			slog.Warn("walletmembership: Farcaster fetch failed", "user", did)
		}
		for _, addr := range verified {
			set = appendUnique(set, wallet.Normalize(addr))
		}
	}

	if len(set) == 0 {
		// Never cache a negative result — a user who registers and joins
		// seconds later must not be locked out for the TTL window.
		return nil, false
	}
	if complete {
		c.cache.set(did, set)
	}
	return set, true
}

// IsOwned answers "may this caller bind this address?" It NEVER fails open.
//
// Tier 1 — in-process cache. A hit that contains the address allows. A hit
//
//	that does not rejects while the set is younger than RecheckFloor, and
//	falls through to the tiers below after that: the mini app creates the
//	League.fun wallet after sign-in, and it must not wait out the TTL
//	(docs/DECISIONS.md, 2026-10-13). The floor bounds the Privy calls a burst
//	of unknown addresses costs.
//
// Tier 2 — users.wallet_address FAST PATH. This tier can only ever ALLOW; it
//
//	never rejects. If the caller named the wallet we already have on record for
//	them, we are done: no Privy call, no latency, and — critically — a Privy
//	outage is invisible for the overwhelmingly common case.
//
// Tier 3 — live fetch (liveSet: Privy's embedded + linked external wallets,
//
//	plus the Farcaster client wallet when configured). Reached only when the
//	caller named something OTHER than their recorded wallet. This is what lets
//	a legitimate second embedded wallet through (a prize sitting on the index-0
//	address), a linked external wallet (a join from a linked MetaMask address),
//	and a Farcaster client's wallet (a join from a mini app).
//
// DEGRADED MODE — Privy unreachable at tier 3. We already know at that point that
//
//	the requested address != the stored wallet (tier 2 would have returned true
//	otherwise), so the answer is REJECT. This fails CLOSED for the exploit (an
//	attacker naming someone else's address is refused even while Privy is down)
//	and OPEN for the common case (which never reached tier 3 at all).
//
// TOTAL FAILURE — no cache, no stored wallet, Privy down: REJECT. For an existing
//
//	user this state is unreachable; for a brand-new user it is the correct
//	answer anyway.
func (c *Checker) IsOwned(ctx context.Context, did models.UserID, address string) (bool, Source) {
	addr := wallet.Normalize(address)
	if addr == "" {
		return false, SourceNone
	}

	if set, age, ok := c.cache.getAged(did); ok {
		if contains(set, addr) {
			return true, SourceCache
		}
		if age < RecheckFloor {
			return false, SourceCache
		}
	}

	stored := ""
	u, err := c.users.GetByPrivyID(ctx, did)
	if err != nil {
		// This is OUR store's error, not Privy's — safe to log verbatim.
		slog.Warn("walletmembership: GetByPrivyID failed", "user", did, "err", err)
	} else if u.WalletAddress != nil {
		stored = wallet.Normalize(*u.WalletAddress)
	}

	if stored != "" && stored == addr {
		return true, SourceStore
	}

	if c.resolver != nil {
		if set, ok := c.sharedLiveSet(ctx, did); ok {
			return contains(set, addr), SourcePrivy
		}
	}

	if stored != "" {
		// Degraded reject: requested address != stored wallet, and Privy could
		// not confirm otherwise.
		return false, SourceStore
	}
	return false, SourceNone
}

// ResolveSet is the address-free primitive the self-referral guard needs:
// cache hit -> return it; else a live fetch (cached when complete); else
// [stored] uncached; else (nil, SourceNone, err).
//
// Deliberately asymmetric with IsOwned: with no requested address there is no
// tier-2 short circuit to take — the store fast path only applies when we know
// what the caller is claiming. Do not "unify" this with IsOwned by adding a
// store short circuit here; that would silently move the fast path and change
// degraded-mode semantics for every ResolveSet caller.
func (c *Checker) ResolveSet(ctx context.Context, did models.UserID) ([]string, Source, error) {
	if set, ok := c.cache.get(did); ok {
		return set, SourceCache, nil
	}

	if c.resolver != nil {
		if set, ok := c.sharedLiveSet(ctx, did); ok {
			return set, SourcePrivy, nil
		}
	}

	u, err := c.users.GetByPrivyID(ctx, did)
	if err != nil {
		slog.Warn("walletmembership: GetByPrivyID failed", "user", did, "err", err)
	} else if u.WalletAddress != nil {
		if stored := wallet.Normalize(*u.WalletAddress); stored != "" {
			// Degraded result: NOT cached, since it is not a confirmed full set
			// and would under-report a second wallet if cached.
			return []string{stored}, SourceStore, nil
		}
	}

	return nil, SourceNone, errNoResolution
}

// Invalidate removes did's cached wallet set, if any, so the next IsOwned/
// ResolveSet call re-resolves. Exists for the dev seam (POST /dev/user/wallets)
// and any future write path; it is not itself a security control. No-op on an
// unknown DID.
func (c *Checker) Invalidate(did models.UserID) {
	c.cache.invalidate(did)
}
