package handlers

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5/pgconn"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/coingecko"
	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/settlement"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanavoucher"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/xfollow"
)

const solanaJoinWallet = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY"

// fakeChainStore holds one Solana league's chain-side rows.
type fakeChainStore struct {
	ChainStore

	// creates counts Solana league creates per user and UTC day.
	creates map[string]int

	deployment  string
	application *models.LeagueApplication
	finalized   bool
	through     *time.Time
	// onThrough runs inside the watermark read, to stage a reader commit
	// between the API's two reads.
	onThrough func()
	wallet    []byte
	recorded  [][]byte
	synced    [][][]byte
	// sponsored is the solana_sponsored_token_accounts row of each wallet.
	sponsored map[string]*models.SolanaSponsoredTokenAccount
}

// testDevnetChain is the chain key of the Solana cluster the fake deployment runs on.
const testDevnetChain = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"

func (f *fakeChainStore) ChainDeployments(context.Context) (map[string]models.ChainDeployment, error) {
	network, err := chainidentity.SolanaNetworkIdentity("EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG")
	if err != nil {
		return nil, err
	}
	return map[string]models.ChainDeployment{f.deployment: {ID: f.deployment, Family: uint8(chainidentity.FamilySolana), NetworkIdentity: network[:]}}, nil
}

func (f *fakeChainStore) ClaimLeagueApplication(_ context.Context, row models.LeagueApplication) (models.LeagueApplication, error) {
	if f.application == nil {
		row.ID = uuid.New()
		f.application = &row
	}
	return *f.application, nil
}

func (f *fakeChainStore) SetLeagueApplicationExpiry(_ context.Context, _ uuid.UUID, expiresAt time.Time) error {
	f.application.VoucherExpiresAt = expiresAt
	return nil
}

func (f *fakeChainStore) ReplaceLeagueApplicationVoucher(_ context.Context, _ uuid.UUID, previous, next time.Time, referrer []byte, bps uint16) (bool, error) {
	if !f.application.VoucherExpiresAt.Equal(previous) {
		return false, nil
	}
	f.application.VoucherExpiresAt, f.application.VoucherReferrer, f.application.VoucherReferralBps = next, referrer, bps
	return true, nil
}

func (f *fakeChainStore) TakeSolanaLeagueCreate(_ context.Context, userID models.UserID, day time.Time, limit int) (bool, error) {
	if f.creates == nil {
		f.creates = map[string]int{}
	}
	key := userID + "|" + day.UTC().Format(time.DateOnly)
	if f.creates[key] >= limit {
		return false, nil
	}
	f.creates[key]++
	return true, nil
}

func (f *fakeChainStore) ReleaseSolanaLeagueCreate(_ context.Context, userID models.UserID, day time.Time) error {
	if key := userID + "|" + day.UTC().Format(time.DateOnly); f.creates[key] > 0 {
		f.creates[key]--
	}
	return nil
}

// TakeSolanaTokenAccountCreate follows the gorm store's statement.
func (f *fakeChainStore) TakeSolanaTokenAccountCreate(_ context.Context, deployment, wallet string, league models.LeagueID, offeredUntil, freeBefore time.Time) (bool, bool, error) {
	if f.sponsored == nil {
		f.sponsored = map[string]*models.SolanaSponsoredTokenAccount{}
	}
	row, ok := f.sponsored[wallet]
	if !ok {
		f.sponsored[wallet] = &models.SolanaSponsoredTokenAccount{DeploymentID: deployment, WalletAddress: wallet, LeagueID: league, OfferedUntil: offeredUntil}
		return true, false, nil
	}
	if row.Landed || (row.LeagueID != league && !row.OfferedUntil.Before(freeBefore)) {
		return false, row.Landed, nil
	}
	row.LeagueID = league
	if offeredUntil.After(row.OfferedUntil) {
		row.OfferedUntil = offeredUntil
	}
	return true, false, nil
}

func (f *fakeChainStore) LeagueApplicationOf(context.Context, models.LeagueID, models.UserID) (models.LeagueApplication, error) {
	if f.application == nil {
		return models.LeagueApplication{}, errMembershipNotFound
	}
	return *f.application, nil
}

func (f *fakeChainStore) VerifiedChainWallets(context.Context, models.UserID, uint8) ([][]byte, error) {
	return [][]byte{f.wallet}, nil
}

func (f *fakeChainStore) UserLeagueApplications(context.Context, models.UserID) ([]models.LeagueApplication, error) {
	return nil, nil
}

func (f *fakeChainStore) RecordVerifiedChainWallet(_ context.Context, _ models.UserID, _ uint8, address []byte, _ string) error {
	f.recorded = append(f.recorded, address)
	return nil
}

func (f *fakeChainStore) SyncPrivyChainWallets(_ context.Context, _ models.UserID, _ uint8, listed [][]byte) error {
	f.synced = append(f.synced, listed)
	return nil
}

func (f *fakeChainStore) MembershipFinalized(context.Context, uint8, string, []byte, []byte) (bool, error) {
	return f.finalized, nil
}

func (f *fakeChainStore) DeploymentProcessedThrough(context.Context, string) (*time.Time, error) {
	if f.onThrough != nil {
		f.onThrough()
	}
	return f.through, nil
}

// solanaPendingRepo answers the pending-participation reads of a repeat join.
type solanaPendingRepo struct {
	*fakeMembershipPendingParticipantRepo
}

func (r solanaPendingRepo) Exists(context.Context, models.LeagueID, models.UserID) (bool, error) {
	return r.createCalled, nil
}

func (r solanaPendingRepo) GetByLeagueAndUser(context.Context, models.LeagueID, models.UserID) (models.PendingLeagueParticipant, error) {
	return r.createdRow, nil
}

func (r solanaPendingRepo) DeleteOnWallet(_ context.Context, _ models.LeagueID, _ models.UserID, wallet string) error {
	if wallet != r.createdRow.WalletAddress {
		return nil
	}
	r.createCalled = false
	r.deleted++
	return nil
}

type solanaJoinStore struct {
	*fakeMembershipStore
	pending solanaPendingRepo
}

func (s solanaJoinStore) PendingLeagueParticipant() store.PendingLeagueParticipantRepo {
	return s.pending
}

type solanaHarness struct {
	engine     *gin.Engine
	app        *App
	leagues    *fakeMembershipLeagueRepo
	chain      *fakeChainStore
	pending    *fakeMembershipPendingParticipantRepo
	league     models.League
	deployment solanaprogram.Deployment
	// transaction is the join transaction of the last 200 answer.
	transaction *apimodels.SolanaTransactionRequest
	// tokenAccount is the joining wallet's token account on chain.
	tokenAccount *solanaTokenAccountState
}

