package main

import (
	"context"
	"fmt"
	"sort"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/leaderboard"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
)

func buildLeaderboards(s store.Store, gwClient *gateway.Client, auth *bind.TransactOpts) {
	ctx := context.Background()

	ended := false
	// nil skips the visibility predicate: internal caller, no user context.
	leagues, err := s.League().List(ctx, store.LeagueFilter{Active: &ended}, nil)
	if err != nil {
		logf("Error fetching ended leagues for leaderboard: %v\n", err)
		return
	}

	now := time.Now()
	for _, league := range leagues {
		// Wait for the end_time price pin (boundary.go) before scoring.
		if now.Before(league.EndTime.Add(boundarySettle)) {
			continue
		}
		if err := buildLeagueLeaderboard(ctx, s, gwClient, auth, league); err != nil {
			logf("Error building leaderboard for league %s: %v\n", league.ID, err)
		}
	}
}

// maxDrainRounds bounds the drain loop below. A league cannot hold more rounds
// than its window allows, so this only stops the loop spinning if resolveRound
// ever reports success without clearing a round.
const maxDrainRounds = 500

// drainPendingRounds resolves every still-pending round in an ended league,
// oldest-first, and returns an error if any round remains unresolved.
//
// The error is the safety property: the caller must not build a leaderboard on
// incomplete points. A leaderboard delayed to the next completion tick is
// recoverable; one persisted with a round's points missing is not, because
// lp_earned is then wrong, FinalizeLeague folds it into users.xp, and stage 1 is
// gated on leaderboard existence so no later pass rebuilds it.
//
// resolveRound's due-time gate is satisfied here when the caller is the
// completion tick, which waits until EndTime + boundarySettle, and every
// match_time is <= EndTime.
func drainPendingRounds(ctx context.Context, s store.Store, league models.League) error {
	prev := -1
	for i := 0; i < maxDrainRounds; i++ {
		pending, err := nextPendingRoundNumber(ctx, s, league)
		if err != nil {
			return fmt.Errorf("checking pending rounds: %w", err)
		}
		if pending == 0 {
			return nil // every round resolved — safe to score
		}
		// No forward progress: resolveRound returned nil but left the same round
		// pending. Fail loudly rather than loop, so the cause reaches the logs
		// instead of becoming a quietly wrong leaderboard.
		if pending == prev {
			return fmt.Errorf("round %d still pending after resolveRound reported success", pending)
		}
		prev = pending

		if err := resolveRound(ctx, s, league); err != nil {
			return fmt.Errorf("resolving pending round %d: %w", pending, err)
		}
	}
	return fmt.Errorf("still pending after %d drain iterations", maxDrainRounds)
}

// buildLeagueLeaderboard runs two independently-gated stages for one league:
// build the leaderboard rows if they are missing, then submit the on-chain
// distribute() tx if the rewards rows are missing.
//
// The two gates must stay independent. An early return when the leaderboard
// already exists would stop a failed distribute() from ever being retried; as
// written, the rewards-existence check fires on every ticker pass.
func buildLeagueLeaderboard(ctx context.Context, s store.Store, gwClient *gateway.Client, auth *bind.TransactOpts, league models.League) error {
	// Scoring or publishing before every join is read freezes the league
	// without those players, or publishes a list that leaves them out.
	if !ingestionCovers(league) {
		logf("League %s waits for its chain reader to pass its last join time\n", league.ID)
		return nil
	}
	return buildLeagueLeaderboardReady(ctx, s, gwClient, auth, league)
}

