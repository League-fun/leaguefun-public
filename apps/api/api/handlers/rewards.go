package handlers

import (
	"fmt"
	"math/big"
	"net/http"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// HandleGetReward returns the authenticated user's reward state for a league.
//
//	200 — reward row exists for this user (RewardResponse JSON)
//	202 — participant, but the league has no rewards yet
//	204 — participant, league has rewards, none for this user
//	403 — not a participant of this league
//	404 — league not found, or not visible to the caller
//
// 202 and 204 carry an empty body; the frontend keys off the status code.
func (app *App) HandleGetReward(c *gin.Context) {
	leagueId, ok := parseLeagueID(c)
	if !ok {
		return
	}

	// Unreachable behind mw.Authenticated(); defensive.
	userId, ok := authUserID(c)
	if !ok {
		return
	}

	// The user mw.Authenticated already loaded serves the visibility predicate.
	u := c.MustGet("user").(models.User)

	// An outsider on a private league gets 404 from the visibility predicate; the
	// 403 below is only for visible-but-not-joined.
	league, ok := app.fetchVisibleLeague(c, models.LeagueID(leagueId), &u)
	if !ok {
		return
	}

	participates, err := app.store.LeagueParticipant().Exists(c.Request.Context(), models.LeagueID(leagueId), userId)
	if err != nil {
		c.Error(err)
		return
	}
	if !participates {
		c.JSON(http.StatusForbidden, gin.H{"error": "Not a participant of this league"})
		return
	}

	// A Merkle or Solana league pays from its published prize archive, not from
	// league_rewards rows.
	if app.chainStore() != nil {
		state, bound, err := app.merkleReward(c.Request.Context(), league, userId)
		if err != nil {
			c.Error(err)
			return
		}
		if bound {
			respondMerkleReward(c, state)
			return
		}
	}

	reward, err := app.store.Reward().GetByLeagueAndUser(c.Request.Context(), models.LeagueID(leagueId), userId)
	if err == nil {
		c.JSON(http.StatusOK, apimodels.RewardResponse{
			LeagueID:          models.LeagueID(leagueId),
			UserID:            reward.UserID,
			WalletAddress:     wallet.Checksum(reward.WalletAddress),
			AmountBps:         reward.AmountBps,
			AmountUSDT:        reward.AmountUSDT,
			AmountUSDTDecimal: formatAtomicAsDecimal(reward.AmountUSDT, app.TokenDecimals),
			Claimed:           reward.Claimed,
			ClaimedAt:         reward.ClaimedAt,
			ClaimedTxHash:     reward.ClaimedTxHash,
			Chain:             app.baseChainKey(),
			Kind:              "prize",
		})
		return
	}
	if !app.store.IsErrNotFound(err) {
		c.Error(err)
		return
	}

	distributed, err := app.store.Reward().ExistsByLeagueID(c.Request.Context(), models.LeagueID(leagueId))
	if err != nil {
		c.Error(err)
		return
	}
	if !distributed {
		// Not yet distributed.
		c.Status(http.StatusAccepted)
		return
	}
	// Distributed, but no row for this user.
	c.Status(http.StatusNoContent)
}

// HandleListSelfRewards implements GET /users/self/rewards: the user's reward
// history across every league, claimed and unclaimed, ordered by created_at
// DESC.
//
// Always 200, with [] when there are none: a list endpoint has nothing to 404
// against, and no participation gate is needed because the query is keyed on
// the authenticated user_id.
func (app *App) HandleListSelfRewards(c *gin.Context) {
	// Unreachable behind mw.Authenticated(); defensive.
	userId, ok := authUserID(c)
	if !ok {
		return
	}

	rewards, err := app.store.Reward().ListByUserID(c.Request.Context(), userId)
	if err != nil {
		c.Error(err)
		return
	}

	out := make([]apimodels.RewardResponse, 0, len(rewards))
	for _, r := range rewards {
		out = append(out, apimodels.RewardResponse{
			LeagueID:          r.LeagueID,
			UserID:            r.UserID,
			WalletAddress:     wallet.Checksum(r.WalletAddress),
			AmountBps:         r.AmountBps,
			AmountUSDT:        r.AmountUSDT,
			AmountUSDTDecimal: formatAtomicAsDecimal(r.AmountUSDT, app.TokenDecimals),
			Claimed:           r.Claimed,
			ClaimedAt:         r.ClaimedAt,
			ClaimedTxHash:     r.ClaimedTxHash,
			Chain:             app.baseChainKey(),
			Kind:              "prize",
		})
	}

	merkle, err := app.merkleRewardRows(c.Request.Context(), c.MustGet("user").(models.User))
	if err != nil {
		c.Error(err)
		return
	}
	out = append(out, merkle...)

	c.JSON(http.StatusOK, out)
}

// formatAtomicAsDecimal converts an atomic-units string ("1234567") to a
// decimal string ("1.234567") with *big.Int: amounts are uint256-sized, and
// float precision is lost above 2^53.
//
// Returns the raw string on parse failure, which cannot happen for a column
// guarded by NUMERIC(78,0).
func formatAtomicAsDecimal(atomic string, decimals uint8) string {
	n, ok := new(big.Int).SetString(atomic, 10)
	if !ok {
		return atomic
	}
	if decimals == 0 {
		return n.String()
	}
	divisor := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(decimals)), nil)
	quo, rem := new(big.Int).QuoRem(n, divisor, new(big.Int))
	fracStr := rem.String()
	for len(fracStr) < int(decimals) {
		fracStr = "0" + fracStr
	}
	return quo.String() + "." + fracStr
}

// baseChainKey is the CAIP-2 key of this API's Base chain, which pays every
// league_rewards row. Empty when no chain ID is configured.
func (app *App) baseChainKey() string {
	if app.ChainID <= 0 {
		return ""
	}
	return fmt.Sprintf("eip155:%d", app.ChainID)
}
