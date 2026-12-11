package main

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// failingReferrals fails the first referral credit write, which runs after the
// join's promotion commits.
type failingReferrals struct {
	store.Store
	failed *bool
}

func (s failingReferrals) WithTx(ctx context.Context, fn func(store.Store) error) error {
	return s.Store.WithTx(ctx, func(tx store.Store) error { return fn(failingReferrals{tx, s.failed}) })
}

func (s failingReferrals) Referral() store.ReferralRepo {
	return failingReferralRepo{s.Store.Referral(), s.failed}
}

type failingReferralRepo struct {
	store.ReferralRepo
	failed *bool
}

func (r failingReferralRepo) MirrorReferralAccrued(ctx context.Context, credit models.ReferralCredit) error {
	if !*r.failed {
		*r.failed = true
		return errors.New("the database went away")
	}
	return r.ReferralRepo.MirrorReferralAccrued(ctx, credit)
}

// A join whose referral write fails commits nothing, and its retry seats the
// team and records the credit. Uses TEST_MIRROR_DSN.
func TestSolanaJoinRetryAfterPromotionStillCreditsTheReferrer_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the Solana join retry test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	db := st.(interface{ Gorm() *gorm.DB }).Gorm()
	seed := uuid.New()
	registration, err := chainidentity.SolanaRegistration("join-"+seed.String()[:8], "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
		"3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut", solanatx.EncodeBase58(append(seed[:], seed[:]...)))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.(interface {
		RegisterChainDeployment(context.Context, chainidentity.Registration) error
	}).RegisterChainDeployment(ctx, registration); err != nil {
		t.Fatal(err)
	}
	deployment := string(registration.Identity.ID)

	referrer := models.UserID("did:privy:join-referrer-" + uuid.NewString())
	referee := models.UserID("did:privy:join-referee-" + uuid.NewString())
	if _, err := st.User().Create(ctx, referrer, "jr-"+uuid.NewString()[:8], nil); err != nil {
		t.Fatal(err)
	}
	if _, err := st.User().Create(ctx, referee, "je-"+uuid.NewString()[:8], &referrer); err != nil {
		t.Fatal(err)
	}
	code := "JOIN12"
	now := time.Now()
	league, err := st.League().Create(ctx, models.League{
		Name: "join-league-" + uuid.NewString()[:8], LeagueType: "custom", EntryCode: &code,
		SupportedCoins: []models.CoinID{"bitcoin"}, EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour),
		StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour), DeploymentID: deployment,
	})
	if err != nil {
		t.Fatal(err)
	}
	var wallet solanaprogram.PublicKey
	copy(wallet[:], append(seed[:], seed[:]...))
	var signature solanatx.Signature
	copy(signature[:], wallet[:])
	players := pgarray.StringArray{"eth", "bnb", "sol", "xrp"}
	if err := st.PendingLeagueParticipant().Create(ctx, models.PendingLeagueParticipant{
		LeagueID: league.ID, UserID: referee, Captain: "btc", Players: players, WalletAddress: wallet.String(),
	}); err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.LeagueApplication{
		DeploymentID: deployment, LeagueID: league.ID, WalletAddress: wallet.String(), UserID: referee,
		ApplicationID: wallet[:], VoucherExpiresAt: now.Add(time.Minute), VoucherReferralBps: 5000,
	}).Error; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		db.Exec("DELETE FROM referral_credits WHERE league_id = ?", league.ID)
		db.Exec("DELETE FROM league_participants WHERE league_id = ?", league.ID)
		db.Exec("DELETE FROM league_applications WHERE league_id = ?", league.ID)
		db.Exec("DELETE FROM solana_sponsored_token_accounts WHERE deployment_id = ?", deployment)
	})

	event := solanaprogram.Event{
		Name: "LeagueJoined", Signature: signature, Slot: 1, Ordinal: 2,
		League: wallet, Account: wallet, Amount: 10_000_000, Refundable: 9_500_000, ProtocolFee: 500_000, ReferralAmount: 250_000,
	}
	marker := eventMarker(event.Slot, event.Signature.String(), uint(event.Ordinal), "SolanaLeagueJoined")
	failed := false
	chain := &solanaChain{store: failingReferrals{st, &failed}, db: db, deployment: solanaprogram.Deployment{ID: chainidentity.DeploymentID(deployment)}}
	if err := chain.onJoined(ctx, league, event, marker); err == nil {
		t.Fatal("the failed referral write reported success")
	}
	if pending, err := st.PendingLeagueParticipant().Exists(ctx, league.ID, referee); err != nil || !pending {
		t.Fatalf("the failed join kept part of its writes: pending=%t %v", pending, err)
	}

	if err := chain.onJoined(ctx, league, event, marker); err != nil {
		t.Fatal(err)
	}
	var credits []models.ReferralCredit
	if err := db.Where("league_id = ?", league.ID).Find(&credits).Error; err != nil {
		t.Fatal(err)
	}
	if len(credits) != 1 || credits[0].ReferrerUserID != referrer || credits[0].AmountUSDT != 250_000 || credits[0].SplitBps != 5000 {
		t.Fatalf("credits = %+v", credits)
	}
	if done, err := st.ContractEvent().IsProcessed(ctx, marker.TxHash, marker.LogIndex); err != nil || !done {
		t.Fatalf("the join was not marked processed: %t %v", done, err)
	}
	// The landed join needed the wallet's token account, so the API offers its
	// create no second time.
	var landed bool
	if err := db.Raw("SELECT landed FROM solana_sponsored_token_accounts WHERE deployment_id = ? AND wallet_address = ?", deployment, wallet.String()).Scan(&landed).Error; err != nil || !landed {
		t.Fatalf("the landed join left the token account record landed=%t: %v", landed, err)
	}

	// A second payment by the same referee is a second credit; its replay is not.
	second := event
	second.Signature[0] ^= 0xff
	secondMarker := eventMarker(second.Slot, second.Signature.String(), uint(second.Ordinal), "SolanaLeagueJoined")
	for range 2 {
		if err := chain.onJoined(ctx, league, second, secondMarker); err != nil {
			t.Fatal(err)
		}
	}
	var prizePool string
	if err := db.Raw("SELECT prize_pool::text FROM leagues WHERE id = ?", league.ID).Scan(&prizePool).Error; err != nil {
		t.Fatal(err)
	}
	if prizePool != "19000000" {
		t.Fatalf("prize_pool = %s, want both payments of 9500000, as the chain holds", prizePool)
	}
	secondMarker.TxHash += "-replay"
	if err := chain.onJoined(ctx, league, second, secondMarker); err != nil {
		t.Fatal(err)
	}
	credits = nil
	if err := db.Where("league_id = ?", league.ID).Order("created_at").Find(&credits).Error; err != nil {
		t.Fatal(err)
	}
	if len(credits) != 2 || credits[1].SourceEvent == nil || *credits[1].SourceEvent != solanaEventKey(second) {
		t.Fatalf("credits after a second payment = %+v", credits)
	}
}

