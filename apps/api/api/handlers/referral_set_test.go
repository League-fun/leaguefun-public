package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

const (
	setReferrerCaller   models.UserID = "did:privy:late-referee"
	setReferrerReferrer models.UserID = "did:privy:referrer"
	setReferrerCode                   = "AB12CD34"
)

// setReferrerStore holds one caller row and one referrer row. Every repo
// method the handler does not call panics through the embedded nil interface.
type setReferrerStore struct {
	store.Store

	caller   *models.User
	referrer models.User
	setErr   error
	setCalls int
	notified []models.Notification
}

func (s *setReferrerStore) User() store.UserRepo         { return &setReferrerUserRepo{s: s} }
func (s *setReferrerStore) Referral() store.ReferralRepo { return &setReferrerReferralRepo{s: s} }
func (s *setReferrerStore) Notification() store.NotificationRepo {
	return &setReferrerNotificationRepo{s: s}
}
func (s *setReferrerStore) IsErrNotFound(err error) bool {
	return errors.Is(err, gorm.ErrRecordNotFound)
}

type setReferrerUserRepo struct {
	store.UserRepo
	s *setReferrerStore
}

func (r *setReferrerUserRepo) GetByPrivyID(_ context.Context, id models.UserID) (models.User, error) {
	if r.s.caller == nil || id != r.s.caller.PrivyUserID {
		return models.User{}, gorm.ErrRecordNotFound
	}
	return *r.s.caller, nil
}

type setReferrerReferralRepo struct {
	store.ReferralRepo
	s *setReferrerStore
}

func (r *setReferrerReferralRepo) GetUserByCode(_ context.Context, code string) (models.User, error) {
	if r.s.referrer.ReferralCode == nil || code != *r.s.referrer.ReferralCode {
		return models.User{}, gorm.ErrRecordNotFound
	}
	return r.s.referrer, nil
}

func (r *setReferrerReferralRepo) SetReferrer(_ context.Context, refereeID, referrerID models.UserID) error {
	r.s.setCalls++
	if r.s.setErr != nil {
		return r.s.setErr
	}
	r.s.caller.ReferrerUserID = &referrerID
	return nil
}

type setReferrerNotificationRepo struct {
	store.NotificationRepo
	s *setReferrerStore
}

func (r *setReferrerNotificationRepo) Create(_ context.Context, n models.Notification) (models.Notification, error) {
	r.s.notified = append(r.s.notified, n)
	return n, nil
}

func newSetReferrerStore() *setReferrerStore {
	code := setReferrerCode
	return &setReferrerStore{
		caller:   &models.User{PrivyUserID: setReferrerCaller, Username: "late"},
		referrer: models.User{PrivyUserID: setReferrerReferrer, Username: "friend", ReferralCode: &code, IsInfluencerReferrer: true},
	}
}

func invokeSetReferrer(st store.Store, code string) (*httptest.ResponseRecorder, map[string]string) {
	gin.SetMode(gin.TestMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	body, _ := json.Marshal(map[string]string{"code": code})
	c.Request = httptest.NewRequest(http.MethodPost, "/users/self/referrer", bytes.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set("user_id", setReferrerCaller)
	(&App{store: st}).HandleSetReferrer(c)
	var out map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec, out
}

func TestHandleSetReferrer_RecordsReferrerAndNotifies(t *testing.T) {
	st := newSetReferrerStore()

	rec, out := invokeSetReferrer(st, " ab12cd34 ")

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body %s", rec.Code, rec.Body.String())
	}
	if out["referrer_username"] != "friend" {
		t.Fatalf("referrer_username = %q, want friend", out["referrer_username"])
	}
	if st.caller.ReferrerUserID == nil || *st.caller.ReferrerUserID != setReferrerReferrer {
		t.Fatalf("referrer = %v, want %s", st.caller.ReferrerUserID, setReferrerReferrer)
	}
	if len(st.notified) != 1 || st.notified[0].UserID != setReferrerReferrer || st.notified[0].Type != models.NotifReferralSignup {
		t.Fatalf("notifications = %+v, want one referral_signup to the referrer", st.notified)
	}
}

func TestHandleSetReferrer_Refusals(t *testing.T) {
	someone := models.UserID("did:privy:someone")
	frozenCode := "ZZ99ZZ99"
	cases := []struct {
		name       string
		arrange    func(*setReferrerStore)
		code       string
		wantStatus int
		wantError  string
	}{
		{"already set", func(s *setReferrerStore) { s.caller.ReferrerUserID = &someone }, setReferrerCode, http.StatusConflict, "referrer_already_set"},
		{"lost the race", func(s *setReferrerStore) { s.setErr = store.ErrReferrerAlreadySet }, setReferrerCode, http.StatusConflict, "referrer_already_set"},
		{"no account", func(s *setReferrerStore) { s.caller = nil }, setReferrerCode, http.StatusNotFound, "user_not_found"},
		{"bad shape", nil, "nope", http.StatusBadRequest, "invalid_referrer_code"},
		{"unknown", nil, "AB12CD35", http.StatusBadRequest, "unknown_referrer_code"},
		{"own code", func(s *setReferrerStore) { s.referrer.PrivyUserID = setReferrerCaller }, setReferrerCode, http.StatusBadRequest, "self_referral"},
		{"frozen", func(s *setReferrerStore) {
			s.referrer.IsInfluencerReferrer = false
			s.referrer.ReferralCode = &frozenCode
		}, frozenCode, http.StatusBadRequest, "referrer_code_frozen"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st := newSetReferrerStore()
			if tc.arrange != nil {
				tc.arrange(st)
			}

			rec, out := invokeSetReferrer(st, tc.code)

			if rec.Code != tc.wantStatus || out["error"] != tc.wantError {
				t.Fatalf("got %d %q, want %d %q", rec.Code, out["error"], tc.wantStatus, tc.wantError)
			}
			if len(st.notified) != 0 {
				t.Fatalf("a refusal notified the referrer: %+v", st.notified)
			}
		})
	}
}

func TestToSelfResponse_HasReferrer(t *testing.T) {
	referrer := setReferrerReferrer
	for _, tc := range []struct {
		user models.User
		want bool
	}{
		{models.User{}, false},
		{models.User{ReferrerUserID: &referrer}, true},
	} {
		got := toSelfResponse(tc.user, 1, 0).HasReferrer
		if got == nil || *got != tc.want {
			t.Fatalf("HasReferrer = %v, want %v", got, tc.want)
		}
	}
	if toUserResponse(models.User{ReferrerUserID: &referrer}, 1, 0).HasReferrer != nil {
		t.Fatal("the public profile carries has_referrer")
	}
}
