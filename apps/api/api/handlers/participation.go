package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"math/big"
	"net/http"
	"sort"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/atomicallocation"
	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/leaderboard"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
)

// sanitizeFloat64 passes a MatchParticipant.Score pointer through, so nil (not
// yet resolved) reaches the JSON response as null instead of a misleading 0.0
// for a match nobody has played. NaN and ±Inf become 0 because encoding/json
// rejects them, and such a row is resolved but corrupt rather than pending, so
// it stays a number. A non-nil NaN means a missing scoring baseline —
// pkg/leaderboard/score.go is where that is decided.
func sanitizeFloat64(p *float64) *float64 {
	if p == nil {
		return nil
	}
	if v := *p; math.IsNaN(v) || math.IsInf(v, 0) {
		zero := 0.0
		return &zero
	}
	return p
}

// sanitizeFloat32 is sanitizeFloat64's counterpart for MatchParticipant.Points.
func sanitizeFloat32(p *float32) *float32 {
	if p == nil {
		return nil
	}
	if v := *p; math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
		zero := float32(0)
		return &zero
	}
	return p
}

// buildMatchesFromResolved converts resolved matches into ApiMatch values, with
// the requesting user's participant row first.
func (app *App) buildMatchesFromResolved(ctx context.Context, user models.UserID, matches []models.Match) ([]apimodels.ApiMatch, error) {
	out := []apimodels.ApiMatch{}
	for _, match := range matches {
		participants, err := app.store.Match().GetParticipants(ctx, match.ID)
		if err != nil {
			return nil, err
		}

		// Score, Points and IsAutomaticWin are NULL on a pending row, and stay
		// pointers into the JSON response so the client reads null, not 0.0.
		isAutoWin := match.IsAutomaticWin != nil && *match.IsAutomaticWin

		// The requesting user goes first so the client can render "you vs them".
		if !isAutoWin && len(participants) > 1 && participants[0].UserID != user {
			participants[0], participants[1] = participants[1], participants[0]
		}

		outMatch := apimodels.ApiMatch{
			Captain: participants[0].Captain,
			Players: participants[0].Players,
			// The match row's own set: starter-only, and always the set for
			// the lineup beside it.
			ShortCoins: coinsOrEmpty(participants[0].ShortCoins),
			Score:      sanitizeFloat64(participants[0].Score),
			Points:     sanitizeFloat32(participants[0].Points),
			Time:       match.MatchTime,
		}

		if isAutoWin {
			out = append(out, outMatch)
			continue
		}

		if len(participants) < 2 {
			// Unpaired participant, so there is no enemy yet.
			out = append(out, outMatch)
			continue
		}

		enemy, err := app.store.User().GetByPrivyID(ctx, participants[1].UserID)
		if err != nil {
			return nil, err
		}

		outMatch.Enemy = &apimodels.ApiMatchEnemy{
			Id:         participants[1].UserID,
			Username:   enemy.Username,
			PfpIndex:   enemy.PfpIndex,
			Captain:    participants[1].Captain,
			Players:    participants[1].Players,
			ShortCoins: coinsOrEmpty(participants[1].ShortCoins),
			Score:      sanitizeFloat64(participants[1].Score),
			Points:     sanitizeFloat32(participants[1].Points),
		}

		out = append(out, outMatch)
	}
	return out, nil
}

// buildMatchFromNextPending converts a store.NextPendingMatch into an ApiMatch.
func (app *App) buildMatchFromNextPending(ctx context.Context, npm store.NextPendingMatch) (apimodels.ApiMatch, error) {
	outMatch := apimodels.ApiMatch{
		Captain:    npm.Self.Captain,
		Players:    npm.Self.Players,
		ShortCoins: coinsOrEmpty(npm.Self.ShortCoins),
		Score:      sanitizeFloat64(npm.Self.Score),
		Points:     sanitizeFloat32(npm.Self.Points),
		Time:       npm.Match.MatchTime,
	}

	isAutoWin := npm.Match.IsAutomaticWin != nil && *npm.Match.IsAutomaticWin
	if isAutoWin {
		return outMatch, nil
	}

	if npm.Opponent.UserID != "" {
		enemy, err := app.store.User().GetByPrivyID(ctx, npm.Opponent.UserID)
		if err != nil {
			return apimodels.ApiMatch{}, err
		}
		outMatch.Enemy = &apimodels.ApiMatchEnemy{
			Id:         npm.Opponent.UserID,
			Username:   enemy.Username,
			PfpIndex:   enemy.PfpIndex,
			Captain:    npm.Opponent.Captain,
			Players:    npm.Opponent.Players,
			ShortCoins: coinsOrEmpty(npm.Opponent.ShortCoins),
			Score:      sanitizeFloat64(npm.Opponent.Score),
			Points:     sanitizeFloat32(npm.Opponent.Points),
		}
	}

	return outMatch, nil
}

