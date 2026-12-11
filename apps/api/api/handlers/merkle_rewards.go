package handlers

import (
	"context"
	"errors"
	"log/slog"
	"net/http"

	"github.com/ethereum/go-ethereum/common"
	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// merkleRewardState is what a deployment-bound league owes the caller as a
// prize: pending before the publication, then the caller's leaf or none.
type merkleRewardState struct {
	published bool
	reward    *apimodels.RewardResponse
}

// merkleReward reads the caller's prize in a Merkle or Solana league from the
// stored prize list. bound is false for a legacy league, which keeps its
// league_rewards rows.
func (app *App) merkleReward(ctx context.Context, league models.League, userID models.UserID) (merkleRewardState, bool, error) {
	route, bound, err := app.routeLeague(ctx, league)
	if errors.Is(err, errSettlementModeUnknown) {
		return merkleRewardState{}, false, nil
	}
	if err != nil || !bound {
		return merkleRewardState{}, false, err
	}
	list, err := app.store.Settlement().GetList(ctx, league.ID)
	if err != nil || list == nil || list.PublishTx == nil {
		return merkleRewardState{}, true, err
	}
	state := merkleRewardState{published: true}
	// A cancelled league's refund list pays no prize.
	if list.Kind != models.SettlementKindPrize {
		return state, true, nil
	}
	applications, err := app.chainStore().UserLeagueApplications(ctx, userID)
	if err != nil {
		return merkleRewardState{}, true, err
	}
	leaves, err := app.store.Settlement().Leaves(ctx, league.ID)
	if err != nil {
		return merkleRewardState{}, true, err
	}
	for _, application := range applications {
		if application.LeagueID != league.ID || application.DeploymentID != route.deployment {
			continue
		}
		w, valid := parseJoinWallet(route.family, application.WalletAddress)
		if !valid {
			continue
		}
		for _, leaf := range leaves {
			if leaf.Account == w.text {
				state.reward = app.leafReward(league, route, userID, w, leaf, list.Kind)
				return state, true, nil
			}
		}
	}
	return state, true, nil
}

// leafReward is one leaf of a published list as a reward row.
func (app *App) leafReward(league models.League, route chainRoute, userID models.UserID, w joinWallet, leaf models.SettlementLeaf, kind uint8) *apimodels.RewardResponse {
	decimals := app.TokenDecimals
	address := w.text
	if route.family == chainidentity.FamilySolana {
		decimals = solanaPaymentDecimals
	} else {
		address = common.BytesToAddress(w.bytes).Hex()
	}
	index := leaf.LeafIndex
	rewardKind := "prize"
	if kind == models.SettlementKindRefund {
		rewardKind = "refund"
	}
	return &apimodels.RewardResponse{
		LeagueID: league.ID, UserID: userID, WalletAddress: address, AmountUSDT: leaf.Amount,
		AmountUSDTDecimal: formatAtomicAsDecimal(leaf.Amount, decimals),
		Claimed:           leaf.ClaimTx != nil, ClaimedAt: leaf.ClaimedAt, ClaimedTxHash: leaf.ClaimTx,
		Chain: route.chain.key, Kind: rewardKind, LeafIndex: &index,
	}
}

// merkleRewardRows lists every leaf of a published prize or refund list that
// pays one of the caller's wallets, claimed or not. It reads the same wallets
// as the claims endpoint, so a refund a sponsor claimed stays in the history.
func (app *App) merkleRewardRows(ctx context.Context, user models.User) ([]apimodels.RewardResponse, error) {
	if app.chainStore() == nil {
		return nil, nil
	}
	wallets, err := app.claimAccounts(ctx, user)
	if err != nil {
		return nil, err
	}
	leaves, err := app.store.Settlement().PublishedLeaves(ctx, wallets.accounts)
	if err != nil {
		return nil, err
	}
	leaves = wallets.owned(leaves)
	var rows []apimodels.RewardResponse
	for start := 0; start < len(leaves); {
		end := start
		for end < len(leaves) && leaves[end].LeagueID == leaves[start].LeagueID {
			end++
		}
		leagueRows, err := app.leagueRewardRows(ctx, user.PrivyUserID, leaves[start:end])
		if err != nil {
			// One unreadable league must not hide the rest of the history.
			slog.Error("read a settlement list for the reward history", "league", leaves[start].LeagueID, "err", err)
		}
		rows = append(rows, leagueRows...)
		start = end
	}
	return rows, nil
}

// leagueRewardRows turns one league's leaves into reward rows.
func (app *App) leagueRewardRows(ctx context.Context, userID models.UserID, leaves []models.SettlementLeaf) ([]apimodels.RewardResponse, error) {
	league, err := app.store.League().GetByID(ctx, leaves[0].LeagueID, nil)
	if app.store.IsErrNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	route, bound, err := app.routeLeague(ctx, league)
	if errors.Is(err, errSettlementModeUnknown) {
		return nil, nil
	}
	if err != nil || !bound {
		return nil, err
	}
	list, err := app.store.Settlement().GetList(ctx, league.ID)
	if err != nil || list == nil {
		return nil, err
	}
	rows := make([]apimodels.RewardResponse, 0, len(leaves))
	for _, leaf := range leaves {
		w, valid := parseJoinWallet(route.family, leaf.Account)
		if !valid {
			continue
		}
		rows = append(rows, *app.leafReward(league, route, userID, w, leaf, list.Kind))
	}
	return rows, nil
}

// respondMerkleReward answers as the legacy rows do: 202 before the prize
// list is published, 200 with the caller's leaf, 204 when none.
func respondMerkleReward(c *gin.Context, state merkleRewardState) {
	switch {
	case !state.published:
		c.Status(http.StatusAccepted)
	case state.reward == nil:
		c.Status(http.StatusNoContent)
	default:
		c.JSON(http.StatusOK, *state.reward)
	}
}
