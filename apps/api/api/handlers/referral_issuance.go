package handlers

import (
	"context"
	"errors"
	"math/big"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/referral"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// referralResolverStore is the slice of the store resolveReferralVoucherFields
// needs, so the resolver is unit-testable with a small stub.
type referralResolverStore interface {
	// GetReferrer loads the referrer User by privy id (referee.ReferrerUserID).
	GetReferrer(ctx context.Context, referrerID models.UserID) (models.User, error)
	// CountReferees returns how many users this referrer has referred — the
	// SplitBps ladder input.
	CountReferees(ctx context.Context, referrerID models.UserID) (int, error)
	// LatestParticipantWallet returns the referrer's most-recent
	// league_participants.wallet_address, used as the on-chain wallet fallback when
	// users.wallet_address is not yet populated. Returns ("", nil) when the referrer
	// has never joined a league.
	LatestParticipantWallet(ctx context.Context, referrerID models.UserID) (string, error)
	// GetEmbeddedWallet fetches the referrer's canonical Privy embedded wallet
	// when users.league_wallet_address is NULL. Best-effort: on error the
	// resolver falls through to the older wallet sources.
	GetEmbeddedWallet(ctx context.Context, referrerID models.UserID) (string, error)
	// PersistLeagueWallet records a fetched embedded wallet in
	// users.league_wallet_address, fill-only, so the next issuance needs no
	// Privy call. Best-effort: an error does not change the resolved address.
	PersistLeagueWallet(ctx context.Context, referrerID models.UserID, normalizedWallet string) error
	// CallerWalletSet returns the referee's verified wallet set: self-referral is
	// membership in this set, not equality with the one wallet they joined from.
	// (nil, nil) when no set can be resolved; the caller then falls back to the
	// single-address compare.
	CallerWalletSet(ctx context.Context, refereeID models.UserID) ([]string, error)
}

// appReferralStore adapts the App's full store to referralResolverStore.
type appReferralStore struct{ app *App }

func (s appReferralStore) GetReferrer(ctx context.Context, referrerID models.UserID) (models.User, error) {
	return s.app.store.User().GetByPrivyID(ctx, referrerID)
}

func (s appReferralStore) CountReferees(ctx context.Context, referrerID models.UserID) (int, error) {
	return s.app.store.Referral().CountReferees(ctx, referrerID)
}

func (s appReferralStore) LatestParticipantWallet(ctx context.Context, referrerID models.UserID) (string, error) {
	return s.app.store.User().LatestParticipantWallet(ctx, referrerID)
}

func (s appReferralStore) GetEmbeddedWallet(ctx context.Context, referrerID models.UserID) (string, error) {
	if s.app.PrivyWallet == nil {
		// No resolver configured (PRIVY_APP_SECRET unset): behave like a miss.
		return "", nil
	}
	now := time.Now()
	if s.app.noLeagueWallet.has(referrerID, now) {
		return "", errLeagueWalletCachedMiss
	}
	addr, err := s.app.PrivyWallet.GetEmbeddedWallet(ctx, referrerID)
	switch {
	case errors.Is(err, privy.ErrNoEmbeddedWallet):
		s.app.noLeagueWallet.add(referrerID, now, noLeagueWalletTTL)
	case err != nil:
		// Short, so an outage costs one timeout per referrer per window and a
		// recovered Privy is asked again soon.
		s.app.noLeagueWallet.add(referrerID, now, privyFailureTTL)
	}
	return addr, err
}

func (s appReferralStore) PersistLeagueWallet(ctx context.Context, referrerID models.UserID, normalizedWallet string) error {
	return mapLeagueWalletPersistErr(s.app.store.User().SetLeagueWalletAddressIfNull(ctx, referrerID, normalizedWallet))
}

func mapLeagueWalletPersistErr(err error) error {
	if store.IsUniqueViolation(err) {
		return errLeagueWalletTaken
	}
	return err
}

// errLeagueWalletCachedMiss answers from the cache without a Privy call.
var errLeagueWalletCachedMiss = errors.New("referral: no League.fun wallet (cached)")

// errLeagueWalletTaken means another user already holds the address as their
// League.fun wallet. The claim mirror would credit a claim from it to that
// user, so the address must not receive this referrer's credit.
var errLeagueWalletTaken = errors.New("referral: League.fun wallet belongs to another user")

func (s appReferralStore) CallerWalletSet(ctx context.Context, refereeID models.UserID) ([]string, error) {
	if s.app.WalletMembership == nil {
		// Not configured: behave like a miss so the resolver falls back to the
		// single-address compare rather than nil-panicking on a join.
		return nil, nil
	}
	set, _, err := s.app.WalletMembership.ResolveSet(ctx, refereeID)
	return set, err
}

// resolveReferralVoucherFields resolves the on-chain (referrer, referralBps)
// baked into the referee's apply-league voucher. referralBps controls up to
// 50% of the owner fee, so it is resolved here and never read from the request.
//
// Returns (0x0, 0) — no referral, no accrual — whenever a signable referrer
// cannot be established: no referrer_user_id; a failed lookup (a referral
// lookup must never block a join); SplitBps of 0; no resolvable referrer
// wallet (the contract reverts on bps without a referrer); or self-referral.
//
// The returned *big.Int is always non-nil.
func resolveReferralVoucherFields(ctx context.Context, s referralResolverStore, referee models.User, joinWallet string) (common.Address, *big.Int) {
	zero := func() (common.Address, *big.Int) { return common.Address{}, big.NewInt(0) }

	if referee.ReferrerUserID == nil {
		return zero()
	}
	referrerID := *referee.ReferrerUserID

	refUser, err := s.GetReferrer(ctx, referrerID)
	if err != nil {
		// Log-and-zero: a referral lookup failure must never block a join.
		return zero()
	}

	count, err := s.CountReferees(ctx, referrerID)
	if err != nil {
		return zero()
	}

	bps := referral.SplitBps(badges.UserIsPro(refUser), refUser.IsInfluencerReferrer, count)
	if bps == 0 {
		// Non-pro / non-influencer referrer — no share, no referrer field.
		return zero()
	}

	refWallet := resolveReferrerWallet(ctx, s, referrerID, refUser)

	joinNorm := wallet.Normalize(joinWallet)
	if refWallet == "" {
		// Never bps>0 without a referrer: the contract reverts.
		return zero()
	}

	// Self-referral is membership in the referee's verified wallet set, not
	// equality with the one wallet they joined from: a user with two embedded
	// wallets could otherwise refer themselves by joining from the other one.
	// Best-effort: a resolution failure falls back to the single-address compare
	// and never blocks a join, since this runs on the join hot path.
	//
	// Two distinct Privy accounts referring each other is out of scope.
	if set, err := s.CallerWalletSet(ctx, referee.PrivyUserID); err == nil {
		for _, w := range set {
			if wallet.Normalize(w) == refWallet {
				return zero()
			}
		}
	}

	if refWallet == joinNorm {
		// The single-address compare is the floor, and also runs when the set could
		// not be resolved. The contract's SelfReferral revert and the
		// users_no_self_referral CHECK back it up.
		return zero()
	}

	return common.HexToAddress(refWallet), big.NewInt(int64(bps))
}

// referrerWalletTimeout bounds the Privy call on the join path. A var so a
// test can shorten it.
var referrerWalletTimeout = 2 * time.Second

// resolveReferrerWallet picks the address the referral credit goes to, in
// priority order: users.league_wallet_address; the Privy embedded wallet,
// persisted there; users.wallet_address; the latest participation wallet; "".
// The League.fun wallet comes first because referrals are bound to the user
// (docs/DECISIONS.md, 2026-10-13), and wallet_address can be an external
// wallet.
func resolveReferrerWallet(ctx context.Context, s referralResolverStore, referrerID models.UserID, refUser models.User) string {
	if refUser.LeagueWalletAddress != nil {
		if w := wallet.Normalize(*refUser.LeagueWalletAddress); w != "" {
			return w
		}
	}
	// On a timeout or error, this join's credit goes to an older wallet below.
	pctx, cancel := context.WithTimeout(ctx, referrerWalletTimeout)
	ew, err := s.GetEmbeddedWallet(pctx, referrerID)
	cancel()
	taken := ""
	if w := wallet.Normalize(ew); err == nil && w != "" {
		// Best-effort: any other write failure keeps the resolved address.
		if errors.Is(s.PersistLeagueWallet(ctx, referrerID, w), errLeagueWalletTaken) {
			taken = w
		} else {
			return w
		}
	}
	if refUser.WalletAddress != nil {
		if w := wallet.Normalize(*refUser.WalletAddress); w != "" && w != taken {
			return w
		}
	}
	if pw, err := s.LatestParticipantWallet(ctx, referrerID); err == nil {
		if w := wallet.Normalize(pw); w != taken {
			return w
		}
	}
	return ""
}

// noLeagueWalletTTL bounds how long a "no embedded wallet" answer is reused.
// A user can create the wallet later, so the answer must expire.
const noLeagueWalletTTL = 10 * time.Minute

// privyFailureTTL bounds how long a failed Privy call is reused.
const privyFailureTTL = 30 * time.Second

// noWalletSweepEvery is how many adds pass between sweeps of expired entries.
const noWalletSweepEvery = 256

// noWalletCache is an in-process set of user ids, each with an expiry. Every
// method is nil-safe, so an App built without New skips the cache.
type noWalletCache struct {
	mu    sync.Mutex
	adds  int
	until map[models.UserID]time.Time
}

func newNoWalletCache() *noWalletCache {
	return &noWalletCache{until: map[models.UserID]time.Time{}}
}

func (c *noWalletCache) has(id models.UserID, now time.Time) bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	exp, ok := c.until[id]
	if ok && !now.Before(exp) {
		delete(c.until, id)
		return false
	}
	return ok
}

func (c *noWalletCache) add(id models.UserID, now time.Time, ttl time.Duration) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.adds++
	if c.adds%noWalletSweepEvery == 0 {
		for k, exp := range c.until {
			if !now.Before(exp) {
				delete(c.until, k)
			}
		}
	}
	c.until[id] = now.Add(ttl)
}

// Invalidate drops the entry for id, for a caller that knows the user's
// wallets changed.
func (c *noWalletCache) Invalidate(id models.UserID) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.until, id)
}

// resolveReferralVoucherFields is the App-bound entry point used by
// HandleJoinLeague. It delegates to the pure resolver over the App's store.
func (app *App) resolveReferralVoucherFields(ctx context.Context, referee models.User, joinWallet string) (common.Address, *big.Int) {
	return resolveReferralVoucherFields(ctx, appReferralStore{app: app}, referee, joinWallet)
}