// solanaTokenAccountState is the joining wallet's token account as the fake
// RPC serves it: account nil means none.
type solanaTokenAccountState struct {
	account any
	// down makes the RPC refuse every account read.
	down bool
}

const testLookupTable = "AddressLookupTab1e1111111111111111111111111"

// newSolanaHarness serves a Solana league promoted from its pending row, the
// way the scheduler's mirror promotes it.
func newSolanaHarness(t *testing.T, eligibleAt time.Time) solanaHarness {
	t.Helper()
	gin.SetMode(gin.TestMode)
	key := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, 32))
	id, err := chainidentity.DeploymentIDFromDomain(settlement.Hash{9})
	if err != nil {
		t.Fatal(err)
	}
	deployment := solanaprogram.Deployment{
		ID: id, Domain: [32]byte{9}, Program: solanatx.MustPublicKey("3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut"),
		Config: solanaprogram.PublicKey{2}, PaymentMint: solanaprogram.PublicKey{3}, TokenProgram: solanatx.TokenProgram,
		TreasuryVault: solanaprogram.PublicKey{5}, FeeDestination: solanaprogram.PublicKey{6}, VoucherSigner: solanatx.PublicKeyOf(key),
		ProtocolFeeBPS: 500, StartSlot: 1,
	}
	signer, err := solanavoucher.NewSigner(deployment, key)
	if err != nil {
		t.Fatal(err)
	}
	pendingID := uuid.New()
	address := deployment.League([16]byte(pendingID))
	deploymentID := string(id)
	now := time.Now()
	league := models.PendingLeague{
		ID: pendingID, Name: "Solana League", EnrollmentStart: now.Add(-time.Hour), EnrollmentEnd: eligibleAt,
		StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour), EntryFee: 500, SupportedCoins: membershipSupportedCoins,
		LeagueType: "custom", DeploymentID: &deploymentID, NativeLeagueReference: address[:],
	}.ToLeague(nil, nil)

	wallet, _ := parseJoinWallet(chainidentity.FamilySolana, solanaJoinWallet)
	chain := &fakeChainStore{deployment: deploymentID, wallet: wallet.bytes}
	base := &fakeMembershipStore{
		leagueRepo:             &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo:  &fakeMembershipLeagueParticipantRepo{},
		pendingParticipantRepo: &fakeMembershipPendingParticipantRepo{},
	}
	account := sponsorLeagueAccount(deployment, solanaprogram.LeagueOpen, uint64(eligibleAt.Unix()))
	tokenAccount := &solanaTokenAccountState{}
	walletTokenAccount := deployment.TokenAccount(solanatx.PublicKey(wallet.bytes)).String()
	rpc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Method string            `json:"method"`
			Params []json.RawMessage `json:"params"`
		}
		var keys []string
		if json.NewDecoder(r.Body).Decode(&request) != nil || len(request.Params) == 0 {
			t.Errorf("malformed RPC request")
		}
		if tokenAccount.down {
			_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": 1, "error": map[string]any{"code": -32005, "message": "node is unhealthy"}})
			return
		}
		_ = json.Unmarshal(request.Params[0], &keys)
		values := make([]any, len(keys))
		for i, key := range keys {
			if key == walletTokenAccount {
				values[i] = tokenAccount.account
				continue
			}
			values[i] = map[string]any{"owner": solanatx.PublicKey(deployment.Program).String(), "lamports": 1, "data": []string{base64.StdEncoding.EncodeToString(account), "base64"}}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"context": map[string]any{"slot": 1}, "value": values}})
	}))
	t.Cleanup(rpc.Close)
	rpcClient, err := solanatx.NewRPC(rpc.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	app := &App{store: solanaJoinStore{fakeMembershipStore: base, pending: solanaPendingRepo{base.pendingParticipantRepo}}}
	app.ConfigureChains(ChainConfig{
		Store: chain, SolanaSigners: map[string]*solanavoucher.Signer{deploymentID: signer},
		SolanaDeployments: map[string]solanaprogram.Deployment{deploymentID: deployment},
		SolanaRPC:         rpcClient, SolanaLookupTables: map[string][]string{deploymentID: {testLookupTable}},
	})
	user := models.User{PrivyUserID: "did:privy:solana-joiner", XP: FreeLeagueMinXP}
	injectUser := func(c *gin.Context) {
		c.Set("user", user)
		c.Next()
	}
	engine := gin.New()
	engine.POST("/leagues/:league_id/join", injectUser, app.HandleJoinLeague)
	engine.GET("/leagues/:league_id/application", injectUser, app.HandleGetLeagueApplication)
	return solanaHarness{engine: engine, app: app, leagues: base.leagueRepo, chain: chain, pending: base.pendingParticipantRepo, league: league, deployment: deployment, tokenAccount: tokenAccount}
}

func TestSolanaJoinAllowedPendingCarriesDiscordID(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	guildID := "12345678901234567"
	h.league.DiscordGuildID = &guildID
	base := h.app.store.(solanaJoinStore)
	base.leagueRepo.league.DiscordGuildID = &guildID
	discordID := snowflakeAt(time.Now().Add(-365 * 24 * time.Hour))
	mock := &privy.MockResolver{}
	mock.SetDiscordUserID("did:privy:solana-joiner", discordID)
	h.app.PrivyDiscord = mock
	h.app.ConfigureDiscordEligibility(&eligibilityMembers{member: discord.Member{}}, 30)
	if code, _ := h.join(t); code != http.StatusOK {
		t.Fatalf("join status = %d", code)
	}
	if got := h.pending.createdRow.DiscordUserID; got == nil || *got != discordID {
		t.Fatalf("pending DiscordUserID = %v, want %s", got, discordID)
	}
}

func TestSolanaJoinDiscordRefusalCreatesNoApplicationOrPendingRow(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	guildID := "12345678901234567"
	h.league.DiscordGuildID = &guildID
	base := h.app.store.(solanaJoinStore)
	base.leagueRepo.league.DiscordGuildID = &guildID
	mock := &privy.MockResolver{}
	mock.SetDiscordUserID("did:privy:solana-joiner", snowflakeAt(time.Now().Add(-time.Hour)))
	h.app.PrivyDiscord = mock
	h.app.ConfigureDiscordEligibility(&eligibilityMembers{member: discord.Member{}}, 30)
	if code, _ := h.join(t); code != http.StatusForbidden {
		t.Fatalf("join status = %d, want 403", code)
	}
	if h.pending.createCalled || h.chain.application != nil {
		t.Fatalf("refused join wrote pending=%v application=%v", h.pending.createCalled, h.chain.application)
	}
}

