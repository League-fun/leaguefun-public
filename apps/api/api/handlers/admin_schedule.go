package handlers

import (
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

// The operator's schedule surface: the first admin MUTATIONS in this
// repository, so the audit row and the authorization seam get their first real
// exercise here.
//
// Two rules are enforced here and nowhere else, because until this file nothing
// could break either one:
//
//   - AN EDIT MUST NOT SPLIT A WAVE. `badges.ComputeStreak` groups by
//     `leagues.wave_id`, and jobs under one wave key agree on wave numbers only
//     while they agree on their period. Change one and it leaves the wave
//     silently. Refused unless the caller acknowledges it and the response
//     names who it separates.
//   - A JOB WITH HISTORY IS NEVER DELETED. Its `scheduled_job_fires` rows are
//     what refuse a replay. Disable it instead.
//
// The cursor and the counter are not editable at all — see the column list in
// `ScheduledJobRepo.Update`.

// scheduleJobBody is one schedule as an operator states it. Durations are
// seconds, because a form is not going to carry nanoseconds.
type scheduleJobBody struct {
	DisplayName       string  `json:"display_name"`
	Comment           string  `json:"comment"`
	Enabled           *bool   `json:"enabled"`
	Kind              string  `json:"kind"`
	CronExpr          *string `json:"cron_expr"`
	Timezone          *string `json:"timezone"`
	AnchorAt          *string `json:"anchor_at"`
	IntervalSeconds   int64   `json:"interval_seconds"`
	WaveKey           string  `json:"wave_key"`
	WaveWindowSeconds int64   `json:"wave_window_seconds"`
	EnrollmentSeconds int64   `json:"enrollment_seconds"`
	LeagueSeconds     int64   `json:"league_seconds"`
	RoundSeconds      int64   `json:"round_seconds"`
	// AnnounceLeadSeconds announces the league this long BEFORE enrollment
	// opens. 0 announces when it becomes joinable.
	AnnounceLeadSeconds int64 `json:"announce_lead_seconds"`
	// CoinPoolSize is how many top coins the league draws from. 0 uses the
	// scheduler's own default.
	CoinPoolSize int `json:"coin_pool_size"`
	// OneShot mints once and then retires the schedule. It is how an
	// operator opens a single league without a second mint path.
	OneShot bool `json:"one_shot"`
	// WinnerShareBps and PayoutAlphaBps are the prize shape: how much of the
	// leaderboard is paid and how steeply. 0 for both means the platform
	// default, which is what every schedule paid before these existed.
	WinnerShareBps     int    `json:"winner_share_bps"`
	PayoutAlphaBps     int    `json:"payout_alpha_bps"`
	FixedPrizeSplitBps *[]int `json:"fixed_prize_split_bps" binding:"required"`
	EntryFeeCents      int `json:"entry_fee_cents"`
	SponsorAmountCents int `json:"sponsor_amount_cents"`
	// BotCount is how many bots each minted league should hold. 0 means none.
	// Only valid on an XP-only schedule (free, unsponsored, no Discord gate).
	BotCount int `json:"bot_count"`
	// DeploymentID names the deployment, and so the chain, the schedule creates
	// leagues on. Absent is the default deployment. It is set at create only.
	DeploymentID *string `json:"deployment_id"`
	// ID is set only by the preview, and only when an EXISTING schedule is being
	// edited, so the preview can plan from the cursor the engine plans from. A
	// save never reads it: the path parameter is the id there.
	ID string `json:"id"`
	// AcknowledgeWaveSplit lets an operator save an edit that separates this job
	// from its siblings' wave. It is deliberately not a silent default: the
	// refusal names every job it would split from.
	AcknowledgeWaveSplit bool             `json:"acknowledge_wave_split"`
	DiscordGate          discordGateField `json:"discord_gate"`
	Unlisted             bool             `json:"unlisted"`
	// MinXP and ExcludeFromWaves are required, so a client that omits them is
	// refused instead of clearing an XP gate on edit.
	MinXP            *int  `json:"min_xp"`
	ExcludeFromWaves *bool `json:"exclude_from_waves"`
}

// scheduleJobView is one job as the panel reads it, with the two derived values
// an operator needs in order to judge an edit: when it fires next, and which
// wave that fire lands in.
type scheduleJobView struct {
	ID                  uuid.UUID  `json:"id"`
	DisplayName         string     `json:"display_name"`
	Comment             string     `json:"comment"`
	Enabled             bool       `json:"enabled"`
	Kind                string     `json:"kind"`
	CronExpr            *string    `json:"cron_expr"`
	Timezone            *string    `json:"timezone"`
	AnchorAt            *time.Time `json:"anchor_at"`
	IntervalSeconds     int64      `json:"interval_seconds"`
	WaveKey             string     `json:"wave_key"`
	WaveWindowSeconds   int64      `json:"wave_window_seconds"`
	NextIndex           int        `json:"next_index"`
	EnrollmentSeconds   int64      `json:"enrollment_seconds"`
	LeagueSeconds       int64      `json:"league_seconds"`
	RoundSeconds        int64      `json:"round_seconds"`
	AnnounceLeadSeconds int64      `json:"announce_lead_seconds"`
	CoinPoolSize        int        `json:"coin_pool_size"`
	OneShot             bool       `json:"one_shot"`
	WinnerShareBps      int        `json:"winner_share_bps"`
	PayoutAlphaBps      int        `json:"payout_alpha_bps"`
	FixedPrizeSplitBps  []int      `json:"fixed_prize_split_bps"`
	// PayoutSummary is the ladder in a phrase: how much of the table is paid
	// and what rank 1 takes. "steepness 1.00" is not a number anybody can read
	// at a glance, and the exponent on its own says nothing about where the
	// curve lands (owner, 2026-09-11).
	PayoutSummary      string                `json:"payout_summary"`
	EntryFeeCents      int                   `json:"entry_fee_cents"`
	SponsorAmountCents int                   `json:"sponsor_amount_cents"`
	BotCount           int                   `json:"bot_count"`
	DeploymentID       string                `json:"deployment_id"`
	Chain              *string               `json:"chain"`
	ChainName          *string               `json:"chain_name"`
	LastFireAt         *time.Time            `json:"last_fire_at"`
	NextFireAt         *time.Time            `json:"next_fire_at"`
	NextWaveID         *uuid.UUID            `json:"next_wave_id"`
	NextLeagueName     string                `json:"next_league_name"`
	FireCount          int64                 `json:"fire_count"`
	Deletable          bool                  `json:"deletable"`
	DiscordGate        *adminDiscordGateView `json:"discord_gate"`
	Unlisted           bool                  `json:"unlisted"`
	MinXP              int                   `json:"min_xp"`
	ExcludeFromWaves   bool                  `json:"exclude_from_waves"`
}

const secondNs = int64(time.Second)

// validateLadder refuses a prize shape an operator did not state.
//
// There is no platform default here any more (owner, 2026-09-11). A field that
// silently means something else when left blank is a field nobody reads: the
// panel showed one number, the row held a second, and 0 quietly became 30%.
// Every schedule states its own shape.
//
// distribution.Ladder still maps 0 to the historical shape, and that is for
// LEAGUE ROWS ONLY — every league minted before these columns existed carries
// 0, and those leagues must keep paying what they opened with.
func validateLadder(winnerShareBps, payoutAlphaBps int) error {
	if winnerShareBps < distribution.MinWinnerShareBps || winnerShareBps > 10000 {
		return fmt.Errorf("winner_share_bps must be between %d and 10000 (3000 is the top 30%%)",
			distribution.MinWinnerShareBps)
	}
	if payoutAlphaBps < 1 || payoutAlphaBps > distribution.MaxAlphaBps {
		return fmt.Errorf("payout_alpha_bps must be between 1 and %d (6500 is an exponent of 0.65)",
			distribution.MaxAlphaBps)
	}
	return nil
}

func validateFixedPrizeSplit(split []int) error {
	if len(split) == 0 {
		return nil
	}
	if len(split) > distribution.MaxFixedPlaces {
		return fmt.Errorf("fixed_prize_split_bps must contain 1 to %d paid places",
			distribution.MaxFixedPlaces)
	}
	sum := 0
	for i, share := range split {
		if share < 100 || share%100 != 0 {
			return fmt.Errorf("fixed_prize_split_bps[%d] must be a whole percent of at least 1%%", i)
		}
		if i > 0 && share > split[i-1] {
			return fmt.Errorf("fixed_prize_split_bps must be non-increasing")
		}
		sum += share
	}
	if sum != 10000 {
		return fmt.Errorf("fixed_prize_split_bps must sum to 10000")
	}
	return nil
}

// validatePrizeShape checks the shape a league will actually pay on.
//
// A fixed split replaces the ladder — Normalized reads the split and ignores
// the two ladder numbers — so the ladder is only checked when there is no
// split. The admin form disables the ladder fields as soon as a split is on,
// and refusing a value an operator cannot reach would leave them with no way
// to save.
func validatePrizeShape(winnerShareBps, payoutAlphaBps int, split []int) error {
	if err := validateFixedPrizeSplit(split); err != nil {
		return err
	}
	if len(split) > 0 {
		return nil
	}
	return validateLadder(winnerShareBps, payoutAlphaBps)
}

// ladderOf is the prize shape a schedule mints its leagues on.
func ladderOf(job models.ScheduledJob) distribution.Ladder {
	return distribution.Ladder{
		WinnerShareBps: job.WinnerShareBps,
		AlphaBps:       job.PayoutAlphaBps,
		FixedSplitBps:  append([]int(nil), job.FixedPrizeSplitBps...),
	}
}

// listedFixedPlaces is how many places the list column spells out before it
// summarizes. It matches packages/core's LISTED_PLACES, so the panel's list
// and a player's league page break at the same size.
const listedFixedPlaces = 4

// payoutSummaryOf renders a ladder as the two facts a list can show: how much
// of the table is paid, and what the top of it takes.
//
// It is computed with the function that pays the league, over the same
// hundred-player board the form's explainer uses, so the list and the form
// cannot disagree about what a schedule does.
func payoutSummaryOf(ladder distribution.Ladder) string {
	normalized := ladder.Normalized()
	if split := normalized.FixedSplitBps; len(split) > 0 {
		// A split may pay up to MaxFixedPlaces. A list column has room for a
		// handful, so past that it states the ends and the count.
		if len(split) > listedFixedPlaces {
			return fmt.Sprintf("top %d places: %s / %s … / %s", len(split),
				formatBps(split[0]), formatBps(split[1]), formatBps(split[len(split)-1]))
		}
		parts := make([]string, len(split))
		for i, share := range split {
			parts[i] = formatBps(share)
		}
		return fmt.Sprintf("top %d places: %s", len(parts), strings.Join(parts, " / "))
	}
	rows := make([]models.LeagueLeaderboard, payoutPreviewSize)
	for i := range rows {
		rows[i].Rank = i + 1
	}
	winners := distribution.WinnerCutoffFor(rows, ladder)
	if winners < 1 {
		return ""
	}
	bps := distribution.ComputeBpsFor(rows, ladder)
	return fmt.Sprintf("top %d%% paid, #1 takes %s",
		winners*100/payoutPreviewSize, formatBps(bps[0]))
}

func (app *App) viewOf(job models.ScheduledJob, fires int64) scheduleJobView {
	chain := app.chainFieldsOf(job.DeploymentID)
	shape := ladderOf(job).Normalized()
	v := scheduleJobView{
		Chain: optionalText(chain.Chain), ChainName: optionalText(chain.ChainName),
		ID: job.ID, DisplayName: job.DisplayName, Comment: job.Comment,
		Enabled: job.Enabled,
		Kind:    job.Kind, CronExpr: job.CronExpr, Timezone: job.Timezone,
		AnchorAt: job.AnchorAt, WaveKey: job.WaveKey,
		WaveWindowSeconds:   job.WaveWindowNs / secondNs,
		NextIndex:           job.NextIndex,
		EnrollmentSeconds:   job.EnrollmentDurationNs / secondNs,
		LeagueSeconds:       job.LeagueDurationNs / secondNs,
		RoundSeconds:        job.RoundDurationNs / secondNs,
		AnnounceLeadSeconds: job.AnnounceLeadNs / secondNs,
		CoinPoolSize:        job.CoinPoolSize,
		OneShot:             job.OneShot,
		WinnerShareBps:      shape.WinnerShareBps,
		PayoutAlphaBps:      shape.AlphaBps,
		FixedPrizeSplitBps:  append([]int{}, shape.FixedSplitBps...),
		PayoutSummary:       payoutSummaryOf(shape),
		EntryFeeCents:       job.EntryFeeCents, SponsorAmountCents: job.SponsorAmountCents,
		BotCount:     job.BotCount,
		DeploymentID: job.DeploymentID,
		LastFireAt:   job.LastFireAt,
		FireCount:    fires, Deletable: fires == 0,
		NextLeagueName:   schedule.LeagueName(job.DisplayName, job.NextIndex),
		DiscordGate:      discordGateAdminView(job.DiscordGuildID, job.DiscordGuildName, job.DiscordChannelID, job.DiscordInviteURL, job.DiscordRoleIDs, job.DiscordRoleNames),
		Unlisted:         job.Unlisted,
		MinXP:            job.MinXP,
		ExcludeFromWaves: job.ExcludeFromWaves,
	}
	if job.IntervalNs != nil {
		v.IntervalSeconds = *job.IntervalNs / secondNs
	}
	// The next fire and its wave are what make a split visible BEFORE it is
	// saved. A job with no cursor has no next fire, which is its own answer.
	//
	// Planned from the CURSOR, not from now, because that is what the engine
	// plans from. A fire that is already due but not yet minted is the one an
	// operator is waiting on; computing from now would skip it and show the
	// one after, which for a job opened seconds ago reads as a whole period of
	// nothing happening.
	if next, ok, err := nextFireFromCursor(job, time.Now().UTC()); err == nil && ok {
		v.NextFireAt = &next
		v.NextWaveID = schedule.LeagueWave(job, schedule.WaveID(job, next))
	}
	return v
}

func nextFireFromCursor(job models.ScheduledJob, fallback time.Time) (time.Time, bool, error) {
	return schedule.NextFire(job, scheduleCursor(job, fallback))
}

func scheduleCursor(job models.ScheduledJob, fallback time.Time) time.Time {
	if job.LastFireAt != nil {
		return *job.LastFireAt
	}
	return fallback
}

// applyBody turns an operator's statement into a job, leaving the cursor and
// the counter to whatever the caller already holds.
func applyBody(job *models.ScheduledJob, body scheduleJobBody) error {
	if strings.TrimSpace(body.DisplayName) == "" {
		return fmt.Errorf("display_name is required")
	}
	job.DisplayName = strings.TrimSpace(body.DisplayName)
	job.Comment = strings.TrimSpace(body.Comment)
	if body.Enabled != nil {
		job.Enabled = *body.Enabled
	}

	switch body.Kind {
	case models.KindInterval:
		if body.IntervalSeconds <= 0 {
			return fmt.Errorf("an interval schedule needs a positive interval_seconds")
		}
		interval := body.IntervalSeconds * secondNs
		job.Kind = models.KindInterval
		job.IntervalNs = &interval
		// An absent anchor is not an error on create: anchorOrNow fills it, and
		// for a one-shot job it has to, because "now minus one period" is what
		// makes the single fire due at once. On update the existing anchor
		// stands, so leaving the field out is how an operator changes anything
		// else without moving the calendar.
		if body.AnchorAt != nil {
			anchor, err := time.Parse(time.RFC3339, *body.AnchorAt)
			if err != nil {
				return fmt.Errorf("anchor_at is not RFC3339: %w", err)
			}
			anchorUTC := anchor.UTC()
			job.AnchorAt = &anchorUTC
		}
		job.CronExpr, job.Timezone = nil, nil
	case models.KindCron:
		if body.CronExpr == nil || strings.TrimSpace(*body.CronExpr) == "" {
			return fmt.Errorf("a cron schedule needs a cron_expr")
		}
		tz := "UTC"
		if body.Timezone != nil && strings.TrimSpace(*body.Timezone) != "" {
			tz = strings.TrimSpace(*body.Timezone)
		}
		// Parse it here rather than at the next tick: an expression the engine
		// cannot read would otherwise pause a league until somebody read a log.
		if _, err := schedule.ValidateCron(*body.CronExpr, tz); err != nil {
			return err
		}
		job.Kind = models.KindCron
		expr := strings.TrimSpace(*body.CronExpr)
		job.CronExpr, job.Timezone = &expr, &tz
		job.AnchorAt, job.IntervalNs = nil, nil
	default:
		return fmt.Errorf("kind must be %q or %q", models.KindInterval, models.KindCron)
	}

	job.WaveKey = strings.TrimSpace(body.WaveKey)
	if job.WaveKey == "" {
		job.WaveKey = "default"
	}
	job.WaveWindowNs = body.WaveWindowSeconds * secondNs
	if job.WaveWindowNs <= 0 {
		// One wave per fire is the sane default, and for an interval job it is
		// what makes its slots agree with their siblings.
		if job.IntervalNs != nil {
			job.WaveWindowNs = *job.IntervalNs
		} else {
			return fmt.Errorf("a cron schedule needs a positive wave_window_seconds")
		}
	}
	job.EnrollmentDurationNs = body.EnrollmentSeconds * secondNs
	job.LeagueDurationNs = body.LeagueSeconds * secondNs
	job.RoundDurationNs = body.RoundSeconds * secondNs
	if job.EnrollmentDurationNs <= 0 || job.LeagueDurationNs <= 0 || job.RoundDurationNs <= 0 {
		return fmt.Errorf("enrollment_seconds, league_seconds and round_seconds must all be positive")
	}
	if body.EntryFeeCents < 0 || body.SponsorAmountCents < 0 {
		return fmt.Errorf("entry_fee_cents and sponsor_amount_cents cannot be negative")
	}
	job.AnnounceLeadNs = body.AnnounceLeadSeconds * secondNs
	if job.AnnounceLeadNs < 0 {
		return fmt.Errorf("announce_lead_seconds cannot be negative")
	}
	// A lead longer than the enrollment window would announce a league before
	// the previous one of the same schedule has closed, which reads as two
	// open leagues to every player.
	if job.AnnounceLeadNs > job.EnrollmentDurationNs {
		return fmt.Errorf("announce_lead_seconds cannot exceed enrollment_seconds")
	}
	if body.CoinPoolSize < 0 {
		return fmt.Errorf("coin_pool_size cannot be negative")
	}
	job.CoinPoolSize = body.CoinPoolSize
	split := *body.FixedPrizeSplitBps
	if err := validatePrizeShape(body.WinnerShareBps, body.PayoutAlphaBps, split); err != nil {
		return err
	}
	job.WinnerShareBps = body.WinnerShareBps
	job.PayoutAlphaBps = body.PayoutAlphaBps
	job.FixedPrizeSplitBps = append([]int{}, split...)
	job.EntryFeeCents = body.EntryFeeCents
	job.SponsorAmountCents = body.SponsorAmountCents
	if body.BotCount < 0 || body.BotCount > MaxBotsPerCompetition {
		return fmt.Errorf("bot_count must be from 0 to %d", MaxBotsPerCompetition)
	}
	if body.BotCount > 0 && (body.EntryFeeCents > 0 || body.SponsorAmountCents > 0) {
		return fmt.Errorf("bots go only into XP-only leagues: entry_fee_cents and sponsor_amount_cents must be 0")
	}
	job.BotCount = body.BotCount
	if body.MinXP == nil || body.ExcludeFromWaves == nil {
		return fmt.Errorf("min_xp and exclude_from_waves are required")
	}
	if *body.MinXP < 0 {
		return fmt.Errorf("min_xp cannot be negative")
	}
	job.MinXP = *body.MinXP
	job.ExcludeFromWaves = *body.ExcludeFromWaves
	job.Unlisted = body.Unlisted
	return nil
}

// scheduleBotConflict refuses a bot count the mint could not apply: bots go
// only into XP-only leagues, and a Discord gate refuses them (docs/DECISIONS.md,
// 2026-12-03 and 2026-12-04). Entry fee and sponsor are checked in applyBody.
func scheduleBotConflict(job models.ScheduledJob) error {
	if job.BotCount <= 0 {
		return nil
	}
	if job.DiscordGuildID != nil {
		return fmt.Errorf("bots cannot join a Discord-gated league")
	}
	return nil
}

// setOneShot applies the create-time-only `one_shot` property.
//
// It is deliberately NOT in applyBody, which an edit also runs: flipping a
// retired one-shot to recurring un-retires it and the engine fires it again,
// and flipping a live schedule to one-shot retires it after its next mint.
// Neither is an edit anybody means to make, and `next_index` and the cursor are
// kept out of the edit path for the same reason.
func setOneShot(job *models.ScheduledJob, body scheduleJobBody) {
	job.OneShot = body.OneShot
}

// HandleAdminListSchedules implements GET /admin/schedules.
// This list is the schedules an OPERATOR MANAGES, which is not the same set as
// the rows in the table.
//
// A one-shot is a receipt for "open one league", not a schedule. It exists as a
// job so that opening one league reuses the engine's claim, voucher and nonce
// sequence rather than being a second mint path — but once its league exists it
// has nothing an operator can act on, and listing it beside the recurring
// schedules buried them under one row per league ever opened by hand.
//
// It stays visible while it still has work: not yet fired, or fired and failed.
// Dropping those too would make a one-off whose mint FAILED invisible, with no
// league to find it by either.
func (app *App) HandleAdminListSchedules(c *gin.Context) {
	ctx := c.Request.Context()
	jobs, err := app.store.ScheduledJob().List(ctx)
	if err != nil {
		c.Error(err)
		return
	}
	now := time.Now().UTC()
	out := make([]scheduleJobView, 0, len(jobs))
	for _, job := range jobs {
		fires, ferr := app.store.ScheduledJob().CountFires(ctx, job.ID)
		if ferr != nil {
			c.Error(ferr)
			return
		}
		if job.OneShot && fires > 0 {
			open, oerr := app.store.ScheduledJob().ListOpenFailures(
				ctx, job.ID, now, time.Duration(job.EnrollmentDurationNs))
			if oerr != nil {
				c.Error(oerr)
				return
			}
			if len(open) == 0 {
				continue // it did the one thing it exists for
			}
		}
		out = append(out, app.viewOf(job, fires))
	}
	c.JSON(http.StatusOK, gin.H{"schedules": out})
}

// HandleAdminCreateSchedule implements POST /admin/schedules.
func (app *App) HandleAdminCreateSchedule(c *gin.Context) {
	var body scheduleJobBody
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	ctx := c.Request.Context()
	if !body.DiscordGate.Set {
		c.JSON(http.StatusBadRequest, gin.H{"error": "discord_gate is required; use null to clear it"})
		return
	}

	job := models.ScheduledJob{NextIndex: 1}
	if err := applyBody(&job, body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	setOneShot(&job, body)
	deployment, err := app.scheduleDeployment(body.DeploymentID)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	job.DeploymentID = deployment
	if err := app.validateFixedSplitDeployment(job.FixedPrizeSplitBps, deployment); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := app.applyDiscordGate(ctx, &job, body.DiscordGate, true); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := scheduleBotConflict(job); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if refused := app.refuseWaveSplit(c, nil, job, body.AcknowledgeWaveSplit); refused {
		return
	}

	// The number a new job starts at comes from the leagues that already carry
	// this name, across both prefixes. Typing it would be how "#1" lands beside
	// an existing "#92".
	index, err := schedule.SeedNextIndex(ctx, app.store, job.DisplayName)
	if err != nil {
		c.Error(err)
		return
	}
	job.NextIndex = index
	// The anchor and the cursor are two different questions, and a cron schedule
	// answers only the second: it carries no anchor, and a nil cursor makes
	// PlanFire a no-op forever.
	job.AnchorAt = anchorOrNow(job)
	job.LastFireAt = initialCursor(job)
	job.CreatedBy, job.UpdatedBy = adminName(c), adminName(c)

	if err := app.store.ScheduledJob().Create(ctx, &job); err != nil {
		if isUniqueViolation(err) {
			c.JSON(http.StatusConflict, gin.H{"error": "a schedule with that name already exists"})
			return
		}
		c.Error(err)
		return
	}
	app.auditSchedule(c, "schedule_create", job, fmt.Sprintf("kind=%s next_index=%d", job.Kind, job.NextIndex))
	c.JSON(http.StatusCreated, app.viewOf(job, 0))
}

// HandleAdminUpdateSchedule implements PATCH /admin/schedules/:id.
func (app *App) HandleAdminUpdateSchedule(c *gin.Context) {
	id, ok := parseUUIDParam(c, "id")
	if !ok {
		return
	}
	var body scheduleJobBody
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	ctx := c.Request.Context()
	if !body.DiscordGate.Set {
		c.JSON(http.StatusBadRequest, gin.H{"error": "discord_gate is required; use null to clear it"})
		return
	}

	job, err := app.store.ScheduledJob().GetByID(ctx, id)
	if err != nil {
		app.scheduleNotFound(c, err)
		return
	}
	// A one-shot has no calendar to edit, and this is where that rule LIVES.
	//
	// Hiding the Edit button keeps an honest operator out; it keeps nothing.
	// Without this, a crafted PATCH reschedules a retired receipt, renames it,
	// or — before `one_shot` left applyBody — un-retired it into a recurring
	// schedule that the engine then fires again, because nothing about having
	// fired stops a job that is no longer one-shot.
	//
	// Pausing, resuming and deleting have their own endpoints and still work.
	if job.OneShot {
		c.JSON(http.StatusConflict, gin.H{
			"error": "a one-off league has no schedule to edit; it fires once and retires"})
		return
	}

	if body.DeploymentID != nil && job.DeploymentID != *body.DeploymentID {
		c.JSON(http.StatusConflict, gin.H{
			"error": "a schedule's deployment is fixed at create; create a second schedule for another deployment"})
		return
	}

	// The row as it stands, before applyBody rewrites it. The wave guard needs
	// the OLD wave key: a job that leaves its family by renaming the key would
	// otherwise walk past the guard that refuses a period change.
	stored := *job
	if err := applyBody(job, body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := app.validateFixedSplitDeployment(job.FixedPrizeSplitBps, job.DeploymentID); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := app.applyDiscordGate(ctx, job, body.DiscordGate, true); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if err := scheduleBotConflict(*job); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if refused := app.refuseWaveSplit(c, &stored, *job, body.AcknowledgeWaveSplit); refused {
		return
	}
	if job.Kind == models.KindInterval && job.AnchorAt == nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "an interval schedule needs an anchor_at"})
		return
	}
	job.UpdatedBy = adminName(c)
	if err := app.store.ScheduledJob().Update(ctx, job); err != nil {
		if isUniqueViolation(err) {
			c.JSON(http.StatusConflict, gin.H{"error": "a schedule with that name already exists"})
			return
		}
		c.Error(err)
		return
	}
	fires, _ := app.store.ScheduledJob().CountFires(ctx, job.ID)
	app.auditSchedule(c, "schedule_update", *job, fmt.Sprintf("kind=%s enabled=%t", job.Kind, job.Enabled))
	c.JSON(http.StatusOK, app.viewOf(*job, fires))
}