// getMatchData returns a user's match history in a league, bounded to resolved
// matches plus the one next pending round. Returning every scheduled round
// instead would put hundreds of future matches in the response.
func (app *App) getMatchData(ctx context.Context, user models.UserID, league models.LeagueID) ([]apimodels.ApiMatch, error) {
	resolved, err := app.store.Match().GetResolvedByLeagueAndUser(ctx, league, user)
	if err != nil {
		return nil, err
	}

	out, err := app.buildMatchesFromResolved(ctx, user, resolved)
	if err != nil {
		return nil, err
	}

	// Not found means no pending round, which is a no-op.
	npm, err := app.store.Match().GetNextPendingForUser(ctx, league, user)
	if err != nil && !app.store.IsErrNotFound(err) {
		return nil, err
	}
	if err == nil {
		pendingMatch, err := app.buildMatchFromNextPending(ctx, npm)
		if err != nil {
			return nil, err
		}
		out = append(out, pendingMatch)
	}

	return out, nil
}

// isTeamOwner says whether the viewer owns the team being served. viewerID is
// the raw authenticated DID, empty when unauthenticated; targetID is the team
// owner. An empty viewerID is rejected explicitly, so an anonymous caller
// cannot match a malformed empty targetID.
//
// Both bench-revealing fields gate on this one call: spelling the predicate
// twice is how the reserves gate and the short_coins gate drift apart.
func isTeamOwner(viewerID, targetID string) bool {
	return viewerID != "" && viewerID == targetID
}

// visibleReserves reveals a participation's reserves to the team's owner only.
// Reserves are the hidden substitute coins, money-relevant in super-subs custom
// leagues, and no other endpoint exposes them, so serving them here would leak a
// competitor's bench.
//
// A non-owner gets nil, which `json:"reserves,omitempty"` drops, so key
// presence does not leak that a bench exists either.
func visibleReserves(viewerID, targetID string, reserves pgarray.StringArray) []models.CoinID {
	if !isTeamOwner(viewerID, targetID) {
		return nil
	}
	return reserves
}

// coinsOrEmpty returns a non-nil slice so the field serializes as `[]`, never
// `null`: every client asks "does this set contain the coin", and `null`
// answers that with a crash or a silent false.
func coinsOrEmpty(in []models.CoinID) []models.CoinID {
	if in == nil {
		return []models.CoinID{}
	}
	return in
}

func (app *App) HandleGetTeam(c *gin.Context) {
	leagueId, ok := parseLeagueID(c)
	if !ok {
		return
	}

	targetUid := c.Param("user_id")

	// The raw context user_id: the viewer's DID, or empty on this mw.Optional()
	// route. It is the same value "me" resolves to below, so both spellings
	// behave alike in the reserves ownership check. Not app.resolveViewer, which
	// collapses a valid-token-but-unregistered caller to the anonymous sentinel —
	// right for league visibility, wrong for a per-row owner check.
	viewerVal, authed := c.Get("user_id")
	viewerUID, _ := viewerVal.(string)

	if targetUid == "me" {
		if !authed {
			c.JSON(http.StatusUnauthorized, gin.H{"error": "When user is set to 'me' the request must be authenticated"})
			return
		}

		targetUid = viewerUID
	}

	// An outsider on a private league 404s here, so a nested resource cannot tell
	// them the league exists.
	user, err := app.resolveViewer(c)
	if err != nil {
		c.Error(err)
		return
	}

	if _, ok := app.fetchVisibleLeague(c, models.LeagueID(leagueId), user); !ok {
		return
	}

	participation, err := app.store.LeagueParticipant().GetByLeagueAndUser(c.Request.Context(), models.LeagueID(leagueId), targetUid)
	if app.store.IsErrNotFound(err) {
		c.JSON(http.StatusNotFound, gin.H{"error": "Not participating in this league"})
		return
	} else if err != nil {
		c.Error(err)
		return
	}

	out, err := app.getMatchData(c.Request.Context(), targetUid, leagueId)
	if err != nil {
		c.Error(err)
		return
	}

	// Same ownership gate as visibleReserves: an unfiltered set names a reserve
	// coin and leaks the bench through a second field.
	shortCoins := models.StarterShorts(participation.Captain, participation.Players, participation.ShortCoins)
	if isTeamOwner(viewerUID, targetUid) {
		shortCoins = models.NormalizeShortCoins(participation.ShortCoins)
	}

	c.JSON(http.StatusOK, apimodels.TeamParticipationResponse{
		LeagueId:   participation.LeagueID,
		JoinedAt:   participation.JoinedAt,
		Captain:    participation.Captain,
		Players:    participation.Players,
		Reserves:   visibleReserves(viewerUID, targetUid, participation.Reserves),
		ShortCoins: coinsOrEmpty(shortCoins),
		Matches:    out,
	})
}

