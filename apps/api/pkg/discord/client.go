// Package discord contains the REST client used by Discord community leagues.
package discord

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

var (
	ErrNotMember   = errors.New("discord: user is not a guild member")
	ErrGone        = errors.New("discord: guild or channel is gone")
	ErrForbidden   = errors.New("discord: forbidden")
	ErrUnavailable = errors.New("discord: unavailable")
)

type Guild struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Icon string `json:"icon"`
}

type Role struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Managed     bool   `json:"managed"`
	Permissions string `json:"permissions"`
}

type Channel struct {
	ID                   string                `json:"id"`
	Name                 string                `json:"name"`
	Type                 int                   `json:"type"`
	PermissionOverwrites []PermissionOverwrite `json:"permission_overwrites,omitempty"`
}

type PermissionOverwrite struct {
	ID    string `json:"id"`
	Type  int    `json:"type"`
	Allow string `json:"allow"`
	Deny  string `json:"deny"`
}

type User struct {
	ID string `json:"id"`
}

type Member struct {
	UserID string
	Roles  []string
}

type EmbedField struct {
	Name   string `json:"name"`
	Value  string `json:"value"`
	Inline bool   `json:"inline,omitempty"`
}

type Embed struct {
	Title       string       `json:"title,omitempty"`
	Description string       `json:"description,omitempty"`
	Color       int          `json:"color,omitempty"`
	Fields      []EmbedField `json:"fields,omitempty"`
	Image       EmbedImage   `json:"image,omitempty"`
}

type EmbedImage struct {
	URL string `json:"url,omitempty"`
}

type LinkButton struct {
	Label string
	URL   string
}

type Message struct {
	Content string
	Embed   Embed
	Button  LinkButton
	Skip    bool
}

type Client struct {
	botToken string
	baseURL  string
	http     *http.Client
}

func NewClient(botToken, baseURL string, timeout time.Duration) *Client {
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	return &Client{
		botToken: botToken,
		baseURL:  strings.TrimRight(baseURL, "/"),
		http:     &http.Client{Timeout: timeout},
	}
}

func (c *Client) BotGuilds(ctx context.Context) ([]Guild, error) {
	var out []Guild
	err := c.call(ctx, http.MethodGet, "/users/@me/guilds", nil, &out, false, false)
	return out, err
}

func (c *Client) BotUser(ctx context.Context) (User, error) {
	var out User
	err := c.call(ctx, http.MethodGet, "/users/@me", nil, &out, false, false)
	return out, err
}

func (c *Client) GuildRoles(ctx context.Context, guildID string) ([]Role, error) {
	var out []Role
	err := c.call(ctx, http.MethodGet, "/guilds/"+url.PathEscape(guildID)+"/roles", nil, &out, true, false)
	return out, err
}

func (c *Client) GuildChannels(ctx context.Context, guildID string) ([]Channel, error) {
	var out []Channel
	err := c.call(ctx, http.MethodGet, "/guilds/"+url.PathEscape(guildID)+"/channels", nil, &out, true, false)
	return out, err
}

func (c *Client) GuildMember(ctx context.Context, guildID, userID string) (Member, error) {
	var raw struct {
		User struct {
			ID string `json:"id"`
		} `json:"user"`
		Roles []string `json:"roles"`
	}
	path := "/guilds/" + url.PathEscape(guildID) + "/members/" + url.PathEscape(userID)
	if err := c.call(ctx, http.MethodGet, path, nil, &raw, true, true); err != nil {
		return Member{}, err
	}
	return Member{UserID: raw.User.ID, Roles: raw.Roles}, nil
}

func (c *Client) CreateInvite(ctx context.Context, channelID string) (string, error) {
	var out struct {
		Code string `json:"code"`
	}
	body := map[string]any{"max_age": 0, "max_uses": 0, "unique": false}
	if err := c.call(ctx, http.MethodPost, "/channels/"+url.PathEscape(channelID)+"/invites", body, &out, true, false); err != nil {
		return "", err
	}
	return "https://discord.gg/" + out.Code, nil
}

