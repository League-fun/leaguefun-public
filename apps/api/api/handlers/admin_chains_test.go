package handlers

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/chaindashboarddata"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/google/uuid"
)

type chainDashboardStoreFake struct {
	snapshot chaindashboarddata.Snapshot
	calls    *int
	err      error
}

type chainStoreDashboardFake struct{ ChainStore }

func (chainStoreDashboardFake) ChainDeployments(context.Context) (map[string]models.ChainDeployment, error) {
	network := make([]byte, 32)
	network[31] = 1
	return map[string]models.ChainDeployment{"solana-deployment": {ID: "solana-deployment", Family: uint8(chainidentity.FamilySolana), NetworkIdentity: network}}, nil
}

func (fake chainDashboardStoreFake) Snapshot(context.Context, string, time.Time) (chaindashboarddata.Snapshot, error) {
	if fake.calls != nil {
		(*fake.calls)++
	}
	return fake.snapshot, fake.err
}

func adminChainsEngine(app *App) *gin.Engine {
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	admin := engine.Group("/admin")
	admin.GET("/chains", app.HandleAdminListChains)
	admin.GET("/chains/:key", app.HandleAdminGetChain)
	return engine
}

func chainsTestApp(now time.Time) *App {
	app := New(nil, nil, nil, nil, nil, nil, nil, nil, 6, nil, "", "", 8453)
	app.now = func() time.Time { return now }
	app.chains = &chainState{
		config: ChainConfig{
			BaseDeployment: "base-deployment",
			BaseChainID:    8453,
			Chains:         []config.ChainDisplay{{Key: "eip155:8453", Name: "Base", ExplorerAddress: "https://basescan.org/address/{}"}},
		},
		deployments: map[string]deploymentChain{
			"base-deployment": {key: "eip155:8453", name: "Base"},
		},
	}
	period := int64(24 * time.Hour)
	anchor := now.Add(-12 * time.Hour)
	app.ChainDashboard = chainDashboardStoreFake{snapshot: chaindashboarddata.Snapshot{
		OpenPrizePool: big.NewInt(8_000_000),
		Jobs: []models.ScheduledJob{{
			DisplayName: "Daily seed", Enabled: true, Kind: models.KindInterval,
			AnchorAt: &anchor, IntervalNs: &period, SponsorAmountCents: 5_000,
		}},
	}}
	return app
}

