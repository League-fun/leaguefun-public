package handlers

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"math/big"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/badges"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/referral"
	"github.com/League-fun/leaguefun/apps/api/pkg/signerhealth"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanavoucher"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// solanaVoucherLifetime stays inside solanavoucher.MaxVoucherLifetime with room
// for clock skew between the API and the cluster.
const solanaVoucherLifetime = 5 * time.Minute

// solanaPaymentDecimals is the program's PAYMENT_DECIMALS.
const solanaPaymentDecimals = 6

// ChainStore is the gorm store's deployment-aware surface. It stays outside
// store.Store, as GetChainDeployment does.
type ChainStore interface {
	ChainDeployments(ctx context.Context) (map[string]models.ChainDeployment, error)
	ClaimLeagueApplication(ctx context.Context, row models.LeagueApplication) (models.LeagueApplication, error)
	SetLeagueApplicationExpiry(ctx context.Context, id uuid.UUID, expiresAt time.Time) error
	ReplaceLeagueApplicationVoucher(ctx context.Context, id uuid.UUID, previous, next time.Time, referrer []byte, referralBps uint16) (bool, error)
	LeagueApplicationOf(ctx context.Context, leagueID models.LeagueID, userID models.UserID) (models.LeagueApplication, error)
	VerifiedChainWallets(ctx context.Context, userID models.UserID, family uint8) ([][]byte, error)
	RecordVerifiedChainWallet(ctx context.Context, userID models.UserID, family uint8, address []byte, provenance string) error
	SyncPrivyChainWallets(ctx context.Context, userID models.UserID, family uint8, listed [][]byte) error
	MembershipFinalized(ctx context.Context, family uint8, deploymentID string, reference, wallet []byte) (bool, error)
	DeploymentProcessedThrough(ctx context.Context, deploymentID string) (*time.Time, error)
	RequestLeagueCancel(ctx context.Context, request models.LeagueCancelRequest) (bool, error)
	UserLeagueApplications(ctx context.Context, userID models.UserID) ([]models.LeagueApplication, error)
	// TakeSolanaLeagueCreate counts one Solana league create for the user on
	// day, and reports false without counting when the day already holds limit.
	TakeSolanaLeagueCreate(ctx context.Context, userID models.UserID, day time.Time, limit int) (bool, error)
	// ReleaseSolanaLeagueCreate gives back one create taken on day.
	ReleaseSolanaLeagueCreate(ctx context.Context, userID models.UserID, day time.Time) error
	TakeSolanaTokenAccountCreate(ctx context.Context, deploymentID, wallet string, leagueID models.LeagueID, offeredUntil, freeBefore time.Time) (taken, landed bool, err error)
}

// ChainConfig wires the deployment-aware endpoints. A nil Store leaves every
// league on the legacy Base path.
type ChainConfig struct {
	Store ChainStore
	// BaseDeployment is this box's registered Base deployment ID.
	BaseDeployment string
	// SolanaSigners and SolanaDeployments are keyed by deployment ID.
	SolanaSigners     map[string]*solanavoucher.Signer
	SolanaDeployments map[string]solanaprogram.Deployment
	// SolanaKeys is each Solana deployment's config key, the operator's name
	// for it.
	SolanaKeys map[string]string
	// SolanaOrder lists the Solana deployment IDs in config order.
	SolanaOrder []string
	// SolanaLookupTables are each Solana deployment's address lookup tables.
	SolanaLookupTables map[string][]string
	// BaseChainID and BaseGateway describe the Base deployment on GET /chains.
	BaseChainID int64
	BaseGateway string
	// BaseExpected comes from the committed deployment manifest for this chain.
	BaseExpected     *BaseDeploymentExpected
	SignerThresholds signerhealth.Thresholds
	// BasePaymentToken is the Base deployment's payment token.
	BasePaymentToken common.Address
	// SolanaRPC reads a deployment's Config account; nil when solana_rpc_url
	// is empty.
	SolanaRPC *solanatx.RPC
	// Chains names each chain on pages, by chain key.
	Chains []config.ChainDisplay
	// SolanaSettlementAuthority reports that solana_rpc_url and a valid
	// solana_settlement_authority_key are set, which the scheduler needs to
	// create a schedule's Solana leagues.
	SolanaSettlementAuthority bool
	// PrizeFilesURL is the public origin of the settlement files; empty when
	// the store has none.
	PrizeFilesURL string
	// PrizeFilesConfigured reports that the scheduler can store settlement
	// lists. A local directory has no public URL but is still configured.
	PrizeFilesConfigured bool
	// BaseMerkle reports that the Gateway answers merkleLiability().
	BaseMerkle bool
	// BaseMerklePublishing reports that the shared signer and prize-file
	// configuration let the scheduler publish those lists.
	BaseMerklePublishing bool
}

type chainState struct {
	config      ChainConfig
	mu          sync.Mutex
	deployments map[string]deploymentChain
}

// deploymentChain is the chain a deployment runs on. family picks the address
// format, signer, and encoder; key is what responses and filters carry.
type deploymentChain struct {
	family  chainidentity.Family
	network []byte
	key     string
	name    string
}

// ConfigureChains enables the deployment-aware endpoints.
func (app *App) ConfigureChains(chains ChainConfig) {
	app.chains = &chainState{config: chains}
}

func (app *App) chainStore() ChainStore {
	if app.chains == nil {
		return nil
	}
	return app.chains.config.Store
}

