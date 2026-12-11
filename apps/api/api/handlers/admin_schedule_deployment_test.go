package handlers_test

// A league schedule belongs to one deployment, and so to one chain
// (docs/DECISIONS.md 2026-09-23 #11 and #12): the admin API names it,
// validates it, and never moves it on an edit.

import (
	"context"
	"encoding/json"
	"math/big"
	"net/http"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/api/middleware"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanavoucher"
)

const (
	scheduleBaseDeployment   = "evm-base-deployment"
	scheduleSolanaDeployment = "solana-deployment"
	// scheduleRetiredDeployment is a second Base deployment on the same chain.
	scheduleRetiredDeployment = "evm-retired-deployment"
	solanaDevnetGenesis       = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"
	baseChainKey              = "eip155:8453"
	devnetChainKey            = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"
)

type scheduleChainStore struct{ handlers.ChainStore }

func (scheduleChainStore) ChainDeployments(context.Context) (map[string]models.ChainDeployment, error) {
	base, err := chainidentity.EVMNetworkIdentity(big.NewInt(8453))
	if err != nil {
		return nil, err
	}
	devnet, err := chainidentity.SolanaNetworkIdentity(solanaDevnetGenesis)
	if err != nil {
		return nil, err
	}
	return map[string]models.ChainDeployment{
		scheduleBaseDeployment:    {ID: scheduleBaseDeployment, Family: 1, NetworkIdentity: base[:]},
		scheduleRetiredDeployment: {ID: scheduleRetiredDeployment, Family: 1, NetworkIdentity: base[:]},
		scheduleSolanaDeployment:  {ID: scheduleSolanaDeployment, Family: 2, NetworkIdentity: devnet[:]},
	}, nil
}

// testChainConfig is a box that runs Base mainnet and Solana devnet, and
// names Base Sepolia, which it runs no deployment on.
func testChainConfig() handlers.ChainConfig {
	return handlers.ChainConfig{
		Store:             scheduleChainStore{},
		BaseDeployment:    scheduleBaseDeployment,
		SolanaDeployments: map[string]solanaprogram.Deployment{scheduleSolanaDeployment: {}},
		SolanaKeys:        map[string]string{scheduleSolanaDeployment: "solana-devnet"},
		// The admin paths read only whether a signer exists.
		SolanaSigners:             map[string]*solanavoucher.Signer{scheduleSolanaDeployment: nil},
		SolanaSettlementAuthority: true,
		PrizeFilesConfigured:      true,
		BaseMerkle:                true,
		BaseMerklePublishing:      true,
		Chains: []config.ChainDisplay{
			{Key: baseChainKey, Name: "Base", ExplorerTx: "https://basescan.org/tx/{}", ExplorerAddress: "https://basescan.org/address/{}"},
			{Key: devnetChainKey, Name: "Solana devnet", ExplorerTx: "https://explorer.solana.com/tx/{}?cluster=devnet"},
			{Key: "eip155:84532", Name: "Base Sepolia"},
		},
	}
}

func newDeploymentScheduleEngine(fs *fakeScheduleStore) *gin.Engine {
	return newDeploymentScheduleEngineWith(fs, testChainConfig())
}

func newDeploymentScheduleEngineWith(fs *fakeScheduleStore, chains handlers.ChainConfig) *gin.Engine {
	gin.SetMode(gin.TestMode)
	app := handlers.New(fs, nil, nil, nil, nil, nil, nil, nil, 6, nil, "", "", 31337)
	app.ConfigureChains(chains)
	mgr := middleware.New(nil, config.Privy{}, map[string]string{"testkey": "ops"}, nil)
	engine := gin.New()
	admin := engine.Group("/admin", mgr.RequireAdmin())
	admin.POST("/schedules", app.HandleAdminCreateSchedule)
	admin.PATCH("/schedules/:id", app.HandleAdminUpdateSchedule)
	admin.POST("/leagues", app.HandleAdminCreateOneOffLeague)
	return engine
}

