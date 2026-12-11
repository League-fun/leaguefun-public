package handlers

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/xfollow"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
)

type eligibilityStore struct {
	store.Store
	participants *eligibilityParticipants
	leagueRepo   store.LeagueRepo
}

func (s *eligibilityStore) LeagueParticipant() store.LeagueParticipantRepo {
	return s.participants
}
func (s *eligibilityStore) League() store.LeagueRepo { return s.leagueRepo }

type eligibilityParticipants struct {
	store.LeagueParticipantRepo
	exists bool
	err    error
	userID models.UserID
}

func (p *eligibilityParticipants) ExistsDiscordUser(_ context.Context, _ models.LeagueID, userID models.UserID, _ string) (bool, error) {
	p.userID = userID
	return p.exists, p.err
}

type eligibilityDiscordIDs struct {
	id    string
	err   error
	calls int
}

func (r *eligibilityDiscordIDs) GetDiscordUserID(context.Context, models.UserID) (string, error) {
	r.calls++
	return r.id, r.err
}

type eligibilityMembers struct {
	member discord.Member
	err    error
	calls  int
}

func (m *eligibilityMembers) GuildMember(context.Context, string, string) (discord.Member, error) {
	m.calls++
	return m.member, m.err
}

func snowflakeAt(at time.Time) string {
	const epoch = int64(1420070400000)
	return strconv.FormatInt((at.UnixMilli()-epoch)<<22, 10)
}

