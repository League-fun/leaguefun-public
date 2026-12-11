package main

/* The matchmaker is two independently-invocable operations, both idempotent:
 *
 *  - generateRound — pairing only. Writes pending Match + MatchParticipant rows
 *    with Score, Points and IsAutomaticWin all NULL.
 *  - resolveRound — resolution only. Fills those columns for the next pending
 *    round, writes the bye row, then calls generateRound for round R+1 inline so
 *    the next pairing is visible in the same scheduler cycle.
 *
 * matchmakeAll runs both for every in-progress league on each snapshot tick.
 */

import (
	"context"
	"fmt"
	"math/rand"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/leaderboard"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// matchmakeAll is the snapshot-tick entry point. For every in-progress league it
// calls generateRound, then resolveRound.
func matchmakeAll(s store.Store) {
	logln("Matchmaking: Starting routine")
	ctx := context.Background()

	active := true
	// nil skips the visibility predicate: internal caller, no user context.
	leagues, err := s.League().List(ctx, store.LeagueFilter{
		Active:           &active,
		EnrollmentStatus: store.EnrollmentInProgress,
	}, nil)
	if err != nil {
		logf("Matchmaking: Error listing in_progress leagues: %v\n", err)
		return
	}

	// Demote here, before round 1 is generated: this is the first scheduler work
	// that fires once a wave's enrollment closes and its leagues go in_progress.
	demoteLapsedPros(ctx, s)

	for _, league := range leagues {
		// Pairing first, so a freshly-activated league or one missing round R+1
		// catches up before resolution. The (league_id, round_number, user_id)
		// unique constraint is NOT the idempotency guard here: it only fires on
		// a duplicate triple, and every tick would otherwise produce a new
		// round_number (latest+1) and grow the schedule without bound.
		// newRoundNumber is the guard.
		//
		// The lock sits at this call site, not inside generateRound, because
		// resolveRound's inline call already holds it.
		if err := generateRoundExclusive(ctx, s, league); err != nil {
			logf("Matchmaking [%s]: generateRound failed: %v\n", league.ID, err)
			// continue — resolution may still have work
		}

		if err := resolveRound(ctx, s, league); err != nil {
			logf("Matchmaking [%s]: resolveRound failed: %v\n", league.ID, err)
		}
	}

	logln("Matchmaking: Routine finished")
}

// generateRoundExclusive keeps a tick from overlapping the inline generateRound
// of a resolveRound on another goroutine. Two overlapping runs can mint R+2 over
// a pending R+1. Their different shuffles can also leave one-row matches, which
// CreatePendingWithParticipants keeps and resolveRound cannot resolve.
func generateRoundExclusive(ctx context.Context, s store.Store, league models.League) error {
	resolveMu.Lock()
	defer resolveMu.Unlock()
	return generateRound(ctx, s, league)
}

// demoteLapsedPros re-evaluates the badge of every non-dev badge-holder and
// demotes any whose streak no longer qualifies. It is the scheduler-side
// counterpart to the lazy GET /users/self/streak demotion: without it a user who
// breaks their streak but never opens the app keeps claimed_badge=pro and keeps
// earning referrals, because badges.UserReferralActive keys on claimed_badge.
//
// notifications.MaybeEmitBadgeTransitions does the demotion write and emits
// badges_lost. It is idempotent on users.last_notified_streak, so this only does
// real work on the first cycle after a wave-close drops a streak below threshold.
//
// ListEagerDemotionCandidates excludes dev-granted pros (pro_via_dev), so
// frontend fixtures stay pro. Best-effort: a per-user error is logged and
// skipped so one bad row cannot stall matchmaking.
func demoteLapsedPros(ctx context.Context, s store.Store) {
	now := time.Now()
	candidates, err := s.User().ListEagerDemotionCandidates(ctx)
	if err != nil {
		logf("Eager demotion: error listing candidates: %v\n", err)
		return
	}
	if len(candidates) == 0 {
		return
	}
	demoted := 0
	for _, userID := range candidates {
		// MaybeEmitBadgeTransitions returns no "did it demote" signal, so the
		// counter tallies users re-evaluated, not users demoted.
		if err := notifications.MaybeEmitBadgeTransitions(ctx, s, Pusher, userID, now); err != nil {
			logf("Eager demotion: user %s: %v\n", userID, err)
			continue
		}
		demoted++
	}
	logf("Eager demotion: re-evaluated %d badge-holder(s) at wave-close\n", demoted)
}

// roundMatchTime is when round `round` of the league ends and is scored.
func roundMatchTime(league models.League, round int) time.Time {
	return league.StartTime.Add(time.Duration(round) * roundInterval(league))
}

// roundInterval is how often this league plays a round.
//
// The league carries its own cadence, copied from its schedule at mint time.
// 0 means the scheduler's global matchmaking_interval: every custom league,
// every league the wave planner minted, and everything that predates
// scheduled_jobs.round_duration_ns. Reading the league rather than the global
// is what makes a short-format schedule actually run short rounds — before
// this, the column was written, shown in the admin panel and read by nobody.
func roundInterval(league models.League) time.Duration {
	if league.RoundDurationNs > 0 {
		return time.Duration(league.RoundDurationNs)
	}
	return MatchmakingInterval
}

// generateRound creates pending Match + MatchParticipant rows for the next
// unresolved round of the league, at
// match_time = league.start_time + round * roundInterval(league), with Score,
// Points and IsAutomaticWin nil. Pairing is random, with one constraint: from
// round 2 on, a pair that met in the immediately preceding round is broken up
// where a legal alternative exists (avoidRematches).
//
// With odd N the bye goes to the participant with the lowest cumulative match
// points (random tiebreak) and that participant gets NO row here; resolveRound
// writes the bye row for whoever has no pending row, which is exactly them.
//
// No-op when newRoundNumber returns 0, which is what keeps repeated calls from
// growing the schedule.
func generateRound(ctx context.Context, s store.Store, league models.League) error {
	round, err := newRoundNumber(ctx, s, league)
	if err != nil {
		return err
	}
	if round == 0 {
		return nil
	}

	participants, err := s.LeagueParticipant().ListByLeague(ctx, league.ID)
	if err != nil {
		return fmt.Errorf("[%s] generateRound: list participants: %w", league.ID, err)
	}
	if len(participants) == 0 {
		logf("Matchmaking [%s]: no participants; skipping pairing-generation\n", league.ID)
		return nil
	}

	// Odd N: pick the bye recipient up front so the floor-pair loop below leaves
	// exactly them unpaired.
	if len(participants)%2 == 1 {
		totals, err := s.Match().GetUserTotalPoints(ctx, league.ID)
		if err != nil {
			return fmt.Errorf("[%s] generateRound: total points: %w", league.ID, err)
		}
		byeIdx := lowestScorerIndex(participants, totals)
		// The floor-pair loop pairs indices [0, pairs*2) and leaves the final
		// index unpaired.
		last := len(participants) - 1
		participants[byeIdx], participants[last] = participants[last], participants[byeIdx]
	}

	// With odd N only the first len-1 participants are shuffled, so the bye
	// recipient stays parked at the last index.
	shuffleN := len(participants)
	if shuffleN%2 == 1 {
		shuffleN--
	}
	rand.Shuffle(shuffleN, func(i, j int) {
		participants[i], participants[j] = participants[j], participants[i]
	})

	// A uniform shuffle repeats a pair with probability 1/(N-1) per round, so an
	// 8-player league produces a back-to-back rematch about half the time. The
	// product requires a schedule that feels random, so the shuffle is
	// constrained. Best-effort: if the previous round cannot be read, the round
	// still ships with the unconstrained pairing above.
	if round > 1 {
		prevOpponents, err := s.Match().GetOpponentsByLeagueAndRound(ctx, league.ID, round-1)
		if err != nil {
			logf("Matchmaking [%s]: round %d: could not load round %d pairings, falling back to unconstrained shuffle: %v\n", league.ID, round, round-1, err)
		} else if forced := avoidRematches(participants, shuffleN, prevOpponents); forced > 0 {
			// Only reachable when a player has no legal alternative: in practice
			// a 2-player league, where every round is a rematch.
			logf("Matchmaking [%s]: round %d: %d unavoidable rematch(es) from round %d\n", league.ID, round, forced, round-1)
		}
	}

	matchTime := roundMatchTime(league, round)
	pairs := len(participants) / 2 // integer floor: odd N leaves the last index unpaired

	for i := 0; i < pairs*2; i += 2 {
		p1, p2 := participants[i], participants[i+1]

		match := models.Match{
			LeagueID:       league.ID,
			RoundNumber:    round,
			MatchTime:      matchTime,
			IsAutomaticWin: nil, // nil marks the row pending
		}

		// The starters' directions are written here with the captain and
		// players, and every later writer rewrites the three together. The
		// match endpoints serve this row verbatim, and resolveRound scores from
		// it when the league no longer lists the player. StarterShorts is never
		// nil; the column is NOT NULL.
		mp1 := models.MatchParticipant{
			UserID:      p1.UserID,
			LeagueID:    league.ID,
			RoundNumber: round,
			Captain:     p1.Captain,
			Players:     p1.Players,
			ShortCoins:  models.StarterShorts(p1.Captain, p1.Players, p1.ShortCoins),
			Score:       nil, // nil marks the row pending
			Points:      nil,
		}
		mp2 := models.MatchParticipant{
			UserID:      p2.UserID,
			LeagueID:    league.ID,
			RoundNumber: round,
			Captain:     p2.Captain,
			Players:     p2.Players,
			ShortCoins:  models.StarterShorts(p2.Captain, p2.Players, p2.ShortCoins),
			Score:       nil,
			Points:      nil,
		}

		if _, err := s.Match().CreatePendingWithParticipants(ctx, match, []models.MatchParticipant{mp1, mp2}); err != nil {
			return fmt.Errorf("[%s] generateRound: create pending pair (round=%d, p1=%s, p2=%s): %w", league.ID, round, p1.UserID, p2.UserID, err)
		}
	}

	if len(participants)%2 == 1 {
		// No row is written for the participant parked at the last index;
		// resolveRound writes the bye row for whoever has no pending row.
		logf("Matchmaking [%s]: round %d bye recipient %s (lowest cumulative scorer; bye row written at resolution)\n", league.ID, round, participants[len(participants)-1].UserID)
	}

	logf("Matchmaking [%s]: generated round %d (%d pairs, %d participants)\n", league.ID, round, pairs, len(participants))
	return nil
}

// avoidRematches reorders participants[:n] in place so that, wherever a legal
// alternative exists, no pair (2i, 2i+1) repeats the previous round's pairing.
// `n` is the pairable prefix length, always pairs*2, so the odd-N bye recipient
// at the last index is never touched. An empty prevOpponents makes it a no-op.
// Returns the number of rematches it could not break up.
//
// It repairs the existing shuffle rather than re-rolling it: a "reshuffle until
// clean" loop never terminates for a 2-player league, where the only possible
// pair is last round's pair.
//
// A swap is accepted only when BOTH resulting pairs are conflict-free. The scan
// stays general even though the previous round is a matching (one forbidden
// opponent per player, so the first candidate outside the offending pair
// qualifies whenever n >= 4), so it stays correct if the forbidden set ever
// widens beyond one round.
//
// The candidate scan starts at a random offset. Scanning from index 0 would pull
// the same low-index players into every repair and bias who faces whom.
func avoidRematches(participants []models.LeagueParticipant, n int, prevOpponents map[models.UserID]models.UserID) int {
	if n < 2 || len(prevOpponents) == 0 {
		return 0
	}

	// Checked from both sides: a one-sided map must not silently disable the
	// constraint.
	isRematch := func(a, b models.LeagueParticipant) bool {
		if opp, ok := prevOpponents[a.UserID]; ok && opp == b.UserID {
			return true
		}
		opp, ok := prevOpponents[b.UserID]
		return ok && opp == a.UserID
	}

	forced := 0
	for i := 0; i+1 < n; i += 2 {
		if !isRematch(participants[i], participants[i+1]) {
			continue
		}

		swapped := false
		start := rand.Intn(n)
		for k := 0; k < n; k++ {
			j := (start + k) % n
			// Swapping within the offending pair cannot resolve it.
			if j == i || j == i+1 {
				continue
			}

			// j's current partner, whose pair the swap also rewrites.
			partner := j + 1
			if j%2 == 1 {
				partner = j - 1
			}

			// Post-swap, pair i becomes (participants[i], participants[j]) and
			// j's pair becomes (participants[partner], participants[i+1]).
			// Trading one rematch for another is no gain.
			if isRematch(participants[i], participants[j]) || isRematch(participants[partner], participants[i+1]) {
				continue
			}

			participants[i+1], participants[j] = participants[j], participants[i+1]
			swapped = true
			break
		}

		if !swapped {
			forced++
		}
	}

	return forced
}

// lowestScorerIndex returns the index of the participant with the lowest
// cumulative match points. A participant absent from `totals` has 0 points. Ties
// resolve to a uniformly random one of the tied-lowest, so round 1, where
// everyone is 0, yields a uniformly random bye.
func lowestScorerIndex(participants []models.LeagueParticipant, totals map[models.UserID]float32) int {
	var lowest []int // indices tied at the minimum total seen so far
	var minTotal float32
	for i, p := range participants {
		t := totals[p.UserID] // absent → zero value 0
		if i == 0 || t < minTotal {
			minTotal = t
			lowest = lowest[:0]
			lowest = append(lowest, i)
		} else if t == minTotal {
			lowest = append(lowest, i)
		}
	}
	if len(lowest) == 1 {
		return lowest[0]
	}
	return lowest[rand.Intn(len(lowest))]
}

// byeWinPoints is the fantasy-points award for an odd-N bye. It must equal
// matchPoints' winner award: a bye that out- or under-scores a real win would
// let the lowest-scorer bye rule distort standings.
const byeWinPoints = float32(1.0)

// matchPoints maps a resolved head-to-head pair of scores to fantasy points:
// 1 for the winner, 0.5 each on a draw, 0 for the loser. The draw branch is an
// exact float64 equality because scores are pinned to the round's match_time
// snapshot, so equal inputs are byte-identical and a genuine tie resolves to
// 0.5/0.5 instead of hinging on which side rounded first.
func matchPoints(aScore, bScore float64) (aPoints, bPoints float32) {
	switch {
	case aScore > bScore:
		return 1.0, 0.0
	case aScore == bScore:
		return 0.5, 0.5
	default:
		return 0.0, 1.0
	}
}

// scoringRow is the participant row to score a match side with. The match row
// is the fallback for a participant the league no longer lists.
//
// The fallback carries the row's ShortCoins, or the side scores every Down
// coin as Up while the league leaderboard scores it as Down. It leaves
// ScoringVersion at 0, which dispatches to v1: the row holds a lineup and no
// slot timeline, and v1 is the algorithm for exactly that.
func scoringRow(byUser map[models.UserID]models.LeagueParticipant, mp models.MatchParticipant) models.LeagueParticipant {
	if p, ok := byUser[mp.UserID]; ok {
		return p
	}
	return models.LeagueParticipant{
		Captain:    mp.Captain,
		Players:    mp.Players,
		ShortCoins: mp.ShortCoins,
	}
}

// resolveMu serializes resolveRound across the boundary runner, the snapshot
// tick, the completion drain and the dev API. Two passes over one round would
// both emit its match_won/match_lost. The tick's generateRound holds it too
// (generateRoundExclusive). generateRound must make database calls only: a slow
// external call under this lock would delay the boundary runner.
var resolveMu sync.Mutex

// resolveRound fills the resolution columns on the next pending round of the
// league, writes the bye row for the single participant generateRound left
// unpaired, then generates round R+1 inline.
//
// It resolves nothing until now >= match_time + boundarySettle, so the
// boundary price (boundary.go) is stored before any caller scores the round.
// Idempotent: it returns nil with no writes when no round is pending, and
// UpdateResolution and UpdateAutomaticWin both carry IS NULL guards so a
// re-run is a no-op.
func resolveRound(ctx context.Context, s store.Store, league models.League) error {
	resolveMu.Lock()
	defer resolveMu.Unlock()

	pending, err := nextPendingRoundNumber(ctx, s, league)
	if err != nil {
		return fmt.Errorf("[%s] resolveRound: lookup next pending round: %w", league.ID, err)
	}
	if pending == 0 {
		return nil // no pending rounds → nothing to resolve
	}

	matchTime := roundMatchTime(league, pending)

	if time.Now().Before(matchTime.Add(boundarySettle)) {
		logf("Matchmaking [%s]: round %d not due yet (match_time=%s)\n", league.ID, pending, matchTime)
		return nil
	}

	participants, err := s.LeagueParticipant().ListByLeague(ctx, league.ID)
	if err != nil {
		return fmt.Errorf("[%s] resolveRound: list participants: %w", league.ID, err)
	}
	if len(participants) == 0 {
		return nil
	}

	pendingMatches, err := s.Match().GetPendingByLeagueAndRound(ctx, league.ID, pending)
	if err != nil {
		return fmt.Errorf("[%s] resolveRound: load pending matches: %w", league.ID, err)
	}

	// The rows are read before the snapshots, because a participant the league
	// no longer lists is scored from its row alone and names coins no
	// participant slot holds.
	rowsByMatch := make(map[uuid.UUID][]models.MatchParticipant, len(pendingMatches))
	var matchRows []models.MatchParticipant
	for _, m := range pendingMatches {
		mps, err := s.Match().GetParticipants(ctx, m.ID)
		if err != nil {
			return fmt.Errorf("[%s] resolveRound: load participants for match %s: %w", league.ID, m.ID, err)
		}
		rowsByMatch[m.ID] = mps
		matchRows = append(matchRows, mps...)
	}

	coinIDs := leaderboard.CollectResolutionCoinIDs(participants, matchRows)

	baseline, err := s.CoinSnapshot().GetClosestAtOrBefore(ctx, coinIDs, league.StartTime)
	if err != nil {
		return fmt.Errorf("[%s] resolveRound: baseline snapshots: %w", league.ID, err)
	}
	// Score against the snapshot at or before the round's scheduled match_time,
	// not the latest snapshot: the outcome must not depend on when resolveRound
	// happens to run, so a round resolved late still scores its own window.
	current, err := s.CoinSnapshot().GetClosestAtOrBefore(ctx, coinIDs, matchTime)
	if err != nil {
		return fmt.Errorf("[%s] resolveRound: current snapshots: %w", league.ID, err)
	}

	// The match row holds the lineup at pairing time. Scoring walks each
	// slot's timeline, which lives on the participant row (swap_events,
	// scoring_version), so a captain changed since pairing is scored from
	// the change, not from kickoff.
	byUser := make(map[models.UserID]models.LeagueParticipant, len(participants))
	for _, p := range participants {
		byUser[p.UserID] = p
	}

	pairedParticipants := make(map[models.UserID]struct{})
	pendingPairCount := 0
	// One entry per player, so two per head-to-head match. Drained into
	// notifications once every write has landed.
	var results []matchResult

	for _, m := range pendingMatches {
		mps := rowsByMatch[m.ID]
		if len(mps) != 2 {
			// Bye rows are written with score and points already filled, so they
			// never appear here. Defensive skip.
			continue
		}
		a := mps[0]
		b := mps[1]

		aPart := scoringRow(byUser, a)
		bPart := scoringRow(byUser, b)

		aScore := leaderboard.CalculateScore(aPart, league.StartTime, matchTime, baseline, current)
		bScore := leaderboard.CalculateScore(bPart, league.StartTime, matchTime, baseline, current)
		// The lineup each score describes, written beside it so the round card
		// shows the captain the x2 applied to. The Down set is narrowed to that
		// same lineup, the way generateRound narrows it, so the card cannot
		// badge a coin Up on a score that ran it Down.
		aCaptain, aPlayers := leaderboard.LineupAt(aPart, league.StartTime, matchTime)
		bCaptain, bPlayers := leaderboard.LineupAt(bPart, league.StartTime, matchTime)
		aShorts := models.StarterShorts(aCaptain, aPlayers, aPart.ShortCoins)
		bShorts := models.StarterShorts(bCaptain, bPlayers, bPart.ShortCoins)

		aPoints, bPoints := matchPoints(aScore, bScore)

		// IS NULL-guarded, so a re-run writes nothing.
		if err := s.Match().UpdateResolution(ctx, m.ID, a.UserID, aScore, aPoints, aCaptain, aPlayers, aShorts); err != nil {
			return fmt.Errorf("[%s] resolveRound: update %s: %w", league.ID, a.UserID, err)
		}
		if err := s.Match().UpdateResolution(ctx, m.ID, b.UserID, bScore, bPoints, bCaptain, bPlayers, bShorts); err != nil {
			return fmt.Errorf("[%s] resolveRound: update %s: %w", league.ID, b.UserID, err)
		}
		if err := s.Match().UpdateAutomaticWin(ctx, m.ID, false); err != nil {
			return fmt.Errorf("[%s] resolveRound: set is_automatic_win on %s: %w", league.ID, m.ID, err)
		}

		pairedParticipants[a.UserID] = struct{}{}
		pairedParticipants[b.UserID] = struct{}{}
		pendingPairCount++

		// Collected rather than emitted inline so opponent usernames resolve in
		// one batch lookup below instead of two queries per match.
		results = append(results,
			matchResult{userID: a.UserID, opponentID: b.UserID, score: aScore, opponentScore: bScore},
			matchResult{userID: b.UserID, opponentID: a.UserID, score: bScore, opponentScore: aScore},
		)
	}

	// A match resolved on an earlier pass is no longer pending, so its two
	// players must be excluded here too, or a re-run after a mid-round failure
	// hands one of them a second row for the round and the insert fails.
	paired, err := s.Match().GetOpponentsByLeagueAndRound(ctx, league.ID, pending)
	if err != nil {
		return fmt.Errorf("[%s] resolveRound: paired participants: %w", league.ID, err)
	}
	for userID := range paired {
		pairedParticipants[userID] = struct{}{}
	}

	// The bye recipient is whoever has no match row for the round: exactly one
	// participant with odd N, none with even N.
	var unpaired []models.LeagueParticipant
	for _, p := range participants {
		if _, ok := pairedParticipants[p.UserID]; !ok {
			unpaired = append(unpaired, p)
		}
	}

	if len(unpaired) > 0 {
		// A no-op pick for the normal single element. If a desync ever leaves
		// more than one unpaired, the bye still goes to the lowest cumulative
		// scorer rather than an arbitrary one.
		totals, err := s.Match().GetUserTotalPoints(ctx, league.ID)
		if err != nil {
			return fmt.Errorf("[%s] resolveRound: total points: %w", league.ID, err)
		}
		bye := unpaired[lowestScorerIndex(unpaired, totals)]

		byeScore := leaderboard.CalculateScore(bye, league.StartTime, matchTime, baseline, current)
		byeCaptain, byePlayers := leaderboard.LineupAt(bye, league.StartTime, matchTime)
		byePoints := byeWinPoints
		autoWin := true

		byeMatch := models.Match{
			LeagueID:       league.ID,
			RoundNumber:    pending,
			MatchTime:      matchTime,
			IsAutomaticWin: &autoWin,
		}
		byeParticipant := models.MatchParticipant{
			UserID:      bye.UserID,
			LeagueID:    league.ID,
			RoundNumber: pending,
			Captain:     byeCaptain,
			Players:     byePlayers,
			// The same starter-filtered freeze generateRound gives paired rows,
			// on the lineup the bye held at match time.
			ShortCoins: models.StarterShorts(byeCaptain, byePlayers, bye.ShortCoins),
			Score:      &byeScore,
			Points:     &byePoints,
		}
		if _, err := s.Match().CreateWithParticipants(ctx, byeMatch, []models.MatchParticipant{byeParticipant}); err != nil {
			return fmt.Errorf("[%s] resolveRound: bye write for %s: %w", league.ID, bye.UserID, err)
		}
		logf("Matchmaking [%s]: round %d auto-win to %s\n", league.ID, pending, bye.UserID)

		// A bye moves the player's standing, so silence would read as the
		// scheduler having skipped them.
		results = append(results, matchResult{userID: bye.UserID, score: byeScore, automaticWin: true})
	}

	logf("Matchmaking [%s]: resolved round %d (%d pairs + %d byes)\n", league.ID, pending, pendingPairCount, len(unpaired))

	// Advisory: a failed emit is logged and the round stays resolved. The scores
	// are already written, and failing the tick here would block the next
	// round's generation below while re-resolving nothing.
	emitMatchResults(ctx, s, league, pending, results)

	// Inline trigger for round R+1. A failure is logged but does not roll back
	// the resolution writes; the next snapshot tick picks it up.
	if err := generateRound(ctx, s, league); err != nil {
		logf("Matchmaking [%s]: inline generateRound for next round failed (will retry on next tick): %v\n", league.ID, err)
	}
	return nil
}

// matchResult is one player's side of one resolved round. It is buffered so the
// notification fan-out happens after every score is committed.
type matchResult struct {
	userID     models.UserID
	opponentID models.UserID // zero value for a bye
	score      float64
	// opponentScore is meaningless when automaticWin is set.
	opponentScore float64
	automaticWin  bool
}

// emitMatchResults sends one match_won or match_lost per player.
//
// Usernames come from one GetByPrivyIDs over every opponent in the round. A user
// missing from that map degrades to "your opponent" rather than skipping the
// notification, because the player still played the round.
func emitMatchResults(ctx context.Context, s store.Store, league models.League, round int, results []matchResult) {
	if len(results) == 0 {
		return
	}

	ids := make([]models.UserID, 0, len(results))
	for _, r := range results {
		if !r.automaticWin {
			ids = append(ids, r.opponentID)
		}
	}
	usernames := map[models.UserID]models.User{}
	if len(ids) > 0 {
		found, err := s.User().GetByPrivyIDs(ctx, ids)
		if err != nil {
			// Not fatal: the copy falls back to "your opponent".
			logf("Matchmaking [%s]: round %d opponent lookup for notifications failed: %v\n", league.ID, round, err)
		} else {
			usernames = found
		}
	}

	for _, r := range results {
		payload := notifications.MatchResultPayload{
			LeagueID:     league.ID,
			LeagueName:   league.Name,
			RoundNumber:  round,
			Score:        r.score,
			AutomaticWin: r.automaticWin,
		}
		if !r.automaticWin {
			opponentScore := r.opponentScore
			payload.OpponentScore = &opponentScore
			payload.OpponentUsername = usernames[r.opponentID].Username
		}
		if err := notifications.EmitMatchResult(ctx, s, Pusher, r.userID, payload); err != nil {
			logf("Matchmaking [%s]: round %d match-result notification for %s failed: %v\n", league.ID, round, r.userID, err)
		}
	}
	postDiscordRound(ctx, s, league, round)
}

func postDiscordRound(ctx context.Context, s store.Store, league models.League, round int) {
	if DiscordBot == nil || league.DiscordChannelID == nil {
		return
	}
	if TelegramWebAppURL == "" {
		DiscordBot.Post(league.ID, "round", round, *league.DiscordChannelID, discord.Message{Skip: true})
		return
	}
	points, err := s.Match().GetUserTotalPoints(ctx, league.ID)
	if err != nil {
		logf("WARN: discord round standings for league %s: %v\n", league.ID, err)
		return
	}
	ids := make([]models.UserID, 0, len(points))
	for id := range points {
		ids = append(ids, id)
	}
	users, err := s.User().GetByPrivyIDs(ctx, ids)
	if err != nil {
		logf("WARN: discord round names for league %s: %v\n", league.ID, err)
		return
	}
	rows := make([]leaderRow, 0, len(points))
	for id, value := range points {
		name := users[id].Username
		if name == "" {
			name = "Player"
		}
		rows = append(rows, leaderRow{DisplayName: name, Points: value})
	}
	totalRounds := int(league.EndTime.Sub(league.StartTime) / roundInterval(league))
	if totalRounds < round {
		totalRounds = round
	}
	DiscordBot.Post(league.ID, "round", round, *league.DiscordChannelID, roundMessage(league, round, totalRounds, rows, TelegramWebAppURL))
}

// nextPendingRoundNumber returns the smallest round_number of any pending match
// in the league, or 0 when none is pending.
//
// It must scan the whole league, not only the latest round: scheduler downtime
// can leave a gap of unresolved rounds under a resolved latest one, and reading
// only the latest reports "nothing pending" while GetUserTotalPoints counts
// those rounds as 0 points forever. Scanning also drains a backlog oldest-first,
// one round per call, and each round is still scored against the snapshot at its
// own match_time, so a late drain stays deterministic.
func nextPendingRoundNumber(ctx context.Context, s store.Store, league models.League) (int, error) {
	return s.Match().GetLowestPendingRound(ctx, league.ID)
}

// nextRoundForLeague is the round after latestMatch, or 0 when that round's
// match_time would land past league.EndTime. The window check stops the inline
// R+1 trigger from minting a phantom round after the final one resolves.
//
// Pure, so it is unit-testable without a store.
func nextRoundForLeague(latestMatch *models.Match, league models.League) int {
	if latestMatch == nil {
		firstMatchTime := roundMatchTime(league, 1)
		if firstMatchTime.After(league.EndTime) {
			return 0
		}
		return 1
	}
	next := latestMatch.RoundNumber + 1
	nextMatchTime := roundMatchTime(league, next)
	if nextMatchTime.After(league.EndTime) {
		return 0
	}
	return next
}

// newRoundNumber is the round generateRound creates next, or 0 when it should
// no-op. It returns 0 while any round is pending: R+1 comes from resolveRound's
// inline call once R resolves, or from the next matchmakeAll tick. Without this
// gate every tick adds a round, because round_number grows monotonically via
// latest+1 and the UNIQUE (league_id, round_number, user_id) backstop never
// fires.
//
// Pending means what resolveRound means by it, so a round this gate waits for
// is a round resolveRound works on. is_automatic_win is no gate: resolveRound
// writes it after the points, and a failure between the writes leaves it NULL
// for good.
func newRoundNumber(ctx context.Context, s store.Store, league models.League) (int, error) {
	pending, err := nextPendingRoundNumber(ctx, s, league)
	if err != nil {
		return 0, fmt.Errorf("[%s] newRoundNumber: Failed to get pending round: %w", league.ID, err)
	}
	if pending != 0 {
		return 0, nil
	}
	latestMatch, err := s.Match().GetLatestByLeague(ctx, league.ID)
	if err != nil && !s.IsErrNotFound(err) {
		return 0, fmt.Errorf("[%s] newRoundNumber: Failed to get latest match: %w", league.ID, err)
	}
	if s.IsErrNotFound(err) {
		return nextRoundForLeague(nil, league), nil
	}
	return nextRoundForLeague(&latestMatch, league), nil
}