// buildLeagueLeaderboardReady performs the two settlement stages once the
// caller has established that every join is present. Production reaches it
// only through buildLeagueLeaderboard's ingestion gate; the dev API calls it
// directly to model an end-of-league transition after its create/join helpers
// have already waited for chain confirmation.
func buildLeagueLeaderboardReady(ctx context.Context, s store.Store, gwClient *gateway.Client, auth *bind.TransactOpts, league models.League) error {
	leaderboardExists, err := s.Leaderboard().ExistsByLeagueID(ctx, league.ID)
	if err != nil {
		return fmt.Errorf("checking leaderboard existence: %w", err)
	}
	if !leaderboardExists {
		// Every round must be resolved before scoring. GetUserTotalPoints SUMs
		// match_participants with no status filter, so an unresolved round
		// contributes 0 silently, its points are missing from lp_earned, and the
		// global leaderboard inherits the shortfall through
		// XP = max(lp_earned,0) * multiplier.
		//
		// The final round needs this: its match_time can sit at EndTime, after
		// which matchmakeAll — in_progress only — can never resolve it. Draining also recovers multi-round backlogs
		// from scheduler downtime.
		//
		// It sits inside the !leaderboardExists branch because once a leaderboard
		// exists its points are baked in, and re-draining on every pass could
		// permanently block the distribute() retry below.
		if err := drainPendingRounds(ctx, s, league); err != nil {
			return fmt.Errorf("league %s not ready to score: %w", league.ID, err)
		}

		pointsMap, err := s.Match().GetUserTotalPoints(ctx, league.ID)
		if err != nil {
			return fmt.Errorf("fetching match points: %w", err)
		}

		participants, err := s.LeagueParticipant().ListByLeague(ctx, league.ID)
		if err != nil {
			return fmt.Errorf("fetching participants: %w", err)
		}

		if len(participants) == 0 {
			if settlesByMerkle(league) {
				// A seed or a sponsorship can fund a league nobody joined; the
				// empty prize list releases it.
				return publishUnpublished(ctx, s, gwClient, auth, league)
			}
			logf("Skipping league %s — no participants\n", league.ID)
			return nil
		}

		rows := computeLeaderboard(league.ID, participants, pointsMap)
		if len(rows) == 0 {
			return nil
		}

		// Strength is the league-wide end-of-league number, not the average of
		// per-match scores, so the snapshots are fetched once per league.
		coinIDs := leaderboard.CollectCoinIDs(participants)
		baselineSnaps, err := s.CoinSnapshot().GetClosestAtOrBefore(ctx, coinIDs, league.StartTime)
		if err != nil {
			return fmt.Errorf("fetching baseline snapshots: %w", err)
		}
		endSnaps, err := s.CoinSnapshot().GetClosestAtOrBefore(ctx, coinIDs, league.EndTime)
		if err != nil {
			return fmt.Errorf("fetching end snapshots: %w", err)
		}

		pByUser := make(map[models.UserID]models.LeagueParticipant, len(participants))
		for _, p := range participants {
			pByUser[p.UserID] = p
		}

		// The "claimed before league end" check below stops a badge claimed
		// after this league's end_time from boosting the LP the player earned
		// in it. One exception: a PRO grant over a badge claimed before the end
		// pays the PRO multiplier on a league not yet finalized
		// (docs/DECISIONS.md, 2026-11-27).
		userIDs := make([]models.UserID, 0, len(participants))
		for _, p := range participants {
			userIDs = append(userIDs, p.UserID)
		}
		badgeByUser, err := s.User().GetClaimedBadgesBulk(ctx, userIDs)
		if err != nil {
			return fmt.Errorf("fetching claimed badges: %w", err)
		}

		// The scheduler computes lp_earned and the repo writes it, so the repo
		// never imports pkg/leaderboard. LP comes from the shared
		// leaderboard.ParticipantLP; only the badge multiplier is
		// scheduler-specific.
		for i := range rows {
			p := pByUser[rows[i].UserID]
			claimed := badgeByUser[rows[i].UserID]
			rows[i].LpEarned = leaderboard.ParticipantLP(league, p, rows[i].TotalPoints, baselineSnaps, endSnaps, league.EndTime)
			rows[i].Multiplier = finisherMultiplier(league, claimed)
		}

		// The stored rank must follow the LP users see, not the raw match points
		// computeLeaderboard ranked by: two participants tied on points but with
		// different portfolio strength must not share a rank while displaying
		// different LP.
		rankByLP(rows)

		if err := s.Leaderboard().FinalizeLeague(ctx, league, rows); err != nil {
			return fmt.Errorf("finalizing leaderboard: %w", err)
		}

		logf("Leaderboard stored for league %s (%d participants)\n", league.ID, len(rows))
	}

	if settlesByMerkle(league) {
		return publishUnpublished(ctx, s, gwClient, auth, league)
	}

	// This block runs on every ticker pass while rewardsExist is false, whether
	// or not stage 1 just ran. A failed distribute() leaves the rewards rows
	// absent, because PrizeDistributed never fires on a reverted tx, so the next
	// pass re-enters here and retries.
	rewardsExist, err := s.Reward().ExistsByLeagueID(ctx, league.ID)
	if err != nil {
		return fmt.Errorf("checking rewards existence: %w", err)
	}
	if !rewardsExist {
		if err := distributeLeague(ctx, league, s, gwClient, auth); err != nil {
			// Log and continue: returning nil keeps the ticker iterating across
			// the remaining leagues, and the next pass finds rewardsExist false
			// and retries this one.
			logErrorf("ERROR: distribute failed for league %s: %v (will retry next pass)\n", league.ID, err)
		}
	}

	return nil
}

