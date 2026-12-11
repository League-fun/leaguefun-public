package handlers

import (
	"context"
	"errors"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// stubReferralStore is a minimal referralResolverStore for unit-testing the
// pure resolver without a full store.Store. Each field controls one read.
type stubReferralStore struct {
	referrer       models.User
	referrerErr    error
	count          int
	countErr       error
	participantWal string
	participantErr error
	embeddedWal    string
	embeddedErr    error
	// embeddedBlock makes GetEmbeddedWallet wait for its context, as a stalled
	// Privy request does.
	embeddedBlock bool
	// embeddedCalls counts GetEmbeddedWallet calls when non-nil.
	embeddedCalls *int
	// persistErr is what PersistLeagueWallet returns.
	persistErr error
	// persisted captures the value passed to PersistLeagueWallet so a test can assert
	// that a lazily-fetched embedded wallet is stored back. A pointer so the stub
	// stays a value type (all other methods are value receivers and existing tests
	// pass the stub by value) while PersistWallet can still record through it.
	persisted *string

	// callerSet / callerSetErr configure CallerWalletSet's return. A nil
	// callerSet with a nil callerSetErr is the zero-value default.
	callerSet    []string
	callerSetErr error
	// callerSetCalls counts CallerWalletSet invocations so a test can assert it is
	// never consulted before the cheap zero-cases (no referrer id, referrer lookup
	// failure, bps == 0, no resolvable referrer wallet). A pointer for the same
	// value-type-stub reason as persisted above.
	callerSetCalls *int
}

func (s stubReferralStore) GetReferrer(_ context.Context, _ models.UserID) (models.User, error) {
	return s.referrer, s.referrerErr
}
func (s stubReferralStore) CountReferees(_ context.Context, _ models.UserID) (int, error) {
	return s.count, s.countErr
}
func (s stubReferralStore) LatestParticipantWallet(_ context.Context, _ models.UserID) (string, error) {
	return s.participantWal, s.participantErr
}
func (s stubReferralStore) GetEmbeddedWallet(ctx context.Context, _ models.UserID) (string, error) {
	if s.embeddedCalls != nil {
		*s.embeddedCalls++
	}
	if s.embeddedBlock {
		<-ctx.Done()
		return "", ctx.Err()
	}
	return s.embeddedWal, s.embeddedErr
}

// PersistLeagueWallet records the wallet (through the persisted pointer) so tests can
// assert the lazy-fetch result is stored back. Value receiver — the stub stays a
// value type so existing tests can keep passing it by value to the resolver.
func (s stubReferralStore) PersistLeagueWallet(_ context.Context, _ models.UserID, normalizedWallet string) error {
	if s.persisted != nil {
		*s.persisted = normalizedWallet
	}
	return s.persistErr
}

// CallerWalletSet records the call (through the callerSetCalls pointer) so
// tests can assert cheap zero-cases never pay for a wallet-set resolution, and
// returns the configured fixture.
func (s stubReferralStore) CallerWalletSet(_ context.Context, _ models.UserID) ([]string, error) {
	if s.callerSetCalls != nil {
		*s.callerSetCalls++
	}
	return s.callerSet, s.callerSetErr
}

func proBadge() *models.BadgeTier {
	t := models.BadgeTierPro
	return &t
}

func ptr(s string) *string { return &s }

const (
	referrerWallet = "0x1111111111111111111111111111111111111111"
	joinerWallet   = "0x2222222222222222222222222222222222222222"
	referrerID     = models.UserID("did:privy:referrer")
)

// refereeWith returns a referee whose ReferrerUserID is set (the common case).
func refereeWith() models.User {
	id := referrerID
	return models.User{PrivyUserID: "did:privy:referee", ReferrerUserID: &id}
}

// TestResolveReferral_LadderValues asserts that for each SplitBps ladder input,
// the resolved bps flows through UNCHANGED, and that a stored referrer wallet is
// returned as the referrer address.
func TestResolveReferral_LadderValues(t *testing.T) {
	cases := []struct {
		name         string
		isPro        bool
		isInfluencer bool
		count        int
		wantBps      int64
	}{
		{"NonProNonInfluencer_Zero", false, false, 0, 0},
		{"Pro_LT10_3000", true, false, 5, 3000},
		{"Pro_LT20_3500", true, false, 15, 3500},
		{"Pro_LT50_4000", true, false, 30, 4000},
		{"Pro_LT100_4500", true, false, 75, 4500},
		{"Pro_GTE100_5000", true, false, 150, 5000},
		{"Influencer_5000", false, true, 0, 5000},
		{"InfluencerBeatsPro_5000", true, true, 3, 5000},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			refUser := models.User{
				PrivyUserID:          referrerID,
				IsInfluencerReferrer: tc.isInfluencer,
				WalletAddress:        ptr(referrerWallet),
			}
			if tc.isPro {
				refUser.ClaimedBadge = proBadge()
			}
			s := stubReferralStore{referrer: refUser, count: tc.count}

			addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)

			if bps == nil {
				t.Fatal("bps must never be nil")
			}
			if bps.Int64() != tc.wantBps {
				t.Errorf("bps = %d, want %d", bps.Int64(), tc.wantBps)
			}
			if tc.wantBps == 0 {
				// No positive share → no referrer field.
				if addr != (common.Address{}) {
					t.Errorf("addr = %s, want zero (no share)", addr.Hex())
				}
			} else {
				if addr != common.HexToAddress(referrerWallet) {
					t.Errorf("addr = %s, want %s", addr.Hex(), referrerWallet)
				}
			}
		})
	}
}

