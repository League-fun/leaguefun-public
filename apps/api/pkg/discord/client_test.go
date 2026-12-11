package discord

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func testClient(t *testing.T, handler http.HandlerFunc) *Client {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	return NewClient("test-token", server.URL, time.Second)
}

func checkRequest(t *testing.T, r *http.Request, method, path string) {
	t.Helper()
	if r.Method != method || r.URL.Path != path {
		t.Fatalf("request = %s %s, want %s %s", r.Method, r.URL.Path, method, path)
	}
	if got := r.Header.Get("Authorization"); got != "Bot test-token" {
		t.Fatalf("Authorization = %q, want Bot test-token", got)
	}
	// Discord answers 400 to a GET with any body; see the fake's twin check.
	if method == http.MethodGet && (r.ContentLength != 0 || r.Header.Get("Content-Type") != "") {
		t.Fatalf("GET %s carried a body (length %d, type %q)", path, r.ContentLength, r.Header.Get("Content-Type"))
	}
}

func TestBotGuilds(t *testing.T) {
	c := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		checkRequest(t, r, http.MethodGet, "/users/@me/guilds")
		_, _ = w.Write([]byte(`[{"id":"12345678901234567","name":"League","icon":"hash"}]`))
	})
	guilds, err := c.BotGuilds(context.Background())
	if err != nil || len(guilds) != 1 || guilds[0].Name != "League" {
		t.Fatalf("BotGuilds() = %#v, %v", guilds, err)
	}
}

func TestBotUser(t *testing.T) {
	c := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		checkRequest(t, r, http.MethodGet, "/users/@me")
		_, _ = w.Write([]byte(`{"id":"92345678901234567"}`))
	})
	user, err := c.BotUser(context.Background())
	if err != nil || user.ID != "92345678901234567" {
		t.Fatalf("BotUser() = %#v, %v", user, err)
	}
}

func TestGuildRoles(t *testing.T) {
	c := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		checkRequest(t, r, http.MethodGet, "/guilds/12345678901234567/roles")
		_, _ = w.Write([]byte(`[{"id":"22345678901234567","name":"Captain","managed":true}]`))
	})
	roles, err := c.GuildRoles(context.Background(), "12345678901234567")
	if err != nil || len(roles) != 1 || !roles[0].Managed {
		t.Fatalf("GuildRoles() = %#v, %v", roles, err)
	}
}

func TestGuildChannels(t *testing.T) {
	c := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		checkRequest(t, r, http.MethodGet, "/guilds/12345678901234567/channels")
		_, _ = w.Write([]byte(`[{"id":"32345678901234567","name":"league","type":0}]`))
	})
	channels, err := c.GuildChannels(context.Background(), "12345678901234567")
	if err != nil || len(channels) != 1 || channels[0].Type != 0 {
		t.Fatalf("GuildChannels() = %#v, %v", channels, err)
	}
}

func TestGuildMemberAndNotMember(t *testing.T) {
	var calls int
	c := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		checkRequest(t, r, http.MethodGet, "/guilds/12345678901234567/members/42345678901234567")
		calls++
		if calls == 2 {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = w.Write([]byte(`{"user":{"id":"42345678901234567"},"roles":["22345678901234567"]}`))
	})
	member, err := c.GuildMember(context.Background(), "12345678901234567", "42345678901234567")
	if err != nil || member.UserID != "42345678901234567" || len(member.Roles) != 1 {
		t.Fatalf("GuildMember() = %#v, %v", member, err)
	}
	_, err = c.GuildMember(context.Background(), "12345678901234567", "42345678901234567")
	if !errors.Is(err, ErrNotMember) {
		t.Fatalf("404 error = %v, want ErrNotMember", err)
	}
}

