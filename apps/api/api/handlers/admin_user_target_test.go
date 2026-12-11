package handlers

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// Two accounts share a username. The row actions must hit the account the
// operator picked by id, never the oldest account with that name.
type adminTargetStore struct {
	store.Store
	users      []models.User
	influencer []models.UserID
	noted      []models.UserID
	audits     []models.AdminAuditLog
}

func (s *adminTargetStore) IsErrNotFound(err error) bool {
	return errors.Is(err, gorm.ErrRecordNotFound)
}
func (s *adminTargetStore) User() store.UserRepo         { return &adminTargetUsers{s: s} }
func (s *adminTargetStore) Referral() store.ReferralRepo { return &adminTargetReferral{s: s} }
func (s *adminTargetStore) AdminAudit() store.AdminAuditRepo {
	return &adminTargetAudit{s: s}
}

type adminTargetUsers struct {
	store.UserRepo
	s *adminTargetStore
}

func (r *adminTargetUsers) GetByPrivyID(_ context.Context, id models.UserID) (models.User, error) {
	for _, u := range r.s.users {
		if u.PrivyUserID == id {
			return u, nil
		}
	}
	return models.User{}, gorm.ErrRecordNotFound
}

// GetByUsername returns the first match, as the real store returns the oldest.
func (r *adminTargetUsers) GetByUsername(_ context.Context, name string) (models.User, error) {
	for _, u := range r.s.users {
		if u.Username == name {
			return u, nil
		}
	}
	return models.User{}, gorm.ErrRecordNotFound
}

func (r *adminTargetUsers) SetNote(ctx context.Context, id models.UserID, note string) (models.User, error) {
	r.s.noted = append(r.s.noted, id)
	u, err := r.GetByPrivyID(ctx, id)
	u.Note = note
	return u, err
}

type adminTargetReferral struct {
	store.ReferralRepo
	s *adminTargetStore
}

func (r *adminTargetReferral) SetInfluencerFlag(_ context.Context, id models.UserID, _ bool) error {
	r.s.influencer = append(r.s.influencer, id)
	return nil
}

type adminTargetAudit struct {
	store.AdminAuditRepo
	s *adminTargetStore
}

func (r *adminTargetAudit) Insert(_ context.Context, e models.AdminAuditLog) error {
	r.s.audits = append(r.s.audits, e)
	return nil
}

func adminTargetEngine(st *adminTargetStore) *gin.Engine {
	gin.SetMode(gin.TestMode)
	app := &App{store: st}
	engine := gin.New()
	asAdmin := func(c *gin.Context) { c.Set("admin_name", "ops"); c.Next() }
	engine.POST("/admin/users/influencer", asAdmin, app.HandleSetInfluencer)
	engine.POST("/admin/users/note", asAdmin, app.HandleSetNote)
	return engine
}

func postAdmin(engine *gin.Engine, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewBufferString(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	return rec
}

func TestAdminRowActionsTargetUserID(t *testing.T) {
	newStore := func() *adminTargetStore {
		return &adminTargetStore{users: []models.User{
			{PrivyUserID: "did:privy:oldest", Username: "alice"},
			{PrivyUserID: "did:privy:picked", Username: "alice"},
		}}
	}

	t.Run("influencer", func(t *testing.T) {
		st := newStore()
		rec := postAdmin(adminTargetEngine(st), "/admin/users/influencer",
			`{"user_id":"did:privy:picked","is_influencer":true}`)
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d body %s", rec.Code, rec.Body.String())
		}
		if len(st.influencer) != 1 || st.influencer[0] != "did:privy:picked" {
			t.Fatalf("flag set on %v, want did:privy:picked", st.influencer)
		}
		if got := *st.audits[0].TargetUserID; got != "did:privy:picked" {
			t.Fatalf("audit target %s, want did:privy:picked", got)
		}
	})

	t.Run("note", func(t *testing.T) {
		st := newStore()
		rec := postAdmin(adminTargetEngine(st), "/admin/users/note",
			`{"user_id":"did:privy:picked","note":"vip"}`)
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d body %s", rec.Code, rec.Body.String())
		}
		if len(st.noted) != 1 || st.noted[0] != "did:privy:picked" {
			t.Fatalf("note set on %v, want did:privy:picked", st.noted)
		}
	})

	t.Run("a username alone is refused", func(t *testing.T) {
		st := newStore()
		rec := postAdmin(adminTargetEngine(st), "/admin/users/note",
			`{"username":"alice","note":"vip"}`)
		if rec.Code != http.StatusBadRequest || len(st.noted) != 0 {
			t.Fatalf("status %d noted %v, want 400 and no write", rec.Code, st.noted)
		}
	})

	t.Run("unknown id is 404", func(t *testing.T) {
		st := newStore()
		rec := postAdmin(adminTargetEngine(st), "/admin/users/influencer",
			`{"user_id":"did:privy:nobody","is_influencer":true}`)
		if rec.Code != http.StatusNotFound || len(st.influencer) != 0 {
			t.Fatalf("status %d flagged %v, want 404 and no write", rec.Code, st.influencer)
		}
	})
}
