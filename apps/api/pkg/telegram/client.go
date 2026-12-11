// Package telegram is the wire client for the Telegram Bot API: sending one
// text message, and registering the webhook that tells us which group chats
// the bot can still reach. First-party, stdlib only — the whole surface this
// package needs is two JSON POSTs, which is not enough API to justify a
// dependency (the same call this repo made for pkg/webpush).
//
// The bot token is the bearer credential for EVERY call the bot can make. It
// lives in every request URL this package builds (…/bot<TOKEN>/<method>), so
// every error path is deliberately built from the method name and the
// envelope's own fields rather than from the request/response themselves —
// see sanitizeRequestError, which exists specifically because net/http's own
// *url.Error would otherwise put the token straight into a log line or a
// Sentry event.
package telegram

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// defaultBaseURL is the real Bot API host. Tests override baseURL to point at
// an httptest server instead — never at a live bot.
const defaultBaseURL = "https://api.telegram.org"

// ErrChatGone means the bot can no longer reach this chat — kicked, left,
// blocked, or the chat itself was deleted. The caller's job is to prune the
// row, not retry: nothing short of a human re-adding the bot fixes this.
var ErrChatGone = errors.New("telegram: chat is gone")

// Client is the bot's identity. One per bot token, shared across every send —
// http.Client already pools connections, so there is nothing per-call to
// construct.
type Client struct {
	botToken string
	http     *http.Client
	baseURL  string
}

// NewClient builds a Client for botToken. timeout bounds every call this
// Client makes; callers additionally scope each call with a context, and the
// shorter of the two wins.
func NewClient(botToken string, timeout time.Duration) *Client {
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	return &Client{
		botToken: botToken,
		http:     &http.Client{Timeout: timeout},
		baseURL:  defaultBaseURL,
	}
}

// apiResponse is the envelope every Bot API method returns, success or
// failure (https://core.telegram.org/bots/api#making-requests). result is
// left as raw JSON — no caller here needs a typed success payload, only the
// ok/error_code/description triage.
type apiResponse struct {
	OK          bool            `json:"ok"`
	Result      json.RawMessage `json:"result"`
	ErrorCode   int             `json:"error_code"`
	Description string          `json:"description"`
}

