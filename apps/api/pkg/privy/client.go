// Package privy is a thin server-side client for the Privy REST API. The backend
// already verifies Privy JWTs locally (api/handlers/privy.go), but those tokens
// carry no wallet — only aud/iss/exp/sub. To learn a user's embedded wallet (the
// canonical on-chain address we bake into apply-league vouchers as the referrer)
// we must call the Privy server API with the app's secret credentials.
//
// All fetches in the calling handlers are best-effort: a Privy outage must never
// block signup or join, and the secret only ever rides the Basic-auth header —
// it is never logged.
package privy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// ErrNoEmbeddedWallet is the typed sentinel returned by GetEmbeddedWallet when
// the user exists but has no Privy embedded wallet among their linked accounts.
// Callers treat it the same as any other failure (best-effort: leave the wallet
// null, retry lazily at issuance), but the distinct error lets tests assert the
// no-wallet branch specifically.
var ErrNoEmbeddedWallet = errors.New("privy: user has no embedded wallet")

// ErrNoXAccount is returned by GetXHandle when the user has no linked X
// (Twitter) account at all. Distinct from a linked account with no username,
// which returns ("", nil) — "linked but unnamed" and "not linked" are
// different facts and the caller stores different things for each.
var ErrNoXAccount = errors.New("privy: user has no linked X account")

// ErrNoFarcasterAccount is returned by GetFarcasterFID when the user has no
// linked Farcaster account that carries a fid.
var ErrNoFarcasterAccount = errors.New("privy: user has no linked Farcaster account")

var ErrNoDiscordAccount = errors.New("privy: user has no linked Discord account")

type DiscordIDResolver interface {
	GetDiscordUserID(ctx context.Context, privyUserID models.UserID) (string, error)
}

// WalletResolver is the narrow interface the handlers depend on, so the App can
// be wired with the real client in prod and a mock in dev/test without dragging
// the whole client surface into the handler package (the same dependency-injection
// pattern used to swap real vs. mock/dev-flag backends elsewhere in the codebase).
type WalletResolver interface {
	GetEmbeddedWallet(ctx context.Context, privyUserID models.UserID) (string, error)
	// GetEmbeddedWallets returns EVERY Privy-custodied embedded wallet linked to the
	// user. Keep embedded-only semantics — wallet resolution and canonical-wallet
	// selection both depend on this: an externally linked wallet (MetaMask,
	// WalletConnect, ...) must NEVER silently become a user's canonical payout
	// address. Do not widen this method; add a sibling instead (see
	// GetVerifiedWallets).
	GetEmbeddedWallets(ctx context.Context, privyUserID models.UserID) ([]EmbeddedWallet, error)
	// GetVerifiedWallets returns EVERY Privy-verified wallet linked to the user —
	// embedded (Privy-custodied) AND linked external — regardless of
	// wallet_client_type. Deliberately a SEPARATE method from GetEmbeddedWallets, not a
	// parameter on it: ownership/membership decisions (pkg/walletmembership) need
	// the wider set, but canonical-wallet selection must never see it.
	//
	// Security reasoning (why widening the trust SET does not widen the trust
	// MODEL): Privy requires a cryptographic signature to LINK an external
	// wallet to an account, so a linked external address is exactly as provably
	// the caller's as an embedded one — an attacker cannot link a victim's
	// address without the victim's key. Slot hijack and self-referral farming,
	// the threats pkg/walletmembership exists to close, stay closed either way.
	//
	// pkg/walletmembership is this method's ONLY caller. Nothing else may call it.
	GetVerifiedWallets(ctx context.Context, privyUserID models.UserID) ([]VerifiedWallet, error)

	// GetXHandle returns the handle of the user's linked X (Twitter) account,
	// as PRIVY reports it (issue #61 A3).
	//
	// The client may not say: a body-supplied handle would let any authenticated
	// caller be `@satoshi` on a public leaderboard. Privy only reports an account
	// the user actually authenticated, so the handle is theirs by construction.
	//
	// Returns ErrNoXAccount when nothing is linked, and ("", nil) when an
	// account is linked but carries no username.
	GetXHandle(ctx context.Context, privyUserID models.UserID) (string, error)
	// GetXAccount returns the linked X account's handle and X's own user ID
	// in one call. The ID survives a rename.
	GetXAccount(ctx context.Context, privyUserID models.UserID) (XAccount, error)
}