// TestResolveReferral_NoReferrer: a referee with no referrer_user_id → 0x0/0.
func TestResolveReferral_NoReferrer(t *testing.T) {
	referee := models.User{PrivyUserID: "did:privy:referee"} // ReferrerUserID nil
	s := stubReferralStore{}

	addr, bps := resolveReferralVoucherFields(context.Background(), s, referee, joinerWallet)
	assertZero(t, addr, bps)
}

// An invited friend of a PRO inviter gets no fee share: the invite sets
// invited_by_user_id, which the voucher never reads (docs/DECISIONS.md,
// 2026-11-21). The stub would pay 3000 bps if it were asked.
func TestResolveReferral_InvitedFriendOfAProInviterGetsNoShare(t *testing.T) {
	inviter := models.UserID(referrerID)
	referee := models.User{PrivyUserID: "did:privy:friend", InvitedByUserID: &inviter}
	s := stubReferralStore{referrer: models.User{PrivyUserID: referrerID, ClaimedBadge: proBadge(), WalletAddress: ptr(referrerWallet)}, count: 5}

	addr, bps := resolveReferralVoucherFields(context.Background(), s, referee, joinerWallet)
	assertZero(t, addr, bps)
}

// TestResolveReferral_SelfReferral: referrer wallet == join wallet → 0x0/0,
// even though SplitBps would yield a positive share.
func TestResolveReferral_SelfReferral(t *testing.T) {
	refUser := models.User{
		PrivyUserID:   referrerID,
		ClaimedBadge:  proBadge(),
		WalletAddress: ptr(joinerWallet), // SAME as the joiner
	}
	s := stubReferralStore{referrer: refUser, count: 5}

	addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
	assertZero(t, addr, bps)
}

// TestResolveReferral_SelfReferral_CaseInsensitive: a checksummed/mixed-case
// join wallet still trips the self-referral guard against a lowercased stored
// referrer wallet.
func TestResolveReferral_SelfReferral_CaseInsensitive(t *testing.T) {
	refUser := models.User{
		PrivyUserID:   referrerID,
		ClaimedBadge:  proBadge(),
		WalletAddress: ptr(joinerWallet), // lowercase stored
	}
	s := stubReferralStore{referrer: refUser, count: 5}

	// Joiner supplies the checksummed (mixed-case) form of the same address.
	mixed := common.HexToAddress(joinerWallet).Hex()
	addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), mixed)
	assertZero(t, addr, bps)
}