// HandleAdminSetScheduleEnabled implements POST /admin/schedules/:id/enabled.
func (app *App) HandleAdminSetScheduleEnabled(c *gin.Context) {
	id, ok := parseUUIDParam(c, "id")
	if !ok {
		return
	}
	var body struct {
		Enabled bool `json:"enabled"`
		// Enabling a schedule that is a wave behind its siblings splits the
		// wave, so this path takes the same acknowledgement an edit does.
		AcknowledgeWaveSplit bool `json:"acknowledge_wave_split"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	ctx := c.Request.Context()
	job, err := app.store.ScheduledJob().GetByID(ctx, id)
	if err != nil {
		app.scheduleNotFound(c, err)
		return
	}
	// Turning a schedule ON is when a lagged one becomes a wave problem: the
	// guard ignores a paused schedule, because one that mints nothing cannot
	// disagree about a wave number. Create and PATCH both run this; enable did
	// not, and enabling is exactly what the deploy's seed invites for
	// `Free Money`.
	if body.Enabled && !job.Enabled {
		candidate := *job
		candidate.Enabled = true
		if refused := app.refuseWaveSplit(c, nil, candidate, body.AcknowledgeWaveSplit); refused {
			return
		}
	}

	if err := app.store.ScheduledJob().SetEnabled(ctx, id, body.Enabled); err != nil {
		c.Error(err)
		return
	}
	job.Enabled = body.Enabled
	fires, _ := app.store.ScheduledJob().CountFires(ctx, id)
	app.auditSchedule(c, "schedule_set_enabled", *job, fmt.Sprintf("enabled=%t", body.Enabled))
	c.JSON(http.StatusOK, app.viewOf(*job, fires))
}

// HandleAdminDeleteSchedule implements DELETE /admin/schedules/:id.
func (app *App) HandleAdminDeleteSchedule(c *gin.Context) {
	id, ok := parseUUIDParam(c, "id")
	if !ok {
		return
	}
	ctx := c.Request.Context()
	job, err := app.store.ScheduledJob().GetByID(ctx, id)
	if err != nil {
		app.scheduleNotFound(c, err)
		return
	}
	fires, err := app.store.ScheduledJob().CountFires(ctx, id)
	if err != nil {
		c.Error(err)
		return
	}
	if fires > 0 {
		// Refused in the handler AND by scheduled_job_fires_job_fkey, which is
		// ON DELETE RESTRICT. The fire rows are what refuse a replay; deleting
		// them would put every league this job ever minted back outside the
		// guard.
		c.JSON(http.StatusConflict, gin.H{
			"error":      "this schedule has fired and cannot be deleted",
			"fire_count": fires,
			"remedy":     "disable it instead — its fire rows are what stop a replay re-minting its leagues",
		})
		return
	}
	if err := app.store.ScheduledJob().Delete(ctx, id); err != nil {
		c.Error(err)
		return
	}
	app.auditSchedule(c, "schedule_delete", *job, "never fired")
	c.JSON(http.StatusOK, gin.H{"deleted": id})
}

// HandleAdminSetLeagueHidden implements POST /admin/leagues/:league_id/hidden.
func (app *App) HandleAdminSetLeagueHidden(c *gin.Context) {
	raw := c.Param("league_id")
	id, err := uuid.Parse(raw)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "league_id is not a uuid"})
		return
	}
	var body struct {
		Hidden bool `json:"hidden"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	ctx := c.Request.Context()
	leagueID := models.LeagueID(id)
	if err := app.store.League().SetHidden(ctx, leagueID, body.Hidden); err != nil {
		if app.store.IsErrNotFound(err) {
			c.JSON(http.StatusNotFound, gin.H{"error": "league_not_found"})
			return
		}
		c.Error(err)
		return
	}
	detail := fmt.Sprintf("hidden=%t league=%s", body.Hidden, id)
	name := c.MustGet("admin_name").(string)
	if err := app.store.AdminAudit().Insert(ctx, models.AdminAuditLog{
		AdminName: name, Action: "league_set_hidden", Detail: &detail,
	}); err != nil {
		c.Error(err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"league_id": id, "hidden": body.Hidden})
}

// ── helpers ─────────────────────────────────────────────────────────────────

// scheduleDeployment resolves the deployment a new schedule creates leagues on
// (docs/DECISIONS.md 2026-09-23 #11 and #12). A request that names none takes
// the default deployment GET /admin/deployments marks. A named deployment must
// be one this box creates scheduled leagues on.
func (app *App) scheduleDeployment(requested *string) (string, error) {
	if app.chains == nil || app.chains.config.BaseDeployment == "" {
		return "", fmt.Errorf("this server has no registered deployment to create leagues on")
	}
	if requested == nil || *requested == app.chains.config.BaseDeployment {
		return app.chains.config.BaseDeployment, nil
	}
	if _, runs := app.chains.config.SolanaDeployments[*requested]; !runs {
		return "", fmt.Errorf("deployment_id %q is not a deployment this server creates leagues on", *requested)
	}
	if !app.solanaSchedulable(*requested) {
		return "", fmt.Errorf("deployment_id %q cannot take schedules on this server: it needs solana_rpc_url, "+
			"solana_settlement_authority_key, settlement.prize_files, and a solana_voucher_signer_key that signs for it", *requested)
	}
	return *requested, nil
}

// solanaSchedulable reports whether the scheduler has the keys to create a
// Solana deployment's scheduled leagues. Without them every fire fails.
func (app *App) solanaSchedulable(id string) bool {
	_, signs := app.chains.config.SolanaSigners[id]
	return signs && app.chains.config.SolanaSettlementAuthority && app.chains.config.PrizeFilesConfigured
}

func (app *App) validateFixedSplitDeployment(split []int, deployment string) error {
	if len(split) == 0 {
		return nil
	}
	if app.chains == nil {
		return fmt.Errorf("fixed_prize_split_bps requires Merkle settlement")
	}
	if deployment != app.chains.config.BaseDeployment {
		return nil
	}
	if !app.chains.config.BaseMerkle || !app.chains.config.BaseMerklePublishing {
		return fmt.Errorf("fixed_prize_split_bps requires Merkle settlement")
	}
	return nil
}

// refuseWaveSplit answers 409 when this save would take the job out of its
// siblings' wave, unless the operator said they meant it. It writes the
// response and reports whether it did.
func (app *App) refuseWaveSplit(c *gin.Context, stored *models.ScheduledJob, job models.ScheduledJob, acknowledged bool) bool {
	if acknowledged {
		return false
	}
	all, err := app.store.ScheduledJob().List(c.Request.Context())
	if err != nil {
		c.Error(err)
		return true
	}
	conflicts := schedule.WaveFamilyConflict(job, all)
	why := "jobs under one wave key share a wave only while they agree on kind and period AND their anchors sit within one period, and a player's streak counts waves"
	if stored != nil {
		// Moving to a new key leaves the old family. The refusal below offers
		// exactly that as the remedy for a period change, so it cannot also be
		// the way around the guard.
		if left := schedule.WaveFamilyLeft(*stored, job, all); len(left) > 0 {
			conflicts = append(conflicts, left...)
			why = "this schedule is moving to another wave key, so it leaves the wave these are in"
		}
	}
	if len(conflicts) == 0 {
		return false
	}
	c.JSON(http.StatusConflict, gin.H{
		"error":           "this schedule would leave the wave its siblings are in",
		"splits_from":     conflicts,
		"why":             why,
		"to_proceed":      "send acknowledge_wave_split: true",
		"wave_key":        job.WaveKey,
		"acknowledgeable": true,
	})
	return true
}

func (app *App) scheduleNotFound(c *gin.Context, err error) {
	if app.store.IsErrNotFound(err) {
		c.JSON(http.StatusNotFound, gin.H{"error": "schedule_not_found"})
		return
	}
	c.Error(err)
}

func (app *App) auditSchedule(c *gin.Context, action string, job models.ScheduledJob, detail string) {
	full := fmt.Sprintf("%s job=%s name=%q", detail, job.ID, job.DisplayName)
	name := c.MustGet("admin_name").(string)
	if err := app.store.AdminAudit().Insert(c.Request.Context(), models.AdminAuditLog{
		AdminName: name, Action: action, Detail: &full,
	}); err != nil {
		c.Error(err)
	}
}

func adminName(c *gin.Context) string {
	if v, ok := c.Get("admin_name"); ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return "admin"
}

func parseUUIDParam(c *gin.Context, name string) (uuid.UUID, bool) {
	id, err := uuid.Parse(c.Param(name))
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": name + " is not a uuid"})
		return uuid.Nil, false
	}
	return id, true
}