// deployments reads every registered deployment's chain. Deployment rows are
// immutable, so a cached answer never goes stale; a miss reloads the table.
func (app *App) deployments(ctx context.Context, want string) map[string]deploymentChain {
	cs := app.chainStore()
	if cs == nil {
		return nil
	}
	app.chains.mu.Lock()
	defer app.chains.mu.Unlock()
	if _, ok := app.chains.deployments[want]; ok && want != "" {
		return app.chains.deployments
	}
	rows, err := cs.ChainDeployments(ctx)
	if err != nil {
		slog.Error("read chain deployments", "err", err)
		return app.chains.deployments
	}
	deployments := make(map[string]deploymentChain, len(rows))
	for id, row := range rows {
		key, err := chainidentity.ChainKeyOf(row.Family, row.NetworkIdentity)
		if err != nil {
			slog.Error("chain deployment has no chain key", "deployment", id, "err", err)
			continue
		}
		deployments[id] = deploymentChain{
			family: chainidentity.Family(row.Family), network: row.NetworkIdentity, key: key, name: app.chainName(key),
		}
	}
	app.chains.deployments = deployments
	return deployments
}

// deploymentOf reads one deployment's chain.
func (app *App) deploymentOf(ctx context.Context, id string) (deploymentChain, bool) {
	deployment, ok := app.deployments(ctx, id)[id]
	return deployment, ok
}

// chainName is the configured display name of a chain, or its key when
// config.yaml names none.
func (app *App) chainName(key string) string {
	if app.chains != nil {
		for _, chain := range app.chains.config.Chains {
			if chain.Key == key {
				return chain.Name
			}
		}
	}
	return key
}

// chainFields is the chain of a deployment as responses carry it. Chain and
// ChainName are empty only when no registered deployment has that ID.
type chainFields struct {
	Chain        string
	ChainName    string
	DeploymentID string
	family       chainidentity.Family
}

func (app *App) chainFieldsOf(deployment string) chainFields {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	fields := chainFields{DeploymentID: deployment}
	if chain, ok := app.deploymentOf(ctx, deployment); ok {
		fields.Chain, fields.ChainName, fields.family = chain.key, chain.name, chain.family
	}
	return fields
}

// Settlement names how a league pays out, as responses carry it.
const (
	settlementLegacy = "legacy"
	settlementMerkle = "merkle"
)

// leagueSettlement is "legacy" when prizes are paid by Gateway.claim() and
// "merkle" when they are paid from a published list. It is nil for a Base
// league no row has classified, so a client never offers the legacy claim on
// a guess.
func leagueSettlement(league models.League, chain chainFields) *string {
	mode := ""
	switch {
	case chain.family == chainidentity.FamilySolana:
		mode = settlementMerkle
	case league.SettlementMode == nil:
		return nil
	case *league.SettlementMode == models.SettlementModeMerkle:
		mode = settlementMerkle
	default:
		mode = settlementLegacy
	}
	return &mode
}