// FarcasterFIDResolver reads the fid of the Farcaster account linked to a
// user. It is separate from WalletResolver so that resolvers which never need
// a fid do not grow a method.
type FarcasterFIDResolver interface {
	GetFarcasterFID(ctx context.Context, privyUserID models.UserID) (uint64, error)
}

// EmbeddedWallet is one Privy-custodied embedded wallet linked to a user.
type EmbeddedWallet struct {
	// Address is normalised (lowercase) via pkg/wallet.Normalize.
	Address string
	// WalletIndex is Privy's HD index for this wallet, or nil when Privy omits
	// it or sends it as JSON null. Informational — membership keys on Address
	// alone (see the WalletIndex doc comment on linkedAccount for why this must
	// never be a bare int).
	WalletIndex *int
}

// VerifiedWallet is one Privy-verified wallet linked to a user — embedded
// (Privy-custodied) or external (linked via a cryptographic signature, e.g.
// MetaMask, WalletConnect). Only GetVerifiedWallets returns this type;
// GetEmbeddedWallets keeps returning the narrower EmbeddedWallet.
type VerifiedWallet struct {
	// Address is normalised (lowercase) via pkg/wallet.Normalize.
	Address string
	// WalletClientType is Privy's raw classifier ("privy" for embedded,
	// "metamask"/"wallet_connect"/etc. for external) — the one field that lets
	// a caller tell embedded from external apart within the widened set.
	WalletClientType string
	// WalletIndex is Privy's HD index. Always nil for external wallets (they
	// have no HD index to report); may be nil for an embedded wallet too, for
	// the same absent/explicit-null reasons documented on linkedAccount.
	WalletIndex *int
}

// defaultBaseURL is the Privy server API root. Overridable per-client (Client.baseURL)
// so unit tests can point at an httptest server with no real network.
const defaultBaseURL = "https://auth.privy.io"

// httpTimeout bounds every Privy request so a stalled connection can't wedge a
// registration or voucher-issuance request forever.
const httpTimeout = 10 * time.Second

// Client is a Privy server-API client. Construct with New.
type Client struct {
	appID        string
	appSecret    string
	baseURL      string
	httpClient   *http.Client
	solanaWarned didSet
}

// New builds a Privy client. appID/appSecret are the PRIVY_APP_ID / PRIVY_APP_SECRET
// credentials. A nil httpClient gets a default with a bounded timeout.
func New(appID, appSecret string, httpClient *http.Client) *Client {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: httpTimeout}
	}
	return &Client{
		appID:      appID,
		appSecret:  appSecret,
		baseURL:    defaultBaseURL,
		httpClient: httpClient,
	}
}

// linkedAccount is one entry in the Privy user's linked_accounts. We decode only
// the fields needed to pick the embedded wallet; Privy may add more.
type linkedAccount struct {
	Type             string `json:"type"`
	Subject          string `json:"subject"`
	Address          string `json:"address"`
	WalletClientType string `json:"wallet_client_type"`
	Imported         bool   `json:"imported"`
	// WalletIndex is Privy's HD index for an embedded wallet. A *int, not an
	// int, because Privy's own docs disagree with themselves about nullability:
	// one page calls it required, another types it `number | null`. encoding/json
	// silently zero-values an absent key, so a bare int would manufacture a false
	// index 0 for a wallet that never reported one. Membership keys on Address
	// alone, so nil is harmless.
	WalletIndex *int `json:"wallet_index"`
	// ChainType is Privy's wallet chain discriminator ("ethereum", "solana", ...).
	// It MUST be checked: a Privy app with Solana embedded wallets enabled returns
	// them under the same type=="wallet" && wallet_client_type=="privy" shape, and
	// a base58 Solana address fed to common.HexToAddress() silently decodes to
	// garbage — which would then be baked into an apply-league voucher as the
	// referrer, or signed into a join/create voucher's wallet binding. See
	// isEVMWallet.
	ChainType string `json:"chain_type"`
	// Username is the handle on an OAuth account (type == "twitter_oauth").
	// Privy types it `string | null`, so an account can be linked and unnamed —
	// callers must treat empty as "linked but no handle", never as "unlinked".
	Username string `json:"username"`
	// FID is the fid on a Farcaster account (type == "farcaster").
	FID *uint64 `json:"fid"`
}

