package main

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/bots"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// Bot players (docs/DECISIONS.md, 2026-12-03). The API plans which bots join
// a league and when. This pass writes each join when its time comes, and the
// payout paths drop bot rows, because a bot never joined on chain.

const (
	// botJoinInterval is how often due bot joins are written. A join lands
	// at most this late, which no player can see.
	botJoinInterval = time.Minute
	// botJoinBatch caps the joins of one pass. The next pass takes the rest.
	botJoinBatch = 500
)

// runBotJoins writes every bot join that is due.
func runBotJoins(ctx context.Context, s store.Store, now time.Time) error {
	botStore, ok := s.(store.BotStore)
	if !ok {
		return errors.New("bot store is unavailable")
	}
	repo := botStore.Bot()
	due, err := repo.DueEntries(ctx, models.GameModeLeague, now, botJoinBatch)
	if err != nil {
		return fmt.Errorf("list due bot joins: %w", err)
	}
	if len(due) == 0 {
		return nil
	}
	byLeague := map[uuid.UUID][]models.BotEntry{}
	var order []uuid.UUID
	for _, entry := range due {
		if _, seen := byLeague[entry.CompetitionID]; !seen {
			order = append(order, entry.CompetitionID)
		}
		byLeague[entry.CompetitionID] = append(byLeague[entry.CompetitionID], entry)
	}
	rng := rand.New(rand.NewPCG(uint64(now.UnixNano()), uint64(len(due))))
	var failed int
	for _, leagueID := range order {
		if err := joinLeagueBots(ctx, s, repo, rng, leagueID, byLeague[leagueID], now); err != nil {
			failed++
			logErrorf("ERROR: bot joins for league %s: %v (will retry next pass)\n", leagueID, err)
		}
	}
	if failed > 0 {
		return fmt.Errorf("bot joins failed in %d of %d leagues", failed, len(order))
	}
	return nil
}

// joinLeagueBots writes the due joins of one league. An entry whose league
// can no longer take a join is dropped, so the panel stops counting it.
func joinLeagueBots(ctx context.Context, s store.Store, repo store.BotRepo, rng *rand.Rand, leagueID uuid.UUID, entries []models.BotEntry, now time.Time) error {
	league, err := s.League().GetByID(ctx, leagueID, nil)
	if err != nil && !s.IsErrNotFound(err) {
		return fmt.Errorf("read league: %w", err)
	}
	if err != nil || bots.LeagueRefusal(league, now) != "" {
		for _, entry := range entries {
			if err := repo.DropEntry(ctx, entry); err != nil {
				return fmt.Errorf("drop bot entry %s: %w", entry.BotUserID, err)
			}
		}
		logf("Bot joins: dropped %d entries of league %s, which no longer takes a join\n", len(entries), leagueID)
		return nil
	}
	input, err := botLeagueInput(ctx, s, repo, league, now)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		team, err := bots.PickTeam(rng, entry.BotUserID, input)
		if err != nil {
			return fmt.Errorf("pick a team for %s: %w", entry.BotUserID, err)
		}
		participant := models.LeagueParticipant{
			LeagueID:       league.ID,
			UserID:         entry.BotUserID,
			JoinedAt:       now,
			Captain:        team.Captain,
			Players:        pgarray.StringArray(team.Players),
			Reserves:       pgarray.StringArray{},
			WalletAddress:  models.BotWalletAddress(entry.BotUserID),
			ScoringVersion: 2,
			ShortCoins:     models.NormalizeShortCoins(team.Shorts),
		}
		if err := repo.JoinLeague(ctx, entry, participant, now); err != nil {
			return fmt.Errorf("write the join of %s: %w", entry.BotUserID, err)
		}
		input.BotTeams = append(input.BotTeams, team)
	}
	logf("Bot joins: %d bots joined league %s\n", len(entries), league.ID)
	return nil
}

// botLeagueInput is what a bot sees when it picks: the coins, what real
// players hold, what the other bots hold, and the last day's price moves.
func botLeagueInput(ctx context.Context, s store.Store, repo store.BotRepo, league models.League, now time.Time) (bots.League, error) {
	input := bots.League{
		Coins:     []string(league.SupportedCoins),
		RealPicks: map[string]int{},
	}
	participants, err := s.LeagueParticipant().ListByLeague(ctx, league.ID)
	if err != nil {
		return input, fmt.Errorf("read participants: %w", err)
	}
	for _, p := range participants {
		if models.IsBotUserID(p.UserID) {
			input.BotTeams = append(input.BotTeams, bots.Team{
				Captain: p.Captain,
				Players: []string(p.Players),
				Shorts:  []string(p.ShortCoins),
			})
			continue
		}
		input.RealPicks[p.Captain] += 2
		for _, coin := range p.Players {
			input.RealPicks[coin]++
		}
	}
	alloc, ok, err := repo.GetAllocation(ctx, models.GameModeLeague, league.ID)
	if err != nil {
		return input, fmt.Errorf("read the bot allocation: %w", err)
	}
	if ok {
		input.PlannedBots = alloc.TargetCount
	}
	input.Change24h, err = coinChange24h(ctx, s, input.Coins, now)
	if err != nil {
		return input, err
	}
	return input, nil
}

// scheduleBotNameSample is how many of the newest real players the name
// style is measured from when a schedule plants bots. It matches the admin
// panel's sample.
const scheduleBotNameSample = 5000