func TestAdminChainsKeepsAChainWhoseRPCReadFails(t *testing.T) {
	now := time.Date(2026, 11, 5, 9, 0, 0, 0, time.UTC)
	engine := adminChainsEngine(chainsTestApp(now))
	request := httptest.NewRequest(http.MethodGet, "/admin/chains", nil)
	response := httptest.NewRecorder()
	engine.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, body %s", response.Code, response.Body.String())
	}
	var body struct {
		HasAlerts bool `json:"has_alerts"`
		Chains    []struct {
			Key            string   `json:"key"`
			Status         string   `json:"status"`
			ForecastKnown  bool     `json:"forecast_known"`
			SeedsSevenDays string   `json:"seeds_seven_days"`
			ReadErrors     []string `json:"read_errors"`
			Signer         struct {
				Operations []adminSignerOperation `json:"operations"`
				Projection []adminProjectionPoint `json:"projection"`
				Level      string                 `json:"level"`
			} `json:"signer"`
		} `json:"chains"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if len(body.Chains) != 1 || body.Chains[0].Key != "eip155:8453" || body.Chains[0].Status != "read_error" {
		t.Fatalf("body = %+v", body)
	}
	if body.Chains[0].ForecastKnown || body.Chains[0].SeedsSevenDays != "" || len(body.Chains[0].ReadErrors) == 0 || !body.HasAlerts {
		t.Fatalf("body = %+v", body)
	}
	if body.Chains[0].Signer.Operations == nil || body.Chains[0].Signer.Projection == nil || body.Chains[0].Signer.Level != "unknown" {
		t.Fatalf("failure signer = %+v", body.Chains[0].Signer)
	}
}

func TestAdminChainsMarksForecastUnknownWhenSnapshotFails(t *testing.T) {
	app := chainsTestApp(time.Now())
	app.ChainDashboard = chainDashboardStoreFake{err: errors.New("database offline")}
	response := httptest.NewRecorder()
	adminChainsEngine(app).ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/admin/chains", nil))
	var body struct {
		Chains []adminChainReport `json:"chains"`
	}
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if response.Code != http.StatusOK || len(body.Chains) != 1 || body.Chains[0].ForecastKnown || !strings.Contains(strings.Join(body.Chains[0].ReadErrors, ";"), "database snapshot failed") {
		t.Fatalf("status/body = %d/%+v", response.Code, body)
	}
}

func TestAdminChainDetailReturns404ForAnUnservedKey(t *testing.T) {
	engine := adminChainsEngine(chainsTestApp(time.Now()))
	request := httptest.NewRequest(http.MethodGet, "/admin/chains/eip155:1", nil)
	response := httptest.NewRecorder()
	engine.ServeHTTP(response, request)
	if response.Code != http.StatusNotFound {
		t.Fatalf("status = %d, body %s", response.Code, response.Body.String())
	}
}

func TestAdminChainDetailBuildsOnlyTheRequestedChain(t *testing.T) {
	app := chainsTestApp(time.Now())
	calls := 0
	app.ChainDashboard = chainDashboardStoreFake{snapshot: chaindashboarddata.Snapshot{OpenPrizePool: new(big.Int)}, calls: &calls}
	app.chains.config.SolanaOrder = []string{"solana-deployment"}
	app.chains.config.SolanaDeployments = map[string]solanaprogram.Deployment{"solana-deployment": {}}
	app.chains.deployments["solana-deployment"] = deploymentChain{key: "solana:devnet", name: "Solana devnet"}
	request := httptest.NewRequest(http.MethodGet, "/admin/chains/eip155:8453", nil)
	response := httptest.NewRecorder()
	adminChainsEngine(app).ServeHTTP(response, request)
	if response.Code != http.StatusOK || calls != 1 {
		t.Fatalf("status/calls = %d/%d, body %s", response.Code, calls, response.Body.String())
	}
}

func TestSolanaRPCFailureReturnsEmptySignerArrays(t *testing.T) {
	app := chainsTestApp(time.Now())
	app.chains.config.BaseDeployment = ""
	app.chains.config.Store = chainStoreDashboardFake{}
	app.chains.config.SolanaOrder = []string{"solana-deployment"}
	app.chains.config.SolanaDeployments = map[string]solanaprogram.Deployment{"solana-deployment": {}}
	network := make([]byte, 32)
	network[31] = 1
	key, err := chainidentity.ChainKeyOf(uint8(chainidentity.FamilySolana), network)
	if err != nil {
		t.Fatal(err)
	}
	response := httptest.NewRecorder()
	adminChainsEngine(app).ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/admin/chains/"+key, nil))
	var report adminChainReport
	if err := json.Unmarshal(response.Body.Bytes(), &report); err != nil {
		t.Fatal(err)
	}
	if response.Code != http.StatusOK || report.Signer.Operations == nil || report.Signer.Projection == nil || report.Signer.Level != "unknown" {
		t.Fatalf("status/report = %d/%+v", response.Code, report)
	}
}

func TestSolanaAccountDecoders(t *testing.T) {
	token := make([]byte, 72)
	binary.LittleEndian.PutUint64(token[64:], 123)
	if amount, ok := solanaTokenAmount(token); !ok || amount != 123 {
		t.Fatalf("token amount = %d, %t", amount, ok)
	}

	key := solanatx.PublicKey{31: 9}
	program := make([]byte, 36)
	binary.LittleEndian.PutUint32(program, 2)
	copy(program[4:], key[:])
	if got, ok := programDataAddress(program); !ok || got != key {
		t.Fatalf("program data = %v, %t", got, ok)
	}

	data := make([]byte, 50)
	binary.LittleEndian.PutUint32(data, 3)
	data[12] = 1
	copy(data[13:45], key[:])
	data[45], data[46] = 1, 2
	authority, size, free, ok := programDataDetails(data)
	if !ok || authority == nil || *authority != key || size != 5 || free != 3 {
		t.Fatalf("program data details = %v, %d, %d, %t", authority, size, free, ok)
	}
	data[12] = 0
	authority, size, free, ok = programDataDetails(data)
	if !ok || authority != nil || size != 5 || free != 3 {
		t.Fatalf("immutable program data details = %v, %d, %d, %t", authority, size, free, ok)
	}
	row := upgradeAuthorityRow(authority, key.String())
	if row.Check != "mismatch" || row.Address != nil || row.Note != "No upgrade authority (immutable)" {
		t.Fatalf("immutable authority row = %+v", row)
	}
}

func TestSolanaConfiguredOnlyRowsAreNeverReportedAsMatching(t *testing.T) {
	paused, allocable := false, "0"
	report := &adminChainReport{Paused: &paused, Allocable: &allocable}
	present := &solanatx.Account{}
	accounts := []*solanatx.Account{present, present, present, nil}
	rows := solanaAddresses(solanaprogram.Deployment{}, solanaprogram.Config{}, accounts, nil, context.Background(), report)
	for _, row := range rows {
		switch row.Role {
		case "Config PDA", "Treasury", "Payment mint", "Token program", "System program", "Rent vault":
			if row.Check != "unverified" || row.Expected != nil {
				t.Fatalf("%s compares a configured value with itself: %+v", row.Role, row)
			}
		}
	}
}

func TestSolanaFeeDestinationComparesAssociatedTokenAccount(t *testing.T) {
	recipient := solanatx.PublicKey{31: 7}
	deployment := solanaprogram.Deployment{PaymentMint: solanatx.PublicKey{31: 8}, TokenProgram: solanatx.TokenProgram}
	deployment.FeeDestination = deployment.TokenAccount(recipient)
	live := solanaprogram.Config{FeeRecipient: recipient}
	rows := solanaFeeRows(deployment, live)
	if len(rows) != 2 || rows[0].Address == nil || rows[1].Address == nil || *rows[0].Address == *rows[1].Address || rows[1].Check != "match" {
		t.Fatalf("fee rows = %+v", rows)
	}
}

func TestNonMainnetBaseUsesItsOwnManifestWithoutMismatch(t *testing.T) {
	deployment, err := ParseBaseDeploymentExpected([]byte(`{"chainId":84532,"proxy":"0x1111111111111111111111111111111111111111","implementation":"0x2222222222222222222222222222222222222222","roles":{"admin":"0x3333333333333333333333333333333333333333"}}`))
	if err != nil || deployment.ChainID != 84532 || deployment.Roles.Admin == "" {
		t.Fatalf("deployment = %+v, %v", deployment, err)
	}
	rows := []adminChainAddress{
		addressRow("Gateway proxy", deployment.Proxy, deployment.Proxy, ""),
		addressRow("Implementation", deployment.Implementation, deployment.Implementation, ""),
		addressRow("Admin", deployment.Roles.Admin, deployment.Roles.Admin, ""),
	}
	for _, row := range rows {
		if row.Check != "match" {
			t.Fatalf("non-mainnet row = %+v", row)
		}
	}
	unverified := addressRow("Gateway proxy", deployment.Proxy, "", "")
	if unverified.Expected != nil || unverified.Check != "unverified" {
		t.Fatalf("unverified row = %+v", unverified)
	}
}

func TestExpectedBaseRolesSkipsRolesAbsentFromManifest(t *testing.T) {
	expected := &BaseDeploymentExpected{}
	expected.Roles.Admin = "0x1111111111111111111111111111111111111111"
	roles := expectedBaseRoles(expected)
	if len(roles) != 1 || roles[0].label != "Admin" {
		t.Fatalf("roles = %+v", roles)
	}
}

func TestAddressRowsExposeExplicitChecksAndReadErrors(t *testing.T) {
	if row := addressRow("Known", "0x1", "0x1", ""); row.Check != "match" {
		t.Fatalf("matching row = %+v", row)
	}
	if row := addressRow("Changed", "0x1", "0x2", ""); row.Check != "mismatch" {
		t.Fatalf("mismatching row = %+v", row)
	}
	if row := addressRow("Live only", "0x1", "", ""); row.Check != "unverified" {
		t.Fatalf("unverified row = %+v", row)
	}
	report := adminChainReport{ReadErrors: []string{}}
	row := addressReadFailed(adminChainAddress{Role: "Signer", Note: "SIGNER_ROLE"}, &report, "Signer role read failed")
	if row.Check != "read_failed" || len(report.ReadErrors) != 1 {
		t.Fatalf("row/report = %+v/%+v", row, report.ReadErrors)
	}
	wire, err := json.Marshal(row)
	if err != nil || !strings.Contains(string(wire), `"check":"read_failed"`) || strings.Contains(string(wire), `"mismatch"`) {
		t.Fatalf("wire row = %s, %v", wire, err)
	}
}

func TestSponsorshipGapDoesNotCreateTreasuryAlert(t *testing.T) {
	now := time.Date(2026, 11, 5, 9, 0, 0, 0, time.UTC)
	contractID := uint64(1)
	report := adminChainReport{Family: "evm", Status: "live", Allocable: stringPointer("100000000"), Signer: emptySigner(), Alerts: []adminChainAlert{}, Forecast: []adminForecastRow{}, SponsoredLeagues: []adminSponsoredLeague{}, Schedules: []adminScheduleForecast{}, SponsorshipGap: "0"}
	report = finalizeChainReport(report, chaindashboarddata.Snapshot{Sponsored: []chaindashboarddata.SponsoredLeague{{ID: "one", Name: "Owed", ContractLeagueID: &contractID, SponsorRequestedCents: 15_000, EnrollmentEnd: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour)}}}, now, true)
	if len(report.Alerts) != 0 || report.SeedsSevenDays != "0" || report.MinimumTopUp != "0" || report.SponsorshipGap != "150000000" {
		t.Fatalf("report = %+v", report)
	}
}

func TestClosedEnrollmentDoesNotCountAsOpenSponsorshipGap(t *testing.T) {
	now := time.Date(2026, 11, 5, 9, 0, 0, 0, time.UTC)
	contractID := uint64(7)
	report := adminChainReport{Family: "evm", Status: "live", Signer: emptySigner(), Alerts: []adminChainAlert{}, Forecast: []adminForecastRow{}, SponsoredLeagues: []adminSponsoredLeague{}, Schedules: []adminScheduleForecast{}, SponsorshipGap: "0"}
	snapshot := chaindashboarddata.Snapshot{Sponsored: []chaindashboarddata.SponsoredLeague{{
		ID: "closed", Name: "Funding closed", ContractLeagueID: &contractID,
		SponsorRequestedCents: 15_000, EnrollmentEnd: now.Add(-time.Minute), EndTime: now.Add(time.Hour),
	}}}
	report = finalizeChainReport(report, snapshot, now, false)
	if report.SponsoredOpen != 0 || report.SponsoredUnder != 0 || report.SponsorshipGap != "0" {
		t.Fatalf("open/under/gap = %d/%d/%s", report.SponsoredOpen, report.SponsoredUnder, report.SponsorshipGap)
	}
	if len(report.SponsoredLeagues) != 1 || report.SponsoredLeagues[0].State != "funding_closed" {
		t.Fatalf("sponsored leagues = %+v", report.SponsoredLeagues)
	}
}

func TestOperationRunwayAlertDoesNotRequireDaysLeft(t *testing.T) {
	report := adminChainReport{Family: "evm", Status: "live", Signer: adminChainSigner{Configured: true, Level: "critical", TopUp30Days: "100", Operations: []adminSignerOperation{}, Projection: []adminProjectionPoint{}}, Alerts: []adminChainAlert{}, Forecast: []adminForecastRow{}, SponsoredLeagues: []adminSponsoredLeague{}, Schedules: []adminScheduleForecast{}, SponsorshipGap: "0"}
	report = finalizeChainReport(report, chaindashboarddata.Snapshot{}, time.Now(), true)
	if len(report.Alerts) != 1 || report.Alerts[0].Kind != "signer_low" || report.Alerts[0].Level != "critical" {
		t.Fatalf("alerts = %+v", report.Alerts)
	}
}

func TestScheduleForecastPlansLaggingCursorDueFireAtNow(t *testing.T) {
	now := time.Date(2026, 11, 5, 9, 0, 0, 0, time.UTC)
	period := int64(24 * time.Hour)
	anchor, cursor := now.Add(-2*24*time.Hour), now.Add(-24*time.Hour)
	job := models.ScheduledJob{
		ID: uuid.New(), DisplayName: "Lagging", Enabled: true, Kind: models.KindInterval,
		AnchorAt: &anchor, IntervalNs: &period, LastFireAt: &cursor,
		EnrollmentDurationNs: int64(12 * time.Hour), SponsorAmountCents: 100,
	}
	demands, err := scheduleForecastDemands(chaindashboarddata.Snapshot{Jobs: []models.ScheduledJob{job}}, now, now.Add(7*24*time.Hour))
	if err != nil || len(demands) == 0 || !demands[0].At.Equal(now) {
		t.Fatalf("demands/error = %+v/%v", demands, err)
	}
}

func TestScheduleForecastStartsAfterFutureIntervalCursor(t *testing.T) {
	now := time.Date(2026, 11, 5, 9, 0, 0, 0, time.UTC)
	period := int64(24 * time.Hour)
	anchor := now.Add(24 * time.Hour)
	job := models.ScheduledJob{
		ID: uuid.New(), DisplayName: "Future", Enabled: true, Kind: models.KindInterval,
		AnchorAt: &anchor, IntervalNs: &period, LastFireAt: &anchor,
		EnrollmentDurationNs: int64(12 * time.Hour), SponsorAmountCents: 100,
	}
	demands, err := scheduleForecastDemands(chaindashboarddata.Snapshot{Jobs: []models.ScheduledJob{job}}, now, now.Add(7*24*time.Hour))
	want := anchor.Add(24 * time.Hour)
	if err != nil || len(demands) == 0 || !demands[0].At.Equal(want) {
		t.Fatalf("demands/error = %+v/%v, want first at %s", demands, err, want)
	}
}

func TestScheduleForecastOneShotUsesSchedulerPlanOnce(t *testing.T) {
	now := time.Date(2026, 11, 5, 9, 0, 0, 0, time.UTC)
	period := int64(24 * time.Hour)
	anchor, cursor := now.Add(-2*24*time.Hour), now.Add(-24*time.Hour)
	job := models.ScheduledJob{
		ID: uuid.New(), DisplayName: "Once", Enabled: true, OneShot: true, Kind: models.KindInterval,
		AnchorAt: &anchor, IntervalNs: &period, LastFireAt: &cursor,
		EnrollmentDurationNs: int64(12 * time.Hour), SponsorAmountCents: 100,
	}
	demands, err := scheduleForecastDemands(chaindashboarddata.Snapshot{Jobs: []models.ScheduledJob{job}}, now, now.Add(7*24*time.Hour))
	if err != nil || len(demands) != 1 || !demands[0].At.Equal(now) {
		t.Fatalf("demands/error = %+v/%v", demands, err)
	}
}

// The engine mints a fire one announce lead early, and the seed goes out at
// mint. A forecast at the fire is late and drops the last lead of the window.
func TestScheduleForecastPlacesEachSeedOneAnnounceLeadEarly(t *testing.T) {
	now := time.Date(2026, 11, 5, 9, 0, 0, 0, time.UTC)
	period := int64(24 * time.Hour)
	anchor := time.Date(2026, 11, 1, 12, 0, 0, 0, time.UTC)
	cursor := time.Date(2026, 11, 5, 12, 0, 0, 0, time.UTC)
	job := models.ScheduledJob{
		ID: uuid.New(), DisplayName: "Lead", Enabled: true, Kind: models.KindInterval,
		AnchorAt: &anchor, IntervalNs: &period, LastFireAt: &cursor,
		EnrollmentDurationNs: int64(24 * time.Hour), AnnounceLeadNs: int64(12 * time.Hour),
		SponsorAmountCents: 100,
	}
	demands, err := scheduleForecastDemands(chaindashboarddata.Snapshot{Jobs: []models.ScheduledJob{job}}, now, now.Add(7*24*time.Hour))
	if err != nil {
		t.Fatalf("forecast: %v", err)
	}
	if len(demands) != 7 {
		t.Fatalf("demands = %d, want 7 mints from Nov 6 to Nov 12 00:00", len(demands))
	}
	for i, d := range demands {
		want := time.Date(2026, 11, 6+i, 0, 0, 0, 0, time.UTC)
		if !d.At.Equal(want) {
			t.Errorf("demand %d at %s, want %s", i, d.At, want)
		}
	}
}

// After an outage the engine mints the open fire now, and the next fire is
// already inside its lead, so it mints on the next tick. Its seed is due now,
// not at a mint time that has passed.
func TestScheduleForecastClampsALeadMintInThePastToNow(t *testing.T) {
	now := time.Date(2026, 11, 5, 9, 0, 0, 0, time.UTC)
	period := int64(24 * time.Hour)
	anchor := time.Date(2026, 11, 1, 14, 0, 0, 0, time.UTC)
	cursor := time.Date(2026, 11, 3, 14, 0, 0, 0, time.UTC)
	job := models.ScheduledJob{
		ID: uuid.New(), DisplayName: "Outage", Enabled: true, Kind: models.KindInterval,
		AnchorAt: &anchor, IntervalNs: &period, LastFireAt: &cursor,
		EnrollmentDurationNs: int64(24 * time.Hour), AnnounceLeadNs: int64(12 * time.Hour),
		SponsorAmountCents: 100,
	}
	demands, err := scheduleForecastDemands(chaindashboarddata.Snapshot{Jobs: []models.ScheduledJob{job}}, now, now.Add(7*24*time.Hour))
	if err != nil {
		t.Fatalf("forecast: %v", err)
	}
	if len(demands) < 2 || !demands[0].At.Equal(now) || !demands[1].At.Equal(now) {
		t.Fatalf("demands = %+v, want the open fire and the next one both at now", demands)
	}
}