// TestResolveReferral_EmptyWallet_NoFallback: referrer has no stored wallet and
// no prior participation → 0x0/0 (never bps>0 without a referrer; Pitfall 5).
func TestResolveReferral_EmptyWallet_NoFallback(t *testing.T) {
	refUser := models.User{
		PrivyUserID:  referrerID,
		ClaimedBadge: proBadge(),
		// WalletAddress nil
	}
	s := stubReferralStore{referrer: refUser, count: 5, participantWal: ""}

	addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
	assertZero(t, addr, bps)
}

// TestResolveReferral_ParticipantFallback: users.wallet_address is unset but the
// referrer has a prior league_participants.wallet_address → that wallet is used.
func TestResolveReferral_ParticipantFallback(t *testing.T) {
	refUser := models.User{
		PrivyUserID:  referrerID,
		ClaimedBadge: proBadge(),
		// WalletAddress nil → fall back to participation wallet
	}
	s := stubReferralStore{referrer: refUser, count: 5, participantWal: referrerWallet}

	addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
	if bps.Int64() != 3000 {
		t.Errorf("bps = %d, want 3000", bps.Int64())
	}
	if addr != common.HexToAddress(referrerWallet) {
		t.Errorf("addr = %s, want %s (participant fallback)", addr.Hex(), referrerWallet)
	}
}

// TestResolveReferral_LazyPrivyFetch: the influencer-gap case. The
// referrer has NO stored wallet and NO prior participation (never joined), but a
// Privy embedded wallet resolves → that wallet is used AND persisted back via
// PersistLeagueWallet so the next issuance needs no Privy call.
func TestResolveReferral_LazyPrivyFetch(t *testing.T) {
	refUser := models.User{
		PrivyUserID:  referrerID,
		ClaimedBadge: proBadge(),
		// WalletAddress nil; no participation wallet either.
	}
	var persisted string
	s := stubReferralStore{
		referrer:    refUser,
		count:       5,
		embeddedWal: referrerWallet, // Privy returns the embedded wallet
		persisted:   &persisted,
	}

	addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
	if bps.Int64() != 3000 {
		t.Errorf("bps = %d, want 3000", bps.Int64())
	}
	if addr != common.HexToAddress(referrerWallet) {
		t.Errorf("addr = %s, want %s (lazy Privy fetch)", addr.Hex(), referrerWallet)
	}
	if persisted != referrerWallet {
		t.Errorf("persisted = %q, want %q (lazy-fetched wallet must be stored back)", persisted, referrerWallet)
	}
}

// TestResolveReferral_LazyPrivyFetchError: a Privy fetch error in step (c) must
// degrade to 0x0/0 (never bps>0 without a referrer), not block the join.
func TestResolveReferral_LazyPrivyFetchError(t *testing.T) {
	refUser := models.User{PrivyUserID: referrerID, ClaimedBadge: proBadge()}
	s := stubReferralStore{referrer: refUser, count: 5, embeddedErr: errors.New("privy down")}

	addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
	assertZero(t, addr, bps)
}

// TestResolveReferral_StoredWalletWins: when both users.wallet_address and a
// participation wallet exist, the stored canonical wallet is used.
func TestResolveReferral_StoredWalletWins(t *testing.T) {
	other := "0x3333333333333333333333333333333333333333"
	refUser := models.User{
		PrivyUserID:   referrerID,
		ClaimedBadge:  proBadge(),
		WalletAddress: ptr(referrerWallet),
	}
	s := stubReferralStore{referrer: refUser, count: 5, participantWal: other}

	addr, _ := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
	if addr != common.HexToAddress(referrerWallet) {
		t.Errorf("addr = %s, want stored wallet %s (not participation %s)", addr.Hex(), referrerWallet, other)
	}
}