func TestSolanaJoinMapsOnlyDiscordUniqueViolationToDiscordRefusal(t *testing.T) {
	for _, tc := range []struct {
		name       string
		constraint string
		want       int
	}{
		{name: "Discord index", constraint: "idx_pending_league_participants_discord_user", want: http.StatusForbidden},
		{name: "primary key", constraint: "pending_league_participants_pkey", want: http.StatusConflict},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newSolanaHarness(t, time.Now().Add(time.Hour))
			guildID := "12345678901234567"
			h.league.DiscordGuildID = &guildID
			base := h.app.store.(solanaJoinStore)
			base.leagueRepo.league = h.league
			discordID := snowflakeAt(time.Now().Add(-365 * 24 * time.Hour))
			resolver := &privy.MockResolver{}
			resolver.SetDiscordUserID("did:privy:solana-joiner", discordID)
			h.app.PrivyDiscord = resolver
			h.app.ConfigureDiscordEligibility(&eligibilityMembers{member: discord.Member{}}, 30)
			h.pending.createFn = func(models.PendingLeagueParticipant) error {
				return &pgconn.PgError{Code: pgerrcode.UniqueViolation, ConstraintName: tc.constraint}
			}
			if code, _ := h.join(t); code != tc.want {
				t.Fatalf("join = %d, want %d", code, tc.want)
			}
		})
	}
}

func TestSolanaJoinDiscordPendingReplayRechecksGate(t *testing.T) {
	oldID := snowflakeAt(time.Now().Add(-365 * 24 * time.Hour))
	roleID := "22345678901234567"
	for _, tc := range []struct {
		name   string
		mutate func(*solanaHarness)
		want   int
	}{
		{name: "unlinked", mutate: func(h *solanaHarness) {
			h.app.PrivyDiscord = &privy.MockResolver{}
		}, want: http.StatusForbidden},
		{name: "left guild", mutate: func(h *solanaHarness) {
			h.app.ConfigureDiscordEligibility(&eligibilityMembers{err: discord.ErrNotMember}, 30)
		}, want: http.StatusForbidden},
		{name: "lost role", mutate: func(h *solanaHarness) {
			h.app.ConfigureDiscordEligibility(&eligibilityMembers{member: discord.Member{}}, 30)
		}, want: http.StatusForbidden},
		{name: "Discord unavailable", mutate: func(h *solanaHarness) {
			h.app.ConfigureDiscordEligibility(&eligibilityMembers{err: discord.ErrUnavailable}, 30)
		}, want: http.StatusServiceUnavailable},
		{name: "still eligible", mutate: func(h *solanaHarness) {}, want: http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newSolanaHarness(t, time.Now().Add(time.Hour))
			guildID := "12345678901234567"
			h.league.DiscordGuildID, h.league.DiscordRoleIDs = &guildID, []string{roleID}
			base := h.app.store.(solanaJoinStore)
			base.leagueRepo.league = h.league
			resolver := &privy.MockResolver{}
			resolver.SetDiscordUserID("did:privy:solana-joiner", oldID)
			h.app.PrivyDiscord = resolver
			h.app.ConfigureDiscordEligibility(&eligibilityMembers{member: discord.Member{Roles: []string{roleID}}}, 30)
			if code, _ := h.join(t); code != http.StatusOK {
				t.Fatalf("initial join = %d", code)
			}
			tc.mutate(&h)
			if code, _ := h.join(t); code != tc.want {
				t.Fatalf("replay = %d, want %d", code, tc.want)
			}
		})
	}
}

func TestSolanaJoinMainParticipantGetsConflictBeforeDiscordGate(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	guildID := "12345678901234567"
	h.league.DiscordGuildID = &guildID
	base := h.app.store.(solanaJoinStore)
	base.leagueRepo.league = h.league
	base.leagueParticipantRepo.exists = true
	h.app.PrivyDiscord = &eligibilityDiscordIDs{err: errors.New("privy down")}
	h.app.ConfigureDiscordEligibility(&eligibilityMembers{}, 30)
	if code, _ := h.join(t); code != http.StatusConflict {
		t.Fatalf("join = %d, want 409", code)
	}
}

