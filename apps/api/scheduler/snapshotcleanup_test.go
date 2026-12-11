package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// --- snapshotCleanupCutoff: the recency floor math ---

func TestSnapshotCleanupCutoff(t *testing.T) {
	now := time.Date(2026, 6, 6, 12, 0, 0, 0, time.UTC)

	got := snapshotCleanupCutoff(now, snapshotRetention)
	want := now.Add(-snapshotRetention)
	if !got.Equal(want) {
		t.Fatalf("cutoff = %v, want %v", got, want)
	}

	// The cutoff must sit strictly in the past — never delete future/recent rows.
	if !got.Before(now) {
		t.Fatalf("cutoff %v is not before now %v", got, now)
	}

	// Retention must comfortably exceed a scheduled league's duration so a
	// just-ended league's snapshots are still protected by the recency floor
	// alone, before the league-window predicate even runs. A league's duration
	// is its own schedule's column now, so this pins the floor against the
	// longest one production runs rather than against a global.
	const longestScheduledLeague = 72 * time.Hour
	if snapshotRetention <= longestScheduledLeague {
		t.Fatalf("snapshotRetention %v must exceed the longest scheduled league %v",
			snapshotRetention, longestScheduledLeague)
	}

	// The baseline margin must exceed the 10m snapshot interval so the pre-start
	// baseline (the row immediately before StartTime) is never outside the window.
	if snapshotBaselineMargin <= 10*time.Minute {
		t.Fatalf("snapshotBaselineMargin %v must exceed the 10m snapshot interval", snapshotBaselineMargin)
	}
}

// --- runSnapshotCleanup: orchestration + arg wiring ---

// snapCleanupFakeStore is a minimal store.Store exposing only CoinSnapshot(); every
// other accessor panics so an unexpected call surfaces loudly.
type snapCleanupFakeStore struct {
	repo *cleanupSnapRepo
}

var _ store.Store = (*snapCleanupFakeStore)(nil)

func (f *snapCleanupFakeStore) CoinSnapshot() store.CoinSnapshotRepo { return f.repo }

func (f *snapCleanupFakeStore) IsErrNotFound(error) bool            { return false }
func (f *snapCleanupFakeStore) IsErrAmbiguousContractID(error) bool { return false }

func (f *snapCleanupFakeStore) ScheduledJob() store.ScheduledJobRepo { panic("ScheduledJob") }
func (f *snapCleanupFakeStore) ScheduledJobFire() store.ScheduledJobFireRepo {
	panic("ScheduledJobFire")
}

func (f *snapCleanupFakeStore) User() store.UserRepo     { panic("User") }
func (f *snapCleanupFakeStore) League() store.LeagueRepo { panic("League") }
func (f *snapCleanupFakeStore) LeagueParticipant() store.LeagueParticipantRepo {
	panic("LeagueParticipant")
}
func (f *snapCleanupFakeStore) Match() store.MatchRepo               { panic("Match") }
func (f *snapCleanupFakeStore) Leaderboard() store.LeaderboardRepo   { panic("Leaderboard") }
func (f *snapCleanupFakeStore) XP() store.XPRepo                     { panic("XP") }
func (f *snapCleanupFakeStore) Reward() store.RewardRepo             { panic("Reward") }
func (f *snapCleanupFakeStore) Referral() store.ReferralRepo         { panic("Referral") }
func (f *snapCleanupFakeStore) AdminAudit() store.AdminAuditRepo     { panic("AdminAudit") }
func (f *snapCleanupFakeStore) AdminUser() store.AdminUserRepo       { panic("AdminUser") }
func (f *snapCleanupFakeStore) AdminSession() store.AdminSessionRepo { panic("AdminSession") }

