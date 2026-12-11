package handlers_test

// The two rules the schedule surface enforces, and the audit row every
// mutation writes. External test package for the same reason
// admin_leagues_test.go gives: the negative-auth cases run against the real
// mw.RequireAdmin gate.

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/api/middleware"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

type fakeScheduleRepo struct {
	store.ScheduledJobRepo

	jobs      []models.ScheduledJob
	fires     map[uuid.UUID]int64
	created   *models.ScheduledJob
	updated   *models.ScheduledJob
	deleted   []uuid.UUID
	enabledTo map[uuid.UUID]bool
}

func (r *fakeScheduleRepo) List(context.Context) ([]models.ScheduledJob, error) {
	return r.jobs, nil
}

func (r *fakeScheduleRepo) GetByID(_ context.Context, id uuid.UUID) (*models.ScheduledJob, error) {
	for i := range r.jobs {
		if r.jobs[i].ID == id {
			job := r.jobs[i]
			return &job, nil
		}
	}
	return nil, gorm.ErrRecordNotFound
}

func (r *fakeScheduleRepo) Create(_ context.Context, job *models.ScheduledJob) error {
	job.ID = uuid.New()
	r.created = job
	return nil
}

func (r *fakeScheduleRepo) Update(_ context.Context, job *models.ScheduledJob) error {
	r.updated = job
	return nil
}

func (r *fakeScheduleRepo) SetEnabled(_ context.Context, id uuid.UUID, enabled bool) error {
	r.enabledTo[id] = enabled
	return nil
}

func (r *fakeScheduleRepo) Delete(_ context.Context, id uuid.UUID) error {
	r.deleted = append(r.deleted, id)
	return nil
}

func (r *fakeScheduleRepo) CountFires(_ context.Context, id uuid.UUID) (int64, error) {
	return r.fires[id], nil
}

type fakeScheduleLeagueRepo struct {
	store.LeagueRepo

	maxIndex map[string]int
	hidden   map[models.LeagueID]bool
	setErr   error
}

func (r *fakeScheduleLeagueRepo) GetMaxScheduledIndex(_ context.Context, prefix string) (int, error) {
	return r.maxIndex[prefix], nil
}

func (r *fakeScheduleLeagueRepo) CreditSponsorship(context.Context, models.LeagueID, uint, time.Time) error {
	panic("fakeScheduleLeagueRepo: CreditSponsorship not implemented")
}

func (r *fakeScheduleLeagueRepo) SetHidden(_ context.Context, id models.LeagueID, hidden bool) error {
	if r.setErr != nil {
		return r.setErr
	}
	r.hidden[id] = hidden
	return nil
}

type fakeScheduleAuditRepo struct {
	store.AdminAuditRepo

	rows []models.AdminAuditLog
}

func (r *fakeScheduleAuditRepo) Insert(_ context.Context, row models.AdminAuditLog) error {
	r.rows = append(r.rows, row)
	return nil
}

type fakeScheduleStore struct {
	store.Store

	scheduleRepo *fakeScheduleRepo
	leagueRepo   *fakeScheduleLeagueRepo
	auditRepo    *fakeScheduleAuditRepo
}

func (f *fakeScheduleStore) ScheduledJob() store.ScheduledJobRepo { return f.scheduleRepo }
func (f *fakeScheduleStore) League() store.LeagueRepo             { return f.leagueRepo }
func (f *fakeScheduleStore) AdminAudit() store.AdminAuditRepo     { return f.auditRepo }
func (f *fakeScheduleStore) IsErrNotFound(err error) bool         { return err == gorm.ErrRecordNotFound }

func newScheduleStore() *fakeScheduleStore {
	return &fakeScheduleStore{
		scheduleRepo: &fakeScheduleRepo{
			fires:     map[uuid.UUID]int64{},
			enabledTo: map[uuid.UUID]bool{},
		},
		leagueRepo: &fakeScheduleLeagueRepo{maxIndex: map[string]int{}, hidden: map[models.LeagueID]bool{}},
		auditRepo:  &fakeScheduleAuditRepo{},
	}
}