// optionalText is nil for an empty value, for response fields a row may lack.
func optionalText(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

// Voucher and transaction encodings. They name the wire format a client
// decodes, never a chain.
const (
	encodingEVM    = "evm"
	encodingSolana = "solana"
)

// chainRoute is how a deployment-bound league takes applications.
type chainRoute struct {
	family     chainidentity.Family
	chain      deploymentChain
	deployment string
	reference  []byte
	// eligibleAt is the league's settlement eligibility: its create voucher
	// signs the enrollment end on both chains.
	eligibleAt time.Time
}

// errSettlementModeUnknown marks a Base league whose mode no row records yet.
// A voucher of either kind could be the wrong one, so the caller retries.
var errSettlementModeUnknown = errors.New("this league's settlement mode is not known yet; retry shortly")

// routeLeague returns the route of a Base Merkle or Solana league. ok is false
// for a legacy Base league, which keeps the existing voucher path. A Base league
// routes by the mode stored at create.
func (app *App) routeLeague(ctx context.Context, league models.League) (chainRoute, bool, error) {
	cs := app.chainStore()
	if cs == nil || len(league.NativeLeagueReference) != 32 {
		return chainRoute{}, false, nil
	}
	chain, known := app.deploymentOf(ctx, league.DeploymentID)
	if !known {
		return chainRoute{}, false, fmt.Errorf("league %s names unknown deployment %s", league.ID, league.DeploymentID)
	}
	family := chain.family
	route := chainRoute{
		family: family, chain: chain, deployment: league.DeploymentID, reference: league.NativeLeagueReference, eligibleAt: league.EnrollmentEnd,
	}
	if family == chainidentity.FamilySolana {
		return route, true, nil
	}
	if league.SettlementMode == nil {
		return chainRoute{}, false, errSettlementModeUnknown
	}
	if *league.SettlementMode != models.SettlementModeMerkle {
		return chainRoute{}, false, nil
	}
	return route, true, nil
}

// respondRouteError answers a routeLeague failure: 409 for a mode not known
// yet, the error middleware for anything else.
func respondRouteError(c *gin.Context, err error) {
	if errors.Is(err, errSettlementModeUnknown) {
		c.JSON(http.StatusConflict, gin.H{"error": err.Error()})
		return
	}
	c.Error(err)
}

// joinWallet is a request wallet in its canonical text and raw forms.
type joinWallet struct {
	text  string
	bytes []byte
}

func parseJoinWallet(family chainidentity.Family, value string) (joinWallet, bool) {
	if family == chainidentity.FamilySolana {
		address, err := chainidentity.ParseAddress(chainidentity.FamilySolana, value)
		if err != nil {
			return joinWallet{}, false
		}
		raw := address.Bytes32()
		return joinWallet{text: address.String(), bytes: raw[:]}, true
	}
	if !common.IsHexAddress(value) {
		return joinWallet{}, false
	}
	return joinWallet{text: wallet.Normalize(value), bytes: common.HexToAddress(value).Bytes()}, true
}

// requireChainWalletOwnership accepts a Solana wallet that Privy lists for the
// caller, or that user_chain_wallets records while Privy is unreachable.
func (app *App) requireChainWalletOwnership(c *gin.Context, user models.User, family chainidentity.Family, w joinWallet) bool {
	if family != chainidentity.FamilySolana {
		return app.requireWalletOwnership(c, user.PrivyUserID, w.text)
	}
	if app.ownsChainWallet(c, user.PrivyUserID, family, w) {
		return true
	}
	slog.Warn("Solana wallet ownership refused", "user", user.PrivyUserID, "requested_wallet", w.text)
	c.JSON(http.StatusForbidden, gin.H{"error": errWalletNotOwned})
	return false
}

// ownsChainWallet reports whether the user owns a Solana wallet. Privy's answer
// decides, because Privy links a wallet to one account at a time (DECISIONS
// 2026-10-16 #4). The stored rows decide only while Privy is
// unreachable, as walletmembership's degraded mode does.
func (app *App) ownsChainWallet(c *gin.Context, userID models.UserID, family chainidentity.Family, w joinWallet) bool {
	ctx := c.Request.Context()
	cs := app.chainStore()
	if cs == nil || family != chainidentity.FamilySolana {
		return false
	}
	if listed, err := app.privySolanaWallets(ctx, cs, userID); err == nil {
		return containsWallet(listed, w.bytes)
	}
	if app.WalletMembership != nil {
		if owned, _ := app.WalletMembership.IsOwned(ctx, userID, w.text); owned {
			return true
		}
	}
	verified, err := cs.VerifiedChainWallets(ctx, userID, uint8(family))
	return err == nil && containsWallet(verified, w.bytes)
}

func containsWallet(wallets [][]byte, address []byte) bool {
	for _, wallet := range wallets {
		if string(wallet) == string(address) {
			return true
		}
	}
	return false
}

// solanaWalletLister is the Privy client's Solana wallet lookup.
type solanaWalletLister interface {
	GetSolanaWallets(ctx context.Context, privyUserID models.UserID) ([]string, error)
}

var errPrivySolanaUnavailable = errors.New("privy Solana wallet lookup is not configured")

// privySolanaWallets reads the user's Solana wallets from Privy and syncs the
// store with them, so referral and claim reads find them there.
func (app *App) privySolanaWallets(ctx context.Context, cs ChainStore, userID models.UserID) ([][]byte, error) {
	lister, ok := app.PrivyWallet.(solanaWalletLister)
	if !ok {
		return nil, errPrivySolanaUnavailable
	}
	addresses, err := lister.GetSolanaWallets(ctx, userID)
	if err != nil {
		slog.Warn("read Privy Solana wallets", "user", userID, "err", err)
		return nil, err
	}
	var wallets [][]byte
	for _, address := range addresses {
		if w, valid := parseJoinWallet(chainidentity.FamilySolana, address); valid {
			wallets = append(wallets, w.bytes)
		}
	}
	if err := cs.SyncPrivyChainWallets(ctx, userID, uint8(chainidentity.FamilySolana), wallets); err != nil {
		slog.Error("sync Privy Solana wallets", "user", userID, "err", err)
	}
	return wallets, nil
}

// handleChainJoin issues a Base VoucherV2 or a Solana Ed25519 voucher. The
// application row is claimed before any signature, so one wallet holds one
// application identity per deployment and league.
func (app *App) handleChainJoin(c *gin.Context, user models.User, league models.League, route chainRoute) {
	ctx := c.Request.Context()
	if route.family != chainidentity.FamilySolana && app.VoucherService == nil {
		app.respondJoinUnavailable(c, league, causeVoucherSignerMissing, nil, gin.H{"error": errBaseMerkleVoucherUnavailable})
		return
	}
	var request apimodels.JoinLeagueRequest
	if err := c.ShouldBindJSON(&request); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
		return
	}
	joined, err := app.store.LeagueParticipant().Exists(ctx, league.ID, user.PrivyUserID)
	if err != nil {
		c.Error(err)
		return
	}
	if joined {
		c.JSON(http.StatusConflict, gin.H{"error": "You have already joined this league"})
		return
	}
	pendingExists, err := app.store.PendingLeagueParticipant().Exists(ctx, league.ID, user.PrivyUserID)
	if err != nil {
		c.Error(err)
		return
	}
	discordUserID, refusal, cause := app.checkEligibility(ctx, user, league, request.EntryCode, time.Now())
	if refusal != "" {
		app.respondEligibilityRefusal(c, refusal, cause, league, user)
		return
	}
	now := time.Now()
	if now.Before(league.EnrollmentStart) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Enrollment has not started yet"})
		return
	}
	if now.After(league.EnrollmentEnd) {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Enrollment has ended"})
		return
	}
	eligibleAt := route.eligibleAt
	if !now.Before(eligibleAt) {
		c.JSON(http.StatusConflict, gin.H{"error": "Applications for this league are closed"})
		return
	}
	w, ok := app.chainPendingWallet(c, user, league, route, request, pendingExists, discordUserID)
	if !ok {
		return
	}
	application, ok := app.claimApplication(c, user, league, route, w)
	if !ok {
		return
	}
	state, err := app.applicationState(ctx, route.family, application, route.reference, w)
	if err != nil {
		c.Error(err)
		return
	}
	if state == apimodels.ChainActionFinal {
		c.JSON(http.StatusConflict, gin.H{"error": "You have already joined this league"})
		return
	}
	if route.family == chainidentity.FamilySolana {
		// The program keeps no join nonce, so a second live voucher could pay twice.
		// A repeat request gets the same voucher again, with a fresh transaction.
		if state == apimodels.ChainActionProvisional {
			app.replaySolanaJoin(c, league, route, w, application)
			return
		}
		app.respondSolanaJoin(c, user, league, route, w, application, eligibleAt)
		return
	}
	app.respondBaseMerkleJoin(c, user, league, route, w, application, eligibleAt)
}