func (h *solanaHarness) join(t *testing.T) (int, apimodels.SolanaVoucher) {
	t.Helper()
	rec := doJoinLeague(h.engine, h.league.ID, joinRequestBody(t, solanaJoinWallet, membershipCaptain, membershipPlayers))
	var body struct {
		Voucher     apimodels.SolanaVoucher             `json:"voucher"`
		Encoding    string                              `json:"encoding"`
		Chain       string                              `json:"chain"`
		Transaction *apimodels.SolanaTransactionRequest `json:"transaction"`
	}
	if rec.Code != http.StatusOK {
		t.Logf("join = %d %s", rec.Code, rec.Body.String())
		return rec.Code, body.Voucher
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil || body.Encoding != encodingSolana || body.Chain != testDevnetChain {
		t.Fatalf("join response %s: %v", rec.Body.String(), err)
	}
	h.transaction = body.Transaction
	return rec.Code, body.Voucher
}

func (h solanaHarness) get(t *testing.T, path string, into any) int {
	t.Helper()
	rec := httptest.NewRecorder()
	h.engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/leagues/"+h.league.ID.String()+path, nil))
	if rec.Code == http.StatusOK {
		if err := json.Unmarshal(rec.Body.Bytes(), into); err != nil {
			t.Fatal(err)
		}
	}
	return rec.Code
}

// The event reader matches a join to a pending team by wallet, so a refused
// request leaves no team on a wallet another account's application holds.
func TestSolanaJoinRefusedForAnotherAccountsApplicationLeavesNoPendingTeam(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	h.chain.application = &models.LeagueApplication{ID: uuid.New(), UserID: "did:privy:other-account", VoucherExpiresAt: noVoucher}
	if code, _ := h.join(t); code != http.StatusConflict {
		t.Fatalf("a join on a wallet another account applied with = %d, want 409", code)
	}
	if h.pending.createCalled || h.pending.deleted != 1 {
		t.Fatalf("pending team after the refusal: kept %v, deleted %d times", h.pending.createCalled, h.pending.deleted)
	}
}

// The program keeps no join nonce, so a second live voucher for one membership
// could pay twice. While the first can land, a repeat request gets the same
// voucher; a new one needs the first provably failed.
func TestSolanaJoinSignsNoSecondVoucherWhileTheFirstCanLand(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	code, first := h.join(t)
	if code != http.StatusOK || h.chain.application == nil || first.ExpiresAt != h.chain.application.VoucherExpiresAt.Unix() {
		t.Fatalf("first join = %d, expiry %d, stored %v", code, first.ExpiresAt, h.chain.application.VoucherExpiresAt)
	}
	code, repeat := h.join(t)
	if code != http.StatusOK || repeat.Signature != first.Signature || repeat.Message != first.Message {
		t.Fatalf("a repeat join while the voucher can land = %d, same voucher %v", code, repeat.Signature == first.Signature)
	}
	expiry := time.Now().Add(-time.Hour)
	h.chain.application.VoucherExpiresAt = expiry
	if code, _ := h.join(t); code != http.StatusConflict {
		t.Fatalf("a join while the expired voucher can still be read = %d, want 409", code)
	}
	// A stopped or lagging reader: long past expiry on the wall clock, but the
	// join may have landed in a slot nothing has read.
	lagging := expiry
	h.chain.through = &lagging
	if code, _ := h.join(t); code != http.StatusConflict {
		t.Fatalf("a join while the reader lags behind the expiry = %d, want 409", code)
	}
	read := expiry.Add(solanavoucher.FinalityMargin + time.Second)
	h.chain.through = &read
	if code, _ := h.join(t); code != http.StatusOK {
		t.Fatalf("a join once the reader is past the expiry = %d, want 200", code)
	}
	h.chain.finalized = true
	if code, _ := h.join(t); code != http.StatusConflict {
		t.Fatalf("a join after the membership finalized = %d, want 409", code)
	}
}

// A voucher the cluster clock has passed cannot land, but it is not failed until
// the finality margin passes, so no new voucher is signed in between.
func TestSolanaJoinRefusesAReplayPastTheWallClockExpiry(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	if code, _ := h.join(t); code != http.StatusOK {
		t.Fatalf("join = %d", code)
	}
	h.chain.application.VoucherExpiresAt = time.Now().Add(-time.Second).Truncate(time.Second)
	if code, _ := h.join(t); code != http.StatusConflict {
		t.Fatalf("a replay past the expiry = %d, want 409", code)
	}
}

// A repeat request re-signs from the stored referral terms, so a referrer who
// changed in between does not produce a second, different voucher.
func TestSolanaJoinReplayKeepsTheStoredReferralTerms(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	if code, _ := h.join(t); code != http.StatusOK {
		t.Fatalf("join = %d", code)
	}
	referrer := solanatx.MustPublicKey("3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut")
	h.chain.application.VoucherReferrer, h.chain.application.VoucherReferralBps = referrer[:], 250
	code, voucher := h.join(t)
	if code != http.StatusOK || voucher.Referrer != referrer.String() || voucher.ReferralBps != 250 {
		t.Fatalf("replay = %d %+v, want the stored referral terms", code, voucher)
	}
}

// The join transaction carries the voucher's verification first and a
// join_league naming the League account's current ledger state.
func TestSolanaJoinReturnsTheTransactionThatCarriesTheVoucher(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	code, voucher := h.join(t)
	tx := h.transaction
	if code != http.StatusOK || tx == nil || tx.Encoding != encodingSolana || tx.From != solanaJoinWallet || tx.Chain != testDevnetChain ||
		tx.DeploymentID != string(h.deployment.ID) || len(tx.Instructions) != 3 || len(tx.LookupTables) != 1 || tx.LookupTables[0] != testLookupTable {
		t.Fatalf("join = %d, transaction %+v", code, tx)
	}
	wallet := solanatx.MustPublicKey(solanaJoinWallet)
	tokenAccount, err := solanatx.CreateAssociatedTokenAccount(wallet, wallet, h.deployment.PaymentMint, h.deployment.TokenProgram)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := mustJSON(t, tx.Instructions[0]), mustJSON(t, solanaInstructionBody(tokenAccount)); string(got) != string(want) {
		t.Fatalf("first instruction = %s, want the token account create %s", got, want)
	}
	if tx.Instructions[1].Program != voucher.Verification.Program || tx.Instructions[1].Data != voucher.Verification.Data || len(tx.Instructions[1].Accounts) != 0 {
		t.Fatalf("second instruction is not the verification: %+v", tx.Instructions[1])
	}
	join := h.deployment.JoinLeague(wallet, solanaprogram.PublicKey(h.league.NativeLeagueReference),
		solanaprogram.JoinArgs{Amount: 5_000_000, ExpiresAt: uint64(voucher.ExpiresAt)})
	if got, want := mustJSON(t, tx.Instructions[2]), mustJSON(t, solanaInstructionBody(join)); string(got) != string(want) {
		t.Fatalf("join_league = %s, want %s", got, want)
	}
}

// Gas sponsorship pays the rent of a created token account, and its owner
// keeps the rent on close, so the sponsor pays for each wallet's account once,
// by the API's own record (docs/DECISIONS.md, 2026-11-09).
func TestSolanaJoinCreatesTheTokenAccountOncePerWallet(t *testing.T) {
	wallet := solanatx.MustPublicKey(solanaJoinWallet)
	creates := func(t *testing.T, h solanaHarness, code int) {
		t.Helper()
		tx := h.transaction
		if code != http.StatusOK || tx == nil || len(tx.Instructions) != 3 || tx.Instructions[0].Program != solanatx.AssociatedTokenProgram.String() {
			t.Fatalf("join = %d, transaction %+v; want the create, the verification and the join", code, tx)
		}
	}
	t.Run("a usable account gets no create and no record", func(t *testing.T) {
		h := newSolanaHarness(t, time.Now().Add(time.Hour))
		h.tokenAccount.account = withdrawTokenAccount(h.deployment.PaymentMint, wallet, 0, 1)
		code, voucher := h.join(t)
		tx := h.transaction
		if code != http.StatusOK || tx == nil || len(tx.Instructions) != 2 || tx.Instructions[0].Program != voucher.Verification.Program {
			t.Fatalf("join = %d, transaction %+v; want the verification and the join only", code, tx)
		}
		if len(h.chain.sponsored) != 0 {
			t.Fatalf("a usable account wrote a record: %+v", h.chain.sponsored)
		}
	})
	t.Run("a wallet with no account and no record gets the create once", func(t *testing.T) {
		h := newSolanaHarness(t, time.Now().Add(time.Hour))
		code, voucher := h.join(t)
		creates(t, h, code)
		row := h.chain.sponsored[solanaJoinWallet]
		if row == nil || row.LeagueID != h.league.ID || row.OfferedUntil.Unix() != voucher.ExpiresAt || row.Landed {
			t.Fatalf("record = %+v, want this league's offer until %d", row, voucher.ExpiresAt)
		}
		// The replay of the same application gets the same create.
		code, _ = h.join(t)
		creates(t, h, code)
	})
	// Anyone can send SOL to the address, and the create still succeeds there.
	t.Run("a plain address that holds SOL gets the create", func(t *testing.T) {
		h := newSolanaHarness(t, time.Now().Add(time.Hour))
		h.tokenAccount.account = map[string]any{"owner": solanatx.SystemProgram.String(), "lamports": 5000, "data": []string{"", "base64"}}
		code, _ := h.join(t)
		creates(t, h, code)
	})
	t.Run("an offer the event reader passed unlanded frees the wallet", func(t *testing.T) {
		h := newSolanaHarness(t, time.Now().Add(time.Hour))
		ended := time.Now().Add(-time.Hour)
		read := ended.Add(solanavoucher.FinalityMargin + time.Second)
		h.chain.through = &read
		h.chain.sponsored = map[string]*models.SolanaSponsoredTokenAccount{solanaJoinWallet: {
			LeagueID: models.LeagueID(uuid.New()), OfferedUntil: ended,
		}}
		code, _ := h.join(t)
		creates(t, h, code)
		if row := h.chain.sponsored[solanaJoinWallet]; row.LeagueID != h.league.ID {
			t.Fatalf("record league = %s, want this league", row.LeagueID)
		}
	})
}

// Each refusal reserves no voucher the player cannot use.
func TestSolanaJoinRefusesTheCreate(t *testing.T) {
	wallet := solanatx.MustPublicKey(solanaJoinWallet)
	stranger := solanatx.PublicKey{9}
	ended := time.Now().Add(-time.Hour)
	for name, tc := range map[string]struct {
		account func(solanaprogram.Deployment) any
		record  *models.SolanaSponsoredTokenAccount
		through time.Time
		code    string
	}{
		"the sponsor paid and the account is gone": {
			record: &models.SolanaSponsoredTokenAccount{LeagueID: models.LeagueID(uuid.New()), Landed: true}, code: "solana_token_account_closed",
		},
		"another league's offer is still live": {
			record: &models.SolanaSponsoredTokenAccount{LeagueID: models.LeagueID(uuid.New()), OfferedUntil: time.Now().Add(time.Minute)}, code: "solana_token_account_pending",
		},
		// The offer's join can have landed in a slot the reader has not read.
		"an ended offer the event reader has not passed": {
			record:  &models.SolanaSponsoredTokenAccount{LeagueID: models.LeagueID(uuid.New()), OfferedUntil: ended},
			through: ended.Add(solanavoucher.FinalityMargin), code: "solana_token_account_pending",
		},
		"an ended offer before the reader's first pass": {
			record: &models.SolanaSponsoredTokenAccount{LeagueID: models.LeagueID(uuid.New()), OfferedUntil: ended}, code: "solana_token_account_pending",
		},
		"an account another wallet owns": {
			account: func(d solanaprogram.Deployment) any { return withdrawTokenAccount(d.PaymentMint, stranger, 0, 1) }, code: "solana_token_account_unusable",
		},
		"a frozen account": {
			account: func(d solanaprogram.Deployment) any { return withdrawTokenAccount(d.PaymentMint, wallet, 0, 2) }, code: "solana_token_account_unusable",
		},
		"an account of another program": {
			account: func(solanaprogram.Deployment) any {
				return map[string]any{"owner": solanatx.PublicKey{8}.String(), "lamports": 5000, "data": []string{"", "base64"}}
			}, code: "solana_token_account_unusable",
		},
	} {
		t.Run(name, func(t *testing.T) {
			h := newSolanaHarness(t, time.Now().Add(time.Hour))
			if tc.account != nil {
				h.tokenAccount.account = tc.account(h.deployment)
			}
			if tc.record != nil {
				h.chain.sponsored = map[string]*models.SolanaSponsoredTokenAccount{solanaJoinWallet: tc.record}
			}
			if !tc.through.IsZero() {
				h.chain.through = &tc.through
			}
			rec := doJoinLeague(h.engine, h.league.ID, joinRequestBody(t, solanaJoinWallet, membershipCaptain, membershipPlayers))
			if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), tc.code) {
				t.Fatalf("join = %d %s, want 409 %s", rec.Code, rec.Body, tc.code)
			}
			if application := h.chain.application; application != nil && application.VoucherExpiresAt.Unix() != 0 {
				t.Fatalf("a refused join reserved a voucher until %s", application.VoucherExpiresAt)
			}
			if tc.record == nil && len(h.chain.sponsored) != 0 {
				t.Fatalf("a refused join wrote a record: %+v", h.chain.sponsored)
			}
		})
	}
}

