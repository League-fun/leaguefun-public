package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// The invite code binds a friend through users.invited_by_user_id only
// (docs/DECISIONS.md, 2026-11-21). These tests reuse setReferrerStore: the
// referrer row also holds the invite code.

const setReferrerInviteCode = "QW34ER"

func (s *setReferrerStore) XP() store.XPRepo { return &setReferrerXPRepo{s: s} }

type setReferrerXPRepo struct {
	store.XPRepo
	s *setReferrerStore
}

func (r *setReferrerXPRepo) InviteCodeOwner(_ context.Context, code string) (models.User, error) {
	if r.s.referrer.InviteCode == nil || code != *r.s.referrer.InviteCode {
		return models.User{}, gorm.ErrRecordNotFound
	}
	return r.s.referrer, nil
}

func (r *setReferrerUserRepo) Create(_ context.Context, id models.UserID, username string, referrerID *models.UserID) (models.User, error) {
	r.s.caller = &models.User{PrivyUserID: id, Username: username, ReferrerUserID: referrerID}
	return *r.s.caller, nil
}

func (r *setReferrerUserRepo) CreateInvited(_ context.Context, id models.UserID, username string, inviterID models.UserID) (models.User, error) {
	r.s.caller = &models.User{PrivyUserID: id, Username: username, InvitedByUserID: &inviterID}
	return *r.s.caller, nil
}

func (r *setReferrerUserRepo) UpdateProfile(context.Context, models.UserID, map[string]any) (models.User, error) {
	return *r.s.caller, nil
}

func (r *setReferrerUserRepo) GetGlobalRank(context.Context, float64, models.UserID) (int64, error) {
	return 1, nil
}

func inviteStore() *setReferrerStore {
	st := newSetReferrerStore()
	code := setReferrerInviteCode
	st.referrer.InviteCode = &code
	// A PRO inviter: a premium code from this player would earn a fee share.
	pro := models.BadgeTierPro
	st.referrer.ClaimedBadge = &pro
	return st
}

func invokeRegister(st store.Store, code string) *httptest.ResponseRecorder {
	gin.SetMode(gin.TestMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	body, _ := json.Marshal(map[string]any{"username": "newbie", "pfp_index": 1, "referrer_code": code})
	c.Request = httptest.NewRequest(http.MethodPost, "/auth/register", bytes.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	c.Set("user_id", setReferrerCaller)
	(&App{store: st}).HandleRegister(c)
	return rec
}

func TestHandleRegister_InviteCodeBindsTheInviterNotTheReferrer(t *testing.T) {
	st := inviteStore()
	st.caller = nil

	rec := invokeRegister(st, " qw34er ")

	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d %s", rec.Code, rec.Body)
	}
	if st.caller.ReferrerUserID != nil {
		t.Fatalf("an invite code set referrer_user_id = %s, which every fee path reads", *st.caller.ReferrerUserID)
	}
	if st.caller.InvitedByUserID == nil || *st.caller.InvitedByUserID != setReferrerReferrer {
		t.Fatalf("invited_by = %v, want %s", st.caller.InvitedByUserID, setReferrerReferrer)
	}
	if len(st.notified) != 0 {
		t.Fatalf("an invite sent a referral notification: %+v", st.notified)
	}
}

func TestHandleRegister_PremiumCodeStillSetsTheReferrer(t *testing.T) {
	st := inviteStore()
	st.caller = nil

	if rec := invokeRegister(st, setReferrerCode); rec.Code != http.StatusCreated {
		t.Fatalf("status = %d %s", rec.Code, rec.Body)
	}
	if st.caller.ReferrerUserID == nil || st.caller.InvitedByUserID != nil {
		t.Fatalf("premium signup = referrer %v invited %v", st.caller.ReferrerUserID, st.caller.InvitedByUserID)
	}
}

func TestHandleRegister_InviteCodeRefusals(t *testing.T) {
	for _, tc := range []struct {
		name, code, want string
		arrange          func(*setReferrerStore)
	}{
		{"unknown", "QW34EZ", "unknown_referrer_code", nil},
		{"own code", setReferrerInviteCode, "self_referral", func(s *setReferrerStore) { s.referrer.PrivyUserID = setReferrerCaller }},
		{"neither shape", "QW34E", "invalid_referrer_code", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			st := inviteStore()
			st.caller = nil
			if tc.arrange != nil {
				tc.arrange(st)
			}
			rec := invokeRegister(st, tc.code)
			var out map[string]string
			_ = json.Unmarshal(rec.Body.Bytes(), &out)
			if rec.Code != http.StatusBadRequest || out["error"] != tc.want {
				t.Fatalf("got %d %s, want 400 %s", rec.Code, rec.Body, tc.want)
			}
			if st.caller != nil {
				t.Fatal("a refused code created the account")
			}
		})
	}
}