// recordsSwapEvents says whether an edit is scored from its own moment.
// Before kickoff nothing has been scored: the edit only replaces the lineup
// and every slot scores from the StartTime baseline. An event stamped before
// StartTime would charge the outgoing coin's pre-league move to the team and
// start the incoming coin from a pre-league price.
func recordsSwapEvents(now, startTime time.Time, changedSlots []int) bool {
	return !now.Before(startTime) && len(changedSlots) > 0
}

// notBeforeEvents returns t, or the latest OccurredAt in events when that is later.
func notBeforeEvents(t time.Time, events []models.SwapEvent) time.Time {
	for _, ev := range events {
		if ev.OccurredAt.After(t) {
			t = ev.OccurredAt
		}
	}
	return t
}

// upgradeScoring moves a version 1 row to version 2 on its first scored swap
// and returns the events the row keeps. Version 1 ignores swap_events and
// scores the row's lineup from kickoff as if no swap ever happened, so it
// would move the captain's x2 across the whole league. Version 2 with no
// events is that same formula, so the upgrade moves no point already scored.
// Events a version 1 row already holds were never scored and would be walked
// by version 2 as segments the row was never scored by, so they are dropped.
// A version 2 row keeps its events.
func upgradeScoring(version int16, existing []models.SwapEvent) (int16, []models.SwapEvent) {
	if version >= 2 {
		return version, existing
	}
	return 2, nil
}

// diffActiveSlots returns the slot indices (0 = captain, 1..4 = players[0..3])
// whose occupant changed, sorted ascending and possibly empty. Reserve slots are
// never inspected, because they do not accumulate score. Comparing occupants
// rather than coin sets is what makes a captain-to-player swap within the active
// set report both slots.
func diffActiveSlots(currentCaptain models.CoinID, currentPlayers []models.CoinID, newCaptain models.CoinID, newPlayers []models.CoinID) []int {
	changed := make([]int, 0, 5)
	if currentCaptain != newCaptain {
		changed = append(changed, 0)
	}
	// Iterate the shorter slice, so a corrupt row cannot panic. The schema pins
	// players to text[4], so production rows always have 4.
	n := len(currentPlayers)
	if len(newPlayers) < n {
		n = len(newPlayers)
	}
	for i := 0; i < n; i++ {
		if currentPlayers[i] != newPlayers[i] {
			changed = append(changed, i+1)
		}
	}
	return changed
}

// slotLabel maps a diffActiveSlots index to its stored label: 0 to "captain",
// 1..4 to "players[0]".."players[3]".
func slotLabel(idx int) string {
	if idx == 0 {
		return "captain"
	}
	return fmt.Sprintf("players[%d]", idx-1)
}

// slotOccupantAt returns the coin in the given slot: 0 is the captain, 1..4 are
// players[idx-1].
func slotOccupantAt(captain models.CoinID, players []models.CoinID, idx int) models.CoinID {
	if idx == 0 {
		return captain
	}
	// diffActiveSlots derives its indices from len(players), so this is
	// unreachable today and guards a caller that passes a mismatched pair.
	if idx-1 >= len(players) {
		return ""
	}
	return players[idx-1]
}

// swapValidationError carries a validation failure out of the UpdateTeamAtomic
// mutate callback, so HandleSwapTeam can map it to an HTTP status after the
// locked transaction rolls back.
type swapValidationError struct {
	status int
	body   gin.H
}

func (e *swapValidationError) Error() string {
	if msg, ok := e.body["error"].(string); ok {
		return msg
	}
	return "swap validation error"
}

