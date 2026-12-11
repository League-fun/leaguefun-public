package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// refereesStore is a minimal panic-stub fake store (pattern copied from
// getteam_authz_test.go / probought_test.go): HandleListReferees touches only
// Referral().ListReferees and User().TotalVolumeBatch, so every other
// repo/method panics loudly on first accidental use.
type refereesStore struct {
	store.Store

	referees    []models.User
	refereesErr error
	volumes     map[models.UserID]uint64
	volumesErr  error
	// volumeCallIDs records the ids passed to TotalVolumeBatch so a test can
	// assert the batch call — not an N+1 fan-out — is what actually runs.
	volumeCallIDs *[]models.UserID
}

func (s *refereesStore) User() store.UserRepo         { return &refereesUserRepo{s: s} }
func (s *refereesStore) Referral() store.ReferralRepo { return &refereesReferralRepo{s: s} }

type refereesReferralRepo struct {
	store.ReferralRepo
	s *refereesStore
}

func (r *refereesReferralRepo) ListReferees(context.Context, models.UserID) ([]models.User, error) {
	return r.s.referees, r.s.refereesErr
}

type refereesUserRepo struct {
	store.UserRepo
	s *refereesStore
}

func (r *refereesUserRepo) TotalVolumeBatch(_ context.Context, ids []models.UserID) (map[models.UserID]uint64, error) {
	if r.s.volumeCallIDs != nil {
		*r.s.volumeCallIDs = ids
	}
	if r.s.volumesErr != nil {
		return nil, r.s.volumesErr
	}
	return r.s.volumes, nil
}

func invokeListReferees(st store.Store, viewer string) *httptest.ResponseRecorder {
	gin.SetMode(gin.TestMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/referrals/me/referees", nil)
	if viewer != "" {
		c.Set("user_id", viewer)
	}
	app := &App{store: st}
	app.HandleListReferees(c)
	return rec
}

// TestHandleListReferees_ProjectsActivitySummary pins the activity summary:
// the "Your friends" table needs XP, a leagues-played count and total volume
// per referee, not just username/pfp/created_at.
func TestHandleListReferees_ProjectsActivitySummary(t *testing.T) {
	createdAt := time.Date(2026, 1, 15, 0, 0, 0, 0, time.UTC)
	st := &refereesStore{
		referees: []models.User{
			{
				PrivyUserID: "did:privy:friend1",
				Username:    "friend1",
				PfpIndex:    3,
				CreatedAt:   createdAt,
				XP:          42.5,
				LeaguesWon:  2,
				LeaguesLost: 1,
			},
			{
				// No confirmed participations yet — must read as 0 volume,
				// not be dropped from the response (map miss, not a panic).
				PrivyUserID: "did:privy:friend2",
				Username:    "friend2",
				PfpIndex:    0,
				CreatedAt:   createdAt,
				XP:          0,
				LeaguesWon:  0,
				LeaguesLost: 0,
			},
		},
		volumes: map[models.UserID]uint64{
			"did:privy:friend1": 15000,
		},
	}

	rec := invokeListReferees(st, "did:privy:referrer")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (body=%s)", rec.Code, rec.Body.String())
	}

	var out []map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode: %v (raw=%s)", err, rec.Body.String())
	}
	if len(out) != 2 {
		t.Fatalf("len(out) = %d; want 2", len(out))
	}

	f1 := out[0]
	if f1["privy_user_id"] != "did:privy:friend1" {
		t.Errorf("f1 privy_user_id = %v", f1["privy_user_id"])
	}
	if f1["xp"] != 42.5 {
		t.Errorf("f1 xp = %v; want 42.5", f1["xp"])
	}
	if f1["leagues_played"] != float64(3) {
		t.Errorf("f1 leagues_played = %v; want 3 (2 won + 1 lost)", f1["leagues_played"])
	}
	if f1["total_volume"] != float64(15000) {
		t.Errorf("f1 total_volume = %v; want 15000", f1["total_volume"])
	}

	// friend2 has no row in the volumes map — must still project as 0, not
	// panic or be silently dropped from the response.
	f2 := out[1]
	if f2["total_volume"] != float64(0) {
		t.Errorf("f2 total_volume = %v; want 0 for a referee with no participations", f2["total_volume"])
	}
	if f2["leagues_played"] != float64(0) {
		t.Errorf("f2 leagues_played = %v; want 0", f2["leagues_played"])
	}
}

// TestHandleListReferees_BatchesVolumeLookup pins the batch lookup: exactly one
// TotalVolumeBatch call carrying every referee id, never one call per referee.
func TestHandleListReferees_BatchesVolumeLookup(t *testing.T) {
	var calls []models.UserID
	st := &refereesStore{
		referees: []models.User{
			{PrivyUserID: "did:privy:a", Username: "a", CreatedAt: time.Now()},
			{PrivyUserID: "did:privy:b", Username: "b", CreatedAt: time.Now()},
		},
		volumes:       map[models.UserID]uint64{},
		volumeCallIDs: &calls,
	}

	rec := invokeListReferees(st, "did:privy:referrer")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if len(calls) != 2 {
		t.Fatalf("TotalVolumeBatch called with %d ids; want 2 (one batched call)", len(calls))
	}
}

func TestHandleListReferees_Unauthenticated401(t *testing.T) {
	rec := invokeListReferees(&refereesStore{}, "")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d; want 401", rec.Code)
	}
}

func TestHandleListReferees_EmptyList(t *testing.T) {
	st := &refereesStore{referees: []models.User{}, volumes: map[models.UserID]uint64{}}
	rec := invokeListReferees(st, "did:privy:referrer")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; want 200", rec.Code)
	}
	if rec.Body.String() != "[]" {
		t.Errorf("body = %q; want empty JSON array, never null (D-22)", rec.Body.String())
	}
}