func TestCheckEligibility(t *testing.T) {
	now := time.Date(2026, 10, 25, 12, 0, 0, 0, time.UTC)
	oldID := snowflakeAt(now.Add(-365 * 24 * time.Hour))
	newID := snowflakeAt(now.Add(-24 * time.Hour))
	guildID := "12345678901234567"
	roleID := "22345678901234567"
	entryCode := "ABCD12"
	baseLeague := models.League{
		ID:               models.LeagueID(uuid.New()),
		DiscordGuildID:   &guildID,
		DiscordGuildName: stringPtr("League Guild"),
		DiscordRoleIDs:   pgarray.StringArray{roleID, "32345678901234567"},
		DiscordRoleNames: pgarray.StringArray{"Captain", "Moderator"},
		EntryCode:        nil,
	}

	tests := []struct {
		name         string
		league       models.League
		entryCode    string
		resolver     *eligibilityDiscordIDs
		members      *eligibilityMembers
		participants *eligibilityParticipants
		want         Refusal
	}{
		{name: "allowed", league: baseLeague, resolver: &eligibilityDiscordIDs{id: oldID}, members: &eligibilityMembers{member: discord.Member{Roles: []string{roleID}}}, participants: &eligibilityParticipants{}},
		{name: "entry code correct", league: func() models.League { l := baseLeague; l.EntryCode = &entryCode; return l }(), entryCode: entryCode, resolver: &eligibilityDiscordIDs{id: oldID}, members: &eligibilityMembers{member: discord.Member{Roles: []string{roleID}}}, participants: &eligibilityParticipants{}},
		{name: "entry code wrong", league: func() models.League { l := baseLeague; l.EntryCode = &entryCode; return l }(), entryCode: "WXYZ99", resolver: &eligibilityDiscordIDs{id: oldID}, members: &eligibilityMembers{}, participants: &eligibilityParticipants{}, want: RefusalEntryCodeInvalid},
		{name: "entry code malformed", league: func() models.League { l := baseLeague; l.EntryCode = &entryCode; return l }(), entryCode: "bad", resolver: &eligibilityDiscordIDs{id: oldID}, members: &eligibilityMembers{}, participants: &eligibilityParticipants{}, want: RefusalEntryCodeInvalid},
		{name: "not linked", league: baseLeague, resolver: &eligibilityDiscordIDs{err: privy.ErrNoDiscordAccount}, members: &eligibilityMembers{}, participants: &eligibilityParticipants{}, want: RefusalDiscordNotLinked},
		{name: "too new", league: baseLeague, resolver: &eligibilityDiscordIDs{id: newID}, members: &eligibilityMembers{}, participants: &eligibilityParticipants{}, want: RefusalDiscordAccountTooNew},
		{name: "already entered", league: baseLeague, resolver: &eligibilityDiscordIDs{id: oldID}, members: &eligibilityMembers{}, participants: &eligibilityParticipants{exists: true}, want: RefusalDiscordAlreadyEntered},
		{name: "not member", league: baseLeague, resolver: &eligibilityDiscordIDs{id: oldID}, members: &eligibilityMembers{err: discord.ErrNotMember}, participants: &eligibilityParticipants{}, want: RefusalDiscordNotMember},
		{name: "missing role", league: baseLeague, resolver: &eligibilityDiscordIDs{id: oldID}, members: &eligibilityMembers{member: discord.Member{Roles: []string{"99999999999999999"}}}, participants: &eligibilityParticipants{}, want: RefusalDiscordMissingRole},
		{name: "Privy unavailable", league: baseLeague, resolver: &eligibilityDiscordIDs{err: errors.New("down")}, members: &eligibilityMembers{}, participants: &eligibilityParticipants{}, want: RefusalDiscordUnavailable},
		{name: "Discord unavailable", league: baseLeague, resolver: &eligibilityDiscordIDs{id: oldID}, members: &eligibilityMembers{err: discord.ErrUnavailable}, participants: &eligibilityParticipants{}, want: RefusalDiscordUnavailable},
		{name: "bot gone", league: baseLeague, resolver: &eligibilityDiscordIDs{id: oldID}, members: &eligibilityMembers{err: discord.ErrGone}, participants: &eligibilityParticipants{}, want: RefusalDiscordUnavailable},
		{name: "participant lookup unavailable", league: baseLeague, resolver: &eligibilityDiscordIDs{id: oldID}, members: &eligibilityMembers{}, participants: &eligibilityParticipants{err: errors.New("db")}, want: RefusalDiscordUnavailable},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			app := &App{
				store: tcStore(tc.participants), PrivyDiscord: tc.resolver,
				discordMembers: tc.members, discordMinAccountAgeDays: 30,
			}
			_, got, _ := app.checkEligibility(context.Background(), models.User{PrivyUserID: "did:privy:test", XP: FreeLeagueMinXP}, tc.league, tc.entryCode, now)
			if got != tc.want {
				t.Fatalf("refusal = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestCheckEligibility_XPGate(t *testing.T) {
	guildID := "12345678901234567"
	tests := []struct {
		name   string
		xp     float64
		league models.League
		want   Refusal
	}{
		{name: "below", xp: 99.9999, league: models.League{MinXP: 100}, want: RefusalXPTooLow},
		{name: "exactly at", xp: 100, league: models.League{MinXP: 100}},
		{name: "above", xp: 250.5, league: models.League{MinXP: 100}},
		{name: "no gate admits zero XP", xp: 0, league: models.League{EntryFee: 500}},
		{name: "a free public league needs 100 XP", xp: 99.9999, league: models.League{}, want: RefusalXPTooLow},
		{name: "a free public league admits 100 XP", xp: FreeLeagueMinXP, league: models.League{}},
		{name: "a free public league keeps a higher minimum", xp: 150, league: models.League{MinXP: 200}, want: RefusalXPTooLow},
		{name: "below with a Discord gate refuses on XP first", xp: 10, league: models.League{MinXP: 100, DiscordGuildID: &guildID}, want: RefusalXPTooLow},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			resolver := &eligibilityDiscordIDs{err: errors.New("must not be called")}
			members := &eligibilityMembers{err: errors.New("must not be called")}
			app := &App{PrivyDiscord: resolver, discordMembers: members, XFollow: xfollow.NewDevGate()}
			_, got, _ := app.checkEligibility(context.Background(), models.User{XP: tc.xp}, tc.league, "", time.Now())
			if got != tc.want {
				t.Fatalf("refusal = %q, want %q", got, tc.want)
			}
			if resolver.calls != 0 || members.calls != 0 {
				t.Fatalf("Privy calls=%d Discord calls=%d, want none", resolver.calls, members.calls)
			}
		})
	}
}

func TestCheckEligibility_XPGateThenDiscordGate(t *testing.T) {
	now := time.Now().UTC()
	guildID := "12345678901234567"
	resolver := &eligibilityDiscordIDs{err: privy.ErrNoDiscordAccount}
	app := &App{store: tcStore(&eligibilityParticipants{}), PrivyDiscord: resolver, discordMembers: &eligibilityMembers{}}
	_, refusal, _ := app.checkEligibility(context.Background(), models.User{XP: 500}, models.League{MinXP: 100, DiscordGuildID: &guildID}, "", now)
	if refusal != RefusalDiscordNotLinked || resolver.calls != 1 {
		t.Fatalf("refusal=%q Privy calls=%d, want %q after one call", refusal, resolver.calls, RefusalDiscordNotLinked)
	}
}

func TestRefusalMessageNamesTheXPThreshold(t *testing.T) {
	tests := []struct {
		name     string
		xp       float64
		wantXP   float64
		wantHave string
	}{
		{name: "exact hundredths", xp: 99.29, wantXP: 99.29, wantHave: "99.29"},
		{name: "fraction below one", xp: 0.29, wantXP: 0.29, wantHave: "0.29"},
		{name: "floors four decimals", xp: 99.9999, wantXP: 99.99, wantHave: "99.99"},
		{name: "groups and pads", xp: 1240.5, wantXP: 1240.5, wantHave: "1,240.50"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			user := models.User{XP: tc.xp}
			if got := displayXP(user); got != tc.wantXP {
				t.Fatalf("displayXP() = %v, want %v", got, tc.wantXP)
			}
			got := (&App{}).refusalMessage(RefusalXPTooLow, models.League{MinXP: 1500}, user)
			want := "You need 1,500 XP to enter this league. You have " + tc.wantHave + "."
			if got != want {
				t.Fatalf("message = %q, want %q", got, want)
			}
		})
	}
}