func TestAdminSchedules_ANewScheduleNamesItsDeployment(t *testing.T) {
	cases := []struct {
		name      string
		requested any
		status    int
		stored    string
		chain     string
	}{
		{"absent is the default deployment", nil, http.StatusCreated, scheduleBaseDeployment, baseChainKey},
		{"a Solana deployment", scheduleSolanaDeployment, http.StatusCreated, scheduleSolanaDeployment, devnetChainKey},
		{"a registered deployment this box does not run", scheduleRetiredDeployment, http.StatusBadRequest, "", ""},
		{"an unregistered deployment", "unregistered", http.StatusBadRequest, "", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fs := newScheduleStore()
			b := body("Solana Summer", 108, "solana", false)
			if tc.requested != nil {
				b["deployment_id"] = tc.requested
			}
			rec := send(newDeploymentScheduleEngine(fs), http.MethodPost, "/admin/schedules", b)
			if rec.Code != tc.status {
				t.Fatalf("status = %d, want %d; body %s", rec.Code, tc.status, rec.Body.String())
			}
			if tc.status != http.StatusCreated {
				if fs.scheduleRepo.created != nil {
					t.Fatal("a refused schedule was created")
				}
				return
			}
			if created := fs.scheduleRepo.created; created.DeploymentID != tc.stored {
				t.Fatalf("stored deployment = %q, want %s", created.DeploymentID, tc.stored)
			}
			var view struct {
				DeploymentID string `json:"deployment_id"`
				Chain        string `json:"chain"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil || view.DeploymentID != tc.stored || view.Chain != tc.chain {
				t.Fatalf("returned view = %+v (%v), want %s on %s", view, err, tc.stored, tc.chain)
			}
		})
	}
}

func TestAdminSchedules_AnEditCannotMoveTheDeployment(t *testing.T) {
	fs := newScheduleStore()
	job := intervalJob("Degen Summer", 108, "default")
	fs.scheduleRepo.jobs = append(fs.scheduleRepo.jobs, job)
	engine := newDeploymentScheduleEngine(fs)

	moved := body("Degen Summer", 108, "default", false)
	moved["deployment_id"] = scheduleSolanaDeployment
	if rec := send(engine, http.MethodPatch, "/admin/schedules/"+job.ID.String(), moved); rec.Code != http.StatusConflict {
		t.Fatalf("move = %d, want 409; body %s", rec.Code, rec.Body.String())
	}
	same := body("Degen Summer", 108, "default", false)
	same["deployment_id"] = scheduleBaseDeployment
	if rec := send(engine, http.MethodPatch, "/admin/schedules/"+job.ID.String(), same); rec.Code != http.StatusOK {
		t.Fatalf("same deployment = %d, want 200; body %s", rec.Code, rec.Body.String())
	}
}

func TestAdminOneOffLeague_NamesItsDeployment(t *testing.T) {
	cases := []struct {
		name      string
		requested any
		status    int
		stored    string
	}{
		{"absent is the default deployment", nil, http.StatusCreated, scheduleBaseDeployment},
		{"a Solana deployment", scheduleSolanaDeployment, http.StatusCreated, scheduleSolanaDeployment},
		{"an unregistered deployment", "unregistered", http.StatusBadRequest, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fs := newScheduleStore()
			b := map[string]any{
				"name": "Solana Special", "enrollment_seconds": 3600, "league_seconds": 3600, "round_seconds": 3600,
				"entry_fee_cents": 500, "sponsor_amount_cents": 1000,
				"winner_share_bps": 1000, "payout_alpha_bps": 10000,
			}
			if tc.requested != nil {
				b["deployment_id"] = tc.requested
			}
			rec := send(newDeploymentScheduleEngine(fs), http.MethodPost, "/admin/leagues", b)
			if rec.Code != tc.status {
				t.Fatalf("status = %d, want %d; body %s", rec.Code, tc.status, rec.Body.String())
			}
			created := fs.scheduleRepo.created
			if tc.status != http.StatusCreated {
				if created != nil {
					t.Fatal("a refused league was created")
				}
				return
			}
			if created.DeploymentID != tc.stored {
				t.Fatalf("stored deployment = %q, want %s", created.DeploymentID, tc.stored)
			}
			if created.SponsorAmountCents != 1000 {
				t.Fatalf("sponsor amount = %d, want the requested seed", created.SponsorAmountCents)
			}
		})
	}
}

func TestAdminFixedSplit_RefusesLegacyBaseSettlement(t *testing.T) {
	chains := testChainConfig()
	chains.BaseMerkle = false
	chains.BaseMerklePublishing = false
	fs := newScheduleStore()
	engine := newDeploymentScheduleEngineWith(fs, chains)

	scheduleBody := body("Fixed Schedule", 108, "fixed", false)
	scheduleBody["fixed_prize_split_bps"] = []int{5000, 3000, 2000}
	oneOffBody := map[string]any{
		"name": "Fixed Special", "enrollment_seconds": 3600,
		"league_seconds": 3600, "round_seconds": 3600,
		"entry_fee_cents": 500, "winner_share_bps": 3000,
		"payout_alpha_bps": 6500, "fixed_prize_split_bps": []int{5000, 3000, 2000},
	}
	for path, request := range map[string]map[string]any{
		"/admin/schedules": scheduleBody,
		"/admin/leagues":   oneOffBody,
	} {
		rec := send(engine, http.MethodPost, path, request)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s = %d, want 400; body %s", path, rec.Code, rec.Body.String())
		}
	}
	if fs.scheduleRepo.created != nil {
		t.Fatal("a legacy fixed-split league was created")
	}
}

// A Solana deployment the scheduler has no keys for would fail every fire, so
// a schedule or one-off league on it is refused.
func TestAdminSchedules_RefuseASolanaDeploymentWithoutCreateKeys(t *testing.T) {
	noSigner := testChainConfig()
	noSigner.SolanaSigners = nil
	noAuthority := testChainConfig()
	noAuthority.SolanaSettlementAuthority = false
	noPrizeStore := testChainConfig()
	noPrizeStore.PrizeFilesConfigured = false
	for name, chains := range map[string]handlers.ChainConfig{
		"no voucher signer": noSigner, "no settlement authority": noAuthority, "no prize store": noPrizeStore,
	} {
		t.Run(name, func(t *testing.T) {
			fs := newScheduleStore()
			engine := newDeploymentScheduleEngineWith(fs, chains)
			schedule := body("Solana Summer", 108, "solana", false)
			schedule["deployment_id"] = scheduleSolanaDeployment
			oneOff := map[string]any{
				"name": "Solana Special", "enrollment_seconds": 3600, "league_seconds": 3600, "round_seconds": 3600,
				"entry_fee_cents": 500, "winner_share_bps": 1000, "payout_alpha_bps": 10000, "deployment_id": scheduleSolanaDeployment,
			}
			for path, b := range map[string]map[string]any{"/admin/schedules": schedule, "/admin/leagues": oneOff} {
				if rec := send(engine, http.MethodPost, path, b); rec.Code != http.StatusBadRequest {
					t.Fatalf("%s = %d, want 400; body %s", path, rec.Code, rec.Body.String())
				}
			}
			if fs.scheduleRepo.created != nil {
				t.Fatal("a refused schedule was created")
			}
		})
	}
}