// An unreadable RPC answers 503, which a player can retry, and reserves no
// voucher.
func TestSolanaJoinAnswersUnavailableWhenTheRPCFails(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	h.tokenAccount.down = true
	rec := doJoinLeague(h.engine, h.league.ID, joinRequestBody(t, solanaJoinWallet, membershipCaptain, membershipPlayers))
	if rec.Code != http.StatusServiceUnavailable || strings.Contains(rec.Body.String(), "unhealthy") {
		t.Fatalf("join = %d %s, want 503 without the RPC's own words", rec.Code, rec.Body)
	}
}

func TestSolanaJoinVoucherExpiresNoLaterThanSettlementEligibility(t *testing.T) {
	eligibleAt := time.Now().Add(30 * time.Second)
	h := newSolanaHarness(t, eligibleAt)
	code, voucher := h.join(t)
	if code != http.StatusOK || voucher.ExpiresAt != eligibleAt.Unix() {
		t.Fatalf("join = %d, expiry %d, want the eligibility time %d", code, voucher.ExpiresAt, eligibleAt.Unix())
	}
}

// The reader commits a join before it advances the watermark, so a watermark
// read first means the membership read after it already sees that join.
func TestSolanaJoinSignsNoSecondVoucherWhenTheReaderCommitsMidRequest(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	if code, _ := h.join(t); code != http.StatusOK {
		t.Fatalf("first join = %d", code)
	}
	expiry := time.Now().Add(-time.Hour)
	h.chain.application.VoucherExpiresAt = expiry
	read := expiry.Add(solanavoucher.FinalityMargin + time.Second)
	h.chain.through = &read
	h.chain.onThrough = func() { h.chain.finalized = true }
	if code, _ := h.join(t); code != http.StatusConflict {
		t.Fatalf("a join whose payment finalized during the request = %d, want 409", code)
	}
	if !h.chain.application.VoucherExpiresAt.Equal(expiry) {
		t.Fatalf("voucher expiry moved to %v; a replacement voucher was signed", h.chain.application.VoucherExpiresAt)
	}
}