func newScheduleEngine(fs *fakeScheduleStore) *gin.Engine {
	gin.SetMode(gin.TestMode)
	app := handlers.New(fs, nil, nil, nil, nil, nil, nil, nil, 6, nil, "", "", 31337)
	app.ConfigureChains(testChainConfig())
	mgr := middleware.New(nil, config.Privy{}, map[string]string{"testkey": "ops"}, nil)

	engine := gin.New()
	admin := engine.Group("/admin", mgr.RequireAdmin())
	admin.GET("/schedules", app.HandleAdminListSchedules)
	admin.POST("/schedules/preview", app.HandleAdminPreviewSchedule)
	admin.GET("/schedules/cron-presets", app.HandleAdminCronPresets)
	admin.POST("/payout-preview", app.HandleAdminPayoutPreview)
	admin.POST("/schedules", app.HandleAdminCreateSchedule)
	admin.PATCH("/schedules/:id", app.HandleAdminUpdateSchedule)
	admin.POST("/schedules/:id/enabled", app.HandleAdminSetScheduleEnabled)
	admin.DELETE("/schedules/:id", app.HandleAdminDeleteSchedule)
	admin.POST("/leagues", app.HandleAdminCreateOneOffLeague)
	admin.POST("/leagues/:league_id/hidden", app.HandleAdminSetLeagueHidden)
	return engine
}

func send(engine *gin.Engine, method, path string, body any) *httptest.ResponseRecorder {
	var buf bytes.Buffer
	if body != nil {
		_ = json.NewEncoder(&buf).Encode(body)
	}
	req := httptest.NewRequest(method, path, &buf)
	req.Header.Set("Authorization", "Bearer testkey")
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	return rec
}

func intervalJob(name string, hours int, waveKey string) models.ScheduledJob {
	anchor := time.Date(2026, 9, 1, 2, 0, 0, 0, time.UTC)
	interval := int64(hours) * int64(time.Hour)
	return models.ScheduledJob{
		ID: uuid.New(), DisplayName: name, Enabled: true, Kind: models.KindInterval,
		AnchorAt: &anchor, IntervalNs: &interval,
		WaveKey: waveKey, WaveWindowNs: interval, NextIndex: 7,
		EnrollmentDurationNs: int64(36 * time.Hour),
		LeagueDurationNs:     int64(72 * time.Hour),
		RoundDurationNs:      int64(12 * time.Hour),
		LastFireAt:           &anchor,
		EntryFeeCents:        500,
		DeploymentID:         scheduleBaseDeployment,
	}
}

func body(name string, intervalHours int, waveKey string, ack bool) map[string]any {
	return map[string]any{
		"display_name":           name,
		"kind":                   "interval",
		"anchor_at":              "2026-09-01T02:00:00Z",
		"interval_seconds":       intervalHours * 3600,
		"wave_key":               waveKey,
		"enrollment_seconds":     36 * 3600,
		"league_seconds":         72 * 3600,
		"round_seconds":          12 * 3600,
		"entry_fee_cents":        500,
		"winner_share_bps":       3000,
		"payout_alpha_bps":       6500,
		"fixed_prize_split_bps":  []int{},
		"acknowledge_wave_split": ack,
		"discord_gate":           nil,
		"min_xp":                 0,
		"exclude_from_waves":     false,
	}
}

// ── the gate ────────────────────────────────────────────────────────────────

func TestAdminSchedules_Unauthorized(t *testing.T) {
	fs := newScheduleStore()
	engine := newScheduleEngine(fs)
	req := httptest.NewRequest(http.MethodGet, "/admin/schedules", nil)
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
}