// errBaseMerkleVoucherUnavailable answers a Base Merkle join on a box with no
// voucher signer.
const errBaseMerkleVoucherUnavailable = "Base join signing is not available"

// noVoucher is the expiry of an application that has no signed voucher yet.
var noVoucher = time.Unix(0, 0).UTC()

// applicationState reports whether an application's membership is final, may
// still land, or can no longer land.
//
// A Solana join has no nonce, and a failed answer lets the client ask for a
// new voucher, so it is failed only once the event reader has applied every
// event past the expiry. A stopped or lagging reader keeps it provisional.
// The watermark is read before the membership: the reader commits a join
// before it advances the watermark, so the membership read then sees every
// join the watermark covers.
// A Base join cannot pay twice (the Gateway refuses a second entry), so the
// wall clock decides there.
func (app *App) applicationState(ctx context.Context, family chainidentity.Family, application models.LeagueApplication, reference []byte, w joinWallet) (apimodels.ChainActionState, error) {
	var through *time.Time
	if family == chainidentity.FamilySolana {
		var err error
		if through, err = app.chainStore().DeploymentProcessedThrough(ctx, application.DeploymentID); err != nil {
			return "", err
		}
	}
	final, err := app.chainStore().MembershipFinalized(ctx, uint8(family), application.DeploymentID, reference, w.bytes)
	if err != nil {
		return "", err
	}
	if final {
		return apimodels.ChainActionFinal, nil
	}
	if !application.VoucherExpiresAt.After(noVoucher) {
		return apimodels.ChainActionFailed, nil
	}
	if family == chainidentity.FamilySolana {
		if through != nil && through.After(application.VoucherExpiresAt.Add(solanavoucher.FinalityMargin)) {
			return apimodels.ChainActionFailed, nil
		}
		return apimodels.ChainActionProvisional, nil
	}
	if time.Now().After(application.VoucherExpiresAt) {
		return apimodels.ChainActionFailed, nil
	}
	return apimodels.ChainActionProvisional, nil
}

// chainPendingWallet returns the wallet of the caller's pending application, or
// validates the request and writes the pending row on a fresh join.
func (app *App) chainPendingWallet(c *gin.Context, user models.User, league models.League, route chainRoute, request apimodels.JoinLeagueRequest, pendingExists bool, discordUserID string) (joinWallet, bool) {
	ctx := c.Request.Context()
	if pendingExists {
		pending, err := app.store.PendingLeagueParticipant().GetByLeagueAndUser(ctx, league.ID, user.PrivyUserID)
		if err != nil {
			c.Error(err)
			return joinWallet{}, false
		}
		w, valid := parseJoinWallet(route.family, pending.WalletAddress)
		if !valid {
			c.Error(fmt.Errorf("pending wallet %q of league %s is not a %s address", pending.WalletAddress, league.ID, route.chain.name))
		}
		return w, valid
	}
	w, valid := parseJoinWallet(route.family, request.WalletAddress)
	if !valid {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid wallet address"})
		return joinWallet{}, false
	}
	if !validateJoinTeam(c, league, user, request) || !app.requireChainWalletOwnership(c, user, route.family, w) ||
		!app.requireXFollow(c, league, user.PrivyUserID) {
		return joinWallet{}, false
	}
	pending := models.PendingLeagueParticipant{
		LeagueID: league.ID, UserID: user.PrivyUserID, Captain: request.Captain, Players: request.Players,
		Reserves: request.Reserves, ShortCoins: models.NormalizeShortCoins(request.ShortCoins), WalletAddress: w.text,
	}
	if discordUserID != "" {
		pending.DiscordUserID = &discordUserID
	}
	err := app.store.PendingLeagueParticipant().Create(ctx, pending)
	if err != nil && store.IsUniqueViolation(err) {
		if league.DiscordGuildID != nil && store.IsUniqueViolationOn(err, "idx_pending_league_participants_discord_user") {
			app.respondEligibilityRefusal(c, RefusalDiscordAlreadyEntered, nil, league, user)
			return joinWallet{}, false
		}
		c.JSON(http.StatusConflict, gin.H{"error": "Already have a pending application for this league — please retry"})
		return joinWallet{}, false
	}
	if err != nil {
		c.Error(err)
		return joinWallet{}, false
	}
	return w, true
}

// claimApplication inserts or reads the one application of (deployment, league,
// wallet). Another user on the same wallet gets 409, and its pending team on
// that wallet goes, because no voucher can ever pay for it.
func (app *App) claimApplication(c *gin.Context, user models.User, league models.League, route chainRoute, w joinWallet) (models.LeagueApplication, bool) {
	identity := applicationIdentity(route, w)
	stored, err := app.chainStore().ClaimLeagueApplication(c.Request.Context(), models.LeagueApplication{
		DeploymentID: route.deployment, LeagueID: league.ID, WalletAddress: w.text, UserID: user.PrivyUserID,
		ApplicationID: identity[:], VoucherExpiresAt: noVoucher,
	})
	if err != nil {
		c.Error(err)
		return models.LeagueApplication{}, false
	}
	if stored.UserID != user.PrivyUserID {
		// Scoped to the wallet: a delayed rejection must not delete the team this
		// account has since written on another wallet.
		if err := app.store.PendingLeagueParticipant().DeleteOnWallet(c.Request.Context(), league.ID, user.PrivyUserID, w.text); err != nil {
			c.Error(err)
			return models.LeagueApplication{}, false
		}
		c.JSON(http.StatusConflict, gin.H{"error": "This wallet already has an application in this league"})
		return models.LeagueApplication{}, false
	}
	return stored, true
}