// Expiry is not failure: a voucher can land in a slot the event reader has not
// read yet, so failure waits until the reader is past the expiry and the margin.
func TestSolanaApplicationFailsOnlyOnceTheReaderIsPastItsExpiry(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	if code, _ := h.join(t); code != http.StatusOK {
		t.Fatalf("join = %d", code)
	}
	state := func() apimodels.ChainActionState {
		var body apimodels.LeagueApplicationResponse
		if code := h.get(t, "/application", &body); code != http.StatusOK || body.Chain != testDevnetChain {
			t.Fatalf("application = %d %+v", code, body)
		}
		return body.State
	}
	expiry := time.Now().Add(-time.Hour)
	h.chain.application.VoucherExpiresAt = expiry
	if got := state(); got != apimodels.ChainActionProvisional {
		t.Fatalf("state before the reader's first pass = %s", got)
	}
	stale := expiry.Add(solanavoucher.FinalityMargin)
	h.chain.through = &stale
	if got := state(); got != apimodels.ChainActionProvisional {
		t.Fatalf("state with the reader not past the margin = %s", got)
	}
	read := expiry.Add(solanavoucher.FinalityMargin + time.Second)
	h.chain.through = &read
	if got := state(); got != apimodels.ChainActionFailed {
		t.Fatalf("state with the reader past the margin = %s", got)
	}
	h.chain.finalized = true
	if got := state(); got != apimodels.ChainActionFinal {
		t.Fatalf("state with a confirmed membership = %s", got)
	}
}

// A create voucher is signed only inside the signing window, so the scheduler
// can bound when a pending Solana league's last voucher expires.
func TestSolanaCreateReplayRefusedAfterTheSigningWindow(t *testing.T) {
	gin.SetMode(gin.TestMode)
	id, err := chainidentity.DeploymentIDFromDomain(settlement.Hash{9})
	if err != nil {
		t.Fatal(err)
	}
	deployment := string(id)
	pending := models.PendingLeague{DeploymentID: &deployment, CreatedAt: time.Now().Add(-solanavoucher.CreateSigningWindow - time.Second)}
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	(&App{}).replaySolanaCreate(c, models.User{}, pending, &solanaCreate{deployment: solanaprogram.Deployment{ID: id}})
	if rec.Code != http.StatusConflict {
		t.Fatalf("replay after the signing window = %d, want 409", rec.Code)
	}
}

// A replay signs for the wallet the league was created with. Another wallet of
// the same account is refused, and a row from before the column binds the
// first replay's wallet.
func TestSolanaCreateReplaySignsOnlyForTheCreatorWallet(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	signer, err := solanavoucher.NewSigner(h.deployment, ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	deploymentID := string(h.deployment.ID)
	creator, _ := parseJoinWallet(chainidentity.FamilySolana, solanaJoinWallet)
	other := "4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T"
	for name, tc := range map[string]struct {
		stored *string
		want   int
		after  string
	}{
		"the creator wallet":           {stored: &creator.text, want: http.StatusOK, after: creator.text},
		"another wallet created it":    {stored: &other, want: http.StatusConflict, after: other},
		"a row from before the column": {stored: nil, want: http.StatusOK, after: creator.text},
	} {
		t.Run(name, func(t *testing.T) {
			var stored *string
			if tc.stored != nil {
				value := *tc.stored
				stored = &value
			}
			repo := &fakeMembershipPendingLeagueRepo{creatorWallet: stored}
			app := &App{store: &fakeMembershipStore{pendingLeagueRepo: repo}}
			app.ConfigureChains(ChainConfig{
				Store: h.chain, SolanaSigners: map[string]*solanavoucher.Signer{deploymentID: signer},
				SolanaDeployments:  map[string]solanaprogram.Deployment{deploymentID: h.deployment},
				SolanaLookupTables: map[string][]string{deploymentID: {testLookupTable}},
			})
			now := time.Now()
			pending := models.PendingLeague{
				ID: uuid.New(), Name: "Solana League", EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour),
				StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour), EntryFee: 500,
				SupportedCoins: membershipSupportedCoins, LeagueType: "custom", DeploymentID: &deploymentID, CreatedAt: now,
			}
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			c.Request = httptest.NewRequest(http.MethodPost, "/leagues", nil)
			app.replaySolanaCreate(c, models.User{PrivyUserID: "did:privy:solana-joiner"}, pending,
				&solanaCreate{deployment: h.deployment, signer: signer, creator: creator})
			if rec.Code != tc.want || len(c.Errors) > 0 {
				t.Fatalf("replay = %d %s, errors %v; want %d", rec.Code, rec.Body.String(), c.Errors, tc.want)
			}
			if tc.want == http.StatusOK && !strings.Contains(rec.Body.String(), `"encoding":"solana"`) {
				t.Fatalf("replay answered no Solana voucher: %s", rec.Body.String())
			}
			if repo.creatorWallet == nil || *repo.creatorWallet != tc.after {
				t.Fatalf("stored creator = %v, want %s", repo.creatorWallet, tc.after)
			}
		})
	}
}

// Each Solana create draws rent from the program's rent vault, so a user gets
// solanaLeagueCreatesPerDay creates per UTC day, and a failed insert gives its
// create back (docs/DECISIONS.md, 2026-11-09).
func TestSolanaCreateIsCappedPerUserPerDay(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	base := h.app.store.(solanaJoinStore)
	pending := &fakeMembershipPendingLeagueRepo{createErr: errors.New("duplicate key value violates unique constraint")}
	base.pendingLeagueRepo = pending
	user := models.User{PrivyUserID: "did:privy:creator"}
	ctx := t.Context()
	for range solanaLeagueCreatesPerDay + 2 {
		if _, err := h.app.createPendingLeague(ctx, user, models.PendingLeague{}, true); err == nil || errors.Is(err, errSolanaCreateCapReached) {
			t.Fatalf("a failed insert = %v, want the insert's own error", err)
		}
	}
	pending.createErr = nil
	for i := range solanaLeagueCreatesPerDay {
		if _, err := h.app.createPendingLeague(ctx, user, models.PendingLeague{}, true); err != nil {
			t.Fatalf("create %d after failed inserts = %v, want it counted", i+1, err)
		}
	}
	if _, err := h.app.createPendingLeague(ctx, user, models.PendingLeague{}, true); !errors.Is(err, errSolanaCreateCapReached) {
		t.Fatalf("create past the cap = %v, want errSolanaCreateCapReached", err)
	}
	if _, err := h.app.createPendingLeague(ctx, user, models.PendingLeague{}, false); err != nil {
		t.Fatalf("a Base create past the Solana cap = %v", err)
	}
}