func (app *App) HandleSwapTeam(c *gin.Context) {
	user := c.MustGet("user").(models.User)

	leagueId, ok := parseLeagueID(c)
	if !ok {
		return
	}

	var swapRequest apimodels.SwapTeamRequest
	if err := c.ShouldBindJSON(&swapRequest); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	// An outsider on a private league gets 404.
	league, ok := app.fetchVisibleLeague(c, models.LeagueID(leagueId), &user)
	if !ok {
		return
	}

	if app.clock().After(league.EndTime) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "League has ended"})
		return
	}
	leagueEnded := &swapValidationError{http.StatusBadRequest, gin.H{"error": "League has ended"}}

	// This runs inside UpdateTeamAtomic, which holds a FOR UPDATE lock on the
	// participation row throughout. Concurrent swaps from a double click or a
	// second tab would otherwise lose a swap_events entry in the
	// read-modify-write. Validation failures come back as *swapValidationError
	// and get their status after the transaction rolls back.
	mutate := func(current models.LeagueParticipant) (models.LeagueParticipant, error) {
		// The stamp is taken under the lock, so stamps follow commit order. One
		// stamp serves the whole request: the gates and the events cannot land on
		// opposite sides of StartTime or EndTime.
		swappedAt := app.clock()
		if swappedAt.After(league.EndTime) {
			return current, leagueEnded
		}
		if len(swapRequest.Reserves) != len(current.Reserves) {
			return current, &swapValidationError{http.StatusBadRequest, gin.H{"error": "Reserves count must match the original team"}}
		}

		currentTeamSet := make(map[models.CoinID]bool)
		currentTeamSet[current.Captain] = true
		for _, coin := range current.Players {
			currentTeamSet[coin] = true
		}
		for _, coin := range current.Reserves {
			currentTeamSet[coin] = true
		}

		newTeamSet := make(map[models.CoinID]bool)
		newTeamSet[swapRequest.Captain] = true
		for _, coin := range swapRequest.Players {
			newTeamSet[coin] = true
		}
		for _, coin := range swapRequest.Reserves {
			newTeamSet[coin] = true
		}

		// A swap reorders the same coins; it can never introduce a new one.
		if len(currentTeamSet) != len(newTeamSet) {
			return current, &swapValidationError{http.StatusBadRequest, gin.H{"error": "New team contains duplicate coins"}}
		}
		for coin := range newTeamSet {
			if !currentTeamSet[coin] {
				return current, &swapValidationError{http.StatusBadRequest, gin.H{"error": "New team contains coins not in current team"}}
			}
		}

		// models.CoinID aliases string and pgarray.StringArray has underlying type
		// []string, so this cast is a reinterpretation with no copy.
		curPlayers := []string(current.Players)
		newPlayers := []string(swapRequest.Players)
		changedSlots := diffActiveSlots(current.Captain, curPlayers, swapRequest.Captain, newPlayers)

		if recordsSwapEvents(swappedAt, league.StartTime, changedSlots) {
			// Decoded only here: an edit that records nothing must not fail
			// on a column it does not read.
			var events []models.SwapEvent
			if current.SwapEvents != "" {
				if err := json.Unmarshal([]byte(current.SwapEvents), &events); err != nil {
					return current, fmt.Errorf("decode swap_events for league %s user %s: %w", leagueId.String(), user.PrivyUserID, err)
				}
			}
			current.ScoringVersion, events = upgradeScoring(current.ScoringVersion, events)
			// Scoring sorts by OccurredAt, so a stamp behind a stored event (clock
			// skew between API instances) would reorder the history.
			swappedAt = notBeforeEvents(swappedAt, events)
			if swappedAt.After(league.EndTime) {
				return current, leagueEnded
			}
			// Every changed slot needs a swap-moment price for both coins: the
			// outgoing one closes its segment, the incoming one opens the next.
			priceCoinsSet := make(map[models.CoinID]struct{})
			for _, idx := range changedSlots {
				priceCoinsSet[slotOccupantAt(current.Captain, curPlayers, idx)] = struct{}{}     // outgoing
				priceCoinsSet[slotOccupantAt(swapRequest.Captain, newPlayers, idx)] = struct{}{} // incoming
			}
			priceCoins := make([]models.CoinID, 0, len(priceCoinsSet))
			for k := range priceCoinsSet {
				priceCoins = append(priceCoins, k)
			}

			snaps, err := app.store.CoinSnapshot().GetClosestAtOrBefore(c.Request.Context(), priceCoins, swappedAt)
			if err != nil {
				return current, err
			}

			// Check for missing snapshots before mutating state: a zero price
			// corrupts scoring, so either every changed slot has both prices or
			// the whole swap 503s.
			for _, idx := range changedSlots {
				outCoin := slotOccupantAt(current.Captain, curPlayers, idx)
				inCoin := slotOccupantAt(swapRequest.Captain, newPlayers, idx)
				if _, ok := snaps[outCoin]; !ok {
					return current, &swapValidationError{http.StatusServiceUnavailable, gin.H{"error": fmt.Sprintf("no price snapshot available for %s; retry shortly", outCoin)}}
				}
				if _, ok := snaps[inCoin]; !ok {
					return current, &swapValidationError{http.StatusServiceUnavailable, gin.H{"error": fmt.Sprintf("no price snapshot available for %s; retry shortly", inCoin)}}
				}
			}

			// Decode the locked row's events before appending to them.
			// One event per changed slot, carrying both halves of the transition
			// so scoring needs nothing else.
			for _, idx := range changedSlots {
				outCoin := slotOccupantAt(current.Captain, curPlayers, idx)
				inCoin := slotOccupantAt(swapRequest.Captain, newPlayers, idx)
				events = append(events, models.SwapEvent{
					Slot:                  slotLabel(idx),
					IncomingCoinID:        inCoin,
					IncomingBaselinePrice: snaps[inCoin].CoinValue,
					OutgoingCoinID:        outCoin,
					OutgoingClosePrice:    snaps[outCoin].CoinValue,
					OccurredAt:            swappedAt,
				})
			}

			encoded, err := json.Marshal(events)
			if err != nil {
				return current, err
			}
			current.SwapEvents = string(encoded)
		}

		// current.ShortCoins stays untouched: a direction is fixed for the whole
		// league (docs/DECISIONS.md (2026-09-06, a coin can go Up or Down)). SwapTeamRequest carries no short_coins and
		// UpdateTeamAtomic's column map omits the column, which together make a
		// swap unable to flip one.
		current.Captain = swapRequest.Captain
		current.Players = swapRequest.Players
		current.Reserves = swapRequest.Reserves
		return current, nil
	}

	if err := app.store.LeagueParticipant().UpdateTeamAtomic(c.Request.Context(), models.LeagueID(leagueId), user.PrivyUserID, mutate); err != nil {
		var ve *swapValidationError
		if errors.As(err, &ve) {
			c.JSON(ve.status, ve.body)
			return
		}
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "Not participating in this league"})
			return
		}
		c.Error(err)
		return
	}

	c.JSON(http.StatusOK, gin.H{"message": "Team updated successfully"})
}

