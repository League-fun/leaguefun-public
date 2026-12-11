package handlers

import (
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"slices"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/bots"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// Bot players (docs/DECISIONS.md, 2026-12-03). An operator sets how many bots
// a competition holds. The API plans each bot's join time, and the scheduler
// writes the join when it comes. A bot is never on chain, so it skips the X
// follow gate, the XP gate and the voucher: none of the join path runs for it.

const (
	// MaxBotsPerCompetition is the largest bot count an operator can set.
	// bot_allocations_target_count_check holds the same number, and
	// apps/admin/src/lib/bots.ts mirrors it.
	MaxBotsPerCompetition = 500
	// botNameSampleSize is how many of the newest real players the name style
	// is measured from.
	botNameSampleSize = 5000
)

// Error codes the bot endpoints return, beside the bots.Refusal* codes.
const (
	errBotModeNotBuilt  = "game_mode_not_built"
	errBotLeagueStarted = "league_started"
	errBotNoFreeName    = "no_free_name"
	errBotsChanged      = "bots_changed"
)

// adminBotsResponse is the bot state of one competition.
type adminBotsResponse struct {
	GameMode      models.GameMode `json:"game_mode"`
	CompetitionID uuid.UUID       `json:"competition_id"`
	TargetCount   int             `json:"target_count"`
	// BotsJoined holds a league_participants row. BotsPlanned waits for its
	// join time.
	BotsJoined  int `json:"bots_joined"`
	BotsPlanned int `json:"bots_planned"`
	RealPlayers int `json:"real_players"`
	// Refusal is why the count cannot go up, or "" when it can.
	Refusal string `json:"refusal"`
	// CanRemoveJoined is true before the league starts. After the start a
	// joined bot is in a match, and only planned bots can go.
	CanRemoveJoined bool       `json:"can_remove_joined"`
	MaxBots         int        `json:"max_bots"`
	UpdatedBy       *string    `json:"updated_by"`
	UpdatedAt       *time.Time `json:"updated_at"`
}

func (app *App) botRepo(c *gin.Context) (store.BotRepo, bool) {
	botStore, ok := app.store.(store.BotStore)
	if !ok {
		c.Error(fmt.Errorf("bot store is unavailable"))
		return nil, false
	}
	return botStore.Bot(), true
}

// parseBotTarget reads :game_mode and :competition_id. Only leagues have a
// bot runner today. On false it has written the error.
func parseBotTarget(c *gin.Context) (models.GameMode, uuid.UUID, bool) {
	mode := models.GameMode(c.Param("game_mode"))
	if !models.KnownGameMode(mode) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "game_mode must be league, fly_high or arcade"})
		return "", uuid.Nil, false
	}
	id, err := uuid.Parse(c.Param("competition_id"))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "competition_id is not a uuid"})
		return "", uuid.Nil, false
	}
	if mode != models.GameModeLeague {
		c.JSON(http.StatusUnprocessableEntity, gin.H{"error": errBotModeNotBuilt})
		return "", uuid.Nil, false
	}
	return mode, id, true
}

// botLeagueState is everything the two endpoints read about one league.
type botLeagueState struct {
	league  models.League
	alloc   models.BotAllocation
	hasPlan bool
	entries []models.BotEntry
	real    int
}

func (app *App) readBotLeague(c *gin.Context, repo store.BotRepo, id uuid.UUID) (botLeagueState, bool) {
	ctx := c.Request.Context()
	var st botLeagueState
	league, err := app.store.League().GetByID(ctx, id, nil)
	if app.store.IsErrNotFound(err) {
		c.JSON(http.StatusNotFound, gin.H{"error": "League not found"})
		return st, false
	}
	if err != nil {
		c.Error(err)
		return st, false
	}
	st.league = league
	if st.alloc, st.hasPlan, err = repo.GetAllocation(ctx, models.GameModeLeague, id); err != nil {
		c.Error(err)
		return st, false
	}
	if st.entries, err = repo.Entries(ctx, models.GameModeLeague, id); err != nil {
		c.Error(err)
		return st, false
	}
	participants, err := app.store.LeagueParticipant().ListByLeague(ctx, id)
	if err != nil {
		c.Error(err)
		return st, false
	}
	for _, p := range participants {
		if !models.IsBotUserID(p.UserID) {
			st.real++
		}
	}
	return st, true
}

func botsResponse(st botLeagueState, now time.Time) adminBotsResponse {
	out := adminBotsResponse{
		GameMode:        models.GameModeLeague,
		CompetitionID:   st.league.ID,
		RealPlayers:     st.real,
		Refusal:         bots.AddRefusal(st.league, now),
		CanRemoveJoined: now.Before(st.league.StartTime),
		MaxBots:         MaxBotsPerCompetition,
	}
	for _, e := range st.entries {
		if e.JoinedAt != nil {
			out.BotsJoined++
		} else {
			out.BotsPlanned++
		}
	}
	if st.hasPlan {
		out.TargetCount = st.alloc.TargetCount
		by, at := st.alloc.UpdatedBy, st.alloc.UpdatedAt
		out.UpdatedBy, out.UpdatedAt = &by, &at
	} else {
		out.TargetCount = len(st.entries)
	}
	return out
}

// HandleAdminGetBots implements GET /admin/bots/:game_mode/:competition_id.
func (app *App) HandleAdminGetBots(c *gin.Context) {
	_, id, ok := parseBotTarget(c)
	if !ok {
		return
	}
	repo, ok := app.botRepo(c)
	if !ok {
		return
	}
	st, ok := app.readBotLeague(c, repo, id)
	if !ok {
		return
	}
	c.JSON(http.StatusOK, botsResponse(st, app.clock()))
}

