// Package farcaster reads the wallet a Farcaster client holds for an account:
// the verified Ethereum address that Farcaster labels as the client's own
// wallet. Only that address counts, and only its newest verification. A
// verification proves control when it was made, so an older verification does
// not prove the account still controls the address (docs/DECISIONS.md,
// 2026-09-14).
package farcaster

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// DefaultBaseURL is the Farcaster client API. Its verification read needs no key.
const DefaultBaseURL = "https://api.farcaster.xyz"

// clientWalletLabel is the Farcaster client API's label on the verification of
// the wallet the client itself holds, the one a mini app signs with.
const clientWalletLabel = "warpcastWallet"

// httpTimeout bounds a read that sits in front of a voucher.
const httpTimeout = 5 * time.Second

var (
	ErrTransport = errors.New("farcaster: transport error")
	ErrDecode    = errors.New("farcaster: decode error")
)

// StatusError is a non-200 answer. The body is never echoed.
type StatusError struct{ StatusCode int }

func (e *StatusError) Error() string {
	return fmt.Sprintf("farcaster: unexpected status %d", e.StatusCode)
}

// Client reads the Farcaster client API. Construct with New.
type Client struct {
	baseURL    string
	httpClient *http.Client
}

// New builds a client. An empty baseURL means DefaultBaseURL.
func New(baseURL string, httpClient *http.Client) *Client {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: httpTimeout}
	}
	baseURL = strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if baseURL == "" {
		baseURL = DefaultBaseURL
	}
	return &Client{baseURL: baseURL, httpClient: httpClient}
}

type verificationsResponse struct {
	Result struct {
		Verifications []struct {
			Address  string   `json:"address"`
			Protocol string   `json:"protocol"`
			Labels   []string `json:"labels"`
			// Timestamp is when the verification was made, in Unix milliseconds.
			Timestamp int64 `json:"timestamp"`
		} `json:"verifications"`
	} `json:"result"`
}

// ClientWallets returns the fid's client wallet: the newest verified Ethereum
// address labeled clientWalletLabel, lowercase. Only the newest counts because
// a verification proves control when it was made (docs/DECISIONS.md,
// 2026-09-14 #2). Verifications with the same timestamp all count, so an
// absent field keeps every labeled address rather than an arbitrary one.
func (c *Client) ClientWallets(ctx context.Context, fid uint64) ([]string, error) {
	url := fmt.Sprintf("%s/v2/verifications?fid=%d", c.baseURL, fid)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, fmt.Errorf("farcaster: build request: %w", err)
	}

	res, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrTransport, err)
	}
	defer res.Body.Close()

	if res.StatusCode != http.StatusOK {
		return nil, &StatusError{StatusCode: res.StatusCode}
	}

	var body verificationsResponse
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrDecode, err)
	}

	var out []string
	var newest int64
	seen := map[string]struct{}{}
	for _, v := range body.Result.Verifications {
		if !strings.EqualFold(v.Protocol, "ethereum") || !hasLabel(v.Labels, clientWalletLabel) || !common.IsHexAddress(strings.TrimSpace(v.Address)) {
			continue
		}
		if v.Timestamp > newest {
			newest = v.Timestamp
			out = out[:0]
			clear(seen)
		} else if v.Timestamp < newest {
			continue
		}
		addr := wallet.Normalize(v.Address)
		if _, dup := seen[addr]; dup {
			continue
		}
		seen[addr] = struct{}{}
		out = append(out, addr)
	}
	return out, nil
}

func hasLabel(labels []string, want string) bool {
	for _, label := range labels {
		if label == want {
			return true
		}
	}
	return false
}

// AccountWallets joins the two facts a wallet check needs: the fid Privy
// signed the user in with, and the client wallet Farcaster lists for that fid.
type AccountWallets struct {
	fids privy.FarcasterFIDResolver
	api  *Client
}

// NewAccountWallets builds the join. Both arguments must be non-nil.
func NewAccountWallets(fids privy.FarcasterFIDResolver, api *Client) *AccountWallets {
	return &AccountWallets{fids: fids, api: api}
}

// ClientWallets returns nil and no error when the user has no linked Farcaster
// account.
func (a *AccountWallets) ClientWallets(ctx context.Context, did models.UserID) ([]string, error) {
	fid, err := a.fids.GetFarcasterFID(ctx, did)
	if errors.Is(err, privy.ErrNoFarcasterAccount) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return a.api.ClientWallets(ctx, fid)
}
