package main

import (
	"context"
	"net/http"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

// The dev seams the schedule engine needs, and why the end-to-end suite cannot
// do without them.
//
// The suite needs a fire to happen at a time it controls. The live league tick
// runs every minute and lists enabled jobs only, so a job created here is
// stored paused and only the dev tick plans it. Otherwise the live tick can
// claim the fire between the create and the dev tick, and the suite sees an
// empty plan.
//
// Gated exactly like every other route here: `dev.dev_api` cannot be true under
// a production-resolving APP_ENV (pkg/config/appenv.go, issues #165/#235).

// devCreateJobBody is one schedule, as an operator would state it.
type devCreateJobBody struct {
	DisplayName        string `json:"display_name"`
	IntervalSeconds    int64  `json:"interval_seconds"`
	AnchorSecondsAgo   int64  `json:"anchor_seconds_ago"`
	EnrollmentSeconds  int64  `json:"enrollment_seconds"`
	LeagueSeconds      int64  `json:"league_seconds"`
	RoundSeconds       int64  `json:"round_seconds"`
	EntryFeeCents      int    `json:"entry_fee_cents"`
	SponsorAmountCents int    `json:"sponsor_amount_cents"`
	WaveKey            string `json:"wave_key"`
	ExcludeFromWaves   bool   `json:"exclude_from_waves"`
	// DeploymentID is the deployment the job creates on; absent is this
	// scheduler's Base deployment.
	DeploymentID *string `json:"deployment_id"`
}

// devCreateJob creates one scheduled job, numbering it the way the product
// does.
//
// `next_index` comes from schedule.SeedNextIndex, which reads the maximum "#N"
// across BOTH name prefixes. That is the whole of issue #217 in one call: read
// one prefix and a renamed league mints "#1" beside an existing "#92", because
// the full strings differ and no unique index fires. Seeding it here rather
// than letting the caller pass a number is what makes the suite test the rule
// instead of testing its own arithmetic.
func (app App) devCreateJob(c *gin.Context) {
	var body devCreateJobBody
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if body.DisplayName == "" || body.IntervalSeconds <= 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "display_name and a positive interval_seconds are required"})
		return
	}

	ctx := c.Request.Context()
	index, err := schedule.SeedNextIndex(ctx, app.store, body.DisplayName)
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}

	interval := body.IntervalSeconds * int64(time.Second)
	anchor := time.Now().UTC().Add(-time.Duration(body.AnchorSecondsAgo) * time.Second).Truncate(time.Second)
	var deployment string
	switch {
	case body.DeploymentID != nil:
		deployment = *body.DeploymentID
	case baseDeploymentID != nil:
		deployment = *baseDeploymentID
	default:
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "no Base deployment is registered"})
		return
	}
	waveKey := body.WaveKey
	if waveKey == "" {
		waveKey = "default"
	}

	job := models.ScheduledJob{
		DisplayName: body.DisplayName,
		Enabled:     false,
		Kind:        models.KindInterval,
		AnchorAt:    &anchor,
		IntervalNs:  &interval,
		WaveKey:     waveKey,
		// One window per period, so a fire and its wave are the same grouping
		// unless an operator says otherwise.
		WaveWindowNs:         interval,
		NextIndex:            index,
		EnrollmentDurationNs: body.EnrollmentSeconds * int64(time.Second),
		LeagueDurationNs:     body.LeagueSeconds * int64(time.Second),
		RoundDurationNs:      body.RoundSeconds * int64(time.Second),
		EntryFeeCents:        body.EntryFeeCents,
		SponsorAmountCents:   body.SponsorAmountCents,
		ExcludeFromWaves:     body.ExcludeFromWaves,
		DeploymentID:         deployment,
		// The cursor sits ON the anchor, so the first fire this job produces is
		// anchor + interval. NextFire is strictly after the cursor.
		LastFireAt: &anchor,
		CreatedBy:  devJobCreator,
		UpdatedBy:  devJobCreator,
	}
	if err := app.store.ScheduledJob().UpsertByName(ctx, &job); err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"id":           job.ID,
		"display_name": job.DisplayName,
		"next_index":   job.NextIndex,
		"anchor_at":    anchor,
		"next_fire_at": anchor.Add(time.Duration(interval)),
	})
}

// devJobCreator marks the jobs devCreateJob writes, which devScheduleTick
// plans and the live tick does not.
const devJobCreator = "dev-api"

// devScheduleTick runs one schedule-engine tick over the jobs devCreateJob
// wrote, and reports what it planned.
//
// It reuses runScheduleEngine and scheduleTiers rather than reimplementing
// either, so what the suite exercises is the tick production runs — the same
// claim, the same voucher, the same nonce sequence.
func (app App) devScheduleTick(c *gin.Context) {
	type planned struct {
		Name   string     `json:"name"`
		FireAt time.Time  `json:"fire_at"`
		WaveID *uuid.UUID `json:"wave_id"`
		Index  int        `json:"index"`
	}
	var plan []planned
	jobs := func(ctx context.Context) ([]models.ScheduledJob, error) {
		all, err := app.store.ScheduledJob().List(ctx)
		if err != nil {
			return nil, err
		}
		var mine []models.ScheduledJob
		for _, job := range all {
			if job.CreatedBy == devJobCreator {
				// Stored paused so the live tick skips it; planned here as
				// an enabled job would be.
				job.Enabled = true
				mine = append(mine, job)
			}
		}
		return mine, nil
	}
	if rawID := c.Param("job_id"); rawID != "" {
		jobID, err := uuid.Parse(rawID)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "job_id is not a uuid"})
			return
		}
		job, err := app.store.ScheduledJob().GetByID(c.Request.Context(), jobID)
		if err != nil {
			if app.store.IsErrNotFound(err) {
				c.JSON(http.StatusNotFound, gin.H{"error": "schedule not found"})
				return
			}
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		if job.CreatedBy == devJobCreator {
			job.Enabled = true
		}
		jobs = func(context.Context) ([]models.ScheduledJob, error) {
			return []models.ScheduledJob{*job}, nil
		}
	}

	// The live ticks mint as the same signer, so the dev tick takes their lock.
	mintBatchMu.Lock()
	defer mintBatchMu.Unlock()
	err := runScheduleEngine(c.Request.Context(), engineDeps{
		store: app.store,
		now:   func() time.Time { return time.Now().UTC() },
		jobs:  jobs,
		coins: func(context.Context) ([]models.CoinID, error) { return app.cgClient.GetTopCoinIDsCached(CoinsCount) },
		coinsN: func(_ context.Context, n int) ([]models.CoinID, error) {
			return app.cgClient.GetTopCoinIDsCached(n)
		},
		mint: func(mctx context.Context, mints []plannedMint) error {
			for _, m := range mints {
				plan = append(plan, planned{
					Name: m.name(), FireAt: m.fire.FireAt,
					WaveID: m.wave(), Index: m.index,
				})
			}
			return mintScheduled(mctx, app.store, baseMinter(app.store, app.vs, app.auth, app.gwClient), solanaChains, mints)
		},
	})
	if err != nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error(), "planned": plan})
		return
	}
	c.JSON(http.StatusOK, gin.H{"planned": plan})
}
