package middleware

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

type seenRecorder struct {
	err        error
	errors     []error
	calls      []seenCall
	registered *bool
}

type seenCall struct {
	userID models.UserID
	day    time.Time
}

func (r *seenRecorder) RecordSeenDay(_ context.Context, userID models.UserID, day time.Time) (bool, error) {
	r.calls = append(r.calls, seenCall{userID: userID, day: day})
	if len(r.calls) <= len(r.errors) {
		return false, r.errors[len(r.calls)-1]
	}
	if r.err != nil {
		return false, r.err
	}
	return r.registered == nil || *r.registered, nil
}

func TestRecordSeenWritesOncePerUserPerDay(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := &seenRecorder{}
	now := time.Date(2026, 11, 12, 23, 59, 0, 0, time.FixedZone("UTC+2", 2*60*60))
	router := seenTestRouter(recorder, func() time.Time { return now }, true)

	for range 3 {
		requestSeen(t, router)
	}

	now = time.Date(2026, 11, 13, 0, 0, 0, 0, time.UTC)
	requestSeen(t, router)

	wantDays := []time.Time{
		time.Date(2026, 11, 12, 0, 0, 0, 0, time.UTC),
		time.Date(2026, 11, 13, 0, 0, 0, 0, time.UTC),
	}
	if len(recorder.calls) != len(wantDays) {
		t.Fatalf("RecordSeenDay calls = %d, want %d", len(recorder.calls), len(wantDays))
	}
	for i, call := range recorder.calls {
		if call.userID != "did:privy:test-user" {
			t.Errorf("call %d user = %q, want did:privy:test-user", i, call.userID)
		}
		if !call.day.Equal(wantDays[i]) || call.day.Location() != time.UTC {
			t.Errorf("call %d day = %v, want %v", i, call.day, wantDays[i])
		}
	}
}

func TestRecordSeenIgnoresAnonymous(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := &seenRecorder{}
	router := seenTestRouter(recorder, time.Now, false)

	requestSeen(t, router)

	if len(recorder.calls) != 0 {
		t.Fatalf("RecordSeenDay calls = %d, want 0", len(recorder.calls))
	}
}

func TestRecordSeenIgnoresFailedResponse(t *testing.T) {
	privateKey, verificationKey := generateWalletTestKey(t)
	manager := &Manager{
		store:      &walletMwFakeStore{repo: &walletMwFakeUserRepo{userErr: errors.New("not found")}},
		privyAppID: walletTestAppID, privyVerifKey: verificationKey,
	}
	recorder := &seenRecorder{}
	router := gin.New()
	router.Use(RecordSeen(recorder, time.Now))
	router.GET("/", manager.Authenticated(), func(c *gin.Context) { c.Status(http.StatusOK) })
	request := httptest.NewRequest(http.MethodGet, "/", nil)
	request.Header.Set("Authorization", "Bearer "+signWalletTestToken(t, privateKey, "did:privy:missing"))
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != http.StatusUnauthorized || !strings.Contains(response.Body.String(), "User not found") {
		t.Fatalf("status = %d; body = %s", response.Code, response.Body.String())
	}
	if len(recorder.calls) != 0 {
		t.Fatalf("RecordSeenDay calls = %d, want 0", len(recorder.calls))
	}
}

func TestRecordSeenIgnoresErrorRecordedInProductionMiddlewareOrder(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := &seenRecorder{}
	router := gin.New()
	router.Use(ErrorsMiddleware())
	router.Use(RecordSeen(recorder, time.Now))
	router.GET("/", func(c *gin.Context) {
		c.Set("user_id", "did:privy:test-user")
		_ = c.Error(errors.New("handler failed"))
	})

	response := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/", nil)
	router.ServeHTTP(response, request)
	if response.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", response.Code)
	}
	if len(recorder.calls) != 0 {
		t.Fatalf("RecordSeenDay calls = %d, want 0", len(recorder.calls))
	}
}

func TestRecordSeenDoesNotCacheUnregisteredUser(t *testing.T) {
	registered := false
	recorder := &seenRecorder{registered: &registered}
	router := seenTestRouter(recorder, time.Now, true)
	requestSeen(t, router)
	registered = true
	requestSeen(t, router)
	requestSeen(t, router)
	if len(recorder.calls) != 2 {
		t.Fatalf("RecordSeenDay calls = %d, want an unregistered check and one registered write", len(recorder.calls))
	}
}

func TestRecordSeenOptionalVerifiedUnregisteredUserRecordsNothing(t *testing.T) {
	privateKey, verificationKey := generateWalletTestKey(t)
	manager := &Manager{privyAppID: walletTestAppID, privyVerifKey: verificationKey}
	registered := false
	recorder := &seenRecorder{registered: &registered}
	router := gin.New()
	router.Use(RecordSeen(recorder, time.Now))
	router.GET("/", manager.Optional(), func(c *gin.Context) { c.Status(http.StatusOK) })
	request := httptest.NewRequest(http.MethodGet, "/", nil)
	request.Header.Set("Authorization", "Bearer "+signWalletTestToken(t, privateKey, "did:privy:unregistered"))
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d", response.Code)
	}
	if len(recorder.calls) != 1 {
		t.Fatalf("RecordSeenDay calls = %d, want one registration check", len(recorder.calls))
	}
}

func TestRecordSeenNeverFailsTheRequest(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := &seenRecorder{err: errors.New("database unavailable")}
	router := seenTestRouter(recorder, time.Now, true)

	requestSeen(t, router)

	if len(recorder.calls) != 1 {
		t.Fatalf("RecordSeenDay calls = %d, want 1", len(recorder.calls))
	}
}

func TestRecordSeenRetriesAfterRecorderError(t *testing.T) {
	gin.SetMode(gin.TestMode)
	recorder := &seenRecorder{errors: []error{errors.New("database unavailable")}}
	router := seenTestRouter(recorder, time.Now, true)

	requestSeen(t, router)
	requestSeen(t, router)
	if len(recorder.calls) != 2 {
		t.Fatalf("RecordSeenDay calls after retry = %d, want 2", len(recorder.calls))
	}

	requestSeen(t, router)
	if len(recorder.calls) != 2 {
		t.Fatalf("RecordSeenDay calls after success = %d, want 2", len(recorder.calls))
	}
}

func seenTestRouter(recorder SeenRecorder, now func() time.Time, signedIn bool) *gin.Engine {
	router := gin.New()
	router.Use(RecordSeen(recorder, now))
	router.GET("/", func(c *gin.Context) {
		if signedIn {
			c.Set("user_id", "did:privy:test-user")
		}
		c.Status(http.StatusOK)
	})
	return router
}

func requestSeen(t *testing.T, router http.Handler) {
	t.Helper()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/", nil)
	router.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", recorder.Code)
	}
}