// HandleAdminSetBots implements PUT /admin/bots/:game_mode/:competition_id
// {target_count, expected_count}. It answers the new state. expected_count is
// the bot count the operator saw. A save from an older view is refused, so it
// cannot undo a change it did not show.
//
// Errors:
//   - 409 bots_changed when the bots differ from expected_count, or change
//     while the save runs.
//   - 400 for a count outside 0 to MaxBotsPerCompetition.
//   - 409 with a bots.Refusal* code when the count goes up and the league
//     cannot take a bot.
//   - 409 league_started when the count would remove a bot that already
//     joined a league that has started.
func (app *App) HandleAdminSetBots(c *gin.Context) {
	var req struct {
		TargetCount   *int `json:"target_count"`
		ExpectedCount *int `json:"expected_count"`
	}
	if err := c.ShouldBindJSON(&req); err != nil || req.TargetCount == nil || req.ExpectedCount == nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "target_count and expected_count are required"})
		return
	}
	target := *req.TargetCount
	mode, id, ok := parseBotTarget(c)
	if !ok {
		return
	}
	if target < 0 || target > MaxBotsPerCompetition {
		c.JSON(http.StatusBadRequest, gin.H{"error": fmt.Sprintf("target_count must be from 0 to %d", MaxBotsPerCompetition)})
		return
	}
	repo, ok := app.botRepo(c)
	if !ok {
		return
	}
	st, ok := app.readBotLeague(c, repo, id)
	if !ok {
		return
	}
	now := app.clock()
	rng := rand.New(rand.NewPCG(rand.Uint64(), rand.Uint64()))
	current := len(st.entries)
	if *req.ExpectedCount != current {
		c.JSON(http.StatusConflict, gin.H{"error": errBotsChanged})
		return
	}
	plan := store.BotPlan{
		Allocation: models.BotAllocation{
			GameMode: mode, CompetitionID: id, TargetCount: target,
			UpdatedBy: adminName(c), UpdatedAt: now,
		},
		ExpectedEntries: current,
		RemoveJoined:    now.Before(st.league.StartTime),
	}
	switch {
	case target > current:
		if refusal := bots.AddRefusal(st.league, now); refusal != "" {
			c.JSON(http.StatusConflict, gin.H{"error": refusal})
			return
		}
		if !app.planBotAdds(c, repo, rng, st.league, target-current, now, &plan) {
			return
		}
	case target < current:
		remove, refusal := botsToRemove(rng, st.entries, current-target, plan.RemoveJoined)
		if refusal != "" {
			c.JSON(http.StatusConflict, gin.H{"error": refusal})
			return
		}
		plan.Remove = remove
	}

	if err := repo.ApplyPlan(c.Request.Context(), plan); err != nil {
		if errors.Is(err, store.ErrBotPlanStale) {
			c.JSON(http.StatusConflict, gin.H{"error": errBotsChanged})
			return
		}
		c.Error(err)
		return
	}
	detail := fmt.Sprintf("game_mode=%s competition=%s target=%d from=%d added=%d new_bots=%d removed=%d",
		mode, id, target, current, len(plan.Add), len(plan.NewBots), len(plan.Remove))
	if !app.audit(c, "bots_set", nil, detail) {
		return
	}
	st, ok = app.readBotLeague(c, repo, id)
	if !ok {
		return
	}
	c.JSON(http.StatusOK, botsResponse(st, now))
}

// planBotAdds fills plan with n new entries. It reuses bots that are not in
// the league before it creates new ones, so a bot builds a history across
// leagues as a real player does. On false it has written the error.
func (app *App) planBotAdds(c *gin.Context, repo store.BotRepo, rng *rand.Rand, league models.League, n int, now time.Time, plan *store.BotPlan) bool {
	ctx := c.Request.Context()
	idle, err := repo.IdleBots(ctx, models.GameModeLeague, league.ID, n)
	if err != nil {
		c.Error(err)
		return false
	}
	ids := make([]models.UserID, 0, n)
	for _, bot := range idle {
		ids = append(ids, bot.PrivyUserID)
	}
	if missing := n - len(ids); missing > 0 {
		sample, err := repo.NameSample(ctx, botNameSampleSize)
		if err != nil {
			c.Error(err)
			return false
		}
		style := bots.MeasureNameStyle(sample.RealUsernames)
		taken := bots.NewTaken(sample.AllUsernames)
		for range missing {
			name, ok := bots.NewUsername(rng, style, taken)
			if !ok {
				c.JSON(http.StatusInternalServerError, gin.H{"error": errBotNoFreeName})
				return false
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
	return true
}

// botsToRemove picks n entries to delete. Planned entries go first, latest
// join time first, so the bots that remain join as planned. A joined bot goes
// only when canRemoveJoined; otherwise the refusal is errBotLeagueStarted and
// nothing is removed.
func botsToRemove(rng *rand.Rand, entries []models.BotEntry, n int, canRemoveJoined bool) ([]models.BotEntry, string) {
	var planned, joined []models.BotEntry
	for _, e := range entries {
		if e.JoinedAt == nil {
			planned = append(planned, e)
		} else {
			joined = append(joined, e)
		}
	}
	slices.SortStableFunc(planned, func(a, b models.BotEntry) int { return b.JoinAt.Compare(a.JoinAt) })
	out := planned[:min(n, len(planned))]
	if rest := n - len(out); rest > 0 {
		if !canRemoveJoined {
			return nil, errBotLeagueStarted
		}
		rng.Shuffle(len(joined), func(i, j int) { joined[i], joined[j] = joined[j], joined[i] })
		out = append(slices.Clone(out), joined[:rest]...)
	}
	return out, ""
}
