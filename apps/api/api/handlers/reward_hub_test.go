package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/quests"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/xfollow"
)

// rhStore serves the Reward Hub handlers. Any other repo panics.
type rhStore struct {
	store.Store
	xp *rhXP
}

func (s *rhStore) XP() store.XPRepo { return s.xp }

type rhXP struct {
	store.XPRepo
	quests   []models.Quest
	facts    quests.Facts
	claims   []store.QuestClaim
	claimErr error
	friends  []store.InvitedFriend
	ensures  int
}

func (r *rhXP) EnsureInviteCode(context.Context, models.UserID) (string, error) {
	r.ensures++
	return "ABC234", nil
}

func (r *rhXP) InvitedFriends(context.Context, models.UserID) ([]store.InvitedFriend, error) {
	return r.friends, nil
}

func (r *rhXP) Quests(context.Context) ([]models.Quest, error) { return r.quests, nil }

func (r *rhXP) QuestFacts(_ context.Context, u models.User) (quests.Facts, error) {
	f := r.facts
	f.User = u
	return f, nil
}

func (r *rhXP) ClaimQuest(_ context.Context, claim store.QuestClaim) (float64, models.Notification, error) {
	if r.claimErr != nil {
		return 0, models.Notification{}, r.claimErr
	}
	r.claims = append(r.claims, claim)
	total := 0.0
	for _, p := range claim.Pay {
		total += p.XP
	}
	return total, models.Notification{ID: uuid.New(), UserID: claim.UserID, Type: models.NotifXPAwarded}, nil
}

// spyGate records the target of each check.
type spyGate struct {
	status  xfollow.Status
	targets []string
}

func (g *spyGate) Check(_ context.Context, _ models.UserID, target string, _ bool) xfollow.Result {
	g.targets = append(g.targets, target)
	return xfollow.Result{Status: g.status, AccountID: "x-alice"}
}

func seededQuests() []models.Quest {
	return []models.Quest{
		{ID: "x_follow", Kind: models.QuestKindXFollow, Title: "Follow", XP: 100, Enabled: true},
		{ID: "follow_cervefi", Kind: models.QuestKindXFollow, XP: 100, Enabled: true},
		{ID: "discord_join", Kind: models.QuestKindDiscordJoin, XP: 15, Enabled: true},
		{ID: "profile", Kind: models.QuestKindProfile, XP: 15, Enabled: true},
		{ID: "play_10_usdc", Kind: models.QuestKindFeeTier, XP: 50, Enabled: false},
		{ID: "win", Kind: models.QuestKindWinLadder, Enabled: true, Levels: `{"steps":[{"at":1,"xp":50},{"at":6,"xp":300}],"every":25,"every_xp":2000}`},
	}
}

type rhHarness struct {
	app    *App
	xp     *rhXP
	gate   *spyGate
	ids    *eligibilityDiscordIDs
	member *eligibilityMembers
	user   models.User
}

func newRHHarness() *rhHarness {
	h := &rhHarness{
		xp:     &rhXP{quests: seededQuests(), facts: quests.Facts{Paid: map[string]map[int]bool{}}},
		gate:   &spyGate{status: xfollow.Pass},
		ids:    &eligibilityDiscordIDs{id: "123456789012345678"},
		member: &eligibilityMembers{},
		user:   models.User{PrivyUserID: "did:privy:rh", Username: "Gino", PfpIndex: 1, XP: 40},
	}
	h.app = &App{store: &rhStore{xp: h.xp}, XFollow: h.gate, PrivyDiscord: h.ids, discordMembers: h.member, DiscordCommunityGuildID: "1501898244110946414"}
	return h
}

func (h *rhHarness) do(method, path string) *httptest.ResponseRecorder {
	return h.doBody(method, path, "")
}

func (h *rhHarness) doBody(method, path, body string) *httptest.ResponseRecorder {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	inject := func(c *gin.Context) {
		c.Set("user", h.user)
		c.Set("user_id", string(h.user.PrivyUserID))
	}
	r.GET("/users/self/reward-hub", inject, h.app.HandleGetRewardHub)
	r.POST("/users/self/quests/:id/claim", inject, h.app.HandleClaimQuest)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(method, path, strings.NewReader(body)))
	return rec
}