// An invite code has no frozen state: a non-PRO inviter's code still works.
func TestHandleRegister_InviteCodeOfANonProPlayer(t *testing.T) {
	st := inviteStore()
	st.caller = nil
	st.referrer.ClaimedBadge = nil
	st.referrer.IsInfluencerReferrer = false
	if rec := invokeRegister(st, setReferrerInviteCode); rec.Code != http.StatusCreated {
		t.Fatalf("status = %d %s", rec.Code, rec.Body)
	}
}

func TestHandleSetReferrer_InviteRules(t *testing.T) {
	st := inviteStore()
	inviter := setReferrerReferrer
	st.caller.InvitedByUserID = &inviter
	rec, out := invokeSetReferrer(st, setReferrerCode)
	if rec.Code != http.StatusConflict || out["error"] != "invited_player" || st.setCalls != 0 {
		t.Fatalf("invited player adding a premium code: %d %q, %d writes", rec.Code, out["error"], st.setCalls)
	}

	st = inviteStore()
	rec, out = invokeSetReferrer(st, setReferrerInviteCode)
	if rec.Code != http.StatusBadRequest || out["error"] != "invite_code_signup_only" || st.setCalls != 0 {
		t.Fatalf("adding an invite code later: %d %q, %d writes", rec.Code, out["error"], st.setCalls)
	}
}

func TestHandleVerifyReferralCode_NamesTheKind(t *testing.T) {
	for code, want := range map[string]string{setReferrerCode: "premium", setReferrerInviteCode: "invite"} {
		st := inviteStore()
		gin.SetMode(gin.TestMode)
		rec := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(rec)
		c.Request = httptest.NewRequest(http.MethodGet, "/auth/referral/verify?code="+code, nil)
		(&App{store: st}).HandleVerifyReferralCode(c)
		var out struct {
			Valid bool    `json:"valid"`
			Kind  *string `json:"kind"`
		}
		_ = json.Unmarshal(rec.Body.Bytes(), &out)
		if !out.Valid || out.Kind == nil || *out.Kind != want {
			t.Errorf("%s: %s", code, rec.Body)
		}
	}
}

// The Solana voucher reads referrer_user_id only. An invited friend of a PRO
// inviter gets bps 0 and no referrer, and the resolver reads no store: the
// App has none, so a read would panic.
func TestResolveSolanaReferral_InvitedFriendGetsNoShare(t *testing.T) {
	inviter := setReferrerReferrer
	friend := models.User{PrivyUserID: setReferrerCaller, InvitedByUserID: &inviter}
	key, bps := (&App{}).resolveSolanaReferral(context.Background(), friend, joinWallet{bytes: make([]byte, 32)})
	if bps != 0 || key != ([32]byte{}) {
		t.Fatalf("invited friend's Solana voucher = %x, %d bps", key, bps)
	}
}

func TestToSelfResponse_Invited(t *testing.T) {
	inviter := setReferrerReferrer
	resp := toSelfResponse(models.User{InvitedByUserID: &inviter}, 1, 0)
	if resp.Invited == nil || !*resp.Invited || resp.HasReferrer == nil || *resp.HasReferrer {
		t.Fatalf("self = invited %v has_referrer %v", resp.Invited, resp.HasReferrer)
	}
}