// applicationIdentity keys the application row. Neither chain keeps an
// application identity, so this one is the server's own.
func applicationIdentity(route chainRoute, w joinWallet) [32]byte {
	return crypto.Keccak256Hash([]byte(route.deployment), route.reference, w.bytes)
}

func (app *App) respondBaseMerkleJoin(c *gin.Context, user models.User, league models.League, route chainRoute, w joinWallet, application models.LeagueApplication, eligibleAt time.Time) {
	ctx := c.Request.Context()
	// As on the legacy join: the canonical wallet is backfilled only when unset,
	// and the referral claim mirror resolves a referrer by it.
	if err := app.store.User().SetWalletAddressIfNull(ctx, user.PrivyUserID, w.text); err != nil {
		slog.Error("set wallet_address on a Merkle join", "user", user.PrivyUserID, "err", err)
	}
	decimals := app.TokenDecimals
	if decimals == 0 {
		_, d, err := app.GatewayClient.GetPaymentTokenMetadata(ctx)
		if err != nil {
			c.Error(fmt.Errorf("failed to get payment token metadata: %w", err))
			return
		}
		decimals = d
	}
	referrer, referralBps := app.resolveReferralVoucherFields(ctx, user, w.text)
	if !app.markJoinVoucherSigned(c, league.ID, user.PrivyUserID, w.text) {
		return
	}
	voucher, err := app.VoucherService.IssueApplyLeagueVoucherV2Next(ctx, common.BytesToAddress(w.bytes),
		new(big.Int).SetUint64(*league.ContractLeagueID), entryFeeToTokenAmount(int64(league.EntryFee), decimals), referrer, referralBps, eligibleAt)
	if errors.Is(err, gateway.ErrVoucherWindowClosed) {
		c.JSON(http.StatusConflict, gin.H{"error": "Applications for this league are closed"})
		return
	}
	if err != nil {
		c.Error(err)
		return
	}
	if err := app.chainStore().SetLeagueApplicationExpiry(ctx, application.ID, time.Unix(voucher.Deadline, 0)); err != nil {
		c.Error(err)
		return
	}
	deployment := route.deployment
	c.JSON(http.StatusOK, apimodels.VoucherResponse{Voucher: voucher, Encoding: encodingEVM, Chain: route.chain.key, DeploymentID: &deployment})
}

// errPendingTeamExpired answers a Base join replay whose pending team the
// cleanup deleted. The next request writes the team again.
const errPendingTeamExpired = "Your pending application expired; join again"

// markJoinVoucherSigned stamps the pending team before a Base join voucher is
// signed. The cleanup keeps a team for the voucher validity plus a buffer after
// its last stamp, so a payment with any voucher signed for it still finds it.
// The stamp goes first: a stamp after the signature could find the team
// already deleted, with the voucher signed. A Solana join does not call it,
// because the cleanup skips Solana teams.
func (app *App) markJoinVoucherSigned(c *gin.Context, leagueID models.LeagueID, userID models.UserID, walletAddress string) bool {
	found, err := app.store.PendingLeagueParticipant().MarkVoucherSigned(c.Request.Context(), leagueID, userID, walletAddress)
	if err != nil {
		c.Error(err)
		return false
	}
	if !found {
		c.JSON(http.StatusConflict, gin.H{"error": errPendingTeamExpired})
		return false
	}
	return true
}

func (app *App) respondSolanaJoin(c *gin.Context, user models.User, league models.League, route chainRoute, w joinWallet, application models.LeagueApplication, eligibleAt time.Time) {
	ctx := c.Request.Context()
	signer, ok := app.chains.config.SolanaSigners[route.deployment]
	if !ok {
		app.respondJoinUnavailable(c, league, causeSolanaSignerMissing, nil, gin.H{"error": "Voucher signing for this chain is not available"})
		return
	}
	now := time.Now()
	expiresAt := time.Unix(min(now.Add(solanaVoucherLifetime).Unix(), eligibleAt.Unix()), 0).UTC()
	if !expiresAt.After(now) {
		c.JSON(http.StatusConflict, gin.H{"error": "Applications for this league are closed"})
		return
	}
	// A refused token account must not reserve a voucher the player cannot use.
	create, err := app.solanaJoinAccountCreate(ctx, route, league.ID, w, expiresAt)
	if err != nil {
		app.respondSolanaJoinReadError(c, league, err)
		return
	}
	referrer, bps := app.resolveSolanaReferral(ctx, user, w)
	var referrerBytes []byte
	if referrer != (solanaprogram.PublicKey{}) {
		referrerBytes = referrer[:]
	}
	// Recording the voucher terms before signing makes a concurrent request lose
	// the swap instead of signing a second live voucher.
	reserved, err := app.chainStore().ReplaceLeagueApplicationVoucher(ctx, application.ID, application.VoucherExpiresAt, expiresAt, referrerBytes, bps)
	if err != nil {
		c.Error(err)
		return
	}
	if !reserved {
		c.JSON(http.StatusConflict, gin.H{"error": "Your application is still pending; retry after its voucher expires"})
		return
	}
	app.writeSolanaJoin(c, signer, league, route, w, expiresAt, referrer, bps, create)
}