func TestGetRewardHub(t *testing.T) {
	h := newRHHarness()
	h.xp.facts.BarLeagues = 7
	h.xp.facts.Paid["x_follow"] = map[int]bool{1: true}
	rec := h.do(http.MethodGet, "/users/self/reward-hub")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d %s", rec.Code, rec.Body)
	}
	var got RewardHubResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.GateXP != FreeLeagueMinXP || got.XP != 40 || got.Bar.Completed != 7 || got.Bar.NextAt != 10 || got.Bar.XPPer != models.BarMilestoneXP {
		t.Fatalf("hub = %+v", got)
	}
	states := map[string]quests.State{}
	for _, q := range got.Quests {
		states[q.ID] = q.State
	}
	want := map[string]quests.State{
		"x_follow": quests.Completed, "follow_cervefi": quests.Available, "discord_join": quests.Available,
		"profile": quests.Locked, "win": quests.Locked,
	}
	if len(states) != len(want) {
		t.Fatalf("quests = %v, want %v (a disabled quest is not served)", states, want)
	}
	for id, s := range want {
		if states[id] != s {
			t.Errorf("%s = %q, want %q", id, states[id], s)
		}
	}
	if len(h.gate.targets)+h.ids.calls+h.member.calls != 0 {
		t.Fatal("the Reward Hub read made an external call")
	}
	if got.Invite.Code != "ABC234" || h.xp.ensures != 1 {
		t.Fatalf("a player with no code: code %q after %d EnsureInviteCode calls; want ABC234 after 1", got.Invite.Code, h.xp.ensures)
	}
}

// A player who has a code reads it from the user row: no store call.
func TestGetRewardHubReusesTheStoredInviteCode(t *testing.T) {
	h := newRHHarness()
	code := "QW34EZ"
	h.user.InviteCode = &code
	rec := h.do(http.MethodGet, "/users/self/reward-hub")
	var got RewardHubResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Invite.Code != code || h.xp.ensures != 0 {
		t.Fatalf("code %q after %d EnsureInviteCode calls; want %s after 0", got.Invite.Code, h.xp.ensures, code)
	}
}

func TestClaimQuestRefusals(t *testing.T) {
	banned := time.Now()
	cases := []struct {
		name   string
		path   string
		setup  func(*rhHarness)
		status int
		code   string
		// local is a refusal that must answer before any X or Discord call.
		local bool
	}{
		{"unknown", "nope", nil, http.StatusNotFound, "quest_not_found", true},
		{"disabled", "play_10_usdc", nil, http.StatusNotFound, "quest_not_found", true},
		{"banned", "x_follow", func(h *rhHarness) { h.user.XPBannedAt = &banned }, http.StatusForbidden, "xp_banned", true},
		{"claimed", "x_follow", func(h *rhHarness) { h.xp.facts.Paid["x_follow"] = map[int]bool{1: true} }, http.StatusConflict, "quest_claimed", true},
		{"claimed Discord", "discord_join", func(h *rhHarness) { h.xp.facts.Paid["discord_join"] = map[int]bool{1: true} }, http.StatusConflict, "quest_claimed", true},
		{"locked", "profile", nil, http.StatusConflict, "quest_locked", true},
		{"not following", "follow_cervefi", func(h *rhHarness) { h.gate.status = xfollow.NotFollowing }, http.StatusForbidden, "x_not_following", false},
		{"no X check", "x_follow", func(h *rhHarness) { h.app.XFollow = nil }, http.StatusServiceUnavailable, "quest_unavailable", true},
		{"no community server", "discord_join", func(h *rhHarness) { h.app.DiscordCommunityGuildID = "" }, http.StatusServiceUnavailable, "quest_unavailable", true},
		{"Discord not linked", "discord_join", func(h *rhHarness) { h.ids.err = privy.ErrNoDiscordAccount }, http.StatusForbidden, "discord_not_linked", false},
		{"not in the server", "discord_join", func(h *rhHarness) { h.member.err = discord.ErrNotMember }, http.StatusForbidden, "discord_not_member", false},
		{"Discord down", "discord_join", func(h *rhHarness) { h.member.err = discord.ErrUnavailable }, http.StatusServiceUnavailable, "discord_unavailable", false},
		{"account used", "x_follow", func(h *rhHarness) { h.xp.claimErr = store.ErrQuestAccountUsed }, http.StatusConflict, "quest_account_used", false},
		{"race lost", "x_follow", func(h *rhHarness) { h.xp.claimErr = store.ErrQuestClaimed }, http.StatusConflict, "quest_claimed", false},
		{"banned in the transaction", "x_follow", func(h *rhHarness) { h.xp.claimErr = store.ErrXPBanned }, http.StatusForbidden, "xp_banned", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newRHHarness()
			if tc.setup != nil {
				tc.setup(h)
			}
			rec := h.do(http.MethodPost, "/users/self/quests/"+tc.path+"/claim")
			if rec.Code != tc.status || !strings.Contains(rec.Body.String(), `"`+tc.code+`"`) {
				t.Fatalf("response = %d %s, want %d %s", rec.Code, rec.Body, tc.status, tc.code)
			}
			if len(h.xp.claims) != 0 {
				t.Fatal("a refused claim reached the store")
			}
			if calls := len(h.gate.targets) + h.ids.calls + h.member.calls; tc.local && calls != 0 {
				t.Fatalf("a local refusal made %d X or Discord calls", calls)
			}
		})
	}
}

