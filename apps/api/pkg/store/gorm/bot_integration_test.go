package gormstore_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

// The operator panel and the bot_joins tick are two processes. These tests
// run the orders in which they can meet, and check that no bot ends up in a
// league with no entry (docs/DECISIONS.md, 2026-12-03, row 13).

func botRepo(t *testing.T) (store.BotRepo, *gorm.DB) {
	t.Helper()
	s, db := discordGateStore(t)
	return s.(store.BotStore).Bot(), db
}

// botFixture is a league with one allocation and one planned bot.
func botFixture(t *testing.T, db *gorm.DB, repo store.BotRepo) (models.League, models.BotEntry) {
	t.Helper()
	league := discordGateLeague(t, db)
	id := models.NewBotUserID()
	wallet := models.BotWalletAddress(id)
	bot := models.User{PrivyUserID: id, Username: "bot" + uuid.NewString()[:8], WalletAddress: &wallet}
	// Postgres keeps microseconds. The entry matches its row as a read would.
	entry := models.BotEntry{GameMode: models.GameModeLeague, CompetitionID: league.ID, BotUserID: id, JoinAt: time.Now().UTC().Truncate(time.Microsecond)}
	plan := store.BotPlan{
		Allocation: models.BotAllocation{GameMode: models.GameModeLeague, CompetitionID: league.ID, TargetCount: 1, UpdatedBy: "test", UpdatedAt: time.Now().UTC()},
		NewBots:    []models.User{bot},
		Add:        []models.BotEntry{entry},
	}
	if err := repo.ApplyPlan(context.Background(), plan); err != nil {
		t.Fatalf("seed plan: %v", err)
	}
	t.Cleanup(func() {
		db.Exec("DELETE FROM league_participants WHERE league_id = ?", league.ID)
		db.Exec("DELETE FROM bot_allocations WHERE competition_id = ?", league.ID)
		db.Exec("DELETE FROM users WHERE privy_user_id = ?", id)
	})
	return league, entry
}

func botParticipant(league models.League, entry models.BotEntry) models.LeagueParticipant {
	return models.LeagueParticipant{
		LeagueID: league.ID, UserID: entry.BotUserID, JoinedAt: time.Now().UTC(),
		Captain: "bitcoin", Players: pgarray.StringArray{}, Reserves: pgarray.StringArray{},
		WalletAddress: models.BotWalletAddress(entry.BotUserID), ScoringVersion: 2,
	}
}

func participantCount(t *testing.T, db *gorm.DB, league models.League) int64 {
	t.Helper()
	var n int64
	if err := db.Model(&models.LeagueParticipant{}).Where("league_id = ?", league.ID).Count(&n).Error; err != nil {
		t.Fatal(err)
	}
	return n
}

func removePlan(league models.League, entry models.BotEntry, expected int, removeJoined bool) store.BotPlan {
	return store.BotPlan{
		Allocation:      models.BotAllocation{GameMode: models.GameModeLeague, CompetitionID: league.ID, TargetCount: 0, UpdatedBy: "test", UpdatedAt: time.Now().UTC()},
		Remove:          []models.BotEntry{entry},
		ExpectedEntries: expected,
		RemoveJoined:    removeJoined,
	}
}

// The tick read the entry, then the operator removed it, then the tick wrote
// the join. The bot must not enter the league.
func TestBotJoinAfterRemovalWritesNothing(t *testing.T) {
	repo, db := botRepo(t)
	ctx := context.Background()
	league, entry := botFixture(t, db, repo)

	if err := repo.ApplyPlan(ctx, removePlan(league, entry, 1, true)); err != nil {
		t.Fatalf("remove: %v", err)
	}
	if err := repo.JoinLeague(ctx, entry, botParticipant(league, entry), time.Now().UTC()); err != nil {
		t.Fatalf("join: %v", err)
	}
	if n := participantCount(t, db, league); n != 0 {
		t.Fatalf("participants = %d, want 0: a removed bot joined", n)
	}
}