// TestResolveReferral_LookupErrorsZero: a referrer-load or count failure must
// never block a join — it degrades to 0x0/0.
func TestResolveReferral_LookupErrorsZero(t *testing.T) {
	t.Run("GetReferrerError", func(t *testing.T) {
		s := stubReferralStore{referrerErr: errors.New("db down")}
		addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
		assertZero(t, addr, bps)
	})
	t.Run("CountRefereesError", func(t *testing.T) {
		refUser := models.User{PrivyUserID: referrerID, ClaimedBadge: proBadge(), WalletAddress: ptr(referrerWallet)}
		s := stubReferralStore{referrer: refUser, countErr: errors.New("db down")}
		addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
		assertZero(t, addr, bps)
	})
}

// TestResolveReferralVoucherFields_SelfReferralSetMembership covers
// self-referral is membership in the REFEREE's verified wallet set, not
// equality with the one wallet they happened to join from.
func TestResolveReferralVoucherFields_SelfReferralSetMembership(t *testing.T) {
	t.Run("ReferrerWalletInRefereeSet_Zero", func(t *testing.T) {
		// referrer's wallet is A; referee joins from B; referee's verified set
		// is {A, B} — the exploit set membership closes, which an equality-only
		// compare misses (refWallet == joinNorm would be A == B, false).
		refUser := models.User{
			PrivyUserID:   referrerID,
			ClaimedBadge:  proBadge(),
			WalletAddress: ptr(referrerWallet), // A
		}
		s := stubReferralStore{
			referrer:  refUser,
			count:     5,
			callerSet: []string{referrerWallet, joinerWallet}, // {A, B}
		}
		addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
		assertZero(t, addr, bps)
	})

	t.Run("ReferrerWalletNotInRefereeSet_RealReferral", func(t *testing.T) {
		// referrer's wallet is A; referee joins from B; referee's set is {B, C}
		// (A absent) — a real referral must still be returned; the guard must
		// not over-reject.
		other := "0x3333333333333333333333333333333333333333" // C
		refUser := models.User{
			PrivyUserID:   referrerID,
			ClaimedBadge:  proBadge(),
			WalletAddress: ptr(referrerWallet), // A
		}
		s := stubReferralStore{
			referrer:  refUser,
			count:     5,
			callerSet: []string{joinerWallet, other}, // {B, C}
		}
		addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
		if bps.Int64() != 3000 {
			t.Errorf("bps = %d, want 3000", bps.Int64())
		}
		if addr != common.HexToAddress(referrerWallet) {
			t.Errorf("addr = %s, want %s (real referral, must not be over-rejected)", addr.Hex(), referrerWallet)
		}
	})

	t.Run("ClassicSelfReferral_SetResolutionErrors_LegacyCompareStillCatchesIt", func(t *testing.T) {
		// referrer wallet A, referee joins from A (the classic case), set
		// resolution returns an error -> still zero via the equality compare.
		refUser := models.User{
			PrivyUserID:   referrerID,
			ClaimedBadge:  proBadge(),
			WalletAddress: ptr(joinerWallet), // SAME as joiner
		}
		s := stubReferralStore{
			referrer:     refUser,
			count:        5,
			callerSetErr: errors.New("privy down"),
		}
		addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
		assertZero(t, addr, bps)
	})

	t.Run("CallerWalletSetErrorOrEmpty_NoChangeToExistingResult", func(t *testing.T) {
		// A resolution failure, or an empty/nil set, must change NOTHING about
		// the (non-self-referral) result — the resolver degrades to the
		// single-address compare.
		cases := []struct {
			name      string
			callerSet []string
			callerErr error
		}{
			{"SetResolutionError", nil, errors.New("privy down")},
			{"EmptySet", []string{}, nil},
			{"NilSetNoError", nil, nil},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				refUser := models.User{
					PrivyUserID:   referrerID,
					ClaimedBadge:  proBadge(),
					WalletAddress: ptr(referrerWallet),
				}
				s := stubReferralStore{
					referrer:     refUser,
					count:        5,
					callerSet:    tc.callerSet,
					callerSetErr: tc.callerErr,
				}
				addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
				if bps.Int64() != 3000 {
					t.Errorf("bps = %d, want 3000 (unchanged)", bps.Int64())
				}
				if addr != common.HexToAddress(referrerWallet) {
					t.Errorf("addr = %s, want %s (unchanged)", addr.Hex(), referrerWallet)
				}
			})
		}
	})

	t.Run("CaseInsensitive_MixedCaseSetEntryMatchesLowercaseReferrer", func(t *testing.T) {
		// The set comparison is case-insensitive: a set entry in EIP-55 mixed
		// case still matches a lowercase referrer wallet.
		mixedA := common.HexToAddress(referrerWallet).Hex() // checksummed A
		refUser := models.User{
			PrivyUserID:   referrerID,
			ClaimedBadge:  proBadge(),
			WalletAddress: ptr(referrerWallet), // lowercase A
		}
		s := stubReferralStore{
			referrer:  refUser,
			count:     5,
			callerSet: []string{mixedA, joinerWallet},
		}
		addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
		assertZero(t, addr, bps)
	})

	t.Run("NeverConsultedBeforeCheapZeroCases", func(t *testing.T) {
		noReferrer := models.User{PrivyUserID: "did:privy:referee"} // ReferrerUserID nil
		cases := []struct {
			name    string
			s       stubReferralStore
			referee models.User
		}{
			{"NoReferrerID", stubReferralStore{}, noReferrer},
			{"ReferrerLookupFailure", stubReferralStore{referrerErr: errors.New("db down")}, refereeWith()},
			{
				"BpsZero_NonProNonInfluencer",
				stubReferralStore{referrer: models.User{PrivyUserID: referrerID}, count: 5},
				refereeWith(),
			},
			{
				"NoResolvableReferrerWallet",
				stubReferralStore{referrer: models.User{PrivyUserID: referrerID, ClaimedBadge: proBadge()}, count: 5},
				refereeWith(),
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				calls := 0
				s := tc.s
				s.callerSetCalls = &calls
				resolveReferralVoucherFields(context.Background(), s, tc.referee, joinerWallet)
				if calls != 0 {
					t.Errorf("CallerWalletSet called %d times, want 0 (a join with no referral must not pay for a wallet-set resolution)", calls)
				}
			})
		}
	})
}