// HandleLeaderboard returns the live leaderboard for a league. Each element
// carries a competition rank (ties share a rank, the next group skips) and an
// expected payout computed as if the current standings were final. The
// projection uses the league's payout shape, so the preview is what the player
// receives if standings hold. All atomic-unit math uses *big.Int.
//
// A league with zero participants answers 200 with []; so does the enrollment
// phase, where every participant has zero points and the ranker ties them all at
// #1, and the client ignores rank and payout until the league is in progress. An
// unknown league_id answers 404, an invalid one 400.
func (app *App) HandleLeaderboard(c *gin.Context) {
	leagueId, ok := parseLeagueID(c)
	if !ok {
		return
	}

	// This route is mw.Optional(), so a member of a private league passes the
	// visibility check and sees their own board, while anonymous callers and
	// non-members 404 on it.
	viewer, err := app.resolveViewer(c)
	if err != nil {
		c.Error(err)
		return
	}
	league, ok := app.fetchVisibleLeague(c, models.LeagueID(leagueId), viewer)
	if !ok {
		return
	}

	participants, err := app.store.LeagueParticipant().ListByLeague(c.Request.Context(), leagueId)
	if err != nil {
		c.Error(err)
		return
	}

	if len(participants) == 0 {
		c.JSON(http.StatusOK, apimodels.LeaderboardResponse{})
		return
	}

	// An ended league has frozen standings: the scheduler writes rank and
	// lp_earned into league_leaderboards at finalization, and serving those rows
	// keeps the board consistent with the distribution that used them. A live
	// recompute would drift.
	//
	// Both conditions must hold, because between EndTime and the finalization
	// pass no rows exist yet. In that gap the live path keeps the response
	// populated instead of returning an empty board.
	if !time.Now().Before(league.EndTime) {
		persisted, err := app.store.Leaderboard().GetByLeagueID(c.Request.Context(), leagueId)
		if err != nil {
			c.Error(err)
			return
		}
		if len(persisted) > 0 {
			app.serveFinalizedLeaderboard(c, league, participants, persisted)
			return
		}
	}

	points, err := app.store.Match().GetPointsBulk(c.Request.Context(), participants)
	if err != nil {
		c.Error(err)
		return
	}

	// Usernames are hydrated in one query rather than a GetByPrivyID per row.
	type lbRow struct {
		participant  models.LeagueParticipant
		username     string
		xHandle      *string
		pfpIndex     int
		claimedBadge *models.BadgeTier
		points       float32
		lp           float64
	}
	userIDs := make([]models.UserID, len(participants))
	for i, p := range participants {
		userIDs[i] = p.UserID
	}
	usersByID, err := app.store.User().GetByPrivyIDs(c.Request.Context(), userIDs)
	if err != nil {
		c.Error(err)
		return
	}
	rows := make([]lbRow, len(participants))
	for i, p := range participants {
		rows[i] = lbRow{
			participant:  p,
			username:     usersByID[p.UserID].Username,
			xHandle:      usersByID[p.UserID].PublicXHandle(),
			pfpIndex:     usersByID[p.UserID].PfpIndex,
			claimedBadge: usersByID[p.UserID].ClaimedBadge,
			points:       points[i],
		}
	}

	// Issue #102: populate per-row LP that includes the crypto portfolio
	// contribution. Pre-fix this endpoint only exposed match points, so every
	// value the frontend saw was a 0/0.5/1.0 multiple. We now mirror
	// scheduler/leaderboard.go::buildLeagueLeaderboard's formula
	// (LPEarnedFromLeague) using current snapshots in place of end-of-league
	// snapshots so the live leaderboard previews what each participant would
	// earn if the league ended now.
	//
	// LP is the pure signed per-league scalar (match points + portfolio
	// strength); the badge multiplier only scales XP at finalization, so the
	// live preview applies none. Pre-start there is no baseline snapshot, so LP
	// is structurally 0 and the computation is skipped. Custom leagues compute
	// LP and rank by it too; only XP accrual is gated to scheduled leagues, in
	// gormstore.FinalizeLeague.
	// One instant for the whole response, so two rows are never scored on
	// different sides of the same swap event.
	now := time.Now()
	if now.After(league.StartTime) {
		// Coin set spans every team in the league — same shape as
		// scheduler/leaderboard.go:79.
		coinIDs := leaderboard.CollectCoinIDs(participants)

		baseline, err := app.store.CoinSnapshot().GetClosestAtOrBefore(c.Request.Context(), coinIDs, league.StartTime)
		if err != nil {
			c.Error(err)
			return
		}
		current, err := app.store.CoinSnapshot().GetLatestByCoins(c.Request.Context(), coinIDs)
		if err != nil {
			c.Error(err)
			return
		}

		for i := range rows {
			// Same strength→LP wiring as the scheduler's final pass; only `current`
			// (live snapshots vs end-of-league) differs.
			rows[i].lp = leaderboard.ParticipantLP(league, rows[i].participant, rows[i].points, baseline, current, now)
		}
	}

	// Sort by LP, the scalar the user sees, so displayed rank and displayed LP
	// agree: sorting by raw match points would give two players with equal
	// points but different strength the same rank and different LP.
	sort.SliceStable(rows, func(i, j int) bool {
		return rows[i].lp > rows[j].lp
	})

	// Assign competition ranks on the sorted LP sequence — shared algorithm with
	// the scheduler's final pass (leaderboard.CompetitionRanks), so the live and
	// finalized boards cannot drift.
	sortedLP := make([]float64, len(rows))
	for i, r := range rows {
		sortedLP[i] = r.lp
	}
	ranks := leaderboard.CompetitionRanks(sortedLP)

	// Build synthetic rows because the payout reads only the user and Rank.
	rankRows := make([]models.LeagueLeaderboard, len(rows))
	for i := range rows {
		rankRows[i] = models.LeagueLeaderboard{UserID: rows[i].participant.UserID, Rank: ranks[i]}
	}
	payouts := app.payoutPreviewSkippingBots(league, rankRows)

	out := make(apimodels.LeaderboardResponse, 0, len(rows))
	for i, r := range rows {
		out = append(out, buildLeaderboardElem(
			r.participant.UserID,
			r.username,
			r.xHandle,
			r.pfpIndex,
			r.participant.Captain,
			r.participant.Players,
			// Starters only: an unfiltered set would name a bench coin nobody
			// else may see.
			models.StarterShorts(r.participant.Captain, r.participant.Players, r.participant.ShortCoins),
			r.lp,
			ranks[i],
			r.claimedBadge,
			payouts[i],
			formatAtomicAsDecimal(payouts[i], app.TokenDecimals),
		))
		out[len(out)-1].XP, out[len(out)-1].XPMultiplier = previewXP(league, usersByID[r.participant.UserID], r.lp, time.Now())
	}

	c.JSON(http.StatusOK, out)
}

