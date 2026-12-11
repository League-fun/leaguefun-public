package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

// twoChainStore registers Base mainnet and one Solana devnet deployment.
type twoChainStore struct {
	ChainStore
	solana string
}

func (s twoChainStore) ChainDeployments(ctx context.Context) (map[string]models.ChainDeployment, error) {
	rows, err := baseChainStore{}.ChainDeployments(ctx)
	if err != nil {
		return nil, err
	}
	solana, err := (&fakeChainStore{deployment: s.solana}).ChainDeployments(ctx)
	for id, row := range solana {
		rows[id] = row
	}
	return rows, err
}

func TestGetChainsListsBaseFirstThenSolana(t *testing.T) {
	gin.SetMode(gin.TestMode)
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	solanaID := string(h.deployment.ID)
	token := common.HexToAddress("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913")
	app := &App{TokenDecimals: 6}
	app.ConfigureChains(ChainConfig{
		Store: twoChainStore{solana: solanaID}, BaseDeployment: testBaseDeployment, BasePaymentToken: token,
		BaseChainID: 8453, BaseGateway: "0x1111111111111111111111111111111111111111",
		SolanaDeployments: map[string]solanaprogram.Deployment{solanaID: h.deployment}, SolanaOrder: []string{solanaID},
		SolanaLookupTables: map[string][]string{solanaID: {testLookupTable}},
		Chains: []config.ChainDisplay{
			{Key: "eip155:8453", Name: "Base", ExplorerTx: "https://basescan.org/tx/{}", ExplorerAddress: "https://basescan.org/address/{}"},
			{Key: testDevnetChain, Name: "Solana Devnet", ExplorerTx: "https://explorer.solana.com/tx/{}?cluster=devnet"},
		},
	})
	engine := gin.New()
	engine.GET("/chains", app.HandleGetChains)
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/chains", nil))
	var chains []apimodels.ChainResponse
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &chains) != nil || len(chains) != 2 {
		t.Fatalf("chains = %d %s", rec.Code, rec.Body.String())
	}
	base, solana := chains[0], chains[1]
	if base.Key != "eip155:8453" || base.Name != "Base" || base.Encoding != encodingEVM || base.DeploymentID != testBaseDeployment ||
		base.ExplorerTx != "https://basescan.org/tx/{}" || base.PaymentToken != token.Hex() || base.TokenDecimals != 6 ||
		base.ChainID != 8453 || base.Gateway == "" || base.LookupTables != nil {
		t.Fatalf("base = %+v", base)
	}
	if solana.Key != testDevnetChain || solana.Name != "Solana Devnet" || solana.Encoding != encodingSolana || solana.DeploymentID != solanaID ||
		solana.PaymentToken != solanatx.PublicKey(h.deployment.PaymentMint).String() || solana.Program != solanatx.PublicKey(h.deployment.Program).String() ||
		solana.LookupTables == nil || (*solana.LookupTables)[0] != testLookupTable || solana.ChainID != 0 || solana.ExplorerAddress != "" {
		t.Fatalf("solana = %+v", solana)
	}
}

func TestGetChainsIsEmptyWithoutDeployments(t *testing.T) {
	engine := gin.New()
	engine.GET("/chains", (&App{}).HandleGetChains)
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/chains", nil))
	if rec.Code != http.StatusOK || rec.Body.String() != "[]" {
		t.Fatalf("chains = %d %s", rec.Code, rec.Body.String())
	}
}