func TestClaimQuestPaysTheVerifiedAccount(t *testing.T) {
	h := newRHHarness()
	rec := h.do(http.MethodPost, "/users/self/quests/follow_cervefi/claim")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"xp":100`) {
		t.Fatalf("response = %d %s", rec.Code, rec.Body)
	}
	if len(h.gate.targets) != 1 || h.gate.targets[0] != "cervefi" {
		t.Fatalf("X targets = %v, want the founder", h.gate.targets)
	}
	if len(h.xp.claims) != 1 || h.xp.claims[0].AccountID != "x-alice" || h.xp.claims[0].Quest.ID != "follow_cervefi" {
		t.Fatalf("claims = %+v", h.xp.claims)
	}

	h = newRHHarness()
	if rec := h.do(http.MethodPost, "/users/self/quests/discord_join/claim"); rec.Code != http.StatusOK {
		t.Fatalf("discord claim = %d %s", rec.Code, rec.Body)
	}
	if h.xp.claims[0].AccountID != "123456789012345678" {
		t.Fatalf("discord account = %q", h.xp.claims[0].AccountID)
	}
}

func TestClaimQuestLadderPaysEveryReachedLevel(t *testing.T) {
	h := newRHHarness()
	for range 6 {
		h.xp.facts.Leagues = append(h.xp.facts.Leagues, quests.LeagueResult{EntryFee: 500, Rank: 1, Finishers: quests.MinFinishers})
	}
	rec := h.do(http.MethodPost, "/users/self/quests/win/claim")
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"xp":350`) {
		t.Fatalf("response = %d %s", rec.Code, rec.Body)
	}
	if pay := h.xp.claims[0].Pay; len(pay) != 2 || pay[0].Level != 1 || pay[1].Level != 6 {
		t.Fatalf("pay = %+v", pay)
	}
}

func TestXPCursorRoundTrip(t *testing.T) {
	cur := store.XPCursor{CreatedAt: time.UnixMicro(1763650000123456), ID: uuid.New()}
	got, err := parseXPCursor(formatXPCursor(cur))
	if err != nil || !got.CreatedAt.Equal(cur.CreatedAt) || got.ID != cur.ID {
		t.Fatalf("round trip = %+v, %v", got, err)
	}
	for _, bad := range []string{"", "nounderscore", "x_" + uuid.NewString(), "1_notauuid"} {
		if _, err := parseXPCursor(bad); err == nil {
			t.Errorf("parseXPCursor(%q) accepted", bad)
		}
	}
}

const repostTweet = int64(1891234567890123456)

func repostHarness() *rhHarness {
	h := newRHHarness()
	h.xp.quests = append(h.xp.quests, models.Quest{ID: "repost", Kind: models.QuestKindRepost, Title: "Repost", XP: 25, Enabled: true})
	h.xp.facts.Paid["x_follow"] = map[int]bool{1: true}
	h.xp.facts.Repost = &models.RepostPost{TweetID: repostTweet, URL: "https://x.com/Leaguedotfun/status/1891234567890123456"}
	return h
}

