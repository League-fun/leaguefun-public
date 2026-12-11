package handlers

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/settlement"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// sponsorLeagueAccount is a League account in the program's layout.
func sponsorLeagueAccount(d solanaprogram.Deployment, state uint8, eligible uint64) []byte {
	discriminator := sha256.Sum256([]byte("account:League"))
	data := append(discriminator[:8:8], 1)
	data = append(data, d.Config[:]...)
	data = append(data, make([]byte, 16+32)...)
	data = append(data, d.PaymentMint[:]...)
	data = append(data, make([]byte, 32)...)
	data = binary.LittleEndian.AppendUint64(data, 5_000_000)
	data = binary.LittleEndian.AppendUint64(data, 0)
	data = binary.LittleEndian.AppendUint64(data, eligible)
	data = append(data, state, 0)
	data = binary.LittleEndian.AppendUint64(data, 60_000_000)
	data = append(data, make([]byte, 32+8+8)...)
	return append(data, 255)
}

type sponsorHarness struct {
	engine     *gin.Engine
	deployment solanaprogram.Deployment
	league     models.League
	account    []byte
	bots       *botFakeStore
}

func newSponsorHarness(t *testing.T) *sponsorHarness {
	t.Helper()
	gin.SetMode(gin.TestMode)
	id, err := chainidentity.DeploymentIDFromDomain(settlement.Hash{9})
	if err != nil {
		t.Fatal(err)
	}
	d := solanaprogram.Deployment{
		ID: id, Domain: [32]byte{9}, Program: solanatx.MustPublicKey("3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut"),
		Config: solanaprogram.PublicKey{2}, PaymentMint: solanaprogram.PublicKey{3}, TokenProgram: solanatx.TokenProgram,
		TreasuryVault: solanaprogram.PublicKey{5}, FeeDestination: solanaprogram.PublicKey{6}, VoucherSigner: solanaprogram.PublicKey{7},
		ProtocolFeeBPS: 500, StartSlot: 1,
	}
	leagueID := uuid.New()
	address := d.League([16]byte(leagueID))
	deploymentID := string(id)
	h := &sponsorHarness{bots: &botFakeStore{}, deployment: d, league: models.League{
		ID: models.LeagueID(leagueID), Name: "Solana Summer - #1", DeploymentID: deploymentID,
		NativeLeagueReference: address[:], EndTime: time.Now().Add(72 * time.Hour),
	}}
	rpc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		value := map[string]any{"owner": solanatx.PublicKey(d.Program).String(), "lamports": 1, "data": []string{base64.StdEncoding.EncodeToString(h.account), "base64"}}
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"context": map[string]any{"slot": 1}, "value": []any{value}}})
	}))
	t.Cleanup(rpc.Close)
	client, err := solanatx.NewRPC(rpc.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	app := &App{store: &sponsorBotsStore{
		fakeMembershipStore: &fakeMembershipStore{leagueRepo: &fakeMembershipLeagueRepo{league: h.league}},
		bots:                h.bots,
	}}
	app.ConfigureChains(ChainConfig{
		Store: &fakeChainStore{deployment: deploymentID}, SolanaRPC: client,
		SolanaDeployments: map[string]solanaprogram.Deployment{deploymentID: d},
	})
	h.engine = gin.New()
	h.engine.POST("/admin/leagues/:league_id/sponsor", func(c *gin.Context) {
		c.Set("admin_name", "ops")
		c.Next()
	}, app.HandleAdminSponsorLeague)
	return h
}

func (h *sponsorHarness) sponsor(t *testing.T) *httptest.ResponseRecorder {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"amount_cents": 2500, "wallet_address": solanaJoinWallet})
	request := httptest.NewRequest(http.MethodPost, "/admin/leagues/"+uuid.UUID(h.league.ID).String()+"/sponsor", bytes.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	h.engine.ServeHTTP(recorder, request)
	return recorder
}

// An open Solana league answers with the sponsor_league transaction the
// sponsor's wallet signs.
func TestSolanaSponsorReturnsTheUnsignedSponsorTransaction(t *testing.T) {
	h := newSponsorHarness(t)
	h.account = sponsorLeagueAccount(h.deployment, solanaprogram.LeagueOpen, uint64(time.Now().Add(time.Hour).Unix()))
	rec := h.sponsor(t)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body %s", rec.Code, rec.Body.String())
	}
	var response apimodels.SolanaSponsorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	tx := response.Transaction
	if response.Encoding != encodingSolana || tx.Encoding != encodingSolana || response.Chain != testDevnetChain || tx.Chain != testDevnetChain || tx.From != solanaJoinWallet ||
		tx.DeploymentID != string(h.deployment.ID) || response.Amount != "25000000" || len(tx.Instructions) != 1 {
		t.Fatalf("response = %+v", response)
	}
	wallet := solanatx.MustPublicKey(solanaJoinWallet)
	want := solanaInstructionBody(h.deployment.SponsorLeague(wallet, solanaprogram.PublicKey(h.league.NativeLeagueReference), 25_000_000))
	if got, _ := json.Marshal(tx.Instructions[0]); string(got) != string(mustJSON(t, want)) {
		t.Fatalf("instruction = %s, want the program's sponsor_league", got)
	}
}

// sponsorBotsStore adds the bot entries of h.bots to the membership fake.
type sponsorBotsStore struct {
	*fakeMembershipStore
	bots *botFakeStore
}

func (s *sponsorBotsStore) Bot() store.BotRepo { return s.bots.Bot() }

// The bot guard runs before the chain route, so a Solana league refuses too
// (docs/DECISIONS.md, 2026-12-03, row 16).
func TestSolanaSponsorIsRefusedWhileTheLeagueHoldsBots(t *testing.T) {
	h := newSponsorHarness(t)
	h.account = sponsorLeagueAccount(h.deployment, solanaprogram.LeagueOpen, uint64(time.Now().Add(time.Hour).Unix()))
	h.bots.entries = []models.BotEntry{{BotUserID: models.NewBotUserID()}}
	if rec := h.sponsor(t); rec.Code != http.StatusConflict {
		t.Fatalf("status = %d; body %s, want 409", rec.Code, rec.Body.String())
	}
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestSolanaSponsorIsRefusedOutsideTheOpenFundingWindow(t *testing.T) {
	cases := map[string][]byte{}
	h := newSponsorHarness(t)
	cases["at settlement eligibility"] = sponsorLeagueAccount(h.deployment, solanaprogram.LeagueOpen, uint64(time.Now().Unix()))
	cases["cancelled"] = sponsorLeagueAccount(h.deployment, solanaprogram.LeagueCancelled, uint64(time.Now().Add(time.Hour).Unix()))
	for name, account := range cases {
		t.Run(name, func(t *testing.T) {
			h.account = account
			if rec := h.sponsor(t); rec.Code != http.StatusConflict {
				t.Fatalf("status = %d, want 409; body %s", rec.Code, rec.Body.String())
			}
		})
	}
}