func TestRefusalMessageNamesTheFreeLeagueGate(t *testing.T) {
	got := (&App{XFollow: xfollow.NewDevGate()}).refusalMessage(RefusalXPTooLow, models.League{}, models.User{XP: 40})
	if want := "You need 100 XP to enter this league. You have 40.00."; got != want {
		t.Fatalf("message = %q, want %q", got, want)
	}
}

func TestLeagueMinXP(t *testing.T) {
	code := "ABCD12"
	cases := []struct {
		name   string
		league models.League
		want   int
	}{
		{"free public", models.League{}, FreeLeagueMinXP},
		{"free public with a higher minimum", models.League{MinXP: 500}, 500},
		{"free private", models.League{EntryCode: &code}, 0},
		{"paid", models.League{EntryFee: 500}, 0},
		{"paid with a minimum", models.League{EntryFee: 500, MinXP: 50}, 50},
	}
	gated := &App{XFollow: xfollow.NewDevGate()}
	for _, tc := range cases {
		if got := gated.leagueMinXP(tc.league); got != tc.want {
			t.Errorf("%s: leagueMinXP = %d, want %d", tc.name, got, tc.want)
		}
	}
	// With no follow gate, the follow quests are off, so no floor applies.
	if got := (&App{}).leagueMinXP(models.League{}); got != 0 {
		t.Errorf("free public, no gate: leagueMinXP = %d, want 0", got)
	}
	if got := (&App{}).gateXP(); got != 0 {
		t.Errorf("no gate: gateXP = %d, want 0", got)
	}
}

func TestRespondEligibilityRefusalXPIsForbidden(t *testing.T) {
	gin.SetMode(gin.TestMode)
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	(&App{}).respondEligibilityRefusal(c, RefusalXPTooLow, nil, models.League{MinXP: 100}, models.User{XP: 99.999})
	if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), `"code":"xp_too_low"`) || !strings.Contains(w.Body.String(), `You have 99.99.`) {
		t.Fatalf("response = %d %s", w.Code, w.Body.String())
	}
}

func TestRefusalMessageNamesEveryAcceptedRole(t *testing.T) {
	guild := "League Guild"
	app := &App{}
	got := app.refusalMessage(RefusalDiscordMissingRole, models.League{
		DiscordGuildName: &guild,
		DiscordRoleNames: pgarray.StringArray{"Captain", "Moderator"},
	}, models.User{})
	want := "You need the Captain or Moderator role in League Guild."
	if got != want {
		t.Fatalf("message = %q, want %q", got, want)
	}
}