// TestResolveReferralVoucherFields_NeverBlocks: for every failure mode of
// CallerWalletSet, resolveReferralVoucherFields still returns a non-nil
// *big.Int and never panics — this function runs on the join hot path and
// must never be able to fail a join.
func TestResolveReferralVoucherFields_NeverBlocks(t *testing.T) {
	failureModes := []struct {
		name         string
		callerSet    []string
		callerSetErr error
	}{
		{"ResolutionError", nil, errors.New("privy down")},
		{"EmptySetNoError", []string{}, nil},
		{"NilSetNoError", nil, nil},
	}
	for _, fm := range failureModes {
		t.Run(fm.name, func(t *testing.T) {
			refUser := models.User{
				PrivyUserID:   referrerID,
				ClaimedBadge:  proBadge(),
				WalletAddress: ptr(referrerWallet),
			}
			s := stubReferralStore{
				referrer:     refUser,
				count:        5,
				callerSet:    fm.callerSet,
				callerSetErr: fm.callerSetErr,
			}
			defer func() {
				if r := recover(); r != nil {
					t.Fatalf("resolveReferralVoucherFields panicked: %v", r)
				}
			}()
			_, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
			if bps == nil {
				t.Fatal("bps must never be nil")
			}
		})
	}
}

func assertZero(t *testing.T, addr common.Address, bps interface{ Sign() int }) {
	t.Helper()
	if addr != (common.Address{}) {
		t.Errorf("addr = %v, want zero address", addr)
	}
	if bps == nil {
		t.Fatal("bps must never be nil")
	}
	if bps.Sign() != 0 {
		t.Errorf("bps.Sign() = %d, want 0", bps.Sign())
	}
}