// anchorOrNow gives a new interval job an anchor if the operator left it out.
// A cron job has none by construction.
//
// A ONE-SHOT job is anchored one period in the PAST, so its single fire is due
// immediately and the one-minute ticker mints it. Anchoring it at now would put
// that fire a whole period away, which for "open a league" is not what the
// operator asked for — they asked for a league, not a schedule.
func anchorOrNow(job models.ScheduledJob) *time.Time {
	if job.Kind != models.KindInterval {
		return nil
	}
	if job.AnchorAt != nil && !job.OneShot {
		return job.AnchorAt
	}
	now := time.Now().UTC().Truncate(time.Second)
	if job.OneShot && job.IntervalNs != nil {
		due := now.Add(-time.Duration(*job.IntervalNs))
		return &due
	}
	return &now
}

// initialCursor is the `last_fire_at` a NEW schedule starts from.
//
// It is not always the anchor, and a cron schedule has no anchor at all — the
// kind CHECK forbids one. PlanFire produces no work for a nil cursor, so a cron
// schedule created with the anchor copied onto the cursor was enabled, valid,
// and permanently inert: every tick a no-op, while the panel showed a next run
// the engine would never claim.
//
// `now` is the right cursor for cron. The cursor means "everything up to here is
// decided", so a fresh schedule starts deciding from the moment it is made
// rather than replaying its expression from the epoch.
func initialCursor(job models.ScheduledJob) *time.Time {
	if job.Kind == models.KindInterval {
		return anchorOrNow(job)
	}
	now := time.Now().UTC().Truncate(time.Second)
	return &now
}

func isUniqueViolation(err error) bool {
	return err != nil && strings.Contains(err.Error(), "duplicate key value")
}
