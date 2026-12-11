package handlers

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
)

const (
	leagueWallet   = "0x4444444444444444444444444444444444444444"
	externalWallet = "0x5555555555555555555555555555555555555555"
)

func proReferrer() models.User {
	return models.User{PrivyUserID: referrerID, ClaimedBadge: proBadge()}
}

func TestResolveReferrerWallet_Order(t *testing.T) {
	t.Run("stored league wallet wins and skips Privy", func(t *testing.T) {
		ref := proReferrer()
		ref.LeagueWalletAddress = ptr(leagueWallet)
		ref.WalletAddress = ptr(externalWallet)
		calls := 0
		s := stubReferralStore{referrer: ref, count: 5, embeddedWal: referrerWallet, embeddedCalls: &calls}

		addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
		if addr != common.HexToAddress(leagueWallet) || bps.Int64() != 3000 {
			t.Fatalf("got (%s, %d), want (%s, 3000)", addr.Hex(), bps.Int64(), leagueWallet)
		}
		if calls != 0 {
			t.Fatalf("Privy calls = %d, want 0", calls)
		}
	})

	t.Run("embedded wallet beats wallet_address and is persisted", func(t *testing.T) {
		ref := proReferrer()
		ref.WalletAddress = ptr(externalWallet)
		var persisted string
		s := stubReferralStore{referrer: ref, count: 5, embeddedWal: leagueWallet, persisted: &persisted}

		addr, _ := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
		if addr != common.HexToAddress(leagueWallet) {
			t.Fatalf("addr = %s, want the embedded wallet %s", addr.Hex(), leagueWallet)
		}
		if persisted != leagueWallet {
			t.Fatalf("persisted = %q, want %q", persisted, leagueWallet)
		}
	})

	fallbacks := []struct {
		name  string
		store stubReferralStore
	}{
		{"Privy error", stubReferralStore{embeddedErr: errors.New("privy down")}},
		{"no embedded wallet", stubReferralStore{embeddedErr: privy.ErrNoEmbeddedWallet}},
		{"empty answer", stubReferralStore{}},
	}
	for _, fb := range fallbacks {
		t.Run(fb.name+" falls back to wallet_address", func(t *testing.T) {
			ref := proReferrer()
			ref.WalletAddress = ptr(externalWallet)
			s := fb.store
			s.referrer, s.count = ref, 5
			var persisted string
			s.persisted = &persisted

			addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
			if addr != common.HexToAddress(externalWallet) || bps.Int64() != 3000 {
				t.Fatalf("got (%s, %d), want (%s, 3000)", addr.Hex(), bps.Int64(), externalWallet)
			}
			if persisted != "" {
				t.Fatalf("persisted = %q, want nothing", persisted)
			}
		})
		t.Run(fb.name+" falls back to the participation wallet", func(t *testing.T) {
			s := fb.store
			s.referrer, s.count, s.participantWal = proReferrer(), 5, externalWallet

			addr, _ := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
			if addr != common.HexToAddress(externalWallet) {
				t.Fatalf("addr = %s, want %s", addr.Hex(), externalWallet)
			}
		})
	}
}