// isEVMWallet reports whether a linked account is an EVM (Ethereum) wallet —
// the only kind any accessor on this client may return.
//
// Three independent guards, because the address ends up in
// common.HexToAddress() inside a signed EIP-712 voucher and a wrong value there
// is money misrouted, not a 500:
//
//  1. type=="wallet" with a non-empty address — some verified wallet, embedded
//     or external (the embedded-only accessors additionally require
//     wallet_client_type=="privy", see isEVMEmbeddedWallet).
//  2. chain_type is ethereum. An ABSENT/empty chain_type is accepted as
//     ethereum, since older responses omit the field; an explicitly
//     non-ethereum chain_type (e.g. "solana") is rejected.
//  3. the address is a well-formed 20-byte hex address. This is the guard that
//     actually holds if Privy ever omits chain_type on a non-EVM wallet: a
//     base58 Solana address is not hex and fails here regardless.
func isEVMWallet(acct linkedAccount) bool {
	if acct.Type != "wallet" || acct.Address == "" {
		return false
	}
	if ct := strings.ToLower(strings.TrimSpace(acct.ChainType)); ct != "" && ct != "ethereum" {
		return false
	}
	return common.IsHexAddress(strings.TrimSpace(acct.Address))
}

// isEVMEmbeddedWallet accepts managed Privy wallets, not imported wallets.
func isEVMEmbeddedWallet(acct linkedAccount) bool {
	if !isEVMWallet(acct) || acct.Imported {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(acct.WalletClientType)) {
	case "privy", "privy-v2":
		return true
	default:
		return false
	}
}

// isSolanaEmbeddedWallet accepts managed, non-imported Solana wallets.
func isSolanaEmbeddedWallet(acct linkedAccount) bool {
	if acct.Type != "wallet" || strings.TrimSpace(acct.Address) == "" || acct.Imported {
		return false
	}
	if !strings.EqualFold(strings.TrimSpace(acct.ChainType), "solana") {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(acct.WalletClientType)) {
	case "privy", "privy-v2":
		return true
	default:
		return false
	}
}

// privyUserResponse is the slice of GET /api/v1/users/{did} we consume.
type privyUserResponse struct {
	LinkedAccounts []linkedAccount `json:"linked_accounts"`
}

// GetEmbeddedWallet returns the user's Privy embedded wallet address, normalized
// (lowercase) via pkg/wallet.Normalize.
//
// It GETs https://auth.privy.io/api/v1/users/{did} with HTTP Basic auth
// (appID:appSecret) AND the privy-app-id header, then scans linked_accounts for
// the first EVM Privy-embedded wallet (see isEVMWallet/isEVMEmbeddedWallet for
// the exact predicate and why chain_type/hex-shape are checked). A user may
// have several linked accounts (external wallets, email, a Solana embedded
// wallet, etc.); only the ethereum privy-embedded one is canonical. Scan order
// follows the response, so the filter — not array position — decides.
//
// Returns ErrNoEmbeddedWallet when no such account exists; wraps HTTP/parse
// errors otherwise. The secret rides only the Authorization header — never logged.
//
// SELECTION ORDER: when a user has SEVERAL EVM embedded wallets (createOnLogin
// racing a manual createWallet() mints HD index 0 AND 1 on one DID), the canonical one is
// chosen by lowest HD wallet_index, then lowest lowercase address; wallets
// without an index sort last. This MUST stay byte-aligned with the frontend's
// packages/core/src/host/embeddedWallet.ts (byStableOrder) — vouchers and
// rewards land where the user signs only when both sides pick the same wallet.
// Response array order is Privy's choice and must never decide.
func (c *Client) GetEmbeddedWallet(ctx context.Context, privyUserID models.UserID) (string, error) {
	wallets, err := c.GetEmbeddedWallets(ctx, privyUserID)
	if err != nil {
		return "", err
	}
	best, _ := SelectEmbeddedWallet(wallets)
	return best.Address, nil
}

// SelectEmbeddedWallet applies the canonical HD-index and address order.
// The reconciliation command uses this function to match normal resolution.
func SelectEmbeddedWallet(wallets []EmbeddedWallet) (EmbeddedWallet, bool) {
	if len(wallets) == 0 {
		return EmbeddedWallet{}, false
	}
	best := wallets[0]
	for _, candidate := range wallets[1:] {
		if embeddedWalletLess(candidate, best) {
			best = candidate
		}
	}
	return best, true
}

// embeddedWalletLess is the stable canonical order shared with the frontend
// (packages/core/src/host/embeddedWallet.ts byStableOrder): HD index
// ascending with nil last, then lowercase address ascending. Addresses here
// are already normalized lowercase by GetEmbeddedWallets.
func embeddedWalletLess(a, b EmbeddedWallet) bool {
	switch {
	case a.WalletIndex != nil && b.WalletIndex == nil:
		return true
	case a.WalletIndex == nil && b.WalletIndex != nil:
		return false
	case a.WalletIndex != nil && b.WalletIndex != nil && *a.WalletIndex != *b.WalletIndex:
		return *a.WalletIndex < *b.WalletIndex
	}
	return a.Address < b.Address
}