func TestCheckEligibility_UngatedSkipsPrivyAndDiscord(t *testing.T) {
	resolver := &eligibilityDiscordIDs{err: errors.New("must not be called")}
	members := &eligibilityMembers{err: errors.New("must not be called")}
	app := &App{PrivyDiscord: resolver, discordMembers: members}
	_, refusal, _ := app.checkEligibility(context.Background(), models.User{}, models.League{EntryFee: 500}, "", time.Now())
	if refusal != "" || resolver.calls != 0 || members.calls != 0 {
		t.Fatalf("refusal=%q Privy calls=%d Discord calls=%d", refusal, resolver.calls, members.calls)
	}
}

func TestCheckEligibility_EmptyRolesAllowsAnyMember(t *testing.T) {
	now := time.Now().UTC()
	guildID := "12345678901234567"
	app := &App{
		store:                    tcStore(&eligibilityParticipants{}),
		PrivyDiscord:             &eligibilityDiscordIDs{id: snowflakeAt(now.Add(-365 * 24 * time.Hour))},
		discordMembers:           &eligibilityMembers{member: discord.Member{}},
		discordMinAccountAgeDays: 30,
	}
	_, refusal, _ := app.checkEligibility(context.Background(), models.User{XP: FreeLeagueMinXP}, models.League{DiscordGuildID: &guildID}, "", now)
	if refusal != "" {
		t.Fatalf("refusal = %q, want allowed", refusal)
	}
}

func TestCheckEligibilityExcludesTheCallerFromDiscordReuseCheck(t *testing.T) {
	now := time.Now().UTC()
	guildID := "12345678901234567"
	participants := &eligibilityParticipants{}
	app := &App{
		store:          tcStore(participants),
		PrivyDiscord:   &eligibilityDiscordIDs{id: snowflakeAt(now.Add(-365 * 24 * time.Hour))},
		discordMembers: &eligibilityMembers{member: discord.Member{}}, discordMinAccountAgeDays: 30,
	}
	user := models.User{PrivyUserID: "did:privy:pending-replay", XP: FreeLeagueMinXP}
	if _, refusal, _ := app.checkEligibility(context.Background(), user, models.League{DiscordGuildID: &guildID}, "", now); refusal != "" {
		t.Fatalf("refusal = %q", refusal)
	}
	if participants.userID != user.PrivyUserID {
		t.Fatalf("excluded user = %q, want %q", participants.userID, user.PrivyUserID)
	}
}

func TestCheckEligibility_NoResolversFailsClosed(t *testing.T) {
	guildID := "12345678901234567"
	app := &App{}
	_, refusal, _ := app.checkEligibility(context.Background(), models.User{XP: FreeLeagueMinXP}, models.League{DiscordGuildID: &guildID}, "", time.Now())
	if refusal != RefusalDiscordUnavailable {
		t.Fatalf("refusal = %q, want %q", refusal, RefusalDiscordUnavailable)
	}
}

func TestHandleLeagueEligibilityReturnsRefusalInA200(t *testing.T) {
	gin.SetMode(gin.TestMode)
	guildID := "12345678901234567"
	league := models.League{ID: models.LeagueID(uuid.New()), DiscordGuildID: &guildID}
	store := &fakeMembershipStore{
		leagueRepo:            &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo: &fakeMembershipLeagueParticipantRepo{},
	}
	app := &App{store: store, PrivyDiscord: &eligibilityDiscordIDs{err: privy.ErrNoDiscordAccount}}
	app.ConfigureDiscordEligibility(&eligibilityMembers{}, 30)
	router := gin.New()
	router.GET("/leagues/:league_id/eligibility", func(c *gin.Context) {
		c.Set("user", models.User{PrivyUserID: "did:privy:test", XP: FreeLeagueMinXP})
		app.HandleLeagueEligibility(c)
	})
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/leagues/"+league.ID.String()+"/eligibility", nil))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"refusal":"discord_not_linked"`) {
		t.Fatalf("response = %d %s", w.Code, w.Body.String())
	}
}

