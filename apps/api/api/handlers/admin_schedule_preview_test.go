package handlers_test

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// A Quartz expression is not readable by eye. These pin what the panel shows an
// operator before they save one.

type previewBody struct {
	Runs []struct {
		LeagueName    string    `json:"league_name"`
		FireAt        time.Time `json:"fire_at"`
		EnrollmentEnd time.Time `json:"enrollment_end"`
		StartTime     time.Time `json:"start_time"`
		EndTime       time.Time `json:"end_time"`
		WaveID        *string   `json:"wave_id"`
	} `json:"runs"`
	Note  string `json:"note"`
	Error string `json:"error"`
}

func preview(t *testing.T, body map[string]any) (int, previewBody) {
	t.Helper()
	rec := send(newScheduleEngine(newScheduleStore()), http.MethodPost, "/admin/schedules/preview", body)
	var out previewBody
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode preview: %v (%s)", err, rec.Body.String())
	}
	return rec.Code, out
}

func cronBody(expr string) map[string]any {
	return map[string]any{
		"display_name":           "Flash League",
		"kind":                   "cron",
		"cron_expr":              expr,
		"timezone":               "UTC",
		"wave_key":               "flash",
		"wave_window_seconds":    24 * 3600,
		"enrollment_seconds":     2 * 3600,
		"league_seconds":         6 * 3600,
		"round_seconds":          3600,
		"entry_fee_cents":        100,
		"winner_share_bps":       3000,
		"payout_alpha_bps":       6500,
		"fixed_prize_split_bps":  []int{},
		"acknowledge_wave_split": true,
		"min_xp":                 0,
		"exclude_from_waves":     false,
	}
}

func TestSchedulePreview_ACronExpressionShowsItsNextRuns(t *testing.T) {
	code, out := preview(t, cronBody("0 0 0/6 * * ?"))
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", code, out.Error)
	}
	if len(out.Runs) != 6 {
		t.Fatalf("got %d runs, want 6", len(out.Runs))
	}
	// Every six hours, and each run's own window derived from it.
	for i := 1; i < len(out.Runs); i++ {
		if gap := out.Runs[i].FireAt.Sub(out.Runs[i-1].FireAt); gap != 6*time.Hour {
			t.Errorf("run %d lands %s after run %d, want 6h", i, gap, i-1)
		}
	}
	first := out.Runs[0]
	if got := first.EnrollmentEnd.Sub(first.FireAt); got != 2*time.Hour {
		t.Errorf("enrollment window = %s, want 2h", got)
	}
	if !first.StartTime.Equal(first.EnrollmentEnd) {
		t.Error("start_time must equal enrollment_end; leagues_check enforces it")
	}
	if got := first.EndTime.Sub(first.StartTime); got != 6*time.Hour {
		t.Errorf("league runs for %s, want 6h", got)
	}
}

// The preview must refuse exactly what a save refuses, or an operator gets a
// green preview and a red save.
func TestSchedulePreview_RefusesAnExpressionTheEngineCannotRead(t *testing.T) {
	code, out := preview(t, cronBody("every 6 hours please"))
	if code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", code)
	}
	if out.Error == "" {
		t.Error("a refusal with no reason is no help to an operator")
	}
}

// Stack 1 is UTC-only, enforced in cronx.Parse. The preview has to say so
// rather than showing Rome times the engine will never fire at.
func TestSchedulePreview_RefusesANonUTCTimezone(t *testing.T) {
	body := cronBody("0 0 2 * * ?")
	body["timezone"] = "Europe/Rome"
	if code, _ := preview(t, body); code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", code)
	}
}

// An interval schedule gets the same panel: "next runs are" is the question,
// not "what does this cron mean".
func TestSchedulePreview_AnIntervalScheduleAlsoPreviews(t *testing.T) {
	code, out := preview(t, body("Degen Summer", 108, "default", true))
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", code, out.Error)
	}
	if len(out.Runs) != 6 {
		t.Fatalf("got %d runs, want 6", len(out.Runs))
	}
	for i := 1; i < len(out.Runs); i++ {
		if gap := out.Runs[i].FireAt.Sub(out.Runs[i-1].FireAt); gap != 108*time.Hour {
			t.Errorf("run %d lands %s after run %d, want 108h", i, gap, i-1)
		}
	}
}