// previewXP is the XP an ended league's finalization will pay, at the current
// LP. The pass runs minutes after the end; in that gap the board serves this
// preview, so the reveal never recomputes the multiplier rule itself. It is
// nil for a league still running and for a custom league, which pays no XP.
func previewXP(league models.League, user models.User, lp float64, now time.Time) (xp, multiplier *float64) {
	if league.LeagueType != "scheduled" || now.Before(league.EndTime) {
		return nil, nil
	}
	m := badges.LeagueMultiplier(league, user.ClaimedBadge, badges.MultiplierSince(user.BadgeSince, user.ClaimedAt))
	x := math.Max(lp, 0) * m
	if user.XPBannedAt != nil {
		// FinalizeLeague pays a banned finisher 0.
		x = 0
	}
	return &x, &m
}

// serveFinalizedLeaderboard renders the response for an ENDED league from the
// persisted league_leaderboards rows (issue #143) instead of recomputing from
// live snapshots. Ranks and lp_earned are taken verbatim from the frozen rows;
// payouts are derived from the frozen ranks via the SAME
// ComputeBpsFor and atomic-allocation path the live branch uses (and the
// scheduler used at distribution time), so the preview matches the actual
// distribution. The response shape is identical to the live path.
//
// persisted is expected ordered by rank ASC (GetByLeagueID guarantees this).
// participants supplies captain/players (not stored on league_leaderboards);
// usernames are hydrated per-user (N+1, matching the live path's pattern).
func (app *App) serveFinalizedLeaderboard(c *gin.Context, league models.League, participants []models.LeagueParticipant, persisted []models.LeagueLeaderboard) {
	// Index participants by user for captain/players lookup.
	partByUser := make(map[models.UserID]models.LeagueParticipant, len(participants))
	for _, p := range participants {
		partByUser[p.UserID] = p
	}

	// distribute() leaves prizepool intact post-completion, so the on-chain pool
	// still backs the finalized preview (entry-fee estimate as RPC fallback).
	payouts := app.payoutPreviewSkippingBots(league, persisted)

	// Bulk-hydrate usernames in one query (avoids a per-row GetByPrivyID N+1).
	userIDs := make([]models.UserID, len(persisted))
	for i, row := range persisted {
		userIDs[i] = row.UserID
	}
	usersByID, err := app.store.User().GetByPrivyIDs(c.Request.Context(), userIDs)
	if err != nil {
		c.Error(err)
		return
	}
	xpByUser, err := app.store.XP().LeagueXP(c.Request.Context(), league.ID)
	if err != nil {
		c.Error(err)
		return
	}

	out := make(apimodels.LeaderboardResponse, 0, len(persisted))
	for i, row := range persisted {
		// captain/players come from the participation row; absent (e.g. the
		// participant left no participation row) → empty slot, defensively safe.
		p := partByUser[row.UserID]
		out = append(out, buildLeaderboardElem(
			row.UserID,
			usersByID[row.UserID].Username,
			usersByID[row.UserID].PublicXHandle(),
			usersByID[row.UserID].PfpIndex,
			p.Captain,
			p.Players,
			models.StarterShorts(p.Captain, p.Players, p.ShortCoins),
			row.LpEarned,
			row.Rank,
			usersByID[row.UserID].ClaimedBadge,
			payouts[i],
			formatAtomicAsDecimal(payouts[i], app.TokenDecimals),
		))
		if xp, ok := xpByUser[row.UserID]; ok {
			multiplier := row.Multiplier
			out[len(out)-1].XP = &xp
			out[len(out)-1].XPMultiplier = &multiplier
		}
	}

	c.JSON(http.StatusOK, out)
}