func TestCreateInvite(t *testing.T) {
	var unique bool
	c := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		checkRequest(t, r, http.MethodPost, "/channels/32345678901234567/invites")
		var body struct {
			Unique bool `json:"unique"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		unique = body.Unique
		_, _ = w.Write([]byte(`{"code":"league"}`))
	})
	invite, err := c.CreateInvite(context.Background(), "32345678901234567")
	if err != nil || invite != "https://discord.gg/league" {
		t.Fatalf("CreateInvite() = %q, %v", invite, err)
	}
	if unique {
		t.Fatal("CreateInvite sent unique=true")
	}
}

func TestPostMessageClampsTextToDiscordLimits(t *testing.T) {
	var body struct {
		Content string `json:"content"`
		Embeds  []struct {
			Title       string `json:"title"`
			Description string `json:"description"`
		} `json:"embeds"`
		Components []struct {
			Components []struct {
				Label string `json:"label"`
			} `json:"components"`
		} `json:"components"`
	}
	c := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		_, _ = w.Write([]byte(`{"id":"52345678901234567"}`))
	})
	long := strings.Repeat("é", 5000)
	if _, err := c.PostMessage(context.Background(), "32345678901234567", Message{
		Content: long,
		Embed:   Embed{Title: long, Description: long},
		Button:  LinkButton{Label: long, URL: "https://league.fun/leagues/1"},
	}); err != nil {
		t.Fatal(err)
	}
	for name, got := range map[string]struct {
		text string
		max  int
	}{
		"content":     {body.Content, 2000},
		"title":       {body.Embeds[0].Title, 256},
		"description": {body.Embeds[0].Description, 4096},
		"label":       {body.Components[0].Components[0].Label, 80},
	} {
		if n := len([]rune(got.text)); n != got.max || !strings.HasSuffix(got.text, "…") {
			t.Errorf("%s has %d characters, want %d ending in an ellipsis", name, n, got.max)
		}
	}
}

func TestPostMessageSendsEmbedAndLinkButton(t *testing.T) {
	var body map[string]any
	c := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		checkRequest(t, r, http.MethodPost, "/channels/32345678901234567/messages")
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		_, _ = w.Write([]byte(`{"id":"52345678901234567"}`))
	})
	id, err := c.PostMessage(context.Background(), "32345678901234567", Message{
		Content: "A league is ready.",
		Embed:   Embed{Title: "Community Cup", Description: "Join now", Color: 0x7559ff},
		Button:  LinkButton{Label: "Open League", URL: "https://league.fun/leagues/1"},
	})
	if err != nil || id != "52345678901234567" {
		t.Fatalf("PostMessage() = %q, %v", id, err)
	}
	embeds, ok := body["embeds"].([]any)
	if !ok || len(embeds) != 1 {
		t.Fatalf("embeds = %#v, want one", body["embeds"])
	}
	rows, ok := body["components"].([]any)
	if !ok || len(rows) != 1 {
		t.Fatalf("components = %#v, want one row", body["components"])
	}
	row := rows[0].(map[string]any)
	if row["type"] != float64(1) {
		t.Fatalf("row type = %v, want 1", row["type"])
	}
	button := row["components"].([]any)[0].(map[string]any)
	if button["type"] != float64(2) || button["style"] != float64(5) || button["url"] != "https://league.fun/leagues/1" {
		t.Fatalf("button = %#v, want style-5 link", button)
	}
}

func TestRateLimitRetriesOnce(t *testing.T) {
	var calls int
	c := testClient(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"retry_after":0}`))
	})
	_, err := c.BotGuilds(context.Background())
	if !errors.Is(err, ErrUnavailable) || calls != 2 {
		t.Fatalf("BotGuilds() error = %v, calls = %d; want ErrUnavailable after two calls", err, calls)
	}
}

func TestGoneAndUnavailable(t *testing.T) {
	for _, tc := range []struct {
		status int
		want   error
	}{
		{status: http.StatusForbidden, want: ErrGone},
		{status: http.StatusNotFound, want: ErrGone},
		{status: http.StatusInternalServerError, want: ErrUnavailable},
	} {
		c := testClient(t, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(tc.status) })
		_, err := c.GuildRoles(context.Background(), "12345678901234567")
		if !errors.Is(err, tc.want) {
			t.Errorf("status %d error = %v, want %v", tc.status, err, tc.want)
		}
	}
}

func TestTransportErrorDoesNotLeakToken(t *testing.T) {
	server := httptest.NewServer(nil)
	server.Close()
	c := NewClient("test-token", server.URL, time.Second)
	_, err := c.BotGuilds(context.Background())
	if err == nil || strings.Contains(err.Error(), "test-token") {
		t.Fatalf("error = %v; want safe transport error", err)
	}
}

func TestAccountCreatedAt(t *testing.T) {
	got, err := AccountCreatedAt("175928847299117063")
	if err != nil {
		t.Fatal(err)
	}
	want := time.Date(2016, 4, 30, 11, 18, 25, 796000000, time.UTC)
	if !got.Equal(want) {
		t.Fatalf("AccountCreatedAt() = %s, want %s", got.Format(time.RFC3339Nano), want.Format(time.RFC3339Nano))
	}
}
