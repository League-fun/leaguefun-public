package telegram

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

func newTestClient(t *testing.T, handler http.HandlerFunc) *Client {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	c := NewClient("test-token-secret", time.Second)
	c.baseURL = server.URL
	return c
}

func TestSendMessage_PostsToTheRightEndpointWithTheBody(t *testing.T) {
	var gotPath string
	var gotBody map[string]any
	c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		_, _ = w.Write([]byte(`{"ok":true,"result":{}}`))
	})

	if err := c.SendMessage(context.Background(), -100123, "hello group", ""); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}

	if gotPath != "/bottest-token-secret/sendMessage" {
		t.Errorf("path = %q, want the bot-token-scoped sendMessage path", gotPath)
	}
	if gotBody["chat_id"] != float64(-100123) {
		t.Errorf("chat_id = %v, want -100123", gotBody["chat_id"])
	}
	if gotBody["text"] != "hello group" {
		t.Errorf("text = %v, want %q", gotBody["text"], "hello group")
	}
	if gotBody["parse_mode"] != "HTML" {
		t.Errorf("parse_mode = %v, want HTML — the announcement's \"CLICK AND JOIN NOW\" button is an <a> tag", gotBody["parse_mode"])
	}
}

// TestSendMessage_AsksForALinkPreview pins the field without which every
// league announcement lands in the group as a bare URL: with previews
// disabled, Telegram never fetches the Open Graph card the web host renders
// for exactly that link.
//
// It asserts the ENABLING shape, not merely the absence of the disabling flag —
// sending neither field would satisfy an absence check while leaving the
// large-media choice to Telegram's heuristic, which is the half of this that
// no one would notice was gone.
func TestSendMessage_AsksForALinkPreview(t *testing.T) {
	var gotBody map[string]any
	c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		_, _ = w.Write([]byte(`{"ok":true,"result":{}}`))
	})

	const link = "https://test.league.fun/leagues/abc"
	err := c.SendMessage(context.Background(), -100123,
		"A new league is joinable\n"+link, link)
	if err != nil {
		t.Fatalf("SendMessage: %v", err)
	}

	if _, ok := gotBody["disable_web_page_preview"]; ok {
		t.Error("body still carries disable_web_page_preview: it suppresses the card, and Bot API 7.0 replaced it with link_preview_options")
	}
	opts, ok := gotBody["link_preview_options"].(map[string]any)
	if !ok {
		t.Fatalf("link_preview_options = %v, want an object", gotBody["link_preview_options"])
	}
	if opts["is_disabled"] != false {
		t.Errorf("is_disabled = %v, want false — the preview is the message", opts["is_disabled"])
	}
	if opts["prefer_large_media"] != true {
		t.Errorf("prefer_large_media = %v, want true — a 1200x630 card should not render as a thumbnail", opts["prefer_large_media"])
	}
	// Telegram IGNORES prefer_large_media unless the URL is named explicitly,
	// so the flag without this field is decoration; this assertion is what
	// keeps the pair together.
	if opts["url"] != link {
		t.Errorf("url = %v, want %q — prefer_large_media is ignored without it", opts["url"], link)
	}
}

// TestSendMessage_NoPreviewURLSendsNoLargeMediaHint covers the other branch:
// with nothing to enlarge, the options object stays minimal rather than
// carrying a flag Telegram would discard anyway.
func TestSendMessage_NoPreviewURLSendsNoLargeMediaHint(t *testing.T) {
	var gotBody map[string]any
	c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		_, _ = w.Write([]byte(`{"ok":true,"result":{}}`))
	})

	if err := c.SendMessage(context.Background(), 1, "no link here", ""); err != nil {
		t.Fatalf("SendMessage: %v", err)
	}

	opts, ok := gotBody["link_preview_options"].(map[string]any)
	if !ok {
		t.Fatalf("link_preview_options = %v, want an object", gotBody["link_preview_options"])
	}
	if opts["is_disabled"] != false {
		t.Errorf("is_disabled = %v, want false", opts["is_disabled"])
	}
	if _, present := opts["url"]; present {
		t.Error("url set with no link to preview")
	}
	if _, present := opts["prefer_large_media"]; present {
		t.Error("prefer_large_media set with no url; Telegram would ignore it")
	}
}

