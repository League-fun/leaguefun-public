package handlers

import (
	"context"
	"net/http"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// HandleGetNextMatch returns the authenticated user's next pending match in a
// league.
//
//	200 — pending match exists, or the caller has the bye in the pending
//	      round (NextMatchResponse JSON, `bye` says which)
//	204 — no pending round: league not yet in_progress, league ended, or all
//	      rounds played. Empty body; the frontend keys off the status code.
//	400 — invalid league_id UUID
//	401 — unauthenticated (defensive; mw.Authenticated() guarantees this)
//	403 — caller is not a participant of this league
//	404 — league not found, or not visible to the caller
//
// The opponent's per-league wallet_address comes from the
// GetNextPendingForUser projection, so there is no extra query.
func (app *App) HandleGetNextMatch(c *gin.Context) {
	leagueId, ok := parseLeagueID(c)
	if !ok {
		return
	}

	// Unreachable behind mw.Authenticated(); defensive.
	userId, ok := authUserID(c)
	if !ok {
		return
	}

	// The user mw.Authenticated already loaded serves the visibility predicate,
	// saving a round-trip on this polled endpoint.
	u := c.MustGet("user").(models.User)

	// An outsider on a private league gets 404 from the visibility predicate; the
	// 403 below is only for visible-but-not-joined.
	if _, ok := app.fetchVisibleLeague(c, models.LeagueID(leagueId), &u); !ok {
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

	next, err := app.store.Match().GetNextPendingForUser(c.Request.Context(), models.LeagueID(leagueId), userId)
	if err != nil {
		if !app.store.IsErrNotFound(err) {
			c.Error(err)
			return
		}
		bye, found, err := app.pendingBye(c.Request.Context(), models.LeagueID(leagueId), userId)
		if err != nil {
			c.Error(err)
			return
		}
		if !found {
			// Empty body; the frontend keys off the status code.
			c.Status(http.StatusNoContent)
			return
		}
		c.JSON(http.StatusOK, bye)
		return
	}

	c.JSON(http.StatusOK, apimodels.NextMatchResponse{
		RoundNumber: next.Match.RoundNumber,
		MatchTime:   next.Match.MatchTime,
		Opponent: &apimodels.NextMatchOpponent{
			UserID:        next.Opponent.UserID,
			WalletAddress: wallet.Checksum(next.OpponentWalletAddress),
			PfpIndex:      next.OpponentPfpIndex,
			Captain:       next.Opponent.Captain,
			Players:       coinsOrEmpty(next.Opponent.Players),
			// coinsOrEmpty keeps the opponent's Down set `[]` rather than
			// `null` on the wire.
			ShortCoins: coinsOrEmpty(next.Opponent.ShortCoins),
		},
	})
}

// pendingBye reports the caller's bye in the league's pending round. The
// matchmaker writes no row for the bye until the round resolves, so the bye is
// derived the way resolveRound derives it: the participant the round did not
// pair.
//
// It is a bye only when exactly one participant is unpaired. More than one
// means the matchmaker is still writing the round's pairs, one transaction
// each, or a player joined after pairing; resolveRound gives one of them the
// bye and the rest nothing.
func (app *App) pendingBye(ctx context.Context, leagueID models.LeagueID, userID models.UserID) (apimodels.NextMatchResponse, bool, error) {
	matches := app.store.Match()
	round, err := matches.GetLowestPendingRound(ctx, leagueID)
	if err != nil || round == 0 {
		return apimodels.NextMatchResponse{}, false, err
	}
	// A pair resolved before a scheduler failure leaves its players out of the
	// pending rows, but not out of this map.
	paired, err := matches.GetOpponentsByLeagueAndRound(ctx, leagueID, round)
	if err != nil {
		return apimodels.NextMatchResponse{}, false, err
	}
	if _, ok := paired[userID]; ok {
		return apimodels.NextMatchResponse{}, false, nil
	}
	participants, err := app.store.LeagueParticipant().CountByLeague(ctx, leagueID)
	if err != nil || participants-len(paired) != 1 {
		return apimodels.NextMatchResponse{}, false, err
	}
	pending, err := matches.GetPendingByLeagueAndRound(ctx, leagueID, round)
	if err != nil || len(pending) == 0 {
		return apimodels.NextMatchResponse{}, false, err
	}
	return apimodels.NextMatchResponse{
		RoundNumber: round,
		MatchTime:   pending[0].MatchTime,
		Bye:         true,
	}, true, nil
}