// GetEmbeddedWallets returns EVERY Privy-custodied embedded wallet linked to
// the user, normalised (lowercase) via pkg/wallet.Normalize, in the
// order Privy returned them. External linked accounts (wallet_client_type !=
// "privy") and entries with an empty address are skipped.
//
// Returns ErrNoEmbeddedWallet when the user has none — the same sentinel
// GetEmbeddedWallet returns, so any caller routing this through
// walletresolve.Classify keeps working unchanged. Wraps HTTP/parse errors
// otherwise. The secret rides only the Authorization header — never logged,
// and no response body is ever echoed in a returned error.
func (c *Client) GetEmbeddedWallets(ctx context.Context, privyUserID models.UserID) ([]EmbeddedWallet, error) {
	accounts, err := c.fetchLinkedAccounts(ctx, privyUserID)
	if err != nil {
		return nil, err
	}

	var wallets []EmbeddedWallet
	for _, acct := range accounts {
		if isEVMEmbeddedWallet(acct) {
			wallets = append(wallets, EmbeddedWallet{
				Address:     wallet.Normalize(acct.Address),
				WalletIndex: acct.WalletIndex,
			})
		}
	}
	if len(wallets) == 0 {
		return nil, ErrNoEmbeddedWallet
	}
	return wallets, nil
}

// GetVerifiedWallets returns EVERY Privy-verified wallet linked to the user —
// embedded AND linked external alike — normalised
// (lowercase) via pkg/wallet.Normalize, in the order Privy returned them.
// Unlike GetEmbeddedWallets this does NOT filter on wallet_client_type; it
// keeps every entry with type=="wallet" and a non-empty address, embedded or
// not. See the WalletResolver.GetVerifiedWallets doc comment for the security
// reasoning (a linked external wallet is signature-proven, exactly like an
// embedded one) and for why this is a separate method rather than a widened
// GetEmbeddedWallets.
//
// Returns ErrNoEmbeddedWallet when the user has no verified wallet of any
// kind — the same not-found sentinel GetEmbeddedWallet/GetEmbeddedWallets
// return, so callers routing this through walletresolve.Classify keep working
// unchanged. Wraps HTTP/parse errors otherwise. The secret rides only the
// Authorization header — never logged, and no response body is ever echoed in
// a returned error.
func (c *Client) GetVerifiedWallets(ctx context.Context, privyUserID models.UserID) ([]VerifiedWallet, error) {
	accounts, err := c.fetchLinkedAccounts(ctx, privyUserID)
	if err != nil {
		return nil, err
	}

	var wallets []VerifiedWallet
	for _, acct := range accounts {
		// isEVMWallet, NOT isEVMEmbeddedWallet: external linked wallets belong
		// in the verified set (see the method doc), but a non-EVM wallet of any
		// kind must never enter a membership set that gates voucher signing.
		if isEVMWallet(acct) {
			wallets = append(wallets, VerifiedWallet{
				Address:          wallet.Normalize(acct.Address),
				WalletClientType: acct.WalletClientType,
				WalletIndex:      acct.WalletIndex,
			})
		}
	}
	if len(wallets) == 0 {
		return nil, ErrNoEmbeddedWallet
	}
	return wallets, nil
}

// GetSolanaWallets returns the base58 address of every Solana wallet linked to
// the user, embedded or external. Privy holds a linked wallet only after the
// user proves control of it.
func (c *Client) GetSolanaWallets(ctx context.Context, privyUserID models.UserID) ([]string, error) {
	accounts, err := c.fetchLinkedAccounts(ctx, privyUserID)
	if err != nil {
		return nil, err
	}
	var wallets []string
	for _, acct := range accounts {
		if acct.Type == "wallet" && acct.Address != "" && strings.EqualFold(strings.TrimSpace(acct.ChainType), "solana") {
			wallets = append(wallets, strings.TrimSpace(acct.Address))
		}
	}
	return wallets, nil
}