// The operator read the entry as planned, then the tick joined it, then the
// removal ran. The removal must take the participant row too.
func TestBotRemovalAfterJoinTakesTheParticipant(t *testing.T) {
	repo, db := botRepo(t)
	ctx := context.Background()
	league, entry := botFixture(t, db, repo)

	if err := repo.JoinLeague(ctx, entry, botParticipant(league, entry), time.Now().UTC()); err != nil {
		t.Fatalf("join: %v", err)
	}
	if n := participantCount(t, db, league); n != 1 {
		t.Fatalf("participants after join = %d, want 1", n)
	}
	// entry is the operator's stale copy: JoinedAt is still nil.
	if err := repo.ApplyPlan(ctx, removePlan(league, entry, 1, true)); err != nil {
		t.Fatalf("remove: %v", err)
	}
	if n := participantCount(t, db, league); n != 0 {
		t.Fatalf("participants = %d, want 0: the bot stayed with no entry", n)
	}
}

// After the start a joined bot stays. A removal planned from a stale read
// that would take a bot that has joined since is refused whole.
func TestBotRemovalOfAJoinedBotAfterTheStartIsStale(t *testing.T) {
	repo, db := botRepo(t)
	ctx := context.Background()
	league, entry := botFixture(t, db, repo)

	if err := repo.JoinLeague(ctx, entry, botParticipant(league, entry), time.Now().UTC()); err != nil {
		t.Fatalf("join: %v", err)
	}
	err := repo.ApplyPlan(ctx, removePlan(league, entry, 1, false))
	if !errors.Is(err, store.ErrBotPlanStale) {
		t.Fatalf("remove = %v, want ErrBotPlanStale", err)
	}
	entries, err := repo.Entries(ctx, models.GameModeLeague, league.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || participantCount(t, db, league) != 1 {
		t.Fatalf("entries = %d, participants = %d, want 1 and 1", len(entries), participantCount(t, db, league))
	}
}

// The tick read an entry. Then the operator removed the bot and added it
// again with a later join time. The old read must not join the new entry.
func TestBotJoinFromAnOldReadSkipsTheReplacementEntry(t *testing.T) {
	repo, db := botRepo(t)
	ctx := context.Background()
	league, entry := botFixture(t, db, repo)

	if err := repo.ApplyPlan(ctx, removePlan(league, entry, 1, true)); err != nil {
		t.Fatalf("remove: %v", err)
	}
	later := entry
	later.JoinAt = entry.JoinAt.Add(time.Hour)
	readd := store.BotPlan{
		Allocation: models.BotAllocation{GameMode: models.GameModeLeague, CompetitionID: league.ID, TargetCount: 1, UpdatedBy: "test", UpdatedAt: time.Now().UTC()},
		Add:        []models.BotEntry{later},
	}
	if err := repo.ApplyPlan(ctx, readd); err != nil {
		t.Fatalf("re-add: %v", err)
	}
	if err := repo.JoinLeague(ctx, entry, botParticipant(league, entry), time.Now().UTC()); err != nil {
		t.Fatalf("join: %v", err)
	}
	if n := participantCount(t, db, league); n != 0 {
		t.Fatalf("participants = %d, want 0: the bot joined before its new time", n)
	}
}

// Two saves from one read must not both add bots.
func TestBotPlanFromAStaleCountIsRefused(t *testing.T) {
	repo, db := botRepo(t)
	ctx := context.Background()
	league, _ := botFixture(t, db, repo)

	plan := store.BotPlan{
		Allocation:      models.BotAllocation{GameMode: models.GameModeLeague, CompetitionID: league.ID, TargetCount: 2, UpdatedBy: "test", UpdatedAt: time.Now().UTC()},
		ExpectedEntries: 0,
	}
	if err := repo.ApplyPlan(ctx, plan); !errors.Is(err, store.ErrBotPlanStale) {
		t.Fatalf("ApplyPlan = %v, want ErrBotPlanStale", err)
	}
	alloc, _, err := repo.GetAllocation(ctx, models.GameModeLeague, league.ID)
	if err != nil {
		t.Fatal(err)
	}
	if alloc.TargetCount != 1 {
		t.Fatalf("target = %d, want 1: a refused plan changed the allocation", alloc.TargetCount)
	}
}
