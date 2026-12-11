package handlers_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func TestAdminSchedules_StoresBotCountOnAnXPOnlySchedule(t *testing.T) {
	fs := newScheduleStore()
	engine := newScheduleEngine(fs)

	payload := body("XP Rush", 108, "xp", false)
	payload["entry_fee_cents"] = 0
	payload["sponsor_amount_cents"] = 0
	payload["bot_count"] = 20
	payload["exclude_from_waves"] = true

	rec := send(engine, http.MethodPost, "/admin/schedules", payload)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201; body %s", rec.Code, rec.Body.String())
	}
	if fs.scheduleRepo.created == nil || fs.scheduleRepo.created.BotCount != 20 {
		t.Fatalf("bot_count = %#v, want 20", fs.scheduleRepo.created)
	}

	var view map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if view["bot_count"] != float64(20) {
		t.Errorf("response bot_count = %v, want 20", view["bot_count"])
	}
}

func TestAdminSchedules_RefusesBotsOnAPaidSchedule(t *testing.T) {
	fs := newScheduleStore()
	engine := newScheduleEngine(fs)

	payload := body("Degen Summer", 108, "default", false)
	payload["bot_count"] = 10

	rec := send(engine, http.MethodPost, "/admin/schedules", payload)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400; body %s", rec.Code, rec.Body.String())
	}
	if fs.scheduleRepo.created != nil {
		t.Fatal("a paid schedule with bots was written")
	}
}

func TestAdminSchedules_UpdatesBotCount(t *testing.T) {
	fs := newScheduleStore()
	job := intervalJob("XP Rush", 108, "xp")
	job.EntryFeeCents = 0
	job.ExcludeFromWaves = true
	fs.scheduleRepo.jobs = []models.ScheduledJob{job}
	engine := newScheduleEngine(fs)

	payload := body("XP Rush", 108, "xp", false)
	payload["entry_fee_cents"] = 0
	payload["bot_count"] = 50
	payload["exclude_from_waves"] = true

	rec := send(engine, http.MethodPatch, "/admin/schedules/"+job.ID.String(), payload)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body %s", rec.Code, rec.Body.String())
	}
	if fs.scheduleRepo.updated == nil || fs.scheduleRepo.updated.BotCount != 50 {
		t.Fatalf("updated bot_count = %#v, want 50", fs.scheduleRepo.updated)
	}
}
