package handlers

import (
	"net/http"

	"github.com/ethereum/go-ethereum/common"
	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// HandleDevSetWallet implements POST /dev/user/wallet, a test seam.
//
// Registered only when cfg.DevAPI is true. Sets the caller's
// users.wallet_address directly, standing in for "Privy returned the embedded
// wallet", so the integration suite can give a non-joining influencer a known
// wallet.
//
// Unconditional SetWalletAddress, unlike the fill-only join-time backfill, so a
// test can assign a deterministic wallet over an existing one.
//
// Request body: {"wallet_address": "0x..."}, lowercased to the resolver's
// comparison form.
func (app *App) HandleDevSetWallet(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}

	var req struct {
		WalletAddress string `json:"wallet_address" binding:"required"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	if err := app.store.User().SetWalletAddress(c.Request.Context(), userID, wallet.Normalize(req.WalletAddress)); err != nil {
		c.Error(err)
		return
	}
	c.JSON(http.StatusOK, gin.H{})
}

// HandleDevSetDiscord sets the Discord account reported by the mock Privy client.
func (app *App) HandleDevSetDiscord(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}
	var req struct {
		DiscordUserID string `json:"discord_user_id"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	mock, ok := app.PrivyDiscord.(*privy.MockResolver)
	if !ok {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "dev_mock_resolver_unavailable"})
		return
	}
	mock.SetDiscordUserID(userID, req.DiscordUserID)
	c.JSON(http.StatusOK, gin.H{"discord_user_id": req.DiscordUserID})
}

// HandleDevSetXP sets the signed-in user's lifetime XP, so a stack suite can
// cross an XP gate without playing leagues first.
func (app *App) HandleDevSetXP(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}
	var req struct {
		XP *float64 `json:"xp" binding:"required"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	if *req.XP < 0 {
		c.JSON(http.StatusBadRequest, gin.H{"error": "xp cannot be negative"})
		return
	}
	user, err := app.store.User().UpdateProfile(c.Request.Context(), userID, map[string]any{"xp": *req.XP})
	if err != nil {
		c.Error(err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"xp": user.XP})
}

// devAddWalletsRequest is the body for POST /dev/user/wallets.
type devAddWalletsRequest struct {
	WalletAddresses []string `json:"wallet_addresses" binding:"required,min=1"`
	// ExternalWalletAddresses declares linked external wallets (e.g. MetaMask),
	// distinct from the embedded WalletAddresses. Optional. Visible to
	// GetVerifiedWallets, never to GetEmbeddedWallets.
	ExternalWalletAddresses []string `json:"external_wallet_addresses,omitempty"`
}

// HandleDevAddWallets implements POST /dev/user/wallets, a test seam.
//
// Registered only when cfg.DevAPI is true.
//
// The seam above never touches MockResolver, whose WalletSets is empty in dev
// wiring, so without this one GetEmbeddedWallets always fails in dev and every
// join and create in the Deno suite is rejected. This is how a test declares
// "Privy says this user owns these wallets".
//
// 503 dev_mock_resolver_unavailable when app.PrivyWallet is not a
// *privy.MockResolver: a silent no-op would surface as a mystifying 403 in an
// unrelated handler.
//
// Request body: {"wallet_addresses": [...], "external_wallet_addresses": [...]},
// both unioned into the mock's sets. The walletmembership cache and the
// referral no-wallet cache for the DID are invalidated afterwards. Without
// that, a test that creates a league with wallet A and joins with wallet B
// inside CacheTTL is rejected from a stale {A}, and a referrer keeps a stale
// "no wallet" answer.
func (app *App) HandleDevAddWallets(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}

	var req devAddWalletsRequest
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}

	for _, addr := range req.WalletAddresses {
		if !common.IsHexAddress(addr) {
			c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_wallet_address"})
			return
		}
	}
	for _, addr := range req.ExternalWalletAddresses {
		if !common.IsHexAddress(addr) {
			c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_wallet_address"})
			return
		}
	}

	mock, ok := app.PrivyWallet.(*privy.MockResolver)
	if !ok {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "dev_mock_resolver_unavailable"})
		return
	}

	set := mock.AddWallets(userID, req.WalletAddresses...)
	var externalSet []string
	if len(req.ExternalWalletAddresses) > 0 {
		externalSet = mock.AddExternalWallets(userID, req.ExternalWalletAddresses...)
	}

	if app.WalletMembership != nil {
		app.WalletMembership.Invalidate(userID)
	}
	app.noLeagueWallet.Invalidate(userID)

	c.JSON(http.StatusOK, gin.H{"wallet_addresses": set, "external_wallet_addresses": externalSet})
}

// HandleDevAddSolanaWallets implements POST /dev/user/solana-wallets, a test
// seam. It records each base58 address as a verified Solana wallet of the
// caller, standing in for Privy listing the user's Solana wallet.
//
// Request body: {"wallet_addresses": ["<base58>", ...]}
func (app *App) HandleDevAddSolanaWallets(c *gin.Context) {
	userID, ok := authUserID(c)
	if !ok {
		return
	}
	var req struct {
		WalletAddresses []string `json:"wallet_addresses" binding:"required,min=1"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	cs := app.chainStore()
	if cs == nil {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "chain_store_unavailable"})
		return
	}
	for _, text := range req.WalletAddresses {
		address, err := chainidentity.ParseAddress(chainidentity.FamilySolana, text)
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "invalid_wallet_address"})
			return
		}
		raw := address.Bytes32()
		if err := cs.RecordVerifiedChainWallet(c.Request.Context(), userID, uint8(chainidentity.FamilySolana), raw[:], "dev"); err != nil {
			c.Error(err)
			return
		}
	}
	c.JSON(http.StatusOK, gin.H{"wallet_addresses": req.WalletAddresses})
}