// ErrChatGone makes the dispatcher prune the chat. It means the chat is
// permanently unreachable. A supergroup migration kills the old chat_id at
// once, so without that row a migrated chat is retried forever. A malformed
// request is also a 400, but it is our fault and must not prune.
func TestSendMessage_IsChatGone(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		body   string
		gone   bool
	}{
		{"403IsChatGone", http.StatusForbidden, `{"ok":false,"error_code":403,"description":"Forbidden: bot was kicked from the group chat"}`, true},
		{"400ChatNotFoundIsChatGone", http.StatusBadRequest, `{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}`, true},
		{"400SupergroupMigrationIsChatGone", http.StatusBadRequest, `{"ok":false,"error_code":400,"description":"Bad Request: group chat was upgraded to a supergroup chat","parameters":{"migrate_to_chat_id":-100987654321}}`, true},
		{"OtherBadRequestIsNotChatGone", http.StatusBadRequest, `{"ok":false,"error_code":400,"description":"Bad Request: message text is empty"}`, false},
	} {
		c := newTestClient(t, func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
		})
		err := c.SendMessage(context.Background(), 1, "hi", "")
		if err == nil {
			t.Errorf("%s: want an error, got nil", tc.name)
		} else if errors.Is(err, ErrChatGone) != tc.gone {
			t.Errorf("%s: err = %v, ErrChatGone = %v, want %v", tc.name, err, !tc.gone, tc.gone)
		}
	}
}

func TestSendMessage_ErrorsNeverLeakTheBotToken(t *testing.T) {
	c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("not json"))
	})

	err := c.SendMessage(context.Background(), 1, "hi", "")
	if err == nil {
		t.Fatal("expected an error")
	}
	if strings.Contains(err.Error(), "test-token-secret") {
		t.Fatalf("error leaked the bot token: %v", err)
	}
}

// TestSendMessage_TransportErrorNeverLeaksTheBotToken covers the OTHER path
// to a leak: net/http wraps a dial/connect failure in *url.Error, whose
// Error() embeds the request URL verbatim — and that URL is always
// "…/bot<TOKEN>/sendMessage" for this client. TestSendMessage_ErrorsNeverLeakTheBotToken
// above only exercises a bad JSON response, which never reaches that code
// path at all.
func TestSendMessage_TransportErrorNeverLeaksTheBotToken(t *testing.T) {
	server := httptest.NewServer(nil)
	server.Close() // closed before use: every request now fails to connect

	c := NewClient("test-token-secret", time.Second)
	c.baseURL = server.URL

	err := c.SendMessage(context.Background(), 1, "hi", "")
	if err == nil {
		t.Fatal("expected an error")
	}
	if strings.Contains(err.Error(), "test-token-secret") {
		t.Fatalf("error leaked the bot token: %v", err)
	}
	if strings.Contains(err.Error(), server.URL) {
		t.Fatalf("error leaked the request URL: %v", err)
	}
}

func TestSetWebhook_ScopedToOnlyMyChatMember(t *testing.T) {
	var gotBody map[string]any
	c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&gotBody)
		_, _ = w.Write([]byte(`{"ok":true,"result":true}`))
	})

	if err := c.SetWebhook(context.Background(), "https://test-api.league.fun/telegram/webhook", "shh"); err != nil {
		t.Fatalf("SetWebhook: %v", err)
	}

	updates, ok := gotBody["allowed_updates"].([]any)
	if !ok || len(updates) != 1 || updates[0] != "my_chat_member" {
		t.Fatalf("allowed_updates = %v, want exactly [\"my_chat_member\"]", gotBody["allowed_updates"])
	}
	if gotBody["secret_token"] != "shh" {
		t.Errorf("secret_token = %v, want %q", gotBody["secret_token"], "shh")
	}
}

func TestSetWebhook_FailureReturnsAnError(t *testing.T) {
	c := newTestClient(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"ok":false,"error_code":400,"description":"Bad Request: bad webhook: HTTPS url must be provided for webhook"}`))
	})

	if err := c.SetWebhook(context.Background(), "http://not-https", "shh"); err == nil {
		t.Fatal("expected an error")
	}
}