// SolanaLinkedWallet is one Solana wallet linked to a user, with the role
// Privy gives it.
type SolanaLinkedWallet struct {
	// Address is base58, as Privy sends it. Base58 is case-sensitive, so it is
	// never lowercased.
	Address string
	// Embedded is true for a managed Privy wallet that was not imported.
	Embedded bool
	// Imported is true for a private key the user imported into Privy.
	Imported bool
	// WalletIndex is Privy's HD index, or nil when Privy sends none. A nil
	// index is never read as 0 (see linkedAccount.WalletIndex).
	WalletIndex *int
}

// GetSolanaLinkedWallets returns every Solana wallet linked to the user, in
// Privy's order, each with its role. One lookup gives both the managed wallet
// and the wallets the user brought, so the two answers cannot disagree. A user
// with no Solana wallet gets an empty slice and no error.
func (c *Client) GetSolanaLinkedWallets(ctx context.Context, privyUserID models.UserID) ([]SolanaLinkedWallet, error) {
	accounts, err := c.fetchLinkedAccounts(ctx, privyUserID)
	if err != nil {
		return nil, err
	}
	var wallets []SolanaLinkedWallet
	for _, acct := range accounts {
		if acct.Type != "wallet" || strings.TrimSpace(acct.Address) == "" ||
			!strings.EqualFold(strings.TrimSpace(acct.ChainType), "solana") {
			continue
		}
		wallets = append(wallets, SolanaLinkedWallet{
			Address:     strings.TrimSpace(acct.Address),
			Embedded:    isSolanaEmbeddedWallet(acct),
			Imported:    acct.Imported,
			WalletIndex: acct.WalletIndex,
		})
	}
	return wallets, nil
}

// GetSolanaEmbeddedWallets returns only managed Solana wallets. External and
// imported wallets are not League.fun wallets.
func (c *Client) GetSolanaEmbeddedWallets(ctx context.Context, privyUserID models.UserID) ([]string, error) {
	accounts, err := c.fetchLinkedAccounts(ctx, privyUserID)
	if err != nil {
		return nil, err
	}
	var wallets []string
	for _, acct := range accounts {
		if isSolanaEmbeddedWallet(acct) {
			wallets = append(wallets, strings.TrimSpace(acct.Address))
		}
	}
	if len(wallets) == 0 {
		return nil, ErrNoEmbeddedWallet
	}
	return wallets, nil
}

// GetXHandle implements WalletResolver (issue #61 A3). Scans linked_accounts
// for the X (Twitter) OAuth account and returns the handle Privy holds for it,
// stripped of a leading "@" and of whitespace.
//
// The account type is "twitter_oauth" — Privy kept the pre-rebrand name on the
// wire, so do not "correct" it to "x_oauth".
//
// Three outcomes, and they are three because the caller stores something
// different for each: a handle, ErrNoXAccount (nothing linked → clear the
// column), and ("", nil) (linked but unnamed → leave the column alone rather
// than wiping a good handle over a field Privy types as nullable).
func (c *Client) GetXHandle(ctx context.Context, privyUserID models.UserID) (string, error) {
	acct, err := c.GetXAccount(ctx, privyUserID)
	return acct.Handle, err
}

// XAccount is the user's linked X account. ID is X's own user ID (Privy's
// subject), which a rename does not change, so one X account can be told
// apart from a handle that moved.
type XAccount struct {
	Handle string
	ID     string
}

// GetXAccount implements WalletResolver.
func (c *Client) GetXAccount(ctx context.Context, privyUserID models.UserID) (XAccount, error) {
	accounts, err := c.fetchLinkedAccounts(ctx, privyUserID)
	if err != nil {
		return XAccount{}, err
	}
	for _, acct := range accounts {
		if acct.Type != "twitter_oauth" {
			continue
		}
		return XAccount{Handle: strings.TrimPrefix(strings.TrimSpace(acct.Username), "@"), ID: acct.Subject}, nil
	}
	return XAccount{}, ErrNoXAccount
}

// GetFarcasterFID implements FarcasterFIDResolver. A fid of 0 or null is not
// an account.
func (c *Client) GetFarcasterFID(ctx context.Context, privyUserID models.UserID) (uint64, error) {
	accounts, err := c.fetchLinkedAccounts(ctx, privyUserID)
	if err != nil {
		return 0, err
	}
	for _, acct := range accounts {
		if acct.Type == "farcaster" && acct.FID != nil && *acct.FID > 0 {
			return *acct.FID, nil
		}
	}
	return 0, ErrNoFarcasterAccount
}