// The wave id is in the preview because it is what a streak counts, and because
// a cron schedule straddling a bucket boundary is the one honest limitation of
// the wave derivation. An operator can see it before they save.
func TestSchedulePreview_CarriesTheWaveEachRunLandsIn(t *testing.T) {
	// A 6-hour cadence inside a 24-hour wave window: four runs per wave, so
	// six runs span two waves and the repeat is visible.
	_, out := preview(t, cronBody("0 0 0/6 * * ?"))
	seen := map[string]int{}
	for _, r := range out.Runs {
		if r.WaveID == nil || *r.WaveID == "" {
			t.Fatal("a run carries no wave id")
		}
		seen[*r.WaveID]++
	}
	if len(seen) < 2 {
		t.Errorf("six 6-hourly runs fell in %d wave(s); a 24h window holds four", len(seen))
	}
}

func TestSchedulePreview_ExcludedRunsCarryNoWave(t *testing.T) {
	body := cronBody("0 0 0/6 * * ?")
	body["exclude_from_waves"] = true
	code, out := preview(t, body)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", code, out.Error)
	}
	for i, run := range out.Runs {
		if run.WaveID != nil {
			t.Errorf("run %d wave_id = %q, want null", i, *run.WaveID)
		}
	}
}

// The preview is a read. An operator composing an expression has not always
// typed a name yet, and refusing on that would make the panel useless exactly
// when it is most wanted.
func TestSchedulePreview_NeedsNoName(t *testing.T) {
	body := cronBody("0 0 0 * * ?")
	delete(body, "display_name")
	if code, out := preview(t, body); code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", code, out.Error)
	} else if len(out.Runs) == 0 {
		t.Error("no runs previewed")
	}
}