func (c *Client) PostMessage(ctx context.Context, channelID string, msg Message) (string, error) {
	var out struct {
		ID string `json:"id"`
	}
	body := struct {
		Content    string  `json:"content,omitempty"`
		Embeds     []Embed `json:"embeds"`
		Components []any   `json:"components"`
	}{
		Content: clamp(msg.Content, 2000),
		Embeds:  []Embed{msg.Embed},
		Components: []any{map[string]any{
			"type": 1,
			"components": []any{map[string]any{
				"type": 2, "style": 5, "label": clamp(msg.Button.Label, 80), "url": msg.Button.URL,
			}},
		}},
	}
	body.Embeds[0].Title = clamp(msg.Embed.Title, 256)
	body.Embeds[0].Description = clamp(msg.Embed.Description, 4096)
	if err := c.call(ctx, http.MethodPost, "/channels/"+url.PathEscape(channelID)+"/messages", body, &out, true, false); err != nil {
		return "", err
	}
	return out.ID, nil
}

// clamp cuts s to Discord's character limit for its field. Discord answers 400
// to an over-long field, and the dispatcher never retries a claimed post.
func clamp(s string, limit int) string {
	r := []rune(s)
	if len(r) <= limit {
		return s
	}
	return string(r[:limit-1]) + "…"
}

func (c *Client) call(ctx context.Context, method, path string, body, out any, resource, member bool) error {
	// Discord's edge answers 400 to a GET that carries a body, even "null".
	var payload []byte
	if body != nil {
		var err error
		if payload, err = json.Marshal(body); err != nil {
			return fmt.Errorf("discord: encode request: %w", err)
		}
	}
	for attempt := 0; attempt < 2; attempt++ {
		var reader io.Reader
		if payload != nil {
			reader = bytes.NewReader(payload)
		}
		req, err := http.NewRequestWithContext(ctx, method, c.baseURL+path, reader)
		if err != nil {
			return fmt.Errorf("discord: build request: %w", safeRequestError(err))
		}
		req.Header.Set("Authorization", "Bot "+c.botToken)
		if payload != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := c.http.Do(req)
		if err != nil {
			return fmt.Errorf("discord: request failed: %v: %w", safeRequestError(err), ErrUnavailable)
		}
		data, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		resp.Body.Close()
		if readErr != nil {
			return fmt.Errorf("discord: read response: %w", readErr)
		}
		if resp.StatusCode == http.StatusTooManyRequests {
			if attempt == 1 {
				return ErrUnavailable
			}
			var rate struct {
				RetryAfter float64 `json:"retry_after"`
			}
			_ = json.Unmarshal(data, &rate)
			wait := time.Duration(rate.RetryAfter * float64(time.Second))
			timer := time.NewTimer(wait)
			select {
			case <-ctx.Done():
				timer.Stop()
				return fmt.Errorf("discord: rate-limit wait: %w", ErrUnavailable)
			case <-timer.C:
			}
			continue
		}
		if member && resp.StatusCode == http.StatusNotFound {
			return ErrNotMember
		}
		if resource && resp.StatusCode == http.StatusForbidden {
			return errors.Join(ErrGone, ErrForbidden)
		}
		if resource && resp.StatusCode == http.StatusNotFound {
			return ErrGone
		}
		if resp.StatusCode >= 500 {
			return ErrUnavailable
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return fmt.Errorf("discord: %s %s returned status %d", method, path, resp.StatusCode)
		}
		if err := json.Unmarshal(data, out); err != nil {
			return fmt.Errorf("discord: decode response: %w", err)
		}
		return nil
	}
	return ErrUnavailable
}

func safeRequestError(err error) error {
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		return urlErr.Err
	}
	return err
}

func AccountCreatedAt(snowflake string) (time.Time, error) {
	id, err := strconv.ParseUint(snowflake, 10, 64)
	if err != nil {
		return time.Time{}, fmt.Errorf("discord: invalid snowflake: %w", err)
	}
	const discordEpochMillis = uint64(1420070400000)
	millis := (id >> 22) + discordEpochMillis
	return time.UnixMilli(int64(millis)).UTC(), nil
}
