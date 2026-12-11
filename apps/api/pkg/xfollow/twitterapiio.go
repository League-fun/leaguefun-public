package xfollow

import (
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

// DefaultTwitterAPIIOBaseURL is twitterapi.io, an unofficial X data vendor
// (docs/DECISIONS.md, 2026-11-03). Its follow check takes screen names only.
const DefaultTwitterAPIIOBaseURL = "https://api.twitterapi.io"

// TwitterAPIIO is a Checker backed by twitterapi.io's
// /twitter/user/check_follow_relationship and /twitter/user/info. Its
// PostsSince reads /twitter/tweet/advanced_search.
type TwitterAPIIO struct {
	BaseURL string
	apiKey  string
	http    *http.Client
	// checkTimeout bounds a follow or profile read, which a player waits on.
	// postsTimeout bounds a post search, which only the scheduler's repost
	// poll makes: a page of full posts answers slower, and 5 s timed out
	// every poll on testnet.
	checkTimeout time.Duration
	postsTimeout time.Duration
}

func NewTwitterAPIIO(apiKey string) *TwitterAPIIO {
	return &TwitterAPIIO{
		BaseURL:      DefaultTwitterAPIIOBaseURL,
		apiKey:       apiKey,
		http:         &http.Client{},
		checkTimeout: 5 * time.Second,
		postsTimeout: 30 * time.Second,
	}
}

// vendorStatus is the envelope of every vendor answer.
type vendorStatus struct {
	Status string `json:"status"`
	// The follow endpoint's spec names the field `message`; the vendor's other
	// endpoints use `msg`.
	Message string `json:"message"`
	Msg     string `json:"msg"`
}

func (v vendorStatus) message() string {
	if v.Message != "" {
		return v.Message
	}
	return v.Msg
}

// status returns an error for a 200 that carries "status": "error".
func (v vendorStatus) status() error {
	if v.Status == "success" {
		return nil
	}
	return fmt.Errorf("twitterapi.io: status %q: %s", v.Status, v.message())
}

type followResponse struct {
	Data struct {
		Following bool `json:"following"`
	} `json:"data"`
	vendorStatus
}

type userInfoResponse struct {
	Data struct {
		ID          string `json:"id"`
		CreatedAt   string `json:"createdAt"`
		Followers   *int   `json:"followers"`
		Unavailable bool   `json:"unavailable"`
	} `json:"data"`
	vendorStatus
}

func (t *TwitterAPIIO) Follows(ctx context.Context, screenName, target string) (bool, error) {
	var parsed followResponse
	err := t.get(ctx, "/twitter/user/check_follow_relationship", url.Values{
		"source_user_name": {strings.TrimPrefix(screenName, "@")},
		"target_user_name": {strings.TrimPrefix(target, "@")},
	}, &parsed)
	if err != nil {
		return false, err
	}
	if err := parsed.status(); err != nil {
		return false, err
	}
	return parsed.Data.Following, nil
}

// Account reads the profile. The vendor answers a suspended account with
// "status": "success", `unavailable` and no other profile field. It answers an
// unknown handle with "status": "error" and "user not found": a player who
// renamed the account gets there, because Privy keeps the old handle.
func (t *TwitterAPIIO) Account(ctx context.Context, screenName string) (Account, error) {
	var parsed userInfoResponse
	err := t.get(ctx, "/twitter/user/info", url.Values{
		"userName": {strings.TrimPrefix(screenName, "@")},
	}, &parsed)
	if err != nil {
		return Account{}, err
	}
	if parsed.Data.Unavailable || strings.Contains(strings.ToLower(parsed.message()), "not found") {
		return Account{}, ErrAccountUnavailable
	}
	if err := parsed.status(); err != nil {
		return Account{}, err
	}
	createdAt, err := parseCreatedAt(parsed.Data.CreatedAt)
	if err != nil {
		return Account{}, fmt.Errorf("twitterapi.io: createdAt: %w", err)
	}
	if parsed.Data.Followers == nil {
		return Account{}, errors.New("twitterapi.io: no followers count")
	}
	if parsed.Data.ID == "" {
		return Account{}, errors.New("twitterapi.io: no user id")
	}
	return Account{ID: parsed.Data.ID, CreatedAt: createdAt, Followers: *parsed.Data.Followers}, nil
}

// parseCreatedAt accepts X's classic format too. The vendor documents ISO 8601
// for this endpoint and the classic format inside tweets, and a parse failure
// closes every free public league.
func parseCreatedAt(s string) (time.Time, error) {
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t, nil
	}
	return time.Parse("Mon Jan 02 15:04:05 -0700 2006", s)
}

func (t *TwitterAPIIO) get(ctx context.Context, path string, q url.Values, out any) error {
	return t.getLimit(ctx, path, q, out, 64<<10, t.checkTimeout)
}

func (t *TwitterAPIIO) getLimit(
	ctx context.Context, path string, q url.Values, out any, limit int64, timeout time.Duration,
) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	endpoint := strings.TrimRight(t.BaseURL, "/") + path + "?" + q.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return err
	}
	req.Header.Set("x-api-key", t.apiKey)

	resp, err := t.http.Do(req)
	if err != nil {
		return fmt.Errorf("twitterapi.io: %w", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit))
	if err != nil {
		return fmt.Errorf("twitterapi.io: read body: %w", err)
	}
	if resp.StatusCode != http.StatusOK {
		// The body never names the key, so it is safe to log.
		return fmt.Errorf("twitterapi.io: HTTP %d: %.200s", resp.StatusCode, body)
	}
	if err := json.Unmarshal(body, out); err != nil {
		return fmt.Errorf("twitterapi.io: decode: %w", err)
	}
	return nil
}