// replaySolanaJoin re-signs the provisional application's voucher from its stored
// terms. Ed25519 is deterministic, so the voucher is byte-identical to the first.
func (app *App) replaySolanaJoin(c *gin.Context, league models.League, route chainRoute, w joinWallet, application models.LeagueApplication) {
	signer, ok := app.chains.config.SolanaSigners[route.deployment]
	if !ok {
		app.respondJoinUnavailable(c, league, causeSolanaSignerMissing, nil, gin.H{"error": "Voucher signing for this chain is not available"})
		return
	}
	if !time.Now().Before(application.VoucherExpiresAt) {
		c.JSON(http.StatusConflict, gin.H{"error": "Your application is still pending; retry after its voucher expires"})
		return
	}
	var referrer solanaprogram.PublicKey
	if len(application.VoucherReferrer) == len(referrer) {
		copy(referrer[:], application.VoucherReferrer)
	}
	create, err := app.solanaJoinAccountCreate(c.Request.Context(), route, league.ID, w, application.VoucherExpiresAt)
	if err != nil {
		app.respondSolanaJoinReadError(c, league, err)
		return
	}
	app.writeSolanaJoin(c, signer, league, route, w, application.VoucherExpiresAt, referrer, application.VoucherReferralBps, create)
}

// writeSolanaJoin signs the join voucher and answers with it and the transaction
// that carries it. create is solanaJoinAccountCreate's answer.
func (app *App) writeSolanaJoin(c *gin.Context, signer *solanavoucher.Signer, league models.League, route chainRoute, w joinWallet, expiresAt time.Time, referrer solanaprogram.PublicKey, bps uint16, create *solanatx.Instruction) {
	fee := entryFeeToTokenAmount(int64(league.EntryFee), solanaPaymentDecimals)
	voucher, err := signer.Join(solanavoucher.JoinRequest{
		Wallet: solanaprogram.PublicKey(w.bytes), League: solanaprogram.PublicKey(route.reference), EntryFee: fee.Uint64(),
		ExpiresAt: expiresAt, Referrer: referrer, ReferralBPS: bps,
	})
	if err != nil {
		c.Error(err)
		return
	}
	transaction, err := app.solanaJoinTransaction(c.Request.Context(), route, w, voucher, create)
	if err != nil {
		app.respondSolanaJoinReadError(c, league, err)
		return
	}
	deployment := route.deployment
	c.JSON(http.StatusOK, apimodels.VoucherResponse{
		Voucher: solanaVoucherBody(voucher, fee.Uint64(), expiresAt, referrer, bps, nil), Encoding: encodingSolana, Chain: route.chain.key, DeploymentID: &deployment,
		Transaction: &transaction,
	})
}

// resolveSolanaReferral returns the referrer's verified Solana wallet and share.
// A referrer with no verified Solana wallet gets no on-chain share; the
// attribution stays in users.referrer_user_id (docs/DECISIONS.md 2026-09-23 #10).
func (app *App) resolveSolanaReferral(ctx context.Context, referee models.User, w joinWallet) (solanaprogram.PublicKey, uint16) {
	if referee.ReferrerUserID == nil {
		return solanaprogram.PublicKey{}, 0
	}
	referrer, err := app.store.User().GetByPrivyID(ctx, *referee.ReferrerUserID)
	if err != nil {
		return solanaprogram.PublicKey{}, 0
	}
	count, err := app.store.Referral().CountReferees(ctx, referrer.PrivyUserID)
	if err != nil {
		return solanaprogram.PublicKey{}, 0
	}
	bps := referral.SplitBps(badges.UserIsPro(referrer), referrer.IsInfluencerReferrer, count)
	if bps == 0 || bps > solanavoucher.MaxReferralBPS {
		return solanaprogram.PublicKey{}, 0
	}
	cs := app.chainStore()
	wallets, err := cs.VerifiedChainWallets(ctx, referrer.PrivyUserID, uint8(chainidentity.FamilySolana))
	if err == nil && len(wallets) == 0 {
		wallets, _ = app.privySolanaWallets(ctx, cs, referrer.PrivyUserID)
	}
	if err != nil || len(wallets) == 0 || len(wallets[0]) != 32 {
		return solanaprogram.PublicKey{}, 0
	}
	own, err := cs.VerifiedChainWallets(ctx, referee.PrivyUserID, uint8(chainidentity.FamilySolana))
	if err != nil {
		return solanaprogram.PublicKey{}, 0
	}
	for _, address := range append(own, w.bytes) {
		if string(address) == string(wallets[0]) {
			return solanaprogram.PublicKey{}, 0
		}
	}
	return solanaprogram.PublicKey(wallets[0]), bps
}

// solanaVoucherBody is the wire form of a Solana voucher. The client places
// the verification instruction immediately before the create or join.
func solanaVoucherBody(v solanavoucher.Voucher, amount uint64, expiresAt time.Time, referrer solanaprogram.PublicKey, bps uint16, uuidValue *uuid.UUID) apimodels.SolanaVoucher {
	body := apimodels.SolanaVoucher{
		League:      solanatx.PublicKey(v.League).String(),
		Signer:      solanatx.PublicKey(v.Signer).String(),
		Message:     base64.StdEncoding.EncodeToString(v.Message),
		Signature:   solanatx.EncodeBase58(v.Signature[:]),
		Amount:      strconv.FormatUint(amount, 10),
		ExpiresAt:   expiresAt.Unix(),
		ReferralBps: bps,
		Verification: apimodels.SolanaInstruction{
			Program: solanatx.PublicKey(v.Verification.Program).String(),
			Data:    base64.StdEncoding.EncodeToString(v.Verification.Data),
		},
	}
	if referrer != (solanaprogram.PublicKey{}) {
		body.Referrer = solanatx.PublicKey(referrer).String()
	}
	if uuidValue != nil {
		body.UUID = uuidValue.String()
	}
	return body
}

