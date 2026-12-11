package handlers_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func oneOffXPRequest(minXP any) map[string]any {
	request := map[string]any{
		"name": "XP Special", "enrollment_seconds": 3600, "league_seconds": 7200, "round_seconds": 1800,
		"entry_fee_cents": 0, "sponsor_amount_cents": 1000, "coin_pool_size": 20,
		"winner_share_bps": 3000, "payout_alpha_bps": 6500, "fixed_prize_split_bps": []int{},
		"discord_gate": nil,
	}
	if minXP != nil {
		request["min_xp"] = minXP
	}
	return request
}

func TestAdminCreateOneOffStoresGateSettings(t *testing.T) {
	for _, tc := range []struct {
		name             string
		minXP            any
		excludeFromWaves *bool
		wantXP           int
		wantExcluded     bool
	}{
		{name: "set", minXP: 100, excludeFromWaves: boolTestPtr(true), wantXP: 100, wantExcluded: true},
		{name: "omitted defaults", minXP: nil, wantXP: 0, wantExcluded: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fs := newScheduleStore()
			request := oneOffXPRequest(tc.minXP)
			if tc.excludeFromWaves != nil {
				request["exclude_from_waves"] = *tc.excludeFromWaves
			}
			rec := send(newScheduleEngine(fs), http.MethodPost, "/admin/leagues", request)
			if rec.Code != http.StatusCreated {
				t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
			}
			if got := fs.scheduleRepo.created.MinXP; got != tc.wantXP {
				t.Fatalf("stored min_xp = %d, want %d", got, tc.wantXP)
			}
			if got := fs.scheduleRepo.created.ExcludeFromWaves; got != tc.wantExcluded {
				t.Fatalf("stored exclude_from_waves = %t, want %t", got, tc.wantExcluded)
			}
		})
	}
}

func boolTestPtr(value bool) *bool { return &value }

func TestAdminCreateOneOffRefusesNegativeMinXP(t *testing.T) {
	fs := newScheduleStore()
	rec := send(newScheduleEngine(fs), http.MethodPost, "/admin/leagues", oneOffXPRequest(-1))
	if rec.Code != http.StatusBadRequest || fs.scheduleRepo.created != nil {
		t.Fatalf("status=%d created=%v body=%s", rec.Code, fs.scheduleRepo.created, rec.Body.String())
	}
}

func TestAdminCreateScheduleStoresMinXPAndReturnsIt(t *testing.T) {
	fs := newScheduleStore()
	request := body("XP Weekly", 108, "xp", false)
	request["min_xp"] = 250
	rec := send(newScheduleEngine(fs), http.MethodPost, "/admin/schedules", request)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	if got := fs.scheduleRepo.created.MinXP; got != 250 {
		t.Fatalf("stored min_xp = %d, want 250", got)
	}
	var view struct {
		MinXP int `json:"min_xp"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil || view.MinXP != 250 {
		t.Fatalf("returned min_xp = %d (err %v), want 250; body %s", view.MinXP, err, rec.Body.String())
	}
}

func TestAdminScheduleRequiresGateSettings(t *testing.T) {
	for _, method := range []string{http.MethodPost, http.MethodPatch} {
		for _, field := range []string{"min_xp", "exclude_from_waves"} {
			t.Run(method+" without "+field, func(t *testing.T) {
				fs := newScheduleStore()
				path := "/admin/schedules"
				if method == http.MethodPatch {
					job := intervalJob("Required gate settings", 108, "required-gate")
					fs.scheduleRepo.jobs = []models.ScheduledJob{job}
					path += "/" + job.ID.String()
				}
				request := body("Required gate settings", 108, "required-gate", false)
				delete(request, field)
				rec := send(newScheduleEngine(fs), method, path, request)
				if rec.Code != http.StatusBadRequest || fs.scheduleRepo.created != nil || fs.scheduleRepo.updated != nil {
					t.Fatalf("status=%d created=%v updated=%v body=%s", rec.Code, fs.scheduleRepo.created, fs.scheduleRepo.updated, rec.Body.String())
				}
			})
		}
	}
}

func TestAdminScheduleStoresAndReturnsWaveExclusion(t *testing.T) {
	fs := newScheduleStore()
	request := body("No-wave weekly", 108, "no-wave", false)
	request["exclude_from_waves"] = true
	rec := send(newScheduleEngine(fs), http.MethodPost, "/admin/schedules", request)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	if !fs.scheduleRepo.created.ExcludeFromWaves {
		t.Fatal("stored exclude_from_waves = false, want true")
	}
	var view struct {
		ExcludeFromWaves bool `json:"exclude_from_waves"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil || !view.ExcludeFromWaves {
		t.Fatalf("returned exclude_from_waves = %t (err %v); body %s", view.ExcludeFromWaves, err, rec.Body.String())
	}
}

func TestAdminUpdateScheduleSetsAndClearsMinXP(t *testing.T) {
	for _, tc := range []struct {
		name   string
		minXP  any
		status int
		want   int
	}{
		{"raise", 500, http.StatusOK, 500},
		{"zero clears", 0, http.StatusOK, 0},
		{"negative refused", -5, http.StatusBadRequest, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fs := newScheduleStore()
			job := intervalJob("XP Edit", 108, "xp-edit")
			job.MinXP = 100
			fs.scheduleRepo.jobs = []models.ScheduledJob{job}
			request := body(job.DisplayName, 108, job.WaveKey, false)
			request["min_xp"] = tc.minXP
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
			if got := fs.scheduleRepo.updated.MinXP; got != tc.want {
				t.Fatalf("stored min_xp = %d, want %d", got, tc.want)
			}
		})
	}
}