func (f *snapCleanupFakeStore) ProPurchase() store.ProPurchaseRepo     { panic("ProPurchase") }
func (f *snapCleanupFakeStore) PendingLeague() store.PendingLeagueRepo { panic("PendingLeague") }
func (f *snapCleanupFakeStore) PendingLeagueParticipant() store.PendingLeagueParticipantRepo {
	panic("PendingLeagueParticipant")
}
func (f *snapCleanupFakeStore) Voucher() store.VoucherRepo               { panic("Voucher") }
func (f *snapCleanupFakeStore) ContractEvent() store.ContractEventRepo   { panic("ContractEvent") }
func (f *snapCleanupFakeStore) ChainSyncState() store.ChainSyncStateRepo { panic("ChainSyncState") }
func (f *snapCleanupFakeStore) SchedulerHeartbeat() store.SchedulerHeartbeatRepo {
	panic("SchedulerHeartbeat")
}
func (f *snapCleanupFakeStore) Notification() store.NotificationRepo { panic("Notification") }
func (f *snapCleanupFakeStore) Push() store.PushRepo                 { panic("Push") }
func (f *snapCleanupFakeStore) Telegram() store.TelegramRepo         { panic("Telegram") }
func (f *snapCleanupFakeStore) DiscordPost() store.DiscordPostRepo   { panic("DiscordPost") }
func (f *snapCleanupFakeStore) Notify(context.Context, string, string) error {
	panic("Notify")
}
func (f *snapCleanupFakeStore) WithTx(context.Context, func(store.Store) error) error {
	panic("WithTx")
}

type cleanupSnapRepo struct {
	gotCutoff time.Time
	gotMargin time.Duration
	called    bool

	retDeleted int64
	retErr     error
}

func (r *cleanupSnapRepo) DeleteUnreferenced(_ context.Context, cutoff time.Time, margin time.Duration) (int64, error) {
	r.called = true
	r.gotCutoff = cutoff
	r.gotMargin = margin
	return r.retDeleted, r.retErr
}

func (r *cleanupSnapRepo) CreateBulk(context.Context, []models.CoinSnapshot) error {
	panic("CreateBulk")
}
func (r *cleanupSnapRepo) CreateBulkIfAbsent(context.Context, []models.CoinSnapshot) error {
	panic("CreateBulkIfAbsent")
}
func (r *cleanupSnapRepo) GetLatestByCoins(context.Context, []models.CoinID) (map[models.CoinID]models.CoinSnapshot, error) {
	panic("GetLatestByCoins")
}
func (r *cleanupSnapRepo) GetClosestAtOrBefore(context.Context, []models.CoinID, time.Time) (map[models.CoinID]models.CoinSnapshot, error) {
	panic("GetClosestAtOrBefore")
}

func (r *cleanupSnapRepo) GetHourlySeriesSince(context.Context, []models.CoinID, time.Time) (map[models.CoinID][]models.CoinSnapshot, error) {
	panic("GetHourlySeriesSince")
}

func TestRunSnapshotCleanupPassesCutoffAndMargin(t *testing.T) {
	repo := &cleanupSnapRepo{retDeleted: 42}
	s := &snapCleanupFakeStore{repo: repo}

	before := time.Now()
	runSnapshotCleanup(s)
	after := time.Now()

	if !repo.called {
		t.Fatal("DeleteUnreferenced was not called")
	}
	if repo.gotMargin != snapshotBaselineMargin {
		t.Fatalf("margin = %v, want %v", repo.gotMargin, snapshotBaselineMargin)
	}

	// The cutoff must equal now-retention, computed at call time (bounded by the
	// before/after window around the call).
	earliest := before.Add(-snapshotRetention)
	latest := after.Add(-snapshotRetention)
	if repo.gotCutoff.Before(earliest) || repo.gotCutoff.After(latest) {
		t.Fatalf("cutoff %v not in expected window [%v, %v]", repo.gotCutoff, earliest, latest)
	}
}

func TestRunSnapshotCleanupSwallowsError(t *testing.T) {
	// An error path must not panic — the scheduler tick keeps running.
	repo := &cleanupSnapRepo{retErr: errors.New("boom")}
	s := &snapCleanupFakeStore{repo: repo}

	runSnapshotCleanup(s) // must return cleanly
	if !repo.called {
		t.Fatal("DeleteUnreferenced was not called on the error path")
	}
}

func (f *snapCleanupFakeStore) Settlement() store.SettlementRepo { panic("Settlement") }