// POST /leagues refuses a user's Solana create past the daily cap with 429 and
// inserts no pending league for it.
func TestHandleCreateLeagueCapsSolanaCreatesPerUserPerDay(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	markets := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[{"id":"bitcoin","symbol":"btc"},{"id":"ethereum","symbol":"eth"}]`))
	}))
	t.Cleanup(markets.Close)
	key := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, 32))
	signer, err := solanavoucher.NewSigner(h.deployment, key)
	if err != nil {
		t.Fatal(err)
	}
	deploymentID := string(h.deployment.ID)
	pending := &fakeMembershipPendingLeagueRepo{byNameErr: errMembershipNotFound}
	app := &App{
		store:          &fakeMembershipStore{leagueRepo: &fakeMembershipLeagueRepo{}, pendingLeagueRepo: pending},
		VoucherService: newMembershipTestVoucherService(t),
		CgClient:       coingecko.NewClientWithBaseURL("", coingecko.PlanDemo, markets.URL),
	}
	app.ConfigureChains(ChainConfig{
		Store: h.chain, SolanaSigners: map[string]*solanavoucher.Signer{deploymentID: signer},
		SolanaDeployments:    map[string]solanaprogram.Deployment{deploymentID: h.deployment},
		SolanaLookupTables:   map[string][]string{deploymentID: {testLookupTable}},
		PrizeFilesConfigured: true, SolanaSettlementAuthority: true,
	})
	user := models.User{PrivyUserID: "did:privy:solana-creator"}
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.POST("/leagues", func(c *gin.Context) { c.Set("user", user); c.Next() }, app.HandleCreateLeague)
	create := func(name string, edit ...func(map[string]any)) *httptest.ResponseRecorder {
		var body map[string]any
		if err := json.Unmarshal(createRequestBody(t, name, solanaJoinWallet), &body); err != nil {
			t.Fatal(err)
		}
		body["deployment_id"] = deploymentID
		for _, e := range edit {
			e(body)
		}
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		return doCreateLeague(engine, raw)
	}

	// The signer refuses an enrollment end in the past, so such a create is
	// refused before it takes a daily create.
	past := create("Solana Cap Past", func(body map[string]any) {
		now := time.Now()
		body["enrollment_start"] = now.Add(-2 * time.Hour).Format(time.RFC3339)
		body["enrollment_end"] = now.Add(-time.Hour).Format(time.RFC3339)
	})
	if past.Code != http.StatusBadRequest || pending.createCalled {
		t.Fatalf("create with a past enrollment end = %d %s, inserted %t; want 400 and no insert", past.Code, past.Body.String(), pending.createCalled)
	}
	for i := range solanaLeagueCreatesPerDay {
		if rec := create(fmt.Sprintf("Solana Cap %d", i)); rec.Code != http.StatusCreated {
			t.Fatalf("create %d = %d %s, want 201", i+1, rec.Code, rec.Body.String())
		}
	}
	pending.createCalled = false
	rec := create("Solana Cap Over")
	if rec.Code != http.StatusTooManyRequests || rec.Body.String() != `{"error":"solana_create_limit"}` {
		t.Fatalf("create past the cap = %d %s, want 429 {\"error\":\"solana_create_limit\"}", rec.Code, rec.Body.String())
	}
	if pending.createCalled {
		t.Fatal("the refused create inserted a pending league")
	}
}

// A fresh Solana create stores the wallet its voucher names.
func TestSolanaCreateStoresItsCreatorWallet(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	creator, _ := parseJoinWallet(chainidentity.FamilySolana, solanaJoinWallet)
	var pending models.PendingLeague
	if err := (&solanaCreate{deployment: h.deployment, creator: creator}).bind(&pending); err != nil {
		t.Fatal(err)
	}
	if pending.CreatorWallet == nil || *pending.CreatorWallet != solanaJoinWallet {
		t.Fatalf("creator wallet = %v, want %s", pending.CreatorWallet, solanaJoinWallet)
	}
}

func TestSolanaCreateRefusesMissingSettlementPublishing(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	key := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, 32))
	signer, err := solanavoucher.NewSigner(h.deployment, key)
	if err != nil {
		t.Fatal(err)
	}
	deploymentID := string(h.deployment.ID)
	request := apimodels.CreateLeagueRequest{DeploymentID: &deploymentID, WalletAddress: solanaJoinWallet}
	for name, publishing := range map[string]struct {
		files     bool
		authority bool
	}{
		"no prize store":          {files: false, authority: true},
		"no settlement authority": {files: true, authority: false},
	} {
		t.Run(name, func(t *testing.T) {
			app := &App{}
			app.ConfigureChains(ChainConfig{
				SolanaDeployments:    map[string]solanaprogram.Deployment{deploymentID: h.deployment},
				SolanaSigners:        map[string]*solanavoucher.Signer{deploymentID: signer},
				PrizeFilesConfigured: publishing.files, SolanaSettlementAuthority: publishing.authority,
			})
			recorder := httptest.NewRecorder()
			ctx, _ := gin.CreateTestContext(recorder)
			if _, ok := app.solanaCreateTarget(ctx, request); ok {
				t.Fatal("Solana create was accepted without settlement publishing")
			}
			if recorder.Code != http.StatusServiceUnavailable {
				t.Fatalf("status = %d, body %s, want 503", recorder.Code, recorder.Body.String())
			}
		})
	}
}

// The create transaction carries the voucher's verification first and the
// create_league with exactly the signed arguments.
func TestSolanaCreateTransactionCarriesTheSignedCreate(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	key := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{7}, 32))
	signer, err := solanavoucher.NewSigner(h.deployment, key)
	if err != nil {
		t.Fatal(err)
	}
	creator, _ := parseJoinWallet(chainidentity.FamilySolana, solanaJoinWallet)
	pending := models.PendingLeague{ID: uuid.New(), EntryFee: 500, EnrollmentEnd: time.Now().Add(time.Hour), WinnerShareBps: 3000, PayoutAlphaBps: 6500}
	signed, body, err := signSolanaCreate(signer, pending, creator)
	if err != nil {
		t.Fatal(err)
	}
	app := &App{}
	app.ConfigureChains(ChainConfig{SolanaLookupTables: map[string][]string{string(h.deployment.ID): {testLookupTable}}})
	tx := app.solanaCreateTransaction(testDevnetChain, h.deployment, creator, signed)
	if len(tx.Instructions) != 2 || tx.Instructions[0].Data != body.Verification.Data || tx.From != solanaJoinWallet || len(tx.LookupTables) != 1 {
		t.Fatalf("transaction = %+v", tx)
	}
	create := h.deployment.CreateLeague(solanaprogram.PublicKey(creator.bytes), solanaprogram.CreateArgs{
		UUID: [16]byte(pending.ID), EntryFee: 5_000_000, SettlementEligibleAt: uint64(pending.EnrollmentEnd.Unix()), ExpiresAt: uint64(body.ExpiresAt),
	})
	if got, want := mustJSON(t, tx.Instructions[1]), mustJSON(t, solanaInstructionBody(create)); string(got) != string(want) {
		t.Fatalf("create_league = %s, want %s", got, want)
	}
}

// privySolanaLister lists Solana wallets the way the Privy client does.
type privySolanaLister struct {
	privy.WalletResolver
	wallets []string
	err     error
}

func (p privySolanaLister) GetSolanaWallets(context.Context, models.UserID) ([]string, error) {
	return p.wallets, p.err
}

func ownershipContext() *gin.Context {
	gin.SetMode(gin.TestMode)
	c, _ := gin.CreateTestContext(httptest.NewRecorder())
	c.Request = httptest.NewRequest(http.MethodGet, "/", nil)
	return c
}

// Privy links a wallet to one account at a time, so its list is synced into
// the store: the store then drops other users' privy rows for the wallet.
func TestOwnsChainWalletAcceptsAPrivySolanaWallet(t *testing.T) {
	w, _ := parseJoinWallet(chainidentity.FamilySolana, solanaJoinWallet)
	chain := &fakeChainStore{wallet: []byte("another wallet")}
	app := &App{PrivyWallet: privySolanaLister{wallets: []string{solanaJoinWallet}}}
	app.ConfigureChains(ChainConfig{Store: chain})
	if !app.ownsChainWallet(ownershipContext(), "did:privy:solana", chainidentity.FamilySolana, w) {
		t.Fatal("a wallet Privy lists is not owned")
	}
	if len(chain.synced) != 1 || len(chain.synced[0]) != 1 || string(chain.synced[0][0]) != string(w.bytes) {
		t.Fatalf("synced %v, want the listed wallet", chain.synced)
	}
}

// A wallet Privy no longer lists is refused even when the store records it,
// and the sync drops the user's privy row for it.
func TestOwnsChainWalletRefusesAWalletPrivyOmits(t *testing.T) {
	w, _ := parseJoinWallet(chainidentity.FamilySolana, solanaJoinWallet)
	chain := &fakeChainStore{wallet: w.bytes}
	app := &App{PrivyWallet: privySolanaLister{}}
	app.ConfigureChains(ChainConfig{Store: chain})
	if app.ownsChainWallet(ownershipContext(), "did:privy:solana", chainidentity.FamilySolana, w) {
		t.Fatal("a wallet Privy omits is owned")
	}
	if len(chain.synced) != 1 || len(chain.synced[0]) != 0 {
		t.Fatalf("synced %v, want one empty list", chain.synced)
	}
}

// While Privy is unreachable the stored row decides.
func TestOwnsChainWalletFallsBackToTheStoreWhenPrivyFails(t *testing.T) {
	w, _ := parseJoinWallet(chainidentity.FamilySolana, solanaJoinWallet)
	chain := &fakeChainStore{wallet: w.bytes}
	app := &App{PrivyWallet: privySolanaLister{err: errors.New("privy down")}}
	app.ConfigureChains(ChainConfig{Store: chain})
	if !app.ownsChainWallet(ownershipContext(), "did:privy:solana", chainidentity.FamilySolana, w) {
		t.Fatal("a stored wallet is refused while Privy is down")
	}
	if len(chain.synced) != 0 {
		t.Fatalf("synced %v while Privy is down", chain.synced)
	}
	chain.wallet = []byte("another wallet")
	if app.ownsChainWallet(ownershipContext(), "did:privy:solana", chainidentity.FamilySolana, w) {
		t.Fatal("an unknown wallet is owned while Privy is down")
	}
}

func TestLeagueSettlementOffersLegacyOnlyForAClassifiedLegacyBaseLeague(t *testing.T) {
	legacy, merkle := models.SettlementModeLegacy, models.SettlementModeMerkle
	base := chainFields{family: chainidentity.FamilyEVM}
	solana := chainFields{family: chainidentity.FamilySolana}
	cases := []struct {
		name   string
		league models.League
		chain  chainFields
		want   string
	}{
		{"legacy Base", models.League{SettlementMode: &legacy}, base, settlementLegacy},
		{"Merkle Base", models.League{SettlementMode: &merkle}, base, settlementMerkle},
		{"unclassified Base", models.League{}, base, ""},
		{"Solana", models.League{}, solana, settlementMerkle},
		{"Solana with a stray mode", models.League{SettlementMode: &legacy}, solana, settlementMerkle},
	}
	for _, tc := range cases {
		got := leagueSettlement(tc.league, tc.chain)
		if tc.want == "" {
			if got != nil {
				t.Errorf("%s: settlement = %q, want null", tc.name, *got)
			}
			continue
		}
		if got == nil || *got != tc.want {
			t.Errorf("%s: settlement = %v, want %q", tc.name, got, tc.want)
		}
	}
}

// The chain path asks the X follow gate on a fresh join only: a refusal writes
// no pending team, and a replay of a join in flight is not asked again.
func TestSolanaJoinAsksTheXFollowGateOnAFreshJoinOnly(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	h.leagues.league.EntryFee = 0
	h.league = h.leagues.league
	gate := xfollow.NewDevGate()
	h.app.XFollow = gate
	did := models.UserID("did:privy:solana-joiner")

	gate.Set(did, xfollow.NotFollowing)
	if code, _ := h.join(t); code != http.StatusForbidden {
		t.Fatalf("a fresh join by a player who does not follow = %d, want 403", code)
	}
	if h.pending.createCalled {
		t.Fatal("a refused join wrote a pending team")
	}

	gate.Set(did, xfollow.Pass)
	if code, _ := h.join(t); code != http.StatusOK {
		t.Fatalf("a fresh join by a follower = %d, want 200", code)
	}
	gate.Set(did, xfollow.NotFollowing)
	h.pending.exists = true
	if code, _ := h.join(t); code != http.StatusOK {
		t.Fatalf("a replay after an unfollow = %d, want 200", code)
	}
}