// HandleGetLeagueApplication reports the caller's application state in a
// deployment-bound league: provisional while a voucher may still land, final
// once the chain records the membership, failed when no voucher can land any
// more (see applicationState).
func (app *App) HandleGetLeagueApplication(c *gin.Context) {
	user := c.MustGet("user").(models.User)
	leagueID, ok := parseLeagueID(c)
	if !ok {
		return
	}
	cs := app.chainStore()
	if cs == nil {
		c.JSON(http.StatusNotFound, gin.H{"error": "No application"})
		return
	}
	ctx := c.Request.Context()
	application, err := cs.LeagueApplicationOf(ctx, leagueID, user.PrivyUserID)
	if app.store.IsErrNotFound(err) {
		c.JSON(http.StatusNotFound, gin.H{"error": "No application"})
		return
	}
	if err != nil {
		c.Error(err)
		return
	}
	league, err := app.store.League().GetByID(ctx, leagueID, nil)
	if err != nil {
		c.Error(fmt.Errorf("league of application %s: %v", application.ID, err))
		return
	}
	chain, known := app.deploymentOf(ctx, application.DeploymentID)
	family := chain.family
	w, valid := parseJoinWallet(family, application.WalletAddress)
	if !known || !valid {
		c.Error(fmt.Errorf("application %s has an unreadable deployment or wallet", application.ID))
		return
	}
	state, err := app.applicationState(ctx, family, application, league.NativeLeagueReference, w)
	if err != nil {
		c.Error(err)
		return
	}
	c.JSON(http.StatusOK, apimodels.LeagueApplicationResponse{
		State: state, Chain: chain.key, ChainName: chain.name, DeploymentID: application.DeploymentID,
		WalletAddress: application.WalletAddress, ApplicationID: "0x" + hex.EncodeToString(application.ApplicationID),
		VoucherExpiresAt: application.VoucherExpiresAt,
	})
}

// solanaCreateDeployment resolves the Solana deployment a create request names.
func (app *App) solanaCreateDeployment(id string) (solanaprogram.Deployment, *solanavoucher.Signer, bool) {
	if app.chains == nil {
		return solanaprogram.Deployment{}, nil, false
	}
	deployment, known := app.chains.config.SolanaDeployments[id]
	signer, signs := app.chains.config.SolanaSigners[id]
	return deployment, signer, known && signs
}

// signSolanaCreate signs a create voucher for a pending Solana league. The
// league's settlement eligibility is its enrollment end: applications close
// then, and the funding snapshot freezes before the first round.
func signSolanaCreate(signer *solanavoucher.Signer, pending models.PendingLeague, creator joinWallet) (solanavoucher.Voucher, apimodels.SolanaVoucher, error) {
	expiresAt := time.Now().Add(solanaVoucherLifetime)
	fee := entryFeeToTokenAmount(int64(pending.EntryFee), solanaPaymentDecimals)
	voucher, err := signer.Create(solanavoucher.CreateRequest{
		Creator: solanaprogram.PublicKey(creator.bytes), UUID: [16]byte(pending.ID), EntryFee: fee.Uint64(),
		SettlementEligibleAt: pending.EnrollmentEnd, ExpiresAt: expiresAt,
	})
	if err != nil {
		return solanavoucher.Voucher{}, apimodels.SolanaVoucher{}, err
	}
	id := pending.ID
	return voucher, solanaVoucherBody(voucher, fee.Uint64(), expiresAt, solanaprogram.PublicKey{}, 0, &id), nil
}

// solanaCreate is a create request bound to a Solana deployment.
type solanaCreate struct {
	deployment solanaprogram.Deployment
	signer     *solanavoucher.Signer
	creator    joinWallet
}

// bind gives the pending league its UUID now, because the League account
// address derives from it and is the league's native reference.
func (s *solanaCreate) bind(pending *models.PendingLeague) error {
	pending.ID = uuid.New()
	league := s.deployment.League([16]byte(pending.ID))
	id, mode, creator := string(s.deployment.ID), models.SettlementModeMerkle, s.creator.text
	pending.DeploymentID, pending.NativeLeagueReference, pending.SettlementMode = &id, league[:], &mode
	pending.CreatorWallet = &creator
	return nil
}

// solanaCreateTarget reads the optional deployment of a create request. It
// returns nil for the Base deployment and writes the error response when ok is
// false.
func (app *App) solanaCreateTarget(c *gin.Context, request apimodels.CreateLeagueRequest) (*solanaCreate, bool) {
	if request.DeploymentID == nil || (app.chains != nil && *request.DeploymentID == app.chains.config.BaseDeployment) {
		return nil, true
	}
	deployment, signer, ok := app.solanaCreateDeployment(*request.DeploymentID)
	if !ok {
		c.JSON(http.StatusBadRequest, gin.H{"error": "deployment_id names no deployment this server creates leagues on"})
		return nil, false
	}
	if !app.chains.config.PrizeFilesConfigured || !app.chains.config.SolanaSettlementAuthority {
		c.JSON(http.StatusServiceUnavailable, gin.H{"error": "Solana league creation is unavailable while settlement publishing is not configured"})
		return nil, false
	}
	creator, valid := parseJoinWallet(chainidentity.FamilySolana, request.WalletAddress)
	if !valid {
		c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid wallet address"})
		return nil, false
	}
	return &solanaCreate{deployment: deployment, signer: signer, creator: creator}, true
}