// sharedWalletJoin is one league where two accounts hold a pending team on one
// wallet and applicant holds the application.
type sharedWalletJoin struct {
	store            store.Store
	db               *gorm.DB
	deployment       string
	league           models.League
	applicant, other models.UserID
	referrer         models.UserID
	event            solanaprogram.Event
	marker           models.ContractEvent
}

// newSharedWalletJoin needs TEST_MIRROR_DSN.
func newSharedWalletJoin(t *testing.T) sharedWalletJoin {
	t.Helper()
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the shared wallet join tests")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	db := st.(interface{ Gorm() *gorm.DB }).Gorm()
	seed := uuid.New()
	registration, err := chainidentity.SolanaRegistration("shared-"+seed.String()[:8], "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
		"3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut", solanatx.EncodeBase58(append(seed[:], seed[:]...)))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.(interface {
		RegisterChainDeployment(context.Context, chainidentity.Registration) error
	}).RegisterChainDeployment(ctx, registration); err != nil {
		t.Fatal(err)
	}
	deployment := string(registration.Identity.ID)
	referrer := models.UserID("did:privy:shared-referrer-" + uuid.NewString())
	applicant := models.UserID("did:privy:shared-applicant-" + uuid.NewString())
	other := models.UserID("did:privy:shared-other-" + uuid.NewString())
	if _, err := st.User().Create(ctx, referrer, "sw-"+uuid.NewString()[:8], nil); err != nil {
		t.Fatal(err)
	}
	for _, user := range []models.UserID{applicant, other} {
		if _, err := st.User().Create(ctx, user, "sw-"+uuid.NewString()[:8], &referrer); err != nil {
			t.Fatal(err)
		}
	}
	code := "SHAR12"
	now := time.Now()
	league, err := st.League().Create(ctx, models.League{
		Name: "shared-league-" + uuid.NewString()[:8], LeagueType: "custom", EntryCode: &code,
		SupportedCoins: []models.CoinID{"bitcoin"}, EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour),
		StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour), DeploymentID: deployment,
	})
	if err != nil {
		t.Fatal(err)
	}
	var wallet solanaprogram.PublicKey
	copy(wallet[:], append(seed[:], seed[:]...))
	var signature solanatx.Signature
	copy(signature[:], wallet[:])
	signature[1] ^= 0x5a
	for _, user := range []models.UserID{other, applicant} {
		if err := st.PendingLeagueParticipant().Create(ctx, models.PendingLeagueParticipant{
			LeagueID: league.ID, UserID: user, Captain: "btc", Players: pgarray.StringArray{"eth", "bnb", "sol", "xrp"}, WalletAddress: wallet.String(),
		}); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Create(&models.LeagueApplication{
		DeploymentID: deployment, LeagueID: league.ID, WalletAddress: wallet.String(), UserID: applicant,
		ApplicationID: wallet[:], VoucherExpiresAt: now.Add(time.Minute), VoucherReferralBps: 5000,
	}).Error; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		db.Exec("DELETE FROM referral_credits WHERE league_id = ?", league.ID)
		db.Exec("DELETE FROM league_participants WHERE league_id = ?", league.ID)
		db.Exec("DELETE FROM pending_league_participants WHERE league_id = ?", league.ID)
		db.Exec("DELETE FROM league_applications WHERE league_id = ?", league.ID)
	})
	event := solanaprogram.Event{
		Name: "LeagueJoined", Signature: signature, Slot: 1, Ordinal: 2,
		League: wallet, Account: wallet, Amount: 10_000_000, Refundable: 9_500_000, ProtocolFee: 500_000, ReferralAmount: 250_000,
	}
	return sharedWalletJoin{
		store: st, db: db, deployment: deployment, league: league, applicant: applicant, other: other, referrer: referrer, event: event,
		marker: eventMarker(event.Slot, event.Signature.String(), uint(event.Ordinal), "SolanaLeagueJoined"),
	}
}