// Every preset has to parse, or the panel hands an operator an expression that
// pauses a league.
func TestCronPresets_EveryPresetParses(t *testing.T) {
	rec := send(newScheduleEngine(newScheduleStore()), http.MethodGet, "/admin/schedules/cron-presets", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body.String())
	}
	var out struct {
		Presets []struct {
			Label string `json:"label"`
			Expr  string `json:"expr"`
		} `json:"presets"`
		Timezone string `json:"timezone"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode presets: %v", err)
	}
	if len(out.Presets) < 5 {
		t.Fatalf("got %d presets, want at least 5", len(out.Presets))
	}
	if out.Timezone != "UTC" {
		t.Errorf("timezone = %q, want UTC — stack 1 accepts nothing else", out.Timezone)
	}
	// The handler validates every preset and errors if one does not parse, so a
	// 200 already proves it. Assert each one previews too: that is the path an
	// operator actually takes after clicking a preset.
	for _, p := range out.Presets {
		code, body := preview(t, cronBody(p.Expr))
		if code != http.StatusOK {
			t.Errorf("preset %q (%s): preview status %d (%s)", p.Label, p.Expr, code, body.Error)
			continue
		}
		if len(body.Runs) == 0 {
			t.Errorf("preset %q (%s) previews no run", p.Label, p.Expr)
		}
	}
}

// ── the form and the payout must agree on what a ladder means ───────────────

// Ladder.Normalized CLAMPS, because it runs at payout time with the money
// already on chain and refusing there would strand a prize pool. The form is
// the place a bad value is refused — so every value the form ACCEPTS has to
// survive the clamp unchanged, or the panel shows one number, the row holds a
// second and the prize pays a third.
//
// The same shape as TestEverySecretsConfigFieldIsRegisteredForRedaction: the
// two sides are checked against each other rather than against a literal.
func TestScheduleLadder_EveryAcceptedValueSurvivesTheClamp(t *testing.T) {
	for share := 0; share <= 10001; share++ {
		body := cronBody("0 0 0 * * ?")
		body["winner_share_bps"] = share
		code, _ := preview(t, body)

		normalized := distribution.Ladder{
			WinnerShareBps: share,
			AlphaBps:       distribution.DefaultAlphaBps,
		}.Normalized()
		// Accepted means stated, and taken exactly as stated. 0 is no longer
		// "the platform default" — there is none (owner, 2026-09-11) — so it is
		// refused like any other unstated field.
		unchanged := share > 0 && normalized.WinnerShareBps == share

		if code == http.StatusOK && !unchanged {
			t.Fatalf("winner_share_bps %d was accepted and then changed to %d",
				share, normalized.WinnerShareBps)
		}
		if code != http.StatusOK && unchanged {
			t.Fatalf("winner_share_bps %d was refused but is taken as stated", share)
		}
	}
}

func TestScheduleLadder_AlphaIsBoundedByWhatTheClampAccepts(t *testing.T) {
	for _, tc := range []struct {
		alpha int
		want  int
	}{
		{0, http.StatusBadRequest},                    // unstated, so refused
		{1, http.StatusOK},                            // tiny but honoured
		{distribution.DefaultAlphaBps, http.StatusOK}, // 0.65
		{distribution.MaxAlphaBps, http.StatusOK},
		{distribution.MaxAlphaBps + 1, http.StatusBadRequest},
		{-1, http.StatusBadRequest},
	} {
		body := cronBody("0 0 0 * * ?")
		body["payout_alpha_bps"] = tc.alpha
		if code, out := preview(t, body); code != tc.want {
			t.Errorf("payout_alpha_bps %d: status %d, want %d (%s)", tc.alpha, code, tc.want, out.Error)
		}
	}
}

func TestSchedulePreviewValidatesFixedPrizeSplit(t *testing.T) {
	for _, split := range [][]int{
		{5000, 3000, 2000, 0},
		{5000, 2000, 3000},
		{5000, 3000, 1900},
		{9950, 50},
	} {
		body := cronBody("0 0 0 * * ?")
		body["fixed_prize_split_bps"] = split
		if code, _ := preview(t, body); code != http.StatusBadRequest {
			t.Errorf("split %v: status %d, want 400", split, code)
		}
	}
	body := cronBody("0 0 0 * * ?")
	body["fixed_prize_split_bps"] = []int{7000, 1000, 1000, 1000}
	if code, out := preview(t, body); code != http.StatusOK {
		t.Fatalf("valid four-place split: status %d (%s)", code, out.Error)
	}

	maxSplit := make([]int, distribution.MaxFixedPlaces)
	for i := range maxSplit {
		maxSplit[i] = distribution.MinWinnerShareBps
	}
	body["fixed_prize_split_bps"] = maxSplit
	if code, out := preview(t, body); code != http.StatusOK {
		t.Fatalf("valid %d-place split: status %d (%s)", len(maxSplit), code, out.Error)
	}
	body["fixed_prize_split_bps"] = append(maxSplit, distribution.MinWinnerShareBps)
	if code, _ := preview(t, body); code != http.StatusBadRequest {
		t.Fatalf("%d-place split: status %d, want 400", len(maxSplit)+1, code)
	}
}

// ── what the ladder pays, in words ──────────────────────────────────────────

// Two basis-point numbers do not tell anybody what rank 4 gets, and the
// exponent is the worse of the two: it says how steeply the curve falls and
// nothing about where it lands (owner, 2026-09-11).
func TestPayoutPreview_SaysWhatTheShapeActuallyPays(t *testing.T) {
	engine := newScheduleEngine(newScheduleStore())

	type shape struct {
		Players    int    `json:"players"`
		Winners    int    `json:"winners"`
		Summary    string `json:"summary"`
		LastWinner struct {
			Rank    int    `json:"rank"`
			Percent string `json:"percent"`
		} `json:"last_winner"`
		Top []struct {
			Rank    int    `json:"rank"`
			Bps     int    `json:"bps"`
			Percent string `json:"percent"`
		} `json:"top"`
	}

	ask := func(share, alpha int) (int, shape) {
		rec := send(engine, http.MethodPost, "/admin/payout-preview",
			map[string]any{"winner_share_bps": share, "payout_alpha_bps": alpha})
		var out shape
		if rec.Code == http.StatusOK {
			if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
				t.Fatalf("decode: %v (%s)", err, rec.Body.String())
			}
		}
		return rec.Code, out
	}

	code, std := ask(3000, 6500)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200", code)
	}
	if std.Winners != 30 {
		t.Errorf("the top 30%% of 100 paid %d players, want 30", std.Winners)
	}
	if std.Summary == "" {
		t.Fatal("no summary; two bps numbers on their own explain nothing")
	}
	// The shares have to be the ones that get paid, not a second calculation.
	if std.Top[0].Bps != distribution.ComputePowerLawBpsFor(
		boardOf(std.Players), distribution.Ladder{WinnerShareBps: 3000, AlphaBps: 6500})[0] {
		t.Error("the preview's rank 1 share is not what the payout computes")
	}

	// A steeper exponent has to visibly concentrate the pool, or the number an
	// operator is typing means nothing on screen.
	_, steep := ask(3000, 20000)
	if steep.Top[0].Bps <= std.Top[0].Bps {
		t.Errorf("rank 1 takes %d bps at alpha 2.0 and %d at 0.65; steeper must pay more",
			steep.Top[0].Bps, std.Top[0].Bps)
	}
	if steep.LastWinner.Rank != std.LastWinner.Rank {
		t.Error("the exponent changed how many are paid; only the share does that")
	}

	// A wider share pays more people and less each.
	_, wide := ask(6000, 6500)
	if wide.Winners <= std.Winners {
		t.Errorf("a 60%% share paid %d, a 30%% share paid %d", wide.Winners, std.Winners)
	}
	if wide.Top[0].Bps >= std.Top[0].Bps {
		t.Error("widening the share did not reduce rank 1's take")
	}

	rec := send(engine, http.MethodPost, "/admin/payout-preview", map[string]any{
		"winner_share_bps": 3000, "payout_alpha_bps": 6500,
		"fixed_prize_split_bps": []int{5000, 3000, 2000},
	})
	var fixed shape
	if err := json.Unmarshal(rec.Body.Bytes(), &fixed); err != nil {
		t.Fatal(err)
	}
	if rec.Code != http.StatusOK || fixed.Winners != 3 || len(fixed.Top) != 3 || fixed.Top[0].Bps != 5000 {
		t.Fatalf("fixed preview = status %d, %+v", rec.Code, fixed)
	}

	twentyPlaces := make([]int, 20)
	for i := range twentyPlaces {
		twentyPlaces[i] = 500
	}
	rec = send(engine, http.MethodPost, "/admin/payout-preview", map[string]any{
		"fixed_prize_split_bps": twentyPlaces,
	})
	var twenty shape
	if err := json.Unmarshal(rec.Body.Bytes(), &twenty); err != nil {
		t.Fatal(err)
	}
	wantRanks := []int{1, 2, 3, 5, 10}
	if rec.Code != http.StatusOK || twenty.Winners != 20 || len(twenty.Top) != len(wantRanks) || twenty.LastWinner.Rank != 20 {
		t.Fatalf("20-place preview = status %d, %+v", rec.Code, twenty)
	}
	for i, want := range wantRanks {
		if twenty.Top[i].Rank != want {
			t.Errorf("20-place preview top[%d].rank = %d, want %d", i, twenty.Top[i].Rank, want)
		}
	}
}

// boardOf is the leaderboard the preview describes.
func boardOf(n int) []models.LeagueLeaderboard {
	rows := make([]models.LeagueLeaderboard, n)
	for i := range rows {
		rows[i].Rank = i + 1
	}
	return rows
}

// There is no platform default any more, so the preview refuses what the form
// refuses: a ladder nobody stated.
func TestPayoutPreview_RefusesAnUnstatedLadder(t *testing.T) {
	engine := newScheduleEngine(newScheduleStore())
	for _, tc := range []struct{ share, alpha int }{
		{0, 6500}, {3000, 0}, {0, 0}, {50, 6500}, {3000, 999999},
	} {
		rec := send(engine, http.MethodPost, "/admin/payout-preview",
			map[string]any{"winner_share_bps": tc.share, "payout_alpha_bps": tc.alpha})
		if rec.Code != http.StatusBadRequest {
			t.Errorf("share=%d alpha=%d: status %d, want 400", tc.share, tc.alpha, rec.Code)
		}
	}
}

// The form disables the winner share and the steepness as soon as a fixed
// split is on, so whatever those fields hold is a value an operator can no
// longer reach. A split replaces the ladder at payout, so refusing on it would
// leave them with an error about a field they cannot edit.
func TestPayoutPreview_AFixedSplitDoesNotCheckTheLadderBehindIt(t *testing.T) {
	engine := newScheduleEngine(newScheduleStore())
	rec := send(engine, http.MethodPost, "/admin/payout-preview", map[string]any{
		"winner_share_bps": 0, "payout_alpha_bps": 0,
		"fixed_prize_split_bps": []int{5000, 3000, 2000},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body.String())
	}
	rec = send(engine, http.MethodPost, "/admin/payout-preview", map[string]any{
		"winner_share_bps": 0, "payout_alpha_bps": 0,
		"fixed_prize_split_bps": []int{5000, 3000},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("a split that does not sum to 100%%: status %d, want 400", rec.Code)
	}
}