// computePayoutsAtomic computes per-row payout amounts in atomic units (decimal
// strings) for a leaderboard preview. All math uses *big.Int (D-12); no float
// precision loss for the entry-fee-times-decimals magnitudes in scope.
//
// Formulae:
//
//	entry_fee_atomic = entryFeeCents * 10^decimals / 100
//	pool             = entry_fee_atomic * n * (10000 - OwnerFeeBps) / 10000
//	payout[i]        = pool * bps[i] / 10000
//
// Operation order (multiply first, divide last) minimizes integer-truncation
// drift. sum(payouts) is ≤ pool by up to a few atomic units; the production
// distribute() call uses bps directly on-chain so the contract handles rounding.
// The helper does NOT absorb remainder in rank-1 — preview-side symmetry is
// preferable to mimicking on-chain absorption inside an off-chain projection.
//
// n=0 returns an empty (nil) slice.
func computePayoutsAtomic(entryFeeCents uint, decimals uint8, n int, bps []int) []string {
	if n == 0 {
		return nil
	}
	return payoutsFromPool(estimatedPrizePool(entryFeeCents, decimals, n), bps)
}

func estimatedPrizePool(entryFeeCents uint, decimals uint8, players int) *big.Int {
	tenPow := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(decimals)), nil)
	entryAtomic := new(big.Int).Mul(big.NewInt(int64(entryFeeCents)), tenPow)
	entryAtomic.Quo(entryAtomic, big.NewInt(100))
	pool := new(big.Int).Mul(entryAtomic, big.NewInt(int64(players)))
	pool.Mul(pool, big.NewInt(int64(10000-distribution.OwnerFeeBps)))
	return pool.Quo(pool, big.NewInt(10000))
}

// buildLeaderboardElem is the ONE place a LeaderboardElem gets assembled —
// HandleLeaderboard's live branch and serveFinalizedLeaderboard both call it
// rather than each writing out the struct literal themselves, because the two
// branches source these same fields from different shapes (a freshly-scored
// lbRow vs. a persisted league_leaderboards row plus a separately-hydrated
// participation row), and that was exactly the seam where ClaimedBadge could
// have been added to one branch and quietly forgotten on the other — the
// PfpIndex field it sits next to was already carrying that comment before
// ClaimedBadge existed. `TestFinalizedLeaderboardCarriesPfpIndex` and
// `TestLiveLeaderboardCarriesClaimedBadge` both exercise this function
// indirectly (through their respective callers), so a future field either
// lands in both responses or fails both tests — never just one.
func buildLeaderboardElem(
	id models.UserID,
	username string,
	xHandle *string,
	pfpIndex int,
	captain models.CoinID,
	players pgarray.StringArray,
	shortCoins pgarray.StringArray,
	lp float64,
	rank int,
	claimedBadge *models.BadgeTier,
	payoutAtomic string,
	payoutDecimal string,
) apimodels.LeaderboardElem {
	return apimodels.LeaderboardElem{
		Id:                        id,
		Username:                  username,
		XHandle:                   xHandle,
		PfpIndex:                  pfpIndex,
		Captain:                   captain,
		Players:                   players,
		ShortCoins:                coinsOrEmpty(shortCoins),
		Lp:                        lp,
		Rank:                      rank,
		ExpectedPayoutUSDT:        payoutAtomic,
		ExpectedPayoutUSDTDecimal: payoutDecimal,
		ClaimedBadge:              claimedBadge,
	}
}