func (j sharedWalletJoin) chain(s store.Store) *solanaChain {
	return &solanaChain{store: s, db: j.db, deployment: solanaprogram.Deployment{ID: chainidentity.DeploymentID(j.deployment)}}
}

// requireApplicantOnly fails unless the applicant alone joined, the other
// account's team still waits, and the pool holds one contribution.
func (j sharedWalletJoin) requireApplicantOnly(t *testing.T) {
	t.Helper()
	ctx := context.Background()
	if joined, err := j.store.LeagueParticipant().Exists(ctx, j.league.ID, j.applicant); err != nil || !joined {
		t.Fatalf("the applicant's team was not confirmed: %t %v", joined, err)
	}
	if joined, err := j.store.LeagueParticipant().Exists(ctx, j.league.ID, j.other); err != nil || joined {
		t.Fatalf("the other account's team was confirmed: %t %v", joined, err)
	}
	if pending, err := j.store.PendingLeagueParticipant().Exists(ctx, j.league.ID, j.other); err != nil || !pending {
		t.Fatalf("the other account's pending team is gone: %t %v", pending, err)
	}
	var prizePool string
	if err := j.db.Raw("SELECT prize_pool::text FROM leagues WHERE id = ?", j.league.ID).Scan(&prizePool).Error; err != nil {
		t.Fatal(err)
	}
	if prizePool != "9500000" {
		t.Fatalf("prize_pool = %s, want one contribution of 9500000", prizePool)
	}
}