// call POSTs a JSON body to the named Bot API method and decodes the
// envelope. Never logs or wraps the URL — it contains the bot token — so
// every error this returns is built from the method name and the envelope's
// own fields, both of which are safe. Both fallible calls that build or send
// the request (NewRequestWithContext, http.Client.Do) go through
// sanitizeRequestError first: net/http wraps their failures in *url.Error,
// whose Error() method embeds the request URL verbatim, and that URL is
// always "…/bot<TOKEN>/<method>" here.
func (c *Client) call(ctx context.Context, method string, body any) (apiResponse, error) {
	payload, err := json.Marshal(body)
	if err != nil {
		return apiResponse{}, fmt.Errorf("telegram: marshal %s request: %w", method, err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		c.baseURL+"/bot"+c.botToken+"/"+method, bytes.NewReader(payload))
	if err != nil {
		return apiResponse{}, fmt.Errorf("telegram: build %s request: %w", method, sanitizeRequestError(err))
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.http.Do(req)
	if err != nil {
		return apiResponse{}, fmt.Errorf("telegram: %s: %w", method, sanitizeRequestError(err))
	}
	defer resp.Body.Close()

	var env apiResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&env); err != nil {
		return apiResponse{}, fmt.Errorf("telegram: decode %s response: %w", method, err)
	}
	return env, nil
}

// SendMessage posts one message to chatID, asking Telegram to unfurl
// previewURL as a large link preview.
//
// The card behind previewURL carries the rest of the message: entry fee,
// prize pool, player count and start date, rendered at 1200x630 by the web
// host's Pages Function (apps/web/edge/ogHandler.ts). link_preview_options,
// not the deprecated disable_web_page_preview flag: with previews off, every
// group loses the card entirely.
//
// Every text is parsed as Telegram HTML, so a caller escapes it. That is what
// carries the announcement's join button as an <a> tag. previewURL picks the
// card on its own, so it need not appear in the text.
//
// There is deliberately no retry loop, same reasoning as webpush.Send: the
// durable record of "a league was published" is the DB row the caller
// already wrote before this ran, so retrying one chat inline is the wrong
// trade against draining the queue for every other chat.
func (c *Client) SendMessage(ctx context.Context, chatID int64, text, previewURL string) error {
	preview := map[string]any{
		// Spelled out even though false is the default, because an implicit
		// default on this payload has silently changed behaviour here before.
		"is_disabled": false,
	}
	// `prefer_large_media` is IGNORED unless `url` is set explicitly — the Bot
	// API says so in as many words ("ignored if the URL isn't explicitly
	// specified"). Without `url`, Telegram picks the first URL in the text and
	// its own size. The test pins the pair, not the flag alone.
	//
	// Empty previewURL means the caller has no link to enlarge (a
	// TELEGRAM_WEB_APP_URL that is not configured produces exactly that), so the
	// options object stays minimal and Telegram keeps its default behaviour.
	if previewURL != "" {
		preview["url"] = previewURL
		preview["prefer_large_media"] = true
	}
	env, err := c.call(ctx, "sendMessage", map[string]any{
		"chat_id":              chatID,
		"text":                 text,
		"parse_mode":           "HTML",
		"link_preview_options": preview,
	})
	if err != nil {
		return err
	}
	if env.OK {
		return nil
	}
	if isChatGone(env.ErrorCode, env.Description) {
		return ErrChatGone
	}
	return fmt.Errorf("telegram: sendMessage: %d %s", env.ErrorCode, env.Description)
}

// isChatGone classifies a failed sendMessage the way Telegram actually
// reports "we can never deliver here again":
//
//   - 403 is the reliable signal — the bot was kicked, blocked, or the chat
//     otherwise revoked its access. Telegram does not overload 403 for
//     anything recoverable.
//   - 400 "chat not found" is the other permanent case (the chat itself was
//     deleted), but 400 also covers malformed requests that ARE our fault —
//     so it is matched by description, not by status code alone.
//   - 400 "group chat was upgraded to a supergroup chat" is the third: group
//     -> supergroup migration is routine and automatic, and the OLD chat_id
//     is permanently dead the instant it happens (Telegram reports the new
//     id via parameters.migrate_to_chat_id, which this client does not read
//     — the bot receives a fresh my_chat_member "member" for the new id as
//     part of the same migration, so pruning the old row and letting the
//     normal webhook flow pick up the new one is simpler than plumbing a
//     chat_id rename through the send path). Without this, a migrated
//     chat's row is retried on every future league_published forever —
//     exactly what pruning ErrChatGone exists to prevent.
func isChatGone(errorCode int, description string) bool {
	if errorCode == http.StatusForbidden {
		return true
	}
	if errorCode != http.StatusBadRequest {
		return false
	}
	lower := strings.ToLower(description)
	return strings.Contains(lower, "chat not found") ||
		strings.Contains(lower, "upgraded to a supergroup")
}

// sanitizeRequestError strips the request URL out of a failure from building
// or sending an HTTP request, before it can reach an error string, a log
// line, or a Sentry event.
//
// Both http.NewRequestWithContext (via url.Parse) and http.Client.Do wrap
// their failures in *url.Error, whose Error() method is "<Op> \"<URL>\":
// <Err>" — the URL rendered verbatim. Every URL this client builds is
// "…/bot<TOKEN>/<method>", so that string IS the bot token. Unwrapping to
// the underlying transport error keeps the actual diagnostic (timeout, DNS
// failure, connection refused, malformed URL) without the credential; a
// non-*url.Error is returned as-is; it wraps nothing sensitive.
func sanitizeRequestError(err error) error {
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		return urlErr.Err
	}
	return err
}

// SetWebhook registers url as the sole destination for update events, scoped
// to ONLY my_chat_member. That scoping is a security property, not an
// optimization: this bot never asks Telegram for message content, so a
// compromised webhook secret still cannot be used to read what anyone said in
// a group. Safe to call on every boot — Telegram's setWebhook is a plain
// upsert, so a repeated call with the same arguments changes nothing.
func (c *Client) SetWebhook(ctx context.Context, hookURL, secretToken string) error {
	env, err := c.call(ctx, "setWebhook", map[string]any{
		"url":             hookURL,
		"secret_token":    secretToken,
		"allowed_updates": []string{"my_chat_member"},
	})
	if err != nil {
		return err
	}
	if !env.OK {
		return fmt.Errorf("telegram: setWebhook: %d %s", env.ErrorCode, env.Description)
	}
	return nil
}