func TestAdminScheduleUpdateRequiresAndSetsFixedPrizeSplit(t *testing.T) {
	for _, tc := range []struct {
		name     string
		setField bool
		value    any
		status   int
		want     []int
	}{
		{"omitted", false, nil, http.StatusBadRequest, nil},
		{"null", true, nil, http.StatusBadRequest, nil},
		{"empty clears", true, []int{}, http.StatusOK, []int{}},
		{"value replaces", true, []int{5000, 3000, 2000}, http.StatusOK, []int{5000, 3000, 2000}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fs := newScheduleStore()
			job := intervalJob("Fixed Edit", 108, "fixed-edit")
			job.FixedPrizeSplitBps = []int{10000}
			fs.scheduleRepo.jobs = []models.ScheduledJob{job}
			request := body(job.DisplayName, 108, job.WaveKey, false)
			if tc.setField {
				request["fixed_prize_split_bps"] = tc.value
			} else {
				delete(request, "fixed_prize_split_bps")
			}
			rec := send(newScheduleEngine(fs), http.MethodPatch, "/admin/schedules/"+job.ID.String(), request)
			if rec.Code != tc.status {
				t.Fatalf("status = %d, want %d; body %s", rec.Code, tc.status, rec.Body.String())
			}
			if tc.status != http.StatusOK {
				if fs.scheduleRepo.updated != nil {
					t.Fatal("a refused update wrote the schedule")
				}
				return
			}
			if !reflect.DeepEqual([]int(fs.scheduleRepo.updated.FixedPrizeSplitBps), tc.want) {
				t.Fatalf("stored split = %v, want %v", fs.scheduleRepo.updated.FixedPrizeSplitBps, tc.want)
			}
			if fs.scheduleRepo.jobs[0].FixedPrizeSplitBps[0] != 10000 {
				t.Fatal("the update mutated the stored copy's backing array")
			}
		})
	}
}

func TestAdminScheduleCreateRequiresFixedPrizeSplit(t *testing.T) {
	for _, value := range []any{nil, "omitted"} {
		fs := newScheduleStore()
		request := body("Required Split", 108, "required-split", false)
		if value == "omitted" {
			delete(request, "fixed_prize_split_bps")
		} else {
			request["fixed_prize_split_bps"] = nil
		}
		rec := send(newScheduleEngine(fs), http.MethodPost, "/admin/schedules", request)
		if rec.Code != http.StatusBadRequest || fs.scheduleRepo.created != nil {
			t.Fatalf("value %v: status = %d, created = %v", value, rec.Code, fs.scheduleRepo.created)
		}
	}
}