// Two accounts with a pending team on one wallet: the join confirms the team
// of the account that holds the application, and the reader goes on.
func TestSolanaJoinOnASharedWalletConfirmsTheApplicantsTeam_Integration(t *testing.T) {
	join := newSharedWalletJoin(t)
	if err := join.chain(join.store).onJoined(context.Background(), join.league, join.event, join.marker); err != nil {
		t.Fatalf("a join on a shared wallet stopped the reader: %v", err)
	}
	join.requireApplicantOnly(t)
}

// The retry of a join finds only the other account's pending team, because the
// first attempt promoted the applicant. It must not promote that team, and it
// still owes the applicant's referral credit.
func TestSolanaJoinRetryOnASharedWalletKeepsTheApplicant_Integration(t *testing.T) {
	for _, tc := range []struct {
		name          string
		otherReferred bool
	}{
		{name: "the other account has no referrer"},
		{name: "the other account has a referrer", otherReferred: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			join := newSharedWalletJoin(t)
			ctx := context.Background()
			if !tc.otherReferred {
				if err := join.db.Exec("UPDATE users SET referrer_user_id = NULL WHERE privy_user_id = ?", join.other).Error; err != nil {
					t.Fatal(err)
				}
			}
			failed := false
			chain := join.chain(failingReferrals{join.store, &failed})
			if err := chain.onJoined(ctx, join.league, join.event, join.marker); err == nil {
				t.Fatal("the failed referral write reported success")
			}
			if err := chain.onJoined(ctx, join.league, join.event, join.marker); err != nil {
				t.Fatal(err)
			}
			join.requireApplicantOnly(t)
			var credits []models.ReferralCredit
			if err := join.db.Where("league_id = ?", join.league.ID).Find(&credits).Error; err != nil {
				t.Fatal(err)
			}
			if len(credits) != 1 || credits[0].RefereeUserID != join.applicant || credits[0].ReferrerUserID != join.referrer ||
				credits[0].AmountUSDT != 250_000 || credits[0].SplitBps != 5000 {
				t.Fatalf("credits = %+v", credits)
			}
			if done, err := join.store.ContractEvent().IsProcessed(ctx, join.marker.TxHash, join.marker.LogIndex); err != nil || !done {
				t.Fatalf("the join was not marked processed: %t %v", done, err)
			}
		})
	}
}

// failingPoolCredits fails the first prize_pool credit.
type failingPoolCredits struct {
	store.Store
	failed *bool
}

func (s failingPoolCredits) WithTx(ctx context.Context, fn func(store.Store) error) error {
	return s.Store.WithTx(ctx, func(tx store.Store) error { return fn(failingPoolCredits{tx, s.failed}) })
}

func (s failingPoolCredits) League() store.LeagueRepo {
	return failingPoolCreditRepo{s.Store.League(), s.failed}
}

type failingPoolCreditRepo struct {
	store.LeagueRepo
	failed *bool
}

func (r failingPoolCreditRepo) CreditPrizePool(ctx context.Context, id models.LeagueID, contribution string) error {
	if !*r.failed {
		*r.failed = true
		return errors.New("the database went away")
	}
	return r.LeagueRepo.CreditPrizePool(ctx, id, contribution)
}

// Solana has no prize_pool reconcile, so a failed credit must fail the join.
// The retry then seats the team and credits the pool once.
func TestSolanaJoinRetriesAFailedPoolCredit_Integration(t *testing.T) {
	join := newSharedWalletJoin(t)
	ctx := context.Background()
	failed := false
	chain := join.chain(failingPoolCredits{join.store, &failed})
	if err := chain.onJoined(ctx, join.league, join.event, join.marker); err == nil {
		t.Fatal("the failed pool credit reported success")
	}
	if err := chain.onJoined(ctx, join.league, join.event, join.marker); err != nil {
		t.Fatal(err)
	}
	join.requireApplicantOnly(t)
}

// errorRecords counts the records at slog.LevelError and above.
type errorRecords struct{ count int }

func (h *errorRecords) Enabled(context.Context, slog.Level) bool { return true }
func (h *errorRecords) WithAttrs([]slog.Attr) slog.Handler       { return h }
func (h *errorRecords) WithGroup(string) slog.Handler            { return h }
func (h *errorRecords) Handle(_ context.Context, r slog.Record) error {
	if r.Level >= slog.LevelError {
		h.count++
	}
	return nil
}

