package main

import (
	"context"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
)

// emptyLeagueStore is an ended league that nobody joined.
type emptyLeagueStore struct {
	store.Store
	listReads int
}

func (s *emptyLeagueStore) Leaderboard() store.LeaderboardRepo { return emptyLeaderboard{} }
func (s *emptyLeagueStore) XP() store.XPRepo                   { panic("XP") }
func (s *emptyLeagueStore) Match() store.MatchRepo             { return emptyMatches{} }
func (s *emptyLeagueStore) LeagueParticipant() store.LeagueParticipantRepo {
	return emptyParticipants{}
}
func (s *emptyLeagueStore) Settlement() store.SettlementRepo { return emptySettlement{s: s} }

type emptyLeaderboard struct{ store.LeaderboardRepo }

func (emptyLeaderboard) ExistsByLeagueID(context.Context, models.LeagueID) (bool, error) {
	return false, nil
}

type emptyMatches struct{ store.MatchRepo }

func (emptyMatches) GetLowestPendingRound(context.Context, models.LeagueID) (int, error) {
	return 0, nil
}
func (emptyMatches) GetUserTotalPoints(context.Context, models.LeagueID) (map[models.UserID]float32, error) {
	return nil, nil
}

type emptyParticipants struct{ store.LeagueParticipantRepo }

func (emptyParticipants) ListByLeague(context.Context, models.LeagueID) ([]models.LeagueParticipant, error) {
	return nil, nil
}

type emptySettlement struct {
	store.SettlementRepo
	s *emptyLeagueStore
}

func (r emptySettlement) GetList(context.Context, models.LeagueID) (*models.SettlementList, error) {
	r.s.listReads++
	tx := "0xpublished"
	return &models.SettlementList{PublishTx: &tx}, nil
}

// A seed or a sponsorship can fund a Merkle league nobody joined. The league
// still reaches its publish step, where the empty list releases the pool.
func TestMerkleLeagueWithNoParticipantsReachesItsPublish(t *testing.T) {
	resetIngestion(t)
	s := &emptyLeagueStore{}
	merkle := models.SettlementModeMerkle
	end := time.Unix(1_800_000_000, 0)
	league := models.League{ID: uuid.New(), SettlementMode: &merkle, EnrollmentEnd: end}
	if err := buildLeagueLeaderboard(context.Background(), s, nil, nil, league); err != nil {
		t.Fatal(err)
	}
	if s.listReads != 0 {
		t.Fatal("the league reached its publish step before its reader covered its enrollment end")
	}
	markIngested(baseReader, end.Add(time.Second))
	if err := buildLeagueLeaderboard(context.Background(), s, nil, nil, league); err != nil {
		t.Fatal(err)
	}
	if s.listReads != 1 {
		t.Fatalf("settlement list read %d times, want the publish step once", s.listReads)
	}
}