func (c *Client) GetDiscordUserID(ctx context.Context, privyUserID models.UserID) (string, error) {
	accounts, err := c.fetchLinkedAccounts(ctx, privyUserID)
	if err != nil {
		return "", err
	}
	for _, acct := range accounts {
		if acct.Type == "discord_oauth" && strings.TrimSpace(acct.Subject) != "" {
			return strings.TrimSpace(acct.Subject), nil
		}
	}
	return "", ErrNoDiscordAccount
}

// warnIfDuplicateEmbedded reports a DID with duplicate managed wallets.
// Selection stays deterministic, so nothing fails, but a prize paid to the
// other wallet cannot be claimed from the app (issue #182). It runs on the
// shared fetch because GetEmbeddedWallet only runs while users.wallet_address
// is NULL, and so never sees an account that already resolved.
func warnIfDuplicateEmbedded(privyUserID models.UserID, accounts []linkedAccount) {
	var evm []string
	var solana []string
	for _, acct := range accounts {
		if isEVMEmbeddedWallet(acct) {
			evm = append(evm, wallet.Normalize(acct.Address))
		}
		if isSolanaEmbeddedWallet(acct) {
			solana = append(solana, strings.TrimSpace(acct.Address))
		}
	}
	if len(evm) > 1 {
		slog.Warn("privy: DID holds more than one embedded wallet",
			"user", privyUserID,
			"count", len(evm),
			"addresses", strings.Join(evm, ","))
	}
	if len(solana) > 1 {
		slog.Warn("privy: DID holds more than one embedded Solana wallet",
			"user", privyUserID,
			"count", len(solana),
			"addresses", strings.Join(solana, ","))
	}
}

// warnIfNoSolanaEmbedded counts accounts that have their League.fun EVM
// wallet and no League.fun Solana wallet (docs/DECISIONS.md, 2026-10-12).
// The web creates the Solana wallet only after the EVM wallet, so an account
// with no EVM wallet, such as a mini-app-only one, is not counted. Every
// Privy fetch runs it, so it logs once per DID per process.
func (c *Client) warnIfNoSolanaEmbedded(privyUserID models.UserID, accounts []linkedAccount) {
	hasEVM := false
	for _, acct := range accounts {
		if isSolanaEmbeddedWallet(acct) {
			return
		}
		hasEVM = hasEVM || isEVMEmbeddedWallet(acct)
	}
	if !hasEVM || !c.solanaWarned.add(privyUserID) {
		return
	}
	slog.Warn("privy: logged in, no Solana wallet", "user", privyUserID)
}

// didSetMax bounds the memory of the once-per-DID counter. A full set adds
// no more DIDs, so a DID it has never seen is not logged.
const didSetMax = 100_000

// didSet is ready at its zero value, so a Client built as a struct literal
// still counts.
type didSet struct {
	mu   sync.Mutex
	seen map[models.UserID]struct{}
}

// add reports whether did is new to the set and was added.
func (s *didSet) add(did models.UserID) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.seen == nil {
		s.seen = make(map[models.UserID]struct{})
	}
	if _, ok := s.seen[did]; ok {
		return false
	}
	if len(s.seen) >= didSetMax {
		return false
	}
	s.seen[did] = struct{}{}
	return true
}

// fetchLinkedAccounts is the shared GET+decode every accessor calls, so they
// cannot drift apart on auth headers or error typing.
func (c *Client) fetchLinkedAccounts(ctx context.Context, privyUserID models.UserID) ([]linkedAccount, error) {
	url := fmt.Sprintf("%s/api/v1/users/%s", c.baseURL, string(privyUserID))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, fmt.Errorf("privy: build request: %w", err)
	}
	req.SetBasicAuth(c.appID, c.appSecret)
	req.Header.Set("privy-app-id", c.appID)

	res, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", ErrTransport, err)
	}
	defer res.Body.Close()

	if res.StatusCode != http.StatusOK {
		// Body intentionally not echoed: a Privy error response could contain the
		// DID or other identifiers; status alone is enough to debug.
		return nil, &StatusError{StatusCode: res.StatusCode}
	}

	var body privyUserResponse
	if err := json.NewDecoder(res.Body).Decode(&body); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrDecode, err)
	}
	warnIfDuplicateEmbedded(privyUserID, body.LinkedAccounts)
	c.warnIfNoSolanaEmbedded(privyUserID, body.LinkedAccounts)
	return body.LinkedAccounts, nil
}

// compile-time assertion that *Client satisfies WalletResolver.
var (
	_ WalletResolver       = (*Client)(nil)
	_ FarcasterFIDResolver = (*Client)(nil)
	_ DiscordIDResolver    = (*Client)(nil)
)