// A join with no application on record had no voucher from this API, so no
// pending team on the wallet can claim it. The reader skips it and goes on.
func TestSolanaJoinWithoutAnApplicationConfirmsNoTeam_Integration(t *testing.T) {
	join := newSharedWalletJoin(t)
	ctx := context.Background()
	if err := join.db.Exec("DELETE FROM league_applications WHERE league_id = ?", join.league.ID).Error; err != nil {
		t.Fatal(err)
	}
	if err := join.store.PendingLeagueParticipant().Delete(ctx, join.league.ID, join.applicant); err != nil {
		t.Fatal(err)
	}
	errors := &errorRecords{}
	previous := slog.Default()
	slog.SetDefault(slog.New(errors))
	t.Cleanup(func() { slog.SetDefault(previous) })
	if err := join.chain(join.store).onJoined(ctx, join.league, join.event, join.marker); err != nil {
		t.Fatal(err)
	}
	if errors.count != 1 {
		t.Fatalf("a dropped paid join logged %d errors, want 1: only slog errors reach the error tracker", errors.count)
	}
	if joined, err := join.store.LeagueParticipant().Exists(ctx, join.league.ID, join.other); err != nil || joined {
		t.Fatalf("a team with no application was confirmed: %t %v", joined, err)
	}
	if done, err := join.store.ContractEvent().IsProcessed(ctx, join.marker.TxHash, join.marker.LogIndex); err != nil || !done {
		t.Fatalf("the skipped join was not marked processed: %t %v", done, err)
	}
}

// The audit lists a wallet with two seats in a league, and a seat whose wallet
// has another account's application, and no clean join.
func TestJoinWrongOwnerAuditFindsAffectedLeagues_Integration(t *testing.T) {
	audit, err := os.ReadFile("../db/ops/join_wrong_owner.sql")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	type row struct {
		LeagueID models.LeagueID `gorm:"column:league_id"`
		UserID   models.UserID   `gorm:"column:user_id"`
	}
	listed := func(join sharedWalletJoin) []models.UserID {
		t.Helper()
		var rows []row
		if err := join.db.Raw(string(audit)).Scan(&rows).Error; err != nil {
			t.Fatal(err)
		}
		var users []models.UserID
		for _, r := range rows {
			if r.LeagueID == join.league.ID {
				users = append(users, r.UserID)
			}
		}
		return users
	}
	seatOn := func(join sharedWalletJoin, user models.UserID, wallet string) {
		t.Helper()
		if err := join.store.LeagueParticipant().Create(ctx, models.LeagueParticipant{
			LeagueID: join.league.ID, UserID: user, Captain: "btc", Players: pgarray.StringArray{"eth", "bnb", "sol", "xrp"},
			WalletAddress: wallet, ShortCoins: models.NormalizeShortCoins(nil),
		}); err != nil {
			t.Fatal(err)
		}
	}
	seat := func(join sharedWalletJoin, user models.UserID) {
		t.Helper()
		seatOn(join, user, join.event.Account.String())
	}

	clean := newSharedWalletJoin(t)
	seat(clean, clean.applicant)
	if got := listed(clean); len(got) != 0 {
		t.Fatalf("a clean join is listed: %v", got)
	}

	// Base58 is case-sensitive: these are two wallets, not one wallet twice.
	cased := newSharedWalletJoin(t)
	seat(cased, cased.applicant)
	seatOn(cased, cased.other, strings.ToUpper(cased.event.Account.String()))
	if got := listed(cased); len(got) != 0 {
		t.Fatalf("two Solana wallets that differ by case are listed: %v", got)
	}

	doubled := newSharedWalletJoin(t)
	seat(doubled, doubled.applicant)
	seat(doubled, doubled.other)
	if got := listed(doubled); len(got) != 2 {
		t.Fatalf("two seats on one wallet listed %v", got)
	}

	wrong := newSharedWalletJoin(t)
	seat(wrong, wrong.other)
	if got := listed(wrong); len(got) != 1 || got[0] != wrong.other {
		t.Fatalf("a seat without the application listed %v", got)
	}
}