// A stalled Privy call must not stall the join: the resolver gives up after
// referrerWalletTimeout and uses the next source.
func TestResolveReferrerWallet_PrivyTimeoutNeverBlocks(t *testing.T) {
	old := referrerWalletTimeout
	referrerWalletTimeout = 20 * time.Millisecond
	t.Cleanup(func() { referrerWalletTimeout = old })

	ref := proReferrer()
	ref.WalletAddress = ptr(externalWallet)
	s := stubReferralStore{referrer: ref, count: 5, embeddedBlock: true}

	done := make(chan common.Address, 1)
	go func() {
		addr, _ := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
		done <- addr
	}()
	select {
	case addr := <-done:
		if addr != common.HexToAddress(externalWallet) {
			t.Fatalf("addr = %s, want the fallback %s", addr.Hex(), externalWallet)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("resolver did not return after the Privy timeout")
	}
}

func TestResolveReferrerWallet_SelfReferralOnLeagueWallet(t *testing.T) {
	t.Run("join wallet equals league wallet", func(t *testing.T) {
		ref := proReferrer()
		ref.LeagueWalletAddress = ptr(joinerWallet)
		s := stubReferralStore{referrer: ref, count: 5}
		addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
		assertZero(t, addr, bps)
	})
	t.Run("embedded wallet in the referee's set", func(t *testing.T) {
		s := stubReferralStore{
			referrer:    proReferrer(),
			count:       5,
			embeddedWal: leagueWallet,
			callerSet:   []string{leagueWallet, joinerWallet},
		}
		addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
		assertZero(t, addr, bps)
	})
}

// The League.fun wallet is on the caller's own profile only.
func TestToSelfResponse_LeagueWallet(t *testing.T) {
	u := models.User{LeagueWalletAddress: ptr(leagueWallet)}
	if got := toSelfResponse(u, 1, 0).LeagueWalletAddress; got == nil || *got != leagueWallet {
		t.Fatalf("self league_wallet_address = %v, want %s", got, leagueWallet)
	}
	if toUserResponse(u, 1, 0).LeagueWalletAddress != nil {
		t.Fatal("the public profile carries league_wallet_address")
	}
}

// countingResolver counts GetEmbeddedWallet calls. The embedded interface is
// nil, so any other method panics.
type countingResolver struct {
	privy.WalletResolver
	calls int
	addr  string
	err   error
}

func (r *countingResolver) GetEmbeddedWallet(context.Context, models.UserID) (string, error) {
	r.calls++
	return r.addr, r.err
}

func TestAppReferralStore_NoWalletCache(t *testing.T) {
	ctx := context.Background()

	// Each failure kind is reused, so N joins cost one Privy call.
	for _, tc := range []struct {
		name string
		err  error
	}{
		{"no wallet", privy.ErrNoEmbeddedWallet},
		{"timeout", context.DeadlineExceeded},
		{"outage", errors.New("privy 503")},
	} {
		t.Run(tc.name+" is reused", func(t *testing.T) {
			r := &countingResolver{err: tc.err}
			app := &App{PrivyWallet: r, noLeagueWallet: newNoWalletCache()}
			s := appReferralStore{app: app}
			for range 3 {
				if _, err := s.GetEmbeddedWallet(ctx, referrerID); err == nil {
					t.Fatal("err = nil, want a miss")
				}
			}
			if r.calls != 1 {
				t.Fatalf("Privy calls = %d, want 1", r.calls)
			}
			app.noLeagueWallet.Invalidate(referrerID)
			_, _ = s.GetEmbeddedWallet(ctx, referrerID)
			if r.calls != 2 {
				t.Fatalf("Privy calls after Invalidate = %d, want 2", r.calls)
			}
		})
	}

	t.Run("a failure expires sooner than a no-wallet answer", func(t *testing.T) {
		c := newNoWalletCache()
		now := time.Now()
		c.add("did:privy:failed", now, privyFailureTTL)
		c.add("did:privy:none", now, noLeagueWalletTTL)
		later := now.Add(privyFailureTTL)
		if c.has("did:privy:failed", later) {
			t.Fatal("failure entry present at its expiry")
		}
		if !c.has("did:privy:none", later) {
			t.Fatal("no-wallet entry missing before its expiry")
		}
	})

	t.Run("expired entries are swept periodically", func(t *testing.T) {
		c := newNoWalletCache()
		now := time.Now()
		for i := range noWalletSweepEvery - 1 {
			c.add(models.UserID(fmt.Sprintf("did:privy:%d", i)), now, time.Second)
		}
		if len(c.until) != noWalletSweepEvery-1 {
			t.Fatalf("cache holds %d entries before the sweep", len(c.until))
		}
		c.add("did:privy:live", now.Add(time.Minute), time.Minute)
		if len(c.until) != 1 {
			t.Fatalf("cache holds %d entries after the sweep, want 1", len(c.until))
		}
	})

	t.Run("a nil cache is a miss", func(t *testing.T) {
		r := &countingResolver{err: privy.ErrNoEmbeddedWallet}
		s := appReferralStore{app: &App{PrivyWallet: r}}
		_, _ = s.GetEmbeddedWallet(ctx, referrerID)
		_, _ = s.GetEmbeddedWallet(ctx, referrerID)
		if r.calls != 2 {
			t.Fatalf("Privy calls = %d, want 2", r.calls)
		}
	})
}

// An address another user holds as their League.fun wallet gets no credit:
// the claim mirror would give a claim from it to that user.
func TestResolveReferrerWallet_TakenLeagueWallet(t *testing.T) {
	t.Run("falls back to a different older wallet", func(t *testing.T) {
		ref := proReferrer()
		ref.WalletAddress = ptr(externalWallet)
		s := stubReferralStore{referrer: ref, count: 5, embeddedWal: leagueWallet, persistErr: errLeagueWalletTaken}
		addr, _ := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
		if addr != common.HexToAddress(externalWallet) {
			t.Fatalf("addr = %s, want %s", addr.Hex(), externalWallet)
		}
	})
	t.Run("skips the taken address in the older sources too", func(t *testing.T) {
		ref := proReferrer()
		ref.WalletAddress = ptr(leagueWallet)
		s := stubReferralStore{referrer: ref, count: 5, embeddedWal: leagueWallet, participantWal: leagueWallet, persistErr: errLeagueWalletTaken}
		addr, bps := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
		assertZero(t, addr, bps)
	})
	t.Run("another write error keeps the address", func(t *testing.T) {
		s := stubReferralStore{referrer: proReferrer(), count: 5, embeddedWal: leagueWallet, persistErr: errors.New("db down")}
		addr, _ := resolveReferralVoucherFields(context.Background(), s, refereeWith(), joinerWallet)
		if addr != common.HexToAddress(leagueWallet) {
			t.Fatalf("addr = %s, want %s", addr.Hex(), leagueWallet)
		}
	})
}

// The store's unique violation becomes errLeagueWalletTaken.
func TestAppReferralStore_PersistMapsUniqueViolation(t *testing.T) {
	err := mapLeagueWalletPersistErr(&pgconn.PgError{Code: pgerrcode.UniqueViolation})
	if !errors.Is(err, errLeagueWalletTaken) {
		t.Fatalf("err = %v, want errLeagueWalletTaken", err)
	}
	if mapLeagueWalletPersistErr(nil) != nil {
		t.Fatal("nil must stay nil")
	}
}