func TestHandleLeagueEligibilityReturnsTheViewersXP(t *testing.T) {
	gin.SetMode(gin.TestMode)
	league := models.League{ID: models.LeagueID(uuid.New()), MinXP: 100}
	store := &fakeMembershipStore{
		leagueRepo:            &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo: &fakeMembershipLeagueParticipantRepo{},
	}
	app := &App{store: store}
	router := gin.New()
	router.GET("/leagues/:league_id/eligibility", func(c *gin.Context) {
		c.Set("user", models.User{PrivyUserID: "did:privy:test", XP: 42.999})
		app.HandleLeagueEligibility(c)
	})
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/leagues/"+league.ID.String()+"/eligibility", nil))
	body := w.Body.String()
	if w.Code != http.StatusOK || !strings.Contains(body, `"refusal":"xp_too_low"`) || !strings.Contains(body, `"xp":42.99`) {
		t.Fatalf("response = %d %s", w.Code, body)
	}
}

func TestHandleLeagueEligibilityIgnoresEntryCodeAndUsesVisibleViewer(t *testing.T) {
	gin.SetMode(gin.TestMode)
	guildID := "12345678901234567"
	entryCode := "ABCD12"
	league := models.League{ID: models.LeagueID(uuid.New()), DiscordGuildID: &guildID, EntryCode: &entryCode}
	repo := &eligibilityLeagueRepo{league: league}
	oldID := snowflakeAt(time.Now().Add(-365 * 24 * time.Hour))
	app := &App{
		store:        &eligibilityStore{participants: &eligibilityParticipants{}, leagueRepo: repo},
		PrivyDiscord: &eligibilityDiscordIDs{id: oldID},
	}
	app.ConfigureDiscordEligibility(&eligibilityMembers{member: discord.Member{}}, 30)
	user := models.User{PrivyUserID: "did:privy:eligibility-viewer"}
	router := gin.New()
	router.GET("/leagues/:league_id/eligibility", func(c *gin.Context) {
		c.Set("user", user)
		app.HandleLeagueEligibility(c)
	})
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/leagues/"+league.ID.String()+"/eligibility?entry_code=WRONG1", nil))
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"eligible":true`) {
		t.Fatalf("response = %d %s", w.Code, w.Body.String())
	}
	if repo.viewer == nil || repo.viewer.PrivyUserID != user.PrivyUserID {
		t.Fatalf("viewer = %#v", repo.viewer)
	}
}

func TestHandleLeagueEligibilityCachesMemberLookupButJoinCheckStaysLive(t *testing.T) {
	gin.SetMode(gin.TestMode)
	guildID := "12345678901234567"
	league := models.League{ID: models.LeagueID(uuid.New()), DiscordGuildID: &guildID}
	repo := &eligibilityLeagueRepo{league: league}
	members := &eligibilityMembers{member: discord.Member{}}
	oldID := snowflakeAt(time.Now().Add(-365 * 24 * time.Hour))
	user := models.User{PrivyUserID: "did:privy:eligibility-cache", XP: FreeLeagueMinXP}
	app := &App{
		store:        &eligibilityStore{participants: &eligibilityParticipants{}, leagueRepo: repo},
		PrivyDiscord: &eligibilityDiscordIDs{id: oldID},
	}
	app.ConfigureDiscordEligibility(members, 30)
	router := gin.New()
	router.GET("/leagues/:league_id/eligibility", func(c *gin.Context) {
		c.Set("user", user)
		app.HandleLeagueEligibility(c)
	})
	for range 2 {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/leagues/"+league.ID.String()+"/eligibility", nil))
		if w.Code != http.StatusOK {
			t.Fatalf("response = %d %s", w.Code, w.Body.String())
		}
	}
	if members.calls != 1 {
		t.Fatalf("eligibility member calls = %d, want 1", members.calls)
	}
	if _, refusal, _ := app.checkEligibility(context.Background(), user, league, "", time.Now()); refusal != "" {
		t.Fatalf("join refusal = %q", refusal)
	}
	if members.calls != 2 {
		t.Fatalf("member calls after live join check = %d, want 2", members.calls)
	}
}

type eligibilityLeagueRepo struct {
	store.LeagueRepo
	league models.League
	viewer *models.User
}

func (r *eligibilityLeagueRepo) GetByID(_ context.Context, _ models.LeagueID, viewer *models.User) (models.League, error) {
	r.viewer = viewer
	return r.league, nil
}

func tcStore(participants *eligibilityParticipants) store.Store {
	return &eligibilityStore{participants: participants}
}

func stringPtr(value string) *string { return &value }
