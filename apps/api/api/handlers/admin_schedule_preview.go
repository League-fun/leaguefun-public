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

// previewCount is how many runs the panel shows. Enough to read a cadence and
// to see a wave repeat; not so many that a daily job fills the screen.
const previewCount = 6

// previewRun is one future run of a schedule, as the panel draws it.
type previewRun struct {
	LeagueName      string     `json:"league_name"`
	FireAt          time.Time  `json:"fire_at"`
	EnrollmentEnd   time.Time  `json:"enrollment_end"`
	StartTime       time.Time  `json:"start_time"`
	EndTime         time.Time  `json:"end_time"`
	WaveID          *uuid.UUID `json:"wave_id"`
	HoursUntilFirst float64    `json:"hours_until_first"`
}

// HandleAdminPreviewSchedule implements POST /admin/schedules/preview.
//
// It answers "when does this actually run?" for a schedule an operator is still
// typing, and it is a READ: nothing is written and no id is required, so the
// same endpoint serves a new schedule and an edit to an existing one.
//
// It exists because a Quartz expression is not readable. `0 0 2 ? * MON,THU`
// is a claim about a calendar that an operator cannot check by eye, and the
// alternative to checking it here is saving it and waiting for the fire to see
// whether a league appears.
//
// The dates come from schedule.NextFire — the same function the tick plans
// from — so the preview cannot promise a calendar the engine will not keep. A
// second implementation in TypeScript was the obvious alternative and is the
// wrong one: the Quartz dialect differs from Unix cron in the fields it takes
// and in `?`, and a preview that disagrees with the engine is worse than none.
func (app *App) HandleAdminPreviewSchedule(c *gin.Context) {
	var body scheduleJobBody
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	// A preview needs no name, and an operator composing an expression has not
	// always typed one yet. Everything else is validated exactly as a save is,
	// so the preview refuses what the save would refuse.
	if body.DisplayName == "" {
		body.DisplayName = "Untitled"
	}

	job := models.ScheduledJob{}
	if err := applyBody(&job, body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	job.NextIndex = 1

	// Plan from the cursor the ENGINE plans from.
	//
	// The tick reads `last_fire_at`, and so does viewOf. Walking from the anchor
	// instead showed a live schedule its original grid rather than the fire after
	// its cursor — a first row in the past, which reads as a stuck calendar and
	// pushes an operator to move `anchor_at`. Moving the anchor is a wave split.
	//
	// A schedule being EDITED sends its id, so the stored cursor is used. A new
	// one has none, and then the cursor is what create would write.
	from := timeOrZero(initialCursor(job))
	if body.ID != "" {
		if id, perr := uuid.Parse(body.ID); perr == nil {
			if stored, serr := app.store.ScheduledJob().GetByID(c.Request.Context(), id); serr == nil &&
				stored.LastFireAt != nil {
				from = *stored.LastFireAt
			}
		}
	}

	fires, err := schedule.NextFires(job, from, previewCount)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if len(fires) == 0 {
		c.JSON(http.StatusOK, gin.H{
			"runs": []previewRun{},
			"note": "this schedule produces no further run",
		})
		return
	}

	now := time.Now().UTC()
	runs := make([]previewRun, 0, len(fires))
	for i, at := range fires {
		window := schedule.WindowFor(job, at)
		runs = append(runs, previewRun{
			// The number is a preview, not a claim: next_index comes from
			// SeedNextIndex at save time and only a claim moves it.
			LeagueName:      schedule.LeagueName(job.DisplayName, job.NextIndex+i),
			FireAt:          at,
			EnrollmentEnd:   window.EnrollmentEnd,
			StartTime:       window.StartTime,
			EndTime:         window.EndTime,
			WaveID:          schedule.LeagueWave(job, schedule.WaveID(job, at)),
			HoursUntilFirst: at.Sub(now).Hours(),
		})
	}
	c.JSON(http.StatusOK, gin.H{"runs": runs})
}

// HandleAdminCronPresets implements GET /admin/schedules/cron-presets.
//
// The presets are served rather than hardcoded in the panel so the expressions
// live beside the parser that has to accept them: every one is validated at
// boot-time cost here, and a preset the engine cannot read can never reach an
// operator's screen.
func (app *App) HandleAdminCronPresets(c *gin.Context) {
	type preset struct {
		Label string `json:"label"`
		Expr  string `json:"expr"`
	}
	presets := []preset{
		{"Every hour, on the hour", "0 0 * * * ?"},
		{"Every 2 hours", "0 0 0/2 * * ?"},
		{"Every 4 hours", "0 0 0/4 * * ?"},
		{"Every 6 hours", "0 0 0/6 * * ?"},
		{"Every 12 hours", "0 0 0/12 * * ?"},
		{"Daily at 00:00 UTC", "0 0 0 * * ?"},
		{"Daily at 14:00 UTC", "0 0 14 * * ?"},
		{"Twice daily, 02:00 and 14:00 UTC", "0 0 2,14 * * ?"},
		{"Weekdays at 17:00 UTC", "0 0 17 ? * MON-FRI"},
		{"Weekly, Friday 18:00 UTC", "0 0 18 ? * FRI"},
	}

	// A preset that does not parse is a bug in this file, and shipping it would
	// hand an operator an expression that pauses a league. Refuse loudly here
	// rather than quietly on the panel.
	for _, p := range presets {
		if _, err := schedule.ValidateCron(p.Expr, "UTC"); err != nil {
			c.Error(fmt.Errorf("cron preset %q (%s) does not parse: %w", p.Label, p.Expr, err))
			return
		}
	}
	c.JSON(http.StatusOK, gin.H{"presets": presets, "timezone": "UTC"})
}

// timeOrZero unwraps a cursor that a new cron or interval schedule always has.
func timeOrZero(t *time.Time) time.Time {
	if t == nil {
		return time.Now().UTC()
	}
	return *t
}