// replaySolanaCreate re-signs the create voucher of the caller's pending Solana
// league. The League account derived from the UUID guards a second create, so a
// fresh voucher is safe. The wallet must be the caller's own, and the one the
// league was created with.
func (app *App) replaySolanaCreate(c *gin.Context, user models.User, pending models.PendingLeague, solana *solanaCreate) {
	if solana == nil || pending.DeploymentID == nil || *pending.DeploymentID != string(solana.deployment.ID) {
		c.JSON(http.StatusConflict, gin.H{"error": "This league is already pending on another chain"})
		return
	}
	if time.Since(pending.CreatedAt) > solanavoucher.CreateSigningWindow {
		c.JSON(http.StatusConflict, gin.H{"error": "This league's create window has closed; create it again once the pending league is released"})
		return
	}
	if !app.requireChainWalletOwnership(c, user, chainidentity.FamilySolana, solana.creator) {
		return
	}
	// A second wallet of the same account would get a voucher naming a second
	// creator for one League account.
	creator, err := app.store.PendingLeague().BindCreatorWallet(c.Request.Context(), pending.ID, solana.creator.text)
	if err != nil {
		c.Error(err)
		return
	}
	if creator != solana.creator.text {
		c.JSON(http.StatusConflict, gin.H{"error": "This league is pending under another wallet. Create it again from the wallet that started it."})
		return
	}
	app.respondSolanaCreate(c, http.StatusOK, pending, solana)
}

func (app *App) respondSolanaCreate(c *gin.Context, status int, pending models.PendingLeague, solana *solanaCreate) {
	signed, voucher, err := signSolanaCreate(solana.signer, pending, solana.creator)
	if err != nil {
		c.Error(err)
		return
	}
	deployment := string(solana.deployment.ID)
	chain, _ := app.deploymentOf(c.Request.Context(), deployment)
	transaction := app.solanaCreateTransaction(chain.key, solana.deployment, solana.creator, signed)
	c.JSON(status, apimodels.VoucherResponse{
		Voucher: voucher, LeagueID: &pending.ID, Encoding: encodingSolana, Chain: chain.key, DeploymentID: &deployment,
		Transaction: &transaction,
	})
}

// bindCreateDeployment names the deployment a new custom league is created on:
// the Solana deployment of the request, or this server's Base deployment.
func (app *App) bindCreateDeployment(pending *models.PendingLeague, solana *solanaCreate) error {
	if solana != nil {
		return solana.bind(pending)
	}
	if app.chains != nil && app.chains.config.BaseDeployment != "" {
		base := app.chains.config.BaseDeployment
		pending.DeploymentID = &base
	}
	mode := models.SettlementModeLegacy
	if app.chains != nil && app.chains.config.BaseMerkle && app.chains.config.BaseMerklePublishing {
		mode = models.SettlementModeMerkle
	}
	pending.SettlementMode = &mode
	return nil
}

// createsMerkle reports whether a Base pending league is created with
// createLeagueV2. A row from before settlement_mode existed was signed as legacy.
func createsMerkle(pending models.PendingLeague) bool {
	return pending.SettlementMode != nil && *pending.SettlementMode == models.SettlementModeMerkle
}

// applyDevLegacySettlement creates a dev stack's Base league with the legacy
// createLeague when the request asks, so the local suites still reach the
// legacy settle and claim paths.
func (app *App) applyDevLegacySettlement(pending *models.PendingLeague, request apimodels.CreateLeagueRequest, solana *solanaCreate) {
	if request.DevLegacySettlement && app.DevAPI && solana == nil {
		legacy := models.SettlementModeLegacy
		pending.SettlementMode = &legacy
	}
}

// replayBaseCreate answers a create replay with the stored voucher. A Merkle
// voucher's settlement fields are not stored; they derive from the pending row
// exactly as issueBaseCreateVoucher signed them, so the rebuilt voucher hashes
// to the stored digest.
func (app *App) replayBaseCreate(ctx context.Context, row models.Voucher, pending models.PendingLeague) apimodels.VoucherResponse {
	pendingID := [16]byte(pending.ID)
	legacy := signedVoucherFromRow(row, new(big.Int).SetBytes(pendingID[:]).String())
	if !createsMerkle(pending) {
		return apimodels.VoucherResponse{Voucher: legacy, LeagueID: &pending.ID}
	}
	voucher := &gateway.SignedVoucherV2{
		Caller: common.HexToAddress(legacy.Caller).Hex(), LeagueID: legacy.LeagueID, FunctionSelector: legacy.FunctionSelector,
		Nonce: legacy.Nonce, Deadline: legacy.Deadline, ExpectedValue: legacy.ExpectedValue, InitialPrizepool: "0",
		Referrer: common.Address{}.Hex(), ReferralBps: "0", SettlementEligibleAt: strconv.FormatInt(pending.EnrollmentEnd.Unix(), 10),
		Digest: legacy.Digest, Signature: legacy.Signature,
	}
	response := apimodels.VoucherResponse{Voucher: voucher, LeagueID: &pending.ID, Encoding: encodingEVM}
	if app.chains != nil {
		deployment := app.chains.config.BaseDeployment
		chain, _ := app.deploymentOf(ctx, deployment)
		response.Chain, response.DeploymentID = chain.key, &deployment
	}
	return response
}