// applyScheduledBots plans the schedule's bot_count onto a newly confirmed
// league (docs/DECISIONS.md, 2026-12-04). Best-effort: a failure is logged and
// the league stays live, so the operator can still set bots on the league
// detail page. A league with no schedule, a zero count, an existing plan, or
// a refusal is a no-op.
func applyScheduledBots(ctx context.Context, s store.Store, league models.League, now time.Time) {
	if league.ScheduleJobID == nil {
		return
	}
	job, err := s.ScheduledJob().GetByID(ctx, *league.ScheduleJobID)
	if err != nil {
		logErrorf("ERROR: schedule bots for %s: read schedule %s: %v\n", league.Name, *league.ScheduleJobID, err)
		return
	}
	if job.BotCount <= 0 {
		return
	}
	botStore, ok := s.(store.BotStore)
	if !ok {
		logErrorf("ERROR: schedule bots for %s: bot store is unavailable\n", league.Name)
		return
	}
	repo := botStore.Bot()
	if _, hasPlan, err := repo.GetAllocation(ctx, models.GameModeLeague, league.ID); err != nil {
		logErrorf("ERROR: schedule bots for %s: read allocation: %v\n", league.Name, err)
		return
	} else if hasPlan {
		return
	}
	if refusal := bots.AddRefusal(league, now); refusal != "" {
		logErrorf("WARN: schedule bots skipped for %s: %s (bot_count=%d)\n", league.Name, refusal, job.BotCount)
		return
	}
	rng := rand.New(rand.NewPCG(uint64(now.UnixNano()), uint64(job.BotCount)))
	plan, err := planScheduleBotAdds(ctx, repo, rng, league, job.BotCount, now)
	if err != nil {
		logErrorf("ERROR: schedule bots for %s: plan %d bots: %v\n", league.Name, job.BotCount, err)
		return
	}
	if err := repo.ApplyPlan(ctx, plan); err != nil {
		logErrorf("ERROR: schedule bots for %s: apply plan: %v\n", league.Name, err)
		return
	}
	logf("Schedule bots: planned %d bots for %s\n", job.BotCount, league.Name)
}

// planScheduleBotAdds builds the BotPlan that plants n bots into a league.
// It mirrors the admin panel's raise path: reuse idle bots, then create new
// ones, and spread join times across the enrollment window.
func planScheduleBotAdds(
	ctx context.Context,
	repo store.BotRepo,
	rng *rand.Rand,
	league models.League,
	n int,
	now time.Time,
) (store.BotPlan, error) {
	plan := store.BotPlan{
		Allocation: models.BotAllocation{
			GameMode:      models.GameModeLeague,
			CompetitionID: league.ID,
			TargetCount:   n,
			UpdatedBy:     "scheduler",
			UpdatedAt:     now,
		},
		ExpectedEntries: 0,
		RemoveJoined:    true,
	}
	idle, err := repo.IdleBots(ctx, models.GameModeLeague, league.ID, n)
	if err != nil {
		return plan, fmt.Errorf("list idle bots: %w", err)
	}
	ids := make([]models.UserID, 0, n)
	for _, bot := range idle {
		ids = append(ids, bot.PrivyUserID)
	}
	if missing := n - len(ids); missing > 0 {
		sample, err := repo.NameSample(ctx, scheduleBotNameSample)
		if err != nil {
			return plan, fmt.Errorf("sample names: %w", err)
		}
		style := bots.MeasureNameStyle(sample.RealUsernames)
		taken := bots.NewTaken(sample.AllUsernames)
		for range missing {
			name, ok := bots.NewUsername(rng, style, taken)
			if !ok {
				return plan, fmt.Errorf("no free bot name")
			}
			id := models.NewBotUserID()
			wallet := models.BotWalletAddress(id)
			plan.NewBots = append(plan.NewBots, models.User{
				PrivyUserID:   id,
				Username:      name,
				PfpIndex:      bots.PickPfp(rng, sample.RealPfps),
				WalletAddress: &wallet,
			})
			ids = append(ids, id)
		}
	}
	times := bots.JoinTimes(rng, n, now, league.EnrollmentStart, league.EnrollmentEnd)
	for i, id := range ids {
		plan.Add = append(plan.Add, models.BotEntry{
			GameMode: models.GameModeLeague, CompetitionID: league.ID, BotUserID: id, JoinAt: times[i],
		})
	}
	return plan, nil
}

// coinChange24h is each coin's price change over the last day. A coin with
// no snapshot at either end is left out, and a momentum bot treats it as
// flat.
func coinChange24h(ctx context.Context, s store.Store, coins []string, now time.Time) (map[string]float64, error) {
	out := map[string]float64{}
	if len(coins) == 0 {
		return out, nil
	}
	latest, err := s.CoinSnapshot().GetClosestAtOrBefore(ctx, coins, now)
	if err != nil {
		return nil, fmt.Errorf("read the latest prices: %w", err)
	}
	dayAgo, err := s.CoinSnapshot().GetClosestAtOrBefore(ctx, coins, now.Add(-24*time.Hour))
	if err != nil {
		return nil, fmt.Errorf("read the prices of a day ago: %w", err)
	}
	for _, coin := range coins {
		then, ok1 := dayAgo[coin]
		last, ok2 := latest[coin]
		if !ok1 || !ok2 || then.CoinValue <= 0 {
			continue
		}
		out[coin] = (last.CoinValue - then.CoinValue) / then.CoinValue
	}
	return out, nil
}
