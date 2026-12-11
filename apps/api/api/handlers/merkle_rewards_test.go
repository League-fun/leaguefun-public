package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"gorm.io/gorm"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

type historyLeagues struct {
	store.LeagueRepo
	leagues map[models.LeagueID]models.League
}

func (r historyLeagues) GetByID(_ context.Context, id models.LeagueID, _ *models.User) (models.League, error) {
	if league, ok := r.leagues[id]; ok {
		return league, nil
	}
	return models.League{}, gorm.ErrRecordNotFound
}

type historySettlement struct {
	store.SettlementRepo
	lists  map[models.LeagueID]models.SettlementList
	leaves []models.SettlementLeaf
}

func (r historySettlement) PublishedLeaves(context.Context, []string) ([]models.SettlementLeaf, error) {
	return r.leaves, nil
}

func (r historySettlement) GetList(_ context.Context, id models.LeagueID) (*models.SettlementList, error) {
	list, ok := r.lists[id]
	if !ok {
		return nil, nil
	}
	return &list, nil
}

type historyRewards struct {
	store.RewardRepo
	rows []models.LeagueReward
}

func (r historyRewards) ListByUserID(context.Context, models.UserID) ([]models.LeagueReward, error) {
	return r.rows, nil
}

type historyStore struct {
	store.Store
	leagues    historyLeagues
	settlement historySettlement
	rewards    historyRewards
}

func (s historyStore) League() store.LeagueRepo         { return s.leagues }
func (s historyStore) Settlement() store.SettlementRepo { return s.settlement }
func (s historyStore) Reward() store.RewardRepo         { return s.rewards }
func (s historyStore) IsErrNotFound(err error) bool     { return err == gorm.ErrRecordNotFound }

// The reward history lists what each chain paid the caller, prizes and
// refunds alike, with the chain that paid it.
func TestRewardHistoryListsPrizesAndRefundsWithTheirChain(t *testing.T) {
	gin.SetMode(gin.TestMode)
	const deployment = "lfd1_solana_history"
	won, cancelled := models.LeagueID(uuid.New()), models.LeagueID(uuid.New())
	published, claimTx := "5publish", "5claim"
	claimedAt := time.Date(2026, 9, 28, 9, 0, 0, 0, time.UTC)
	baseWallet := "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed"
	st := historyStore{
		leagues: historyLeagues{leagues: map[models.LeagueID]models.League{
			won:       {ID: won, DeploymentID: deployment, NativeLeagueReference: make([]byte, 32)},
			cancelled: {ID: cancelled, DeploymentID: deployment, NativeLeagueReference: make([]byte, 32)},
		}},
		settlement: historySettlement{
			lists: map[models.LeagueID]models.SettlementList{
				won:       {LeagueID: won, Kind: models.SettlementKindPrize, PublishTx: &published},
				cancelled: {LeagueID: cancelled, Kind: models.SettlementKindRefund, PublishTx: &published},
			},
			leaves: []models.SettlementLeaf{
				{LeagueID: won, Account: solanaJoinWallet, Amount: "7000000", ClaimTx: &claimTx, ClaimedAt: &claimedAt},
				{LeagueID: cancelled, Account: solanaJoinWallet, Amount: "5000000", LeafIndex: 3},
			},
		},
		rewards: historyRewards{rows: []models.LeagueReward{{LeagueID: models.LeagueID(uuid.New()), WalletAddress: baseWallet, AmountUSDT: "1000000"}}},
	}
	sponsor, _ := parseJoinWallet(chainidentity.FamilySolana, solanaJoinWallet)
	app := &App{store: st, TokenDecimals: 6, ChainID: 8453}
	app.ConfigureChains(ChainConfig{Store: &fakeChainStore{deployment: deployment, wallet: sponsor.bytes}})

	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	c.Request = httptest.NewRequest(http.MethodGet, "/users/self/rewards", nil)
	c.Set("user_id", "did:privy:history")
	c.Set("user", models.User{PrivyUserID: "did:privy:history"})
	app.HandleListSelfRewards(c)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status %d: %s", recorder.Code, recorder.Body)
	}
	var rows []apimodels.RewardResponse
	if err := json.Unmarshal(recorder.Body.Bytes(), &rows); err != nil {
		t.Fatal(err)
	}
	if len(rows) != 3 {
		t.Fatalf("rows = %+v, want the legacy prize, the Solana prize, and the refund", rows)
	}
	legacy, prize, refund := rows[0], rows[1], rows[2]
	if legacy.Chain != "eip155:8453" || legacy.Kind != "prize" {
		t.Fatalf("legacy row = %+v", legacy)
	}
	if prize.Chain != testDevnetChain || prize.Kind != "prize" || !prize.Claimed || prize.WalletAddress != solanaJoinWallet {
		t.Fatalf("prize row = %+v", prize)
	}
	if refund.LeagueID != cancelled || refund.Chain != testDevnetChain || refund.Kind != "refund" || refund.AmountUSDT != "5000000" || refund.Claimed || refund.LeafIndex == nil || *refund.LeafIndex != 3 {
		t.Fatalf("refund row = %+v", refund)
	}
}

// A cancelled league has no prizes, so its prize read is settled with nothing
// won rather than pending forever.
func TestMerkleRewardOfACancelledLeagueIsSettledWithNoPrize(t *testing.T) {
	const deployment = "lfd1_solana_cancelled"
	league := models.League{ID: models.LeagueID(uuid.New()), DeploymentID: deployment, NativeLeagueReference: make([]byte, 32)}
	published := "5publish"
	app := &App{store: historyStore{settlement: historySettlement{lists: map[models.LeagueID]models.SettlementList{
		league.ID: {LeagueID: league.ID, Kind: models.SettlementKindRefund, PublishTx: &published},
	}}}}
	app.ConfigureChains(ChainConfig{Store: &fakeChainStore{deployment: deployment}})
	state, bound, err := app.merkleReward(context.Background(), league, "did:privy:cancelled")
	if err != nil || !bound || !state.published || state.reward != nil {
		t.Fatalf("state = %+v, bound = %t, err = %v", state, bound, err)
	}
}
