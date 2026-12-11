package handlers_test

import (
	"encoding/json"
	"math/big"
	"net/http"
	"reflect"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/api/middleware"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

func newChainLeaguesEngine(fs *fakeLeaguesStore) *gin.Engine {
	gin.SetMode(gin.TestMode)
	app := handlers.New(fs, nil, nil, nil, nil, nil, nil, nil, 6, nil, "", "", 8453)
	app.ConfigureChains(testChainConfig())
	mgr := middleware.New(nil, config.Privy{}, map[string]string{"testkey": "ops"}, nil)
	engine := gin.New()
	admin := engine.Group("/admin", mgr.RequireAdmin())
	admin.GET("/leagues", app.HandleAdminListLeagues)
	admin.GET("/leagues/:league_id", app.HandleAdminGetLeague)
	admin.GET("/deployments", app.HandleAdminListDeployments)
	return engine
}

func TestAdminDeployments_ListsEachDeploymentAndChainByName(t *testing.T) {
	rec := doRequest(newChainLeaguesEngine(newLeaguesStore()), "/admin/deployments", "Bearer testkey")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body %s", rec.Code, rec.Body.String())
	}
	type deployment struct {
		ID          string `json:"id"`
		Chain       string `json:"chain"`
		ChainName   string `json:"chain_name"`
		Name        string `json:"name"`
		Default     bool   `json:"default"`
		Schedulable bool   `json:"schedulable"`
	}
	type chain struct {
		Key             string `json:"key"`
		Name            string `json:"name"`
		ExplorerTx      string `json:"explorer_tx"`
		ExplorerAddress string `json:"explorer_address"`
	}
	var got struct {
		Deployments []deployment `json:"deployments"`
		Chains      []chain      `json:"chains"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	wantDeployments := []deployment{
		{ID: scheduleBaseDeployment, Chain: baseChainKey, ChainName: "Base", Name: "base", Default: true, Schedulable: true},
		{ID: scheduleSolanaDeployment, Chain: devnetChainKey, ChainName: "Solana devnet", Name: "solana-devnet", Schedulable: true},
	}
	if !reflect.DeepEqual(got.Deployments, wantDeployments) {
		t.Errorf("deployments = %+v, want %+v", got.Deployments, wantDeployments)
	}
	wantChains := []chain{
		{Key: baseChainKey, Name: "Base", ExplorerTx: "https://basescan.org/tx/{}", ExplorerAddress: "https://basescan.org/address/{}"},
		{Key: devnetChainKey, Name: "Solana devnet", ExplorerTx: "https://explorer.solana.com/tx/{}?cluster=devnet"},
		{Key: "eip155:84532", Name: "Base Sepolia"},
	}
	if !reflect.DeepEqual(got.Chains, wantChains) {
		t.Errorf("chains = %+v, want %+v", got.Chains, wantChains)
	}
}

func TestAdminListLeagues_ChainFilterReachesTheStore(t *testing.T) {
	base, err := chainidentity.EVMNetworkIdentity(big.NewInt(8453))
	if err != nil {
		t.Fatal(err)
	}
	devnet, err := chainidentity.SolanaNetworkIdentity(solanaDevnetGenesis)
	if err != nil {
		t.Fatal(err)
	}
	baseChain := &store.ChainIdentity{Family: 1, NetworkIdentity: base[:]}
	cases := []struct {
		query string
		want  store.LeagueChainFilter
	}{
		{"", store.LeagueChainFilter{}},
		{"?chain=" + baseChainKey, store.LeagueChainFilter{Chain: baseChain}},
		{"?chain=" + devnetChainKey, store.LeagueChainFilter{Chain: &store.ChainIdentity{Family: 2, NetworkIdentity: devnet[:]}}},
		{"?chain=eip155:84532", store.LeagueChainFilter{DeploymentID: "lfd1_none"}},
		{"?deployment_id=" + scheduleRetiredDeployment, store.LeagueChainFilter{DeploymentID: scheduleRetiredDeployment}},
		{"?chain=" + baseChainKey + "&deployment_id=" + scheduleSolanaDeployment,
			store.LeagueChainFilter{Chain: baseChain, DeploymentID: scheduleSolanaDeployment}},
	}
	for _, tc := range cases {
		t.Run(tc.query, func(t *testing.T) {
			fs := newLeaguesStore()
			rec := doRequest(newChainLeaguesEngine(fs), "/admin/leagues"+tc.query, "Bearer testkey")
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d; body %s", rec.Code, rec.Body.String())
			}
			if got := fs.leagueRepo.gotFilter.Chain; !reflect.DeepEqual(got, tc.want) {
				t.Errorf("chain filter = %+v, want %+v", got, tc.want)
			}
		})
	}
	for _, query := range []string{"?chain=evm", "?chain_family=solana&chain=solana", "?chain=eip155:1", "?deployment_id=unregistered"} {
		fs := newLeaguesStore()
		rec := doRequest(newChainLeaguesEngine(fs), "/admin/leagues"+query, "Bearer testkey")
		if rec.Code != http.StatusBadRequest || fs.leagueRepo.listCalled {
			t.Errorf("%s: status = %d, listed = %v; want 400 before the store", query, rec.Code, fs.leagueRepo.listCalled)
		}
	}
}

func TestAdminLeagues_RowsNameTheirChain(t *testing.T) {
	fs := newLeaguesStore()
	base := adminLeague("Base", time.Now())
	base.DeploymentID = scheduleBaseDeployment
	solana := adminLeague("Solana", time.Now().Add(-time.Hour))
	deployment := scheduleSolanaDeployment
	solana.DeploymentID = deployment
	fs.leagueRepo.leagues = append(fs.leagueRepo.leagues, base, solana)
	fs.leagueRepo.getByIDRow = solana

	engine := newChainLeaguesEngine(fs)
	type row struct {
		Name         string `json:"name"`
		Chain        string `json:"chain"`
		ChainName    string `json:"chain_name"`
		DeploymentID string `json:"deployment_id"`
	}
	var list struct {
		Leagues []row `json:"leagues"`
	}
	if err := json.Unmarshal(doRequest(engine, "/admin/leagues", "Bearer testkey").Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Leagues) != 2 {
		t.Fatalf("leagues = %+v", list.Leagues)
	}
	if l := list.Leagues[0]; l.Chain != baseChainKey || l.ChainName != "Base" || l.DeploymentID != scheduleBaseDeployment {
		t.Errorf("Base row = %+v", l)
	}
	if l := list.Leagues[1]; l.Chain != devnetChainKey || l.ChainName != "Solana devnet" || l.DeploymentID != deployment {
		t.Errorf("Solana row = %+v", l)
	}

	var detail struct {
		League row `json:"league"`
	}
	rec := doRequest(engine, "/admin/leagues/"+solana.ID.String(), "Bearer testkey")
	if err := json.Unmarshal(rec.Body.Bytes(), &detail); err != nil {
		t.Fatal(err)
	}
	if l := detail.League; l.Chain != devnetChainKey || l.DeploymentID != deployment {
		t.Errorf("detail = %+v; body %s", detail.League, rec.Body.String())
	}
}

// The admin selector disables a Solana deployment the scheduler cannot create
// on, the same one a schedule create refuses.
func TestAdminDeployments_MarksASolanaDeploymentWithoutCreateKeysUnschedulable(t *testing.T) {
	gin.SetMode(gin.TestMode)
	app := handlers.New(newLeaguesStore(), nil, nil, nil, nil, nil, nil, nil, 6, nil, "", "", 8453)
	chains := testChainConfig()
	chains.SolanaSettlementAuthority = false
	app.ConfigureChains(chains)
	mgr := middleware.New(nil, config.Privy{}, map[string]string{"testkey": "ops"}, nil)
	engine := gin.New()
	engine.Group("/admin", mgr.RequireAdmin()).GET("/deployments", app.HandleAdminListDeployments)
	var got struct {
		Deployments []struct {
			ID          string `json:"id"`
			Schedulable bool   `json:"schedulable"`
		} `json:"deployments"`
	}
	if err := json.Unmarshal(doRequest(engine, "/admin/deployments", "Bearer testkey").Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	schedulable := map[string]bool{}
	for _, d := range got.Deployments {
		schedulable[d.ID] = d.Schedulable
	}
	if len(schedulable) != 2 || !schedulable[scheduleBaseDeployment] || schedulable[scheduleSolanaDeployment] {
		t.Fatalf("schedulable = %v", schedulable)
	}
}