// computeLeaderboard builds the initial []LeagueLeaderboard rows ordered by
// match points descending, with provisional ranks from those points. rankByLP
// writes the authoritative ranks once lp_earned exists. Tied points share a
// provisional rank and the next distinct group jumps to position+1.
func computeLeaderboard(leagueID models.LeagueID, participants []models.LeagueParticipant, pointsMap map[models.UserID]float32) []models.LeagueLeaderboard {
	type entry struct {
		userID        models.UserID
		walletAddress string
		totalPoints   float32
	}

	entries := make([]entry, 0, len(participants))
	for _, p := range participants {
		entries = append(entries, entry{
			userID:        p.UserID,
			walletAddress: p.WalletAddress,
			totalPoints:   pointsMap[p.UserID], // zero if not in map (no matches played)
		})
	}

	sort.Slice(entries, func(i, j int) bool {
		return entries[i].totalPoints > entries[j].totalPoints
	})

	// Competition ranking (1,2,2,4) through the same helper the API live
	// leaderboard and rankByLP use, so there is one ranking implementation. These
	// point-based ranks exist only so a caller reading rows before re-ranking
	// sees a consistent order.
	sortedPoints := make([]float64, len(entries))
	for i, e := range entries {
		sortedPoints[i] = float64(e.totalPoints)
	}
	ranks := leaderboard.CompetitionRanks(sortedPoints)

	rows := make([]models.LeagueLeaderboard, 0, len(entries))
	for i, e := range entries {
		rows = append(rows, models.LeagueLeaderboard{
			LeagueID:      leagueID,
			UserID:        e.userID,
			WalletAddress: e.walletAddress,
			Rank:          ranks[i],
			TotalPoints:   e.totalPoints,
		})
	}
	return rows
}

// rankByLP sorts rows by LpEarned descending and rewrites each Rank using
// competition ranking (1, 2, 2, 4). Tied LP shares a rank, and the next distinct
// group takes the 1-based index of its first member.
//
// LP is the user-facing scalar — match points plus portfolio strength, with no
// badge multiplier — so the rank persisted in league_leaderboards must agree
// with it. Ranking by pure LP also keeps the badge multiplier from reordering
// rows; it only scales XP downstream.
func rankByLP(rows []models.LeagueLeaderboard) {
	sort.SliceStable(rows, func(i, j int) bool {
		return rows[i].LpEarned > rows[j].LpEarned
	})
	// The same helper the API live leaderboard uses, so persisted and live ranks
	// cannot drift.
	sorted := make([]float64, len(rows))
	for i := range rows {
		sorted[i] = rows[i].LpEarned
	}
	ranks := leaderboard.CompetitionRanks(sorted)
	for i := range rows {
		rows[i].Rank = ranks[i]
	}
}

// publishUnpublished publishes a Merkle league's list unless the chain has it.
// A failed publish is logged and retried on the next pass.
func publishUnpublished(ctx context.Context, s store.Store, gwClient *gateway.Client, auth *bind.TransactOpts, league models.League) error {
	list, err := s.Settlement().GetList(ctx, league.ID)
	if err != nil {
		return fmt.Errorf("reading the settlement list: %w", err)
	}
	if list != nil && list.PublishTx != nil {
		return nil
	}
	if err := publishSettlement(ctx, s, gwClient, auth, league); err != nil {
		logErrorf("ERROR: publish failed for league %s: %v (will retry next pass)\n", league.ID, err)
	}
	return nil
}

// finisherMultiplier is the badge multiplier a finisher's LP converts at.
func finisherMultiplier(league models.League, b store.ClaimedBadgeRow) float64 {
	return badges.LeagueMultiplier(league, b.ClaimedBadge, badges.MultiplierSince(b.BadgeSince, b.ClaimedAt))
}
