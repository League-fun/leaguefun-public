package handlers

import (
	"fmt"
	"net/http"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

// Opening ONE league, with no calendar in it.
//
// An operator who wants a single league is not writing a schedule, and asking
// them for an anchor, a period and a wave key to get one is how the first
// version of this confused people (owner, 2026-09-11). This endpoint takes
// league settings only.
//
// Underneath it is still a `one_shot` schedule, and that is deliberate: the
// engine's claim, voucher and nonce sequence are what make a mint safe, and a
// second mint path beside them is how two of them come to disagree. The
// scheduling the engine needs is filled in here, never asked for.
//
// The one exception is opens_at: the instant enrollment opens. Absent means now.

// oneOffLeagueBody is a league, as an operator describes one.
type oneOffLeagueBody struct {
	Name    string `json:"name"`
	Comment string `json:"comment"`

	EnrollmentSeconds int64 `json:"enrollment_seconds"`
	LeagueSeconds     int64 `json:"league_seconds"`
	RoundSeconds      int64 `json:"round_seconds"`

	EntryFeeCents      int `json:"entry_fee_cents"`
	SponsorAmountCents int `json:"sponsor_amount_cents"`
	CoinPoolSize       int `json:"coin_pool_size"`

	WinnerShareBps     int   `json:"winner_share_bps"`
	PayoutAlphaBps     int   `json:"payout_alpha_bps"`
	FixedPrizeSplitBps []int `json:"fixed_prize_split_bps"`

	// DeploymentID is validated as a schedule's is. The sponsor amount is the
	// treasury seed on that deployment.
	DeploymentID     *string          `json:"deployment_id"`
	DiscordGate      discordGateField `json:"discord_gate"`
	Unlisted         bool             `json:"unlisted"`
	MinXP            int              `json:"min_xp"`
	ExcludeFromWaves bool             `json:"exclude_from_waves"`

	// OpensAt is when enrollment opens. The bind refuses a value that is not
	// RFC3339. Absent opens the league on the next one-minute tick. The panel
	// converts the operator's zone, so the API takes an instant and holds no
	// timezone rule.
	OpensAt *time.Time `json:"opens_at"`
}

// parseOpensAt returns nil for an absent time. It refuses a past time: the
// engine would treat it as due and open the league at once, which is not what
// the operator typed.
func parseOpensAt(raw *time.Time, now time.Time) (*time.Time, error) {
	if raw == nil {
		return nil, nil
	}
	at := raw.UTC().Truncate(time.Second)
	if !at.After(now) {
		return nil, fmt.Errorf("opens_at is in the past")
	}
	return &at, nil
}

// HandleAdminCreateOneOffLeague implements POST /admin/leagues.
func (app *App) HandleAdminCreateOneOffLeague(c *gin.Context) {
	var body oneOffLeagueBody
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	if err := validatePrizeShape(body.WinnerShareBps, body.PayoutAlphaBps, body.FixedPrizeSplitBps); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	opensAt, err := parseOpensAt(body.OpensAt, time.Now().UTC())
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	// The calendar an operator never sees. The period only has to be long
	// enough that the single fire's enrollment window is still open when the
	// one-minute tick reaches it, and the anchor sits one period back so that
	// fire is due at once.
	period := body.EnrollmentSeconds + body.LeagueSeconds
	if period <= 0 {
		period = int64(time.Hour / time.Second)
	}
	split := append([]int(nil), body.FixedPrizeSplitBps...)
	form := scheduleJobBody{
		DisplayName:        body.Name,
		Comment:            body.Comment,
		Kind:               models.KindInterval,
		IntervalSeconds:    period,
		EnrollmentSeconds:  body.EnrollmentSeconds,
		LeagueSeconds:      body.LeagueSeconds,
		RoundSeconds:       body.RoundSeconds,
		EntryFeeCents:      body.EntryFeeCents,
		SponsorAmountCents: body.SponsorAmountCents,
		CoinPoolSize:       body.CoinPoolSize,
		WinnerShareBps:     body.WinnerShareBps,
		PayoutAlphaBps:     body.PayoutAlphaBps,
		FixedPrizeSplitBps: &split,
		OneShot:            true,
		// Its own wave key, always. One league is not a wave, and putting it on
		// a shared key would alias its fire index onto a real wave's numbering —
		// which is what a player's streak counts.
		WaveKey:          "one-off-" + uuid.NewString()[:8],
		Enabled:          boolPtr(true),
		DiscordGate:      body.DiscordGate,
		Unlisted:         body.Unlisted,
		MinXP:            &body.MinXP,
		ExcludeFromWaves: &body.ExcludeFromWaves,
	}

	job := models.ScheduledJob{}
	if err := applyBody(&job, form); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	// applyBody deliberately does not carry one_shot — an EDIT runs it too, and
	// flipping the flag there un-retires a spent job. This is a create.
	setOneShot(&job, form)

	ctx := c.Request.Context()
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
	if err := app.applyDiscordGate(ctx, &job, body.DiscordGate, false); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	index, err := schedule.SeedNextIndex(ctx, app.store, job.DisplayName)
	if err != nil {
		c.Error(err)
		return
	}
	job.NextIndex = index
	job.AnchorAt = anchorOrNow(job)
	job.LastFireAt = initialCursor(job)
	if opensAt != nil {
		// One period before the opening, so the single fire lands on it.
		anchor := opensAt.Add(-time.Duration(*job.IntervalNs))
		job.AnchorAt, job.LastFireAt = &anchor, &anchor
	}
	job.CreatedBy, job.UpdatedBy = adminName(c), adminName(c)

	if err := app.store.ScheduledJob().Create(ctx, &job); err != nil {
		if isUniqueViolation(err) {
			c.JSON(http.StatusConflict, gin.H{"error": "a league or schedule with that name already exists"})
			return
		}
		c.Error(err)
		return
	}
	app.auditSchedule(c, "league_create_one_off", job,
		fmt.Sprintf("entry_fee_cents=%d next_index=%d opens_at=%s",
			job.EntryFeeCents, job.NextIndex, formatOpensAt(opensAt)))

	c.JSON(http.StatusCreated, gin.H{
		"league_name":   schedule.LeagueName(job.DisplayName, job.NextIndex),
		"opens_in":      opensIn(opensAt),
		"opens_at":      opensAt,
		"schedule_id":   job.ID,
		"deployment_id": job.DeploymentID,
	})
}

func opensIn(at *time.Time) string {
	if at == nil {
		return "about a minute"
	}
	return "about a minute after opens_at"
}

func formatOpensAt(at *time.Time) string {
	if at == nil {
		return "now"
	}
	return at.Format(time.RFC3339)
}

func boolPtr(v bool) *bool { return &v }