func TestAdminScheduleViewCarriesTheNormalizedPrizeShape(t *testing.T) {
	fs := newScheduleStore()
	job := intervalJob("Stored Shape", 108, "shape")
	job.FixedPrizeSplitBps = []int{10000, 1, 1}
	fs.scheduleRepo.jobs = []models.ScheduledJob{job}
	rec := send(newScheduleEngine(fs), http.MethodGet, "/admin/schedules", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body %s", rec.Code, rec.Body.String())
	}
	var response struct {
		Schedules []struct {
			WinnerShareBps     int   `json:"winner_share_bps"`
			FixedPrizeSplitBps []int `json:"fixed_prize_split_bps"`
		} `json:"schedules"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if len(response.Schedules) != 1 || response.Schedules[0].WinnerShareBps != 3000 ||
		!reflect.DeepEqual(response.Schedules[0].FixedPrizeSplitBps, []int{9800, 100, 100}) {
		t.Fatalf("shape = %+v", response.Schedules)
	}
}

func TestAdminScheduleViewOmitsTheNextWaveForAnExcludedJob(t *testing.T) {
	fs := newScheduleStore()
	job := intervalJob("XP Gate", 108, "default")
	job.ExcludeFromWaves = true
	fs.scheduleRepo.jobs = []models.ScheduledJob{job}
	rec := send(newScheduleEngine(fs), http.MethodGet, "/admin/schedules", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body %s", rec.Code, rec.Body.String())
	}
	var response struct {
		Schedules []struct {
			NextFireAt *time.Time `json:"next_fire_at"`
			NextWaveID *string    `json:"next_wave_id"`
		} `json:"schedules"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if len(response.Schedules) != 1 || response.Schedules[0].NextFireAt == nil {
		t.Fatalf("schedule view = %+v, want one planned fire", response.Schedules)
	}
	if response.Schedules[0].NextWaveID != nil {
		t.Errorf("next_wave_id = %q, want null", *response.Schedules[0].NextWaveID)
	}
}

// ── rule 1: an edit must not silently split a wave ──────────────────────────

// Changing one job's period re-buckets its fires, so it leaves the wave its
// siblings are still in and every player who joined only that league stops
// counting toward the wave. Refused, and the refusal names who it separates.
func TestAdminSchedules_AnEditThatSplitsTheWaveIsRefused(t *testing.T) {
	fs := newScheduleStore()
	degen := intervalJob("Degen Summer", 108, "default")
	moon := intervalJob("Moonshot League", 108, "default")
	fs.scheduleRepo.jobs = []models.ScheduledJob{degen, moon}
	engine := newScheduleEngine(fs)

	rec := send(engine, http.MethodPatch, "/admin/schedules/"+degen.ID.String(),
		body("Degen Summer", 72, "default", false))

	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409; body %s", rec.Code, rec.Body.String())
	}
	var out struct {
		SplitsFrom []string `json:"splits_from"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	if len(out.SplitsFrom) != 1 || out.SplitsFrom[0] != "Moonshot League" {
		t.Errorf("splits_from = %v, want [Moonshot League]", out.SplitsFrom)
	}
	if fs.scheduleRepo.updated != nil {
		t.Error("the refused edit was written anyway")
	}
}

// The operator may still mean it — a schedule genuinely leaving a wave is a
// product decision, not an error. It just cannot happen by accident.
func TestAdminSchedules_AnAcknowledgedSplitIsAllowed(t *testing.T) {
	fs := newScheduleStore()
	degen := intervalJob("Degen Summer", 108, "default")
	moon := intervalJob("Moonshot League", 108, "default")
	fs.scheduleRepo.jobs = []models.ScheduledJob{degen, moon}
	engine := newScheduleEngine(fs)

	rec := send(engine, http.MethodPatch, "/admin/schedules/"+degen.ID.String(),
		body("Degen Summer", 72, "default", true))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body %s", rec.Code, rec.Body.String())
	}
	if fs.scheduleRepo.updated == nil {
		t.Fatal("the acknowledged edit was not written")
	}
}

// An edit that keeps the period is the ordinary case and must not be blocked —
// the staggered slots differ in anchor by design.
func TestAdminSchedules_AnOrdinaryEditIsNotBlocked(t *testing.T) {
	fs := newScheduleStore()
	degen := intervalJob("Degen Summer", 108, "default")
	moon := intervalJob("Moonshot League", 108, "default")
	fs.scheduleRepo.jobs = []models.ScheduledJob{degen, moon}
	engine := newScheduleEngine(fs)

	b := body("Degen Summer", 108, "default", false)
	b["entry_fee_cents"] = 1000
	rec := send(engine, http.MethodPatch, "/admin/schedules/"+degen.ID.String(), b)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body %s", rec.Code, rec.Body.String())
	}
	if fs.scheduleRepo.updated.EntryFeeCents != 1000 {
		t.Errorf("entry fee = %d, want 1000", fs.scheduleRepo.updated.EntryFeeCents)
	}
}

func TestAdminSchedules_ExcludedJobsDoNotCauseWaveSplitRefusals(t *testing.T) {
	for _, tc := range []struct {
		name              string
		excludeCandidate  bool
		excludeSibling    bool
		candidateWaveKey  string
		candidateInterval int
	}{
		{"excluded candidate changes period", true, false, "default", 72},
		{"excluded sibling differs in period", false, true, "default", 72},
		{"excluded candidate changes key", true, false, "xp-gate", 108},
		{"excluded sibling is left behind", false, true, "degen", 108},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fs := newScheduleStore()
			candidate := intervalJob("Degen Summer", 108, "default")
			sibling := intervalJob("XP Gate", 108, "default")
			sibling.ExcludeFromWaves = tc.excludeSibling
			fs.scheduleRepo.jobs = []models.ScheduledJob{candidate, sibling}

			request := body(candidate.DisplayName, tc.candidateInterval, tc.candidateWaveKey, false)
			request["exclude_from_waves"] = tc.excludeCandidate
			rec := send(newScheduleEngine(fs), http.MethodPatch,
				"/admin/schedules/"+candidate.ID.String(), request)

			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200; body %s", rec.Code, rec.Body.String())
			}
			if fs.scheduleRepo.updated == nil {
				t.Fatal("the permitted edit was not written")
			}
		})
	}
}

// ── rule 2: a job that has fired is disabled, never deleted ─────────────────

func TestAdminSchedules_AJobWithHistoryCannotBeDeleted(t *testing.T) {
	fs := newScheduleStore()
	job := intervalJob("Degen Summer", 108, "default")
	fs.scheduleRepo.jobs = []models.ScheduledJob{job}
	fs.scheduleRepo.fires[job.ID] = 96
	engine := newScheduleEngine(fs)

	rec := send(engine, http.MethodDelete, "/admin/schedules/"+job.ID.String(), nil)

	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409; body %s", rec.Code, rec.Body.String())
	}
	if len(fs.scheduleRepo.deleted) != 0 {
		t.Error("a job with 96 fires was deleted")
	}
}

func TestAdminSchedules_AJobThatNeverFiredCanBeDeleted(t *testing.T) {
	fs := newScheduleStore()
	job := intervalJob("Draft", 24, "draft")
	fs.scheduleRepo.jobs = []models.ScheduledJob{job}
	engine := newScheduleEngine(fs)

	rec := send(engine, http.MethodDelete, "/admin/schedules/"+job.ID.String(), nil)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body %s", rec.Code, rec.Body.String())
	}
	if len(fs.scheduleRepo.deleted) != 1 {
		t.Fatal("the job was not deleted")
	}
}

// ── numbering, the other invariant ──────────────────────────────────────────

// A new job's "#N" comes from the leagues that already carry its name, across
// BOTH prefixes. Typing it, or defaulting to 1, is how "#1" lands beside "#92".
func TestAdminSchedules_ANewJobContinuesTheNameItAdopts(t *testing.T) {
	fs := newScheduleStore()
	fs.leagueRepo.maxIndex["Free Money '26 - #"] = 16
	engine := newScheduleEngine(fs)

	rec := send(engine, http.MethodPost, "/admin/schedules", body("Free Money", 108, "money", false))

	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body %s", rec.Code, rec.Body.String())
	}
	if fs.scheduleRepo.created.NextIndex != 17 {
		t.Errorf("next_index = %d, want 17 — the legacy prefix was not read",
			fs.scheduleRepo.created.NextIndex)
	}
}

// ── pause, and the audit row ────────────────────────────────────────────────

func TestAdminSchedules_PauseWritesAnAuditRow(t *testing.T) {
	fs := newScheduleStore()
	job := intervalJob("Degen Summer", 108, "default")
	fs.scheduleRepo.jobs = []models.ScheduledJob{job}
	engine := newScheduleEngine(fs)

	rec := send(engine, http.MethodPost, "/admin/schedules/"+job.ID.String()+"/enabled",
		map[string]any{"enabled": false})

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body %s", rec.Code, rec.Body.String())
	}
	if fs.scheduleRepo.enabledTo[job.ID] {
		t.Error("the job stayed enabled")
	}
	if len(fs.auditRepo.rows) != 1 || fs.auditRepo.rows[0].Action != "schedule_set_enabled" {
		t.Errorf("audit rows = %+v, want one schedule_set_enabled", fs.auditRepo.rows)
	}
}

// ── hiding a league instead of deleting its row ─────────────────────────────

func TestAdminSchedules_HidingALeagueKeepsTheRow(t *testing.T) {
	fs := newScheduleStore()
	engine := newScheduleEngine(fs)
	id := uuid.New()

	rec := send(engine, http.MethodPost, "/admin/leagues/"+id.String()+"/hidden",
		map[string]any{"hidden": true})

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body %s", rec.Code, rec.Body.String())
	}
	if !fs.leagueRepo.hidden[models.LeagueID(id)] {
		t.Error("the league was not hidden")
	}
	if len(fs.auditRepo.rows) != 1 || fs.auditRepo.rows[0].Action != "league_set_hidden" {
		t.Errorf("audit rows = %+v, want one league_set_hidden", fs.auditRepo.rows)
	}
}

// ── a cron expression is judged at the form, not at the next tick ───────────

func TestAdminSchedules_AnUnreadableCronExpressionIsRefused(t *testing.T) {
	fs := newScheduleStore()
	engine := newScheduleEngine(fs)

	rec := send(engine, http.MethodPost, "/admin/schedules", map[string]any{
		"display_name":        "Broken",
		"kind":                "cron",
		"cron_expr":           "not a cron expression",
		"wave_window_seconds": 86400,
		"enrollment_seconds":  3600,
		"league_seconds":      7200,
		"round_seconds":       1800,
		"min_xp":              0,
		"exclude_from_waves":  false,
	})

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400; body %s", rec.Code, rec.Body.String())
	}
	if fs.scheduleRepo.created != nil {
		t.Error("a job the engine cannot read was created")
	}
}

// ── opening one league, with no calendar in it ──────────────────────────────

// An operator asking for a single league is not writing a schedule (owner,
// 2026-09-11). The body carries league settings only; the API fills in the
// scheduling the engine needs.
func TestOneOffLeague_TakesNoCalendarAndOpensAtOnce(t *testing.T) {
	fs := newScheduleStore()
	engine := newScheduleEngine(fs)

	rec := send(engine, http.MethodPost, "/admin/leagues", map[string]any{
		"name":               "Friday Night Special",
		"comment":            "for the launch stream",
		"enrollment_seconds": 2 * 3600,
		"league_seconds":     6 * 3600,
		"round_seconds":      3600,
		"entry_fee_cents":    500,
		"winner_share_bps":   1000,
		"payout_alpha_bps":   10000,
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body %s", rec.Code, rec.Body.String())
	}

	job := fs.scheduleRepo.created
	if job == nil {
		t.Fatal("no schedule was created")
	}
	if !job.OneShot {
		t.Error("the schedule repeats; the operator asked for one league")
	}
	if !job.Enabled {
		t.Error("the schedule arrived paused; nothing would open")
	}

	// The calendar the operator never typed: a cursor exists, and the single
	// fire is already due, so the one-minute tick opens it rather than waiting
	// a period.
	if job.LastFireAt == nil || job.AnchorAt == nil {
		t.Fatalf("no cursor or anchor: cursor=%v anchor=%v", job.LastFireAt, job.AnchorAt)
	}
	decision, err := schedule.PlanFire(*job, time.Now().UTC())
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if decision.Mint == nil {
		t.Error("the league is not due; an operator waits a whole period for a one-off")
	}

	// Its own wave key. One league is not a wave, and a shared key would alias
	// its fire index onto a real wave's numbering — which is what a streak
	// counts.
	if job.WaveKey == "default" || job.WaveKey == "" {
		t.Errorf("wave key = %q; a one-off league must not join a wave family", job.WaveKey)
	}

	// And the settings the operator did type survive.
	if job.EntryFeeCents != 500 || job.WinnerShareBps != 1000 || job.PayoutAlphaBps != 10000 {
		t.Errorf("settings dropped: fee=%d share=%d alpha=%d",
			job.EntryFeeCents, job.WinnerShareBps, job.PayoutAlphaBps)
	}
}

// An operator sets the opening ahead of time rather than waiting to press the
// button. The single fire lands on that instant: not before, and not a period
// late.
func TestOneOffLeague_OpensAtTheScheduledInstant(t *testing.T) {
	fs := newScheduleStore()
	engine := newScheduleEngine(fs)
	opensAt := time.Now().UTC().Add(48 * time.Hour).Truncate(time.Second)

	rec := send(engine, http.MethodPost, "/admin/leagues", map[string]any{
		"name":               "Friday Night Special",
		"enrollment_seconds": 2 * 3600,
		"league_seconds":     6 * 3600,
		"round_seconds":      3600,
		"winner_share_bps":   1000,
		"payout_alpha_bps":   10000,
		// An offset, to prove the API stores the instant and not the wall time.
		"opens_at": opensAt.In(time.FixedZone("CET", 3600)).Format(time.RFC3339),
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body %s", rec.Code, rec.Body.String())
	}
	job := fs.scheduleRepo.created
	if job == nil || !job.OneShot || !job.Enabled {
		t.Fatalf("want an enabled one-shot schedule, got %+v", job)
	}
	if !strings.Contains(rec.Body.String(), `"opens_in":"about a minute after opens_at"`) {
		t.Errorf("a scheduled league answers as if it opens now: %s", rec.Body.String())
	}

	early, err := schedule.PlanFire(*job, opensAt.Add(-time.Second))
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if early.Mint != nil || early.Skip != nil {
		t.Error("the league is due before the time the operator set")
	}

	due, err := schedule.PlanFire(*job, opensAt)
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if due.Mint == nil {
		t.Fatal("the league is not due at the time the operator set")
	}
	if !due.Mint.EnrollmentStart.Equal(opensAt) {
		t.Errorf("enrollment opens at %s, want %s", due.Mint.EnrollmentStart, opensAt)
	}
}

// A past opening is due at once, so the league would open now and not when the
// operator said. The API refuses it, and refuses a time it cannot read.
func TestOneOffLeague_RefusesAnUnusableOpening(t *testing.T) {
	for name, opensAt := range map[string]string{
		"past":       time.Now().UTC().Add(-time.Minute).Format(time.RFC3339),
		"not a time": "2026-12-01 18:00",
	} {
		t.Run(name, func(t *testing.T) {
			fs := newScheduleStore()
			rec := send(newScheduleEngine(fs), http.MethodPost, "/admin/leagues", map[string]any{
				"name":               "Friday Night Special",
				"enrollment_seconds": 2 * 3600,
				"league_seconds":     6 * 3600,
				"round_seconds":      3600,
				"winner_share_bps":   1000,
				"payout_alpha_bps":   10000,
				"opens_at":           opensAt,
			})
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400; body %s", rec.Code, rec.Body.String())
			}
			if fs.scheduleRepo.created != nil {
				t.Error("a schedule was created for an opening the API refused")
			}
		})
	}
}

// A cron schedule created in the panel was enabled, valid and permanently
// inert: anchorOrNow returns nil for cron, create copied that onto the cursor,
// and PlanFire produces no work without one. The panel showed a next run the
// engine would never claim.
func TestAdminSchedules_ACronScheduleGetsACursorAndMints(t *testing.T) {
	fs := newScheduleStore()
	engine := newScheduleEngine(fs)

	rec := send(engine, http.MethodPost, "/admin/schedules", map[string]any{
		"display_name":          "Flash League",
		"kind":                  "cron",
		"cron_expr":             "0 0 0/6 * * ?",
		"timezone":              "UTC",
		"wave_key":              "flash",
		"wave_window_seconds":   24 * 3600,
		"enrollment_seconds":    2 * 3600,
		"league_seconds":        6 * 3600,
		"round_seconds":         3600,
		"entry_fee_cents":       100,
		"winner_share_bps":      3000,
		"payout_alpha_bps":      6500,
		"fixed_prize_split_bps": []int{},
		"enabled":               true,
		"discord_gate":          nil,
		"min_xp":                0,
		"exclude_from_waves":    false,
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body %s", rec.Code, rec.Body.String())
	}

	job := fs.scheduleRepo.created
	if job == nil {
		t.Fatal("no schedule was created")
	}
	if job.LastFireAt == nil {
		t.Fatal("a cron schedule with no cursor: PlanFire is a no-op forever")
	}
	// The next expression after the cursor, not a replay from the epoch.
	first, ok, err := schedule.NextFire(*job, *job.LastFireAt)
	if err != nil || !ok {
		t.Fatalf("NextFire: %v ok=%v", err, ok)
	}
	if !first.After(*job.LastFireAt) {
		t.Errorf("first fire %s is not after the cursor %s", first, job.LastFireAt)
	}
	// A minute past it, so the fire is due and its enrollment window is open.
	decision, err := schedule.PlanFire(*job, first.Add(time.Minute))
	if err != nil {
		t.Fatalf("PlanFire: %v", err)
	}
	if decision.Mint == nil {
		t.Fatal("the cron schedule planned nothing a minute after its own first fire")
	}
	if !decision.Mint.FireAt.Equal(first) {
		t.Errorf("planned %s, want the first fire %s", decision.Mint.FireAt, first)
	}
}

// Turning a lagged schedule on splits the wave, and enable is the path that
// does it. Create and PATCH both ran the guard; this one did not — and the
// deploy's seed comment explicitly invites turning `Free Money` back on.
func TestAdminSchedules_EnablingALaggedScheduleIsRefused(t *testing.T) {
	fs := newScheduleStore()
	live := intervalJob("Degen Summer", 108, "default")
	live.Enabled = true
	lagged := intervalJob("Free Money", 108, "default")
	lagged.Enabled = false
	behind := live.AnchorAt.Add(-108 * time.Hour)
	lagged.AnchorAt = &behind
	fs.scheduleRepo.jobs = []models.ScheduledJob{live, lagged}
	engine := newScheduleEngine(fs)

	rec := send(engine, http.MethodPost, "/admin/schedules/"+lagged.ID.String()+"/enabled",
		map[string]any{"enabled": true})
	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409; body %s", rec.Code, rec.Body.String())
	}
	if fs.scheduleRepo.enabledTo[lagged.ID] {
		t.Error("the schedule came on anyway")
	}

	// Acknowledged, it goes through: an operator can mean it.
	rec = send(engine, http.MethodPost, "/admin/schedules/"+lagged.ID.String()+"/enabled",
		map[string]any{"enabled": true, "acknowledge_wave_split": true})
	if rec.Code != http.StatusOK {
		t.Fatalf("acknowledged: status = %d, want 200; body %s", rec.Code, rec.Body.String())
	}
	if !fs.scheduleRepo.enabledTo[lagged.ID] {
		t.Error("the acknowledged enable did not take")
	}
}

// Pausing is never a wave problem: a schedule that mints nothing cannot
// disagree with anybody, so the guard must not stand in the way of turning one
// off.
func TestAdminSchedules_PausingIsNeverRefused(t *testing.T) {
	fs := newScheduleStore()
	live := intervalJob("Degen Summer", 108, "default")
	live.Enabled = true
	other := intervalJob("Free Money", 108, "default")
	other.Enabled = true
	behind := live.AnchorAt.Add(-108 * time.Hour)
	other.AnchorAt = &behind
	fs.scheduleRepo.jobs = []models.ScheduledJob{live, other}
	engine := newScheduleEngine(fs)

	rec := send(engine, http.MethodPost, "/admin/schedules/"+other.ID.String()+"/enabled",
		map[string]any{"enabled": false})
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body %s", rec.Code, rec.Body.String())
	}
}

// ── the rule behind the hidden button ───────────────────────────────────────

// A one-shot has no calendar to edit, and the API is where that is enforced.
//
// Hiding the Edit button keeps an honest operator out and keeps nothing else.
// A crafted PATCH could reschedule a retired receipt or rename it.
func TestAdminSchedules_AOneShotCannotBeEdited(t *testing.T) {
	fs := newScheduleStore()
	spent := intervalJob("Test Oneshot", 36, "one-off-6fac139a")
	spent.OneShot = true
	spent.Enabled = false // it retired itself on the claim
	fs.scheduleRepo.jobs = []models.ScheduledJob{spent}
	engine := newScheduleEngine(fs)

	rec := send(engine, http.MethodPatch, "/admin/schedules/"+spent.ID.String(),
		body("Renamed", 12, "default", false))

	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409; body %s", rec.Code, rec.Body.String())
	}
	if fs.scheduleRepo.updated != nil {
		t.Fatal("the refused edit was written anyway")
	}
}

// `one_shot` is a creation-time property. An edit must not move it in either
// direction: flipping a spent job to recurring un-retires it and the engine
// fires it again, and flipping a live schedule to one-shot retires it after its
// next mint. Neither is an edit anybody means to make.
func TestAdminSchedules_AnEditCannotFlipOneShot(t *testing.T) {
	fs := newScheduleStore()
	live := intervalJob("Degen Summer", 108, "default")
	fs.scheduleRepo.jobs = []models.ScheduledJob{live}
	engine := newScheduleEngine(fs)

	payload := body("Degen Summer", 108, "default", false)
	payload["one_shot"] = true

	rec := send(engine, http.MethodPatch, "/admin/schedules/"+live.ID.String(), payload)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body %s", rec.Code, rec.Body.String())
	}
	if fs.scheduleRepo.updated == nil {
		t.Fatal("the edit was not written")
	}
	if fs.scheduleRepo.updated.OneShot {
		t.Error("the edit turned a live schedule into a one-shot; it would retire after its next mint")
	}
}