// The tweet ID goes out as a string: it exceeds 2^53, so a JSON number would
// reach the browser rounded.
func TestGetRewardHubServesTheRepostPostAndInvites(t *testing.T) {
	h := repostHarness()
	h.xp.friends = []store.InvitedFriend{{Username: "Fede", Status: store.InviteInReview, Total: 201}}
	rec := h.do(http.MethodGet, "/users/self/reward-hub")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d %s", rec.Code, rec.Body)
	}
	if !strings.Contains(rec.Body.String(), `"post_id":"1891234567890123456"`) {
		t.Fatalf("no string post_id in %s", rec.Body)
	}
	var got RewardHubResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Invite.Code != "ABC234" || got.Invite.InviterXP != models.InviteInviterXP || got.Invite.FriendXP != models.InviteFriendXP {
		t.Fatalf("invite = %+v", got.Invite)
	}
	if len(got.Invite.Friends) != 1 || got.Invite.Friends[0].Username != "Fede" || got.Invite.Friends[0].Status != store.InviteInReview {
		t.Fatalf("friends = %+v", got.Invite.Friends)
	}
	// The list stops at 200 rows, so the count comes from the store's total.
	if got.Invite.FriendsCount != 201 {
		t.Fatalf("friends_count = %d, want 201", got.Invite.FriendsCount)
	}
	for _, q := range got.Quests {
		if q.ID == "repost" && (q.State != quests.Claimable || q.URL != h.xp.facts.Repost.URL) {
			t.Fatalf("repost = %+v", q)
		}
		if q.ID != "repost" && q.PostID != nil {
			t.Fatalf("%s has a post_id", q.ID)
		}
	}
}

func TestClaimRepost(t *testing.T) {
	cases := []struct {
		name   string
		body   string
		setup  func(*rhHarness)
		status int
		code   string
	}{
		{"no post id", `{}`, nil, http.StatusBadRequest, "post_id_required"},
		{"no body", ``, nil, http.StatusBadRequest, "post_id_required"},
		{"a number, not a string", `{"post_id":1891234567890123456}`, nil, http.StatusBadRequest, "post_id_required"},
		{"replaced post", `{"post_id":"1891234567890123455"}`, nil, http.StatusConflict, "quest_post_replaced"},
		{"no post at all", `{"post_id":"1891234567890123456"}`, func(h *rhHarness) { h.xp.facts.Repost = nil }, http.StatusConflict, "quest_post_replaced"},
		{"follow first", `{"post_id":"1891234567890123456"}`, func(h *rhHarness) { delete(h.xp.facts.Paid, "x_follow") }, http.StatusConflict, "quest_locked"},
		{"replaced in the transaction", `{"post_id":"1891234567890123456"}`, func(h *rhHarness) { h.xp.claimErr = store.ErrQuestPostReplaced }, http.StatusConflict, "quest_post_replaced"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := repostHarness()
			if tc.setup != nil {
				tc.setup(h)
			}
			rec := h.doBody(http.MethodPost, "/users/self/quests/repost/claim", tc.body)
			if rec.Code != tc.status || !strings.Contains(rec.Body.String(), `"`+tc.code+`"`) {
				t.Fatalf("response = %d %s, want %d %s", rec.Code, rec.Body, tc.status, tc.code)
			}
			if len(h.xp.claims) != 0 {
				t.Fatal("a refused claim reached the store")
			}
		})
	}

	h := repostHarness()
	rec := h.doBody(http.MethodPost, "/users/self/quests/repost/claim", `{"post_id":"1891234567890123456"}`)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"xp":25`) {
		t.Fatalf("response = %d %s", rec.Code, rec.Body)
	}
	c := h.xp.claims[0]
	if c.PostID != repostTweet || len(c.Pay) != 1 || int64(c.Pay[0].Level) != repostTweet || c.AccountID != "" || len(h.gate.targets) != 0 {
		t.Fatalf("claim = %+v, X targets %v", c, h.gate.targets)
	}
}
