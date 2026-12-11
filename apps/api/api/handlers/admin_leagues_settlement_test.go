package handlers

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

type fakeAdminSettlementRepo struct {
	store.SettlementRepo
	list   *models.SettlementList
	leaves []models.SettlementLeaf
}

func (r *fakeAdminSettlementRepo) GetList(context.Context, models.LeagueID) (*models.SettlementList, error) {
	return r.list, nil
}

func (r *fakeAdminSettlementRepo) Leaves(context.Context, models.LeagueID) ([]models.SettlementLeaf, error) {
	return r.leaves, nil
}

type settledLeaguesStore struct {
	store.Store
	settlement *fakeAdminSettlementRepo
}

func (s settledLeaguesStore) Settlement() store.SettlementRepo { return s.settlement }

func settledLeagueApp(kind uint8, leaves []models.SettlementLeaf) (*App, models.League) {
	const deployment = "lfd1_solana_admin"
	league := models.League{ID: models.LeagueID(uuid.New()), DeploymentID: deployment, NativeLeagueReference: make([]byte, 32)}
	published := "5publish"
	app := &App{store: settledLeaguesStore{settlement: &fakeAdminSettlementRepo{
		list: &models.SettlementList{LeagueID: league.ID, Kind: kind, PublishTx: &published}, leaves: leaves,
	}}, TokenDecimals: 18}
	app.ConfigureChains(ChainConfig{Store: &fakeChainStore{deployment: deployment}})
	return app, league
}

// A Solana or Merkle league pays from its settlement list, not from
// league_rewards, so the admin panel reads the list's leaves.
func TestAdminRewardRowsReadAPublishedPrizeList(t *testing.T) {
	winner := models.UserID("did:privy:winner")
	claimTx := "5claim"
	claimedAt := time.Date(2026, 9, 28, 9, 0, 0, 0, time.UTC)
	app, league := settledLeagueApp(models.SettlementKindPrize, []models.SettlementLeaf{
		{LeafIndex: 0, Account: solanaJoinWallet, Amount: "7000000", ClaimTx: &claimTx, ClaimedAt: &claimedAt},
		{LeafIndex: 1, Account: "7EYnhQoR9YM3N7UoaKRoA44Uy8JeaZV3qyouov87awMs", Amount: "3000000"},
	})
	participants := []models.LeagueParticipant{{UserID: winner, WalletAddress: solanaJoinWallet}}
	rows, bound, err := app.settlementRewardRows(context.Background(), league, participants, map[models.UserID]int{winner: 1})
	if err != nil || !bound {
		t.Fatalf("bound = %t, err = %v", bound, err)
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %+v, want one per leaf", rows)
	}
	first := rows[0]
	if first.UserID != winner || first.Rank == nil || *first.Rank != 1 || first.WalletAddress != solanaJoinWallet ||
		first.Amount != "7000000" || first.AmountDecimal != "7.000000" || !first.Claimed || first.ClaimedTxHash == nil || *first.ClaimedTxHash != claimTx || first.Kind != "prize" {
		t.Fatalf("winner row = %+v", first)
	}
	if rows[1].UserID != "" || rows[1].Claimed || rows[1].Rank != nil {
		t.Fatalf("unmatched leaf row = %+v", rows[1])
	}
}

func TestAdminRewardRowsMarkARefundList(t *testing.T) {
	app, league := settledLeagueApp(models.SettlementKindRefund, []models.SettlementLeaf{{Account: solanaJoinWallet, Amount: "5000000"}})
	rows, _, err := app.settlementRewardRows(context.Background(), league, nil, nil)
	if err != nil || len(rows) != 1 || rows[0].Kind != "refund" {
		t.Fatalf("rows = %+v, err = %v", rows, err)
	}
}

// A legacy league keeps its league_rewards rows.
func TestAdminRewardRowsLeaveALegacyLeagueUnbound(t *testing.T) {
	app := &App{store: settledLeaguesStore{}}
	if _, bound, err := app.settlementRewardRows(context.Background(), models.League{}, nil, nil); err != nil || bound {
		t.Fatalf("legacy league bound = %t, err = %v", bound, err)
	}
}
