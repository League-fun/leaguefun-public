package handlers

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/settlement"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

type cancelAuditRepo struct {
	store.AdminAuditRepo
	rows []models.AdminAuditLog
}

func (r *cancelAuditRepo) Insert(_ context.Context, entry models.AdminAuditLog) error {
	r.rows = append(r.rows, entry)
	return nil
}

type cancelStore struct {
	*fakeMembershipStore
	audit *cancelAuditRepo
}

func (s cancelStore) AdminAudit() store.AdminAuditRepo { return s.audit }

type fakeCanceller struct {
	calls []*big.Int
	err   error
}

func (f *fakeCanceller) CancelLeague(_ context.Context, leagueID *big.Int) (string, bool, error) {
	f.calls = append(f.calls, leagueID)
	return "0xcancel", f.err == nil, f.err
}

// solanaCancelStore records cancel requests.
type solanaCancelStore struct {
	*fakeChainStore
	requests []models.LeagueCancelRequest
}

func (s *solanaCancelStore) RequestLeagueCancel(_ context.Context, request models.LeagueCancelRequest) (bool, error) {
	s.requests = append(s.requests, request)
	return len(s.requests) == 1, nil
}

func cancelEngine(app *App) *gin.Engine {
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.POST("/admin/leagues/:league_id/cancel", func(c *gin.Context) { c.Set("admin_name", "ops"); c.Next() }, app.HandleAdminCancelLeague)
	return engine
}

func postCancel(engine *gin.Engine, id models.LeagueID) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodPost, "/admin/leagues/"+uuid.UUID(id).String()+"/cancel", nil)
	recorder := httptest.NewRecorder()
	engine.ServeHTTP(recorder, request)
	return recorder
}

func baseCancelApp(mode uint8, canceller *fakeCanceller) (*App, models.League, *cancelAuditRepo) {
	contractID := uint64(11)
	league := models.League{
		ID: models.LeagueID(uuid.New()), ContractLeagueID: &contractID, DeploymentID: testBaseDeployment,
		NativeLeagueReference: models.EVMLeagueReference(contractID), SettlementMode: &mode,
	}
	audit := &cancelAuditRepo{}
	app := &App{store: cancelStore{&fakeMembershipStore{leagueRepo: &fakeMembershipLeagueRepo{league: league}}, audit}, BaseCanceller: canceller}
	app.ConfigureChains(ChainConfig{Store: baseChainStore{}, BaseDeployment: testBaseDeployment})
	return app, league, audit
}

// A Base Merkle league is cancelled by the Gateway call, with the league's
// contract ID, and the operator is recorded.
func TestAdminCancelSendsTheGatewayCancelForABaseMerkleLeague(t *testing.T) {
	canceller := &fakeCanceller{}
	app, league, audit := baseCancelApp(models.SettlementModeMerkle, canceller)
	rec := postCancel(cancelEngine(app), league.ID)
	if rec.Code != http.StatusOK || len(canceller.calls) != 1 || canceller.calls[0].Uint64() != 11 {
		t.Fatalf("status %d, calls %v; body %s", rec.Code, canceller.calls, rec.Body.String())
	}
	if len(audit.rows) != 1 || audit.rows[0].Action != "league_cancelled" || audit.rows[0].AdminName != "ops" {
		t.Fatalf("audit = %+v", audit.rows)
	}
	canceller.err = errCancelNotPermitted
	if rec := postCancel(cancelEngine(app), league.ID); rec.Code != http.StatusConflict {
		t.Fatalf("a signer without the role answered %d", rec.Code)
	}
}

// The backend key does not cancel a Base league (issue #263), so a box with no
// canceller refuses and names the Safe.
func TestAdminCancelRefusesABaseMerkleLeagueWithoutACanceller(t *testing.T) {
	app, league, audit := baseCancelApp(models.SettlementModeMerkle, nil)
	app.BaseCanceller = nil
	rec := postCancel(cancelEngine(app), league.ID)
	if rec.Code != http.StatusNotImplemented || !strings.Contains(rec.Body.String(), "#263") || len(audit.rows) != 0 {
		t.Fatalf("status %d, audit %+v; body %s", rec.Code, audit.rows, rec.Body.String())
	}
}

// A legacy league keeps the Safe's path: nothing is sent.
func TestAdminCancelRefusesALegacyLeague(t *testing.T) {
	canceller := &fakeCanceller{}
	app, league, _ := baseCancelApp(models.SettlementModeLegacy, canceller)
	if rec := postCancel(cancelEngine(app), league.ID); rec.Code != http.StatusConflict || len(canceller.calls) != 0 {
		t.Fatalf("status %d, calls %d", rec.Code, len(canceller.calls))
	}
}

// A Solana league's cancel is recorded for the scheduler, which holds the key
// the program accepts; a finished league is refused.
func TestAdminCancelRecordsASolanaCancelForTheScheduler(t *testing.T) {
	id, err := chainidentity.DeploymentIDFromDomain(settlement.Hash{9})
	if err != nil {
		t.Fatal(err)
	}
	deploymentID := string(id)
	d := solanaprogram.Deployment{ID: id, Program: solanatx.MustPublicKey("3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut"), Config: solanaprogram.PublicKey{2}}
	league := models.League{ID: models.LeagueID(uuid.New()), DeploymentID: deploymentID, NativeLeagueReference: make([]byte, 32)}
	league.NativeLeagueReference[0] = 4
	var account []byte
	rpc := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		value := map[string]any{"owner": d.Program.String(), "lamports": 1, "data": []string{base64.StdEncoding.EncodeToString(account), "base64"}}
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"context": map[string]any{"slot": 1}, "value": []any{value}}})
	}))
	t.Cleanup(rpc.Close)
	client, err := solanatx.NewRPC(rpc.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	chain := &solanaCancelStore{fakeChainStore: &fakeChainStore{deployment: deploymentID}}
	audit := &cancelAuditRepo{}
	app := &App{store: cancelStore{&fakeMembershipStore{leagueRepo: &fakeMembershipLeagueRepo{league: league}}, audit}}
	app.ConfigureChains(ChainConfig{Store: chain, SolanaRPC: client, SolanaDeployments: map[string]solanaprogram.Deployment{deploymentID: d}})
	engine := cancelEngine(app)

	account = sponsorLeagueAccount(d, solanaprogram.LeagueOpen, 1)
	rec := postCancel(engine, league.ID)
	if rec.Code != http.StatusAccepted || len(chain.requests) != 1 {
		t.Fatalf("status %d, requests %d; body %s", rec.Code, len(chain.requests), rec.Body.String())
	}
	request := chain.requests[0]
	if request.DeploymentID != deploymentID || request.LeagueID != league.ID || request.RequestedBy != "ops" ||
		string(request.NativeLeagueReference) != string(league.NativeLeagueReference) || len(audit.rows) != 1 {
		t.Fatalf("request = %+v, audit = %+v", request, audit.rows)
	}
	if rec := postCancel(engine, league.ID); rec.Code != http.StatusAccepted || len(audit.rows) != 1 {
		t.Fatalf("a repeated request answered %d and wrote %d audit rows", rec.Code, len(audit.rows))
	}
	account = sponsorLeagueAccount(d, solanaprogram.LeagueCompleted, 1)
	if rec := postCancel(engine, league.ID); rec.Code != http.StatusConflict || len(chain.requests) != 2 {
		t.Fatalf("a completed league answered %d", rec.Code)
	}
}