// payoutPreview projects per-rank payout amounts (atomic units, decimal strings)
// for a leaderboard row set ordered by rank, given the power-law bps split.
//
// It uses the AUTHORITATIVE prize pool persisted on the league row (issue #164):
// leagues.prize_pool is the running sum of PlayerApplied.prizePoolContribution,
// maintained by the scheduler and equal to Gateway.getLeague().prizepool. It is
// already net of the 5% owner fee and reflects each player's actual deposit.
// Splitting it by bps exactly mirrors Gateway.distribute() —
// payout[i] = prizepool * bps[i] / 10000 — so the preview equals the eventual
// on-chain allocation, with NO per-request eth_call.
//
// Fallback: a "0"/empty prize_pool means an empty league OR a row that predates
// the column and has not been backfilled yet. There we degrade to the entry-fee
// estimate (computePayoutsAtomic) rather than render zeros. Entry fees are now
// denominated 1:1 in the payment token (1 cent → 0.01 token, no exchange rate;
// #232), so that estimate matches the on-chain deposits exactly — it is replaced
// by the authoritative value once the scheduler's startup reconcile backfills the
// row.
func (app *App) payoutPreview(league models.League, bps []int) []string {
	if league.PrizePool != "" && league.PrizePool != "0" {
		if pool, ok := new(big.Int).SetString(league.PrizePool, 10); ok {
			return payoutsFromPool(pool, bps)
		}
		slog.Warn("leaderboard payout preview: unparseable prize_pool; using entry-fee estimate",
			"league_id", league.ID, "prize_pool", league.PrizePool)
	}
	return computePayoutsAtomic(league.EntryFee, app.TokenDecimals, len(bps), bps)
}

// payoutPreviewSkippingBots is each row's payout in atomic units, in the
// order of rows. It prices the prizes the way the payout pays them: bots are
// dropped and the real players re-ranked (distribution.OnChainRows), so a bot
// row shows 0. The pool is the authoritative on-chain pool, with the
// entry-fee estimate as the RPC fallback (see payoutPreview).
func (app *App) payoutPreviewSkippingBots(league models.League, rows []models.LeagueLeaderboard) []string {
	paid := distribution.OnChainRows(rows)
	bps := distribution.ComputeBpsFor(paid, distribution.LadderOf(league))
	amounts := app.payoutPreviewForRows(league, paid, bps)
	byUser := make(map[models.UserID]string, len(paid))
	for i, row := range paid {
		byUser[row.UserID] = amounts[i]
	}
	out := make([]string, len(rows))
	for i, row := range rows {
		amount, ok := byUser[row.UserID]
		if !ok {
			amount = "0"
		}
		out[i] = amount
	}
	return out
}

func (app *App) payoutPreviewForRows(league models.League, rows []models.LeagueLeaderboard, bps []int) []string {
	shape := distribution.LadderOf(league)
	if !shape.Fixed() {
		return app.payoutPreview(league, bps)
	}
	pool := previewPrizePool(league, app.TokenDecimals, len(rows))
	ranks := make([]int, len(rows))
	for i, row := range rows {
		ranks[i] = row.Rank
	}
	amounts, err := atomicallocation.Amounts(pool, ranks, shape, distribution.OwnerFeeBps)
	if err != nil {
		slog.Error("leaderboard fixed payout preview failed", "league_id", league.ID, "err", err)
		return make([]string, len(rows))
	}
	out := make([]string, len(amounts))
	for i, amount := range amounts {
		out[i] = amount.String()
	}
	return out
}

func previewPrizePool(league models.League, decimals uint8, players int) *big.Int {
	if league.PrizePool != "" && league.PrizePool != "0" {
		if pool, ok := new(big.Int).SetString(league.PrizePool, 10); ok {
			return pool
		}
		slog.Warn("leaderboard payout preview: unparseable prize_pool; using entry-fee estimate",
			"league_id", league.ID, "prize_pool", league.PrizePool)
	}
	return estimatedPrizePool(league.EntryFee, decimals, players)
}

// payoutsFromPool splits an authoritative prize pool across rank-ordered bps:
// payout[i] = pool * bps[i] / 10000, identical to Gateway.distribute()'s
// (prizepool * percentages[i]) / TOTAL_BPS. Multiply-before-divide bounds the
// per-row truncation to <1 atomic unit; no ProtocolFee adjustment is applied
// because the on-chain pool is already net of the owner fee.
func payoutsFromPool(pool *big.Int, bps []int) []string {
	out := make([]string, len(bps))
	for i := range bps {
		p := new(big.Int).Mul(pool, big.NewInt(int64(bps[i])))
		p.Quo(p, big.NewInt(10000))
		out[i] = p.String()
	}
	return out
}
