package handlers

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

func (r *adminXPRepo) SetRepostPost(_ context.Context, p models.RepostPost) (models.RepostPost, error) {
	r.reposts = append(r.reposts, p)
	p.Source = models.RepostSourceAdmin
	return p, nil
}

func (r *adminXPRepo) ApproveInvite(_ context.Context, friend models.UserID, _ string) (models.Notification, error) {
	if r.approveErr != nil {
		return models.Notification{}, r.approveErr
	}
	return models.Notification{ID: uuid.New(), UserID: "did:privy:banned", Type: models.NotifXPAwarded}, nil
}

func TestAdminSetRepostPost(t *testing.T) {
	h := newAdminXPHarness()
	for _, bad := range []string{`{"url":"https://evil.com/Leaguedotfun/status/1"}`, `{"url":"nope"}`, `{}`} {
		if rec := h.do(http.MethodPut, "/admin/repost-post", bad); rec.Code != http.StatusBadRequest {
			t.Errorf("%s: %d %s", bad, rec.Code, rec.Body)
		}
	}
	rec := h.do(http.MethodPut, "/admin/repost-post", `{"url":"https://twitter.com/Leaguedotfun/status/1891234567890123456?s=20&t=x"}`)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"tweet_id":"1891234567890123456"`) {
		t.Fatalf("set = %d %s", rec.Code, rec.Body)
	}
	if len(h.repo.reposts) != 1 {
		t.Fatalf("writes = %d", len(h.repo.reposts))
	}
	got := h.repo.reposts[0]
	// The stored link is built from the ID: the query string is gone.
	if got.TweetID != 1891234567890123456 || got.URL != "https://x.com/Leaguedotfun/status/1891234567890123456" || got.SetBy != "ops@league.fun" {
		t.Fatalf("post = %+v", got)
	}
	if len(h.audits.rows) != 1 || h.audits.rows[0].Action != "repost_post_set" {
		t.Fatalf("audits = %+v", h.audits.rows)
	}
}

func TestAdminApproveInvite(t *testing.T) {
	for _, tc := range []struct {
		name   string
		friend string
		err    error
		status int
		code   string
	}{
		{"unknown friend", "did:privy:nobody", nil, http.StatusNotFound, "user_not_found"},
		{"not void", "did:privy:a", store.ErrInviteNotVoid, http.StatusConflict, "invite_not_void"},
		{"banned inviter", "did:privy:a", store.ErrXPBanned, http.StatusConflict, "xp_banned"},
		{"approved", "did:privy:a", nil, http.StatusOK, "inviter_user_id"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newAdminXPHarness()
			h.repo.approveErr = tc.err
			rec := h.do(http.MethodPost, "/admin/invites/"+tc.friend+"/approve", "")
			if rec.Code != tc.status || !strings.Contains(rec.Body.String(), tc.code) {
				t.Fatalf("got %d %s, want %d %s", rec.Code, rec.Body, tc.status, tc.code)
			}
			if wantAudit := tc.status == http.StatusOK; (len(h.audits.rows) == 1) != wantAudit {
				t.Fatalf("audits = %+v", h.audits.rows)
			}
		})
	}
}
