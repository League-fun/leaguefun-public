package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// The onboarding stamp (issue #61 A1).
//
// The scope is "once per account, on the first login", not per device,
// which is why this is a column and not the localStorage latch
// every other one-shot prompt in apps/web uses. Two properties carry that
// promise, and both fail silently if they regress:
//
//  1. WRITE-ONCE. A replay from the account menu, a double-submitted request,
//     and a retry after a dropped response must all leave the ORIGINAL stamp
//     in place. If the endpoint rewrote it, "once per account" would quietly
//     become "once per session that finishes the carousel".
//  2. The response must carry the stamp the row actually holds — not NOW(),
//     and not null. The client decides whether to reopen the carousel from
//     exactly this field.

// onboardingUserRepo models the write-once column: MarkOnboardedIfNull is the
// only writer, and it is a no-op once the value is set — the same semantics as
// the real `WHERE onboarded_at IS NULL` UPDATE.
type onboardingUserRepo struct {
	store.UserRepo
	row   models.User
	calls int
	now   time.Time
}

func (r *onboardingUserRepo) MarkOnboardedIfNull(context.Context, models.UserID) error {
	r.calls++
	if r.row.OnboardedAt == nil {
		stamped := r.now
		r.row.OnboardedAt = &stamped
	}
	// Already stamped: 0 rows affected, no error. The endpoint is idempotent
	// without ever reading first.
	return nil
}

func (r *onboardingUserRepo) GetByPrivyID(context.Context, models.UserID) (models.User, error) {
	return r.row, nil
}

func (r *onboardingUserRepo) GetGlobalRank(context.Context, float64, models.UserID) (int64, error) {
	return 1, nil
}

func (r *onboardingUserRepo) TotalVolume(context.Context, models.UserID) (uint64, error) {
	return 0, nil
}

type onboardingStore struct {
	store.Store
	users *onboardingUserRepo
}

func (s *onboardingStore) User() store.UserRepo { return s.users }

func completeOnboarding(t *testing.T, repo *onboardingUserRepo) apimodels.UserResponse {
	t.Helper()
	gin.SetMode(gin.TestMode)

	app := &App{store: &onboardingStore{users: repo}}
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Set("user_id", models.UserID("did:privy:me"))
	c.Request = httptest.NewRequest(http.MethodPost, "/users/self/onboarding/complete", nil)

	app.HandleCompleteOnboarding(c)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", rec.Code, rec.Body.String())
	}
	var body apimodels.UserResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	return body
}

func TestCompleteOnboardingStampsOnce(t *testing.T) {
	first := time.Date(2026, 8, 24, 9, 0, 0, 0, time.UTC)
	repo := &onboardingUserRepo{
		row: models.User{PrivyUserID: "did:privy:me", Username: "player"},
		now: first,
	}

	got := completeOnboarding(t, repo)
	if got.OnboardedAt == nil {
		t.Fatal("onboarded_at = null after completing, want a timestamp")
	}
	if !got.OnboardedAt.Equal(first) {
		t.Fatalf("onboarded_at = %v, want %v", got.OnboardedAt, first)
	}

	// The replay: the account menu offers this on demand, so a second call is
	// a NORMAL path, not an error path. It must not move the stamp — that is
	// what makes "once per account" true rather than "once per replay".
	repo.now = first.Add(72 * time.Hour)
	again := completeOnboarding(t, repo)
	if again.OnboardedAt == nil || !again.OnboardedAt.Equal(first) {
		t.Fatalf("onboarded_at moved to %v on replay, want the original %v", again.OnboardedAt, first)
	}
	if repo.calls != 2 {
		t.Fatalf("MarkOnboardedIfNull called %d times, want 2 (the guard is SQL's job, not the handler's)", repo.calls)
	}
}

func TestUserResponseCarriesOnboardedAtAsNullBeforeItHappens(t *testing.T) {
	// The client's whole decision hangs on this field being present and null
	// for a brand-new account (emit null, never omit) — an omitted key
	// decodes to `undefined`, which core's `shouldShowOnboarding` reads as
	// "profile still loading" and would never open the carousel at all.
	gin.SetMode(gin.TestMode)

	body, err := json.Marshal(apimodels.UserResponse{PrivyUserID: "did:privy:me"})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil {
		t.Fatalf("decode: %v", err)
	}
	v, present := raw["onboarded_at"]
	if !present {
		t.Fatal("onboarded_at is omitted from UserResponse; it must be emitted as null")
	}
	if string(v) != "null" {
		t.Fatalf("onboarded_at = %s, want null", v)
	}
}
