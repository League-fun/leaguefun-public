package handlers

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"log/slog"
	"math/big"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/chaindashboard"
	"github.com/League-fun/leaguefun/apps/api/pkg/chaindashboarddata"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule"
	"github.com/League-fun/leaguefun/apps/api/pkg/signerhealth"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/google/uuid"
)

var implementationSlot = common.HexToHash("0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc")

// SignerHealthSource supplies Base signer reads to the chain dashboard.
type SignerHealthSource struct {
	Address    common.Address
	Chain      signerhealth.Reader
	Thresholds signerhealth.Thresholds
}

// BaseDeploymentExpected is the dashboard subset of a committed deployment manifest.
type BaseDeploymentExpected struct {
	ChainID        int64  `json:"chainId"`
	Proxy          string `json:"proxy"`
	Implementation string `json:"implementation"`
	Roles          struct {
		Admin      string `json:"admin"`
		Maintainer string `json:"maintainer"`
		Signer     string `json:"signer"`
	} `json:"roles"`
	AdminSafe struct {
		Address *string `json:"address"`
	} `json:"adminSafe"`
	FeeRecipient string `json:"feeRecipient"`
	PaymentToken string `json:"paymentToken"`
	ProPrice     string `json:"proPrice"`
}

// ParseBaseDeploymentExpected reads the existing deployment source of truth.
func ParseBaseDeploymentExpected(raw []byte) (*BaseDeploymentExpected, error) {
	var deployment BaseDeploymentExpected
	if err := json.Unmarshal(raw, &deployment); err != nil {
		return nil, err
	}
	return &deployment, nil
}

type adminChainAddress struct {
	Role     string  `json:"role"`
	Address  *string `json:"address"`
	Value    *string `json:"value,omitempty"`
	Note     string  `json:"note"`
	Expected *string `json:"expected,omitempty"`
	Check    string  `json:"check"`
}

type adminSignerOperation struct {
	Name       string `json:"name"`
	CostAtomic string `json:"cost_atomic"`
	Left       string `json:"left"`
}

type adminProjectionPoint struct {
	Day           int    `json:"day"`
	BalanceAtomic string `json:"balance_atomic"`
}

type adminChainSigner struct {
	Configured       bool                   `json:"configured"`
	Address          string                 `json:"address,omitempty"`
	Asset            string                 `json:"asset,omitempty"`
	Decimals         int                    `json:"decimals,omitempty"`
	BalanceAtomic    string                 `json:"balance_atomic,omitempty"`
	OperationsLeft   *string                `json:"operations_left"`
	OperationsPerDay float64                `json:"operations_per_day"`
	DaysLeft         *float64               `json:"days_left"`
	EmptyAt          *time.Time             `json:"empty_at"`
	Level            string                 `json:"level"`
	TopUp30Days      string                 `json:"top_up_30_days_atomic"`
	CostBasis        string                 `json:"cost_basis"`
	Operations       []adminSignerOperation `json:"operations"`
	Projection       []adminProjectionPoint `json:"projection"`
	Error            *string                `json:"error,omitempty"`
}

type adminForecastRow struct {
	At             time.Time `json:"at"`
	Name           string    `json:"name"`
	Amount         string    `json:"amount"`
	AllocableAfter *string   `json:"allocable_after"`
	Uncovered      bool      `json:"uncovered"`
}

type adminSponsoredLeague struct {
	ID              string    `json:"id"`
	Name            string    `json:"name"`
	NativeReference string    `json:"native_reference"`
	State           string    `json:"state"`
	Requested       string    `json:"requested"`
	Applied         string    `json:"applied"`
	Missing         string    `json:"missing"`
	Players         int64     `json:"players"`
	EnrollmentEnd   time.Time `json:"enrollment_end"`
}

type adminPendingUpgrade struct {
	Implementation string  `json:"implementation"`
	Data           *string `json:"data"`
	DataHash       string  `json:"data_hash"`
}

type adminScheduleForecast struct {
	ID    string      `json:"id"`
	Name  string      `json:"name"`
	Seed  string      `json:"seed"`
	Runs  []time.Time `json:"runs"`
	Total string      `json:"total"`
}

type adminChainAlert struct {
	Kind          string     `json:"kind"`
	Level         string     `json:"level"`
	At            *time.Time `json:"at,omitempty"`
	Seed          *string    `json:"seed,omitempty"`
	Allocable     *string    `json:"allocable,omitempty"`
	SevenDayTotal *string    `json:"seven_day_total,omitempty"`
	MinimumTopUp  *string    `json:"minimum_top_up,omitempty"`
	EmptyAt       *time.Time `json:"empty_at,omitempty"`
	Fund30Days    *string    `json:"fund_30_days_atomic,omitempty"`
}

type adminChainReport struct {
	Key              string                  `json:"key"`
	Name             string                  `json:"name"`
	DeploymentID     string                  `json:"deployment_id"`
	Family           string                  `json:"family"`
	Status           string                  `json:"status"`
	Paused           *bool                   `json:"paused"`
	Version          *string                 `json:"version"`
	VersionMatches   *bool                   `json:"version_matches_deployment"`
	ExplorerTx       string                  `json:"explorer_tx"`
	ExplorerAddress  string                  `json:"explorer_address"`
	MultisigLabel    string                  `json:"multisig_label"`
	MultisigURL      string                  `json:"multisig_url"`
	MultisigAddress  *string                 `json:"multisig_address"`
	Allocable        *string                 `json:"allocable"`
	HeldOpen         *string                 `json:"held_open"`
	ForecastKnown    bool                    `json:"forecast_known"`
	SeedsSevenDays   string                  `json:"seeds_seven_days"`
	MinimumTopUp     string                  `json:"minimum_top_up"`
	FirstShortAt     *time.Time              `json:"first_short_at"`
	SponsoredOpen    int                     `json:"sponsored_open"`
	SponsoredUnder   int                     `json:"sponsored_underfunded"`
	SponsorshipGap   string                  `json:"sponsorship_gap"`
	PendingUpgrade   *adminPendingUpgrade    `json:"pending_upgrade"`
	Signer           adminChainSigner        `json:"signer"`
	Alerts           []adminChainAlert       `json:"alerts"`
	Forecast         []adminForecastRow      `json:"forecast"`
	SponsoredLeagues []adminSponsoredLeague  `json:"sponsored_leagues"`
	Schedules        []adminScheduleForecast `json:"schedules"`
	Addresses        []adminChainAddress     `json:"addresses"`
	ReadErrors       []string                `json:"read_errors"`
}

// HandleAdminListChains implements GET /admin/chains.
func (app *App) HandleAdminListChains(c *gin.Context) {
	reports := app.adminChainReports(c.Request.Context())
	c.JSON(http.StatusOK, gin.H{"chains": reports, "has_alerts": reportsHaveAlerts(reports)})
}

// HandleAdminGetChain implements GET /admin/chains/:key.
func (app *App) HandleAdminGetChain(c *gin.Context) {
	report, ok := app.adminChainReport(c.Request.Context(), c.Param("key"))
	if ok {
		c.JSON(http.StatusOK, report)
		return
	}
	c.JSON(http.StatusNotFound, gin.H{"error": "chain_not_found"})
}

func (app *App) adminChainReport(ctx context.Context, key string) (adminChainReport, bool) {
	if app.chains == nil {
		return adminChainReport{}, false
	}
	now := app.clock().UTC()
	if app.chains.config.BaseDeployment != "" {
		chain, _ := app.deploymentOf(ctx, app.chains.config.BaseDeployment)
		if chain.key == "" && app.chains.config.BaseChainID > 0 {
			chain.key = fmt.Sprintf("eip155:%d", app.chains.config.BaseChainID)
		}
		if chain.key == key {
			return app.baseChainReport(ctx, now, app.chains.config.BaseDeployment), true
		}
	}
	for _, deploymentID := range app.chains.config.SolanaOrder {
		chain, _ := app.deploymentOf(ctx, deploymentID)
		if chain.key == key {
			deployment, ok := app.chains.config.SolanaDeployments[deploymentID]
			if !ok {
				return adminChainReport{}, false
			}
			return app.solanaChainReport(ctx, now, deploymentID, deployment), true
		}
	}
	return adminChainReport{}, false
}

func reportsHaveAlerts(reports []adminChainReport) bool {
	for _, report := range reports {
		if len(report.Alerts) > 0 || report.Status == "read_error" {
			return true
		}
	}
	return false
}

func (app *App) adminChainReports(ctx context.Context) []adminChainReport {
	if app.chains == nil {
		return []adminChainReport{}
	}
	now := app.clock().UTC()
	reports := make([]adminChainReport, 0, 1+len(app.chains.config.SolanaOrder))
	if app.chains.config.BaseDeployment != "" {
		reports = append(reports, app.baseChainReport(ctx, now, app.chains.config.BaseDeployment))
	}
	for _, deploymentID := range app.chains.config.SolanaOrder {
		deployment, ok := app.chains.config.SolanaDeployments[deploymentID]
		if ok {
			reports = append(reports, app.solanaChainReport(ctx, now, deploymentID, deployment))
		}
	}
	return reports
}

func (app *App) chainReportBase(ctx context.Context, now time.Time, deploymentID, family string) (adminChainReport, chaindashboarddata.Snapshot, bool) {
	chain, known := app.deploymentOf(ctx, deploymentID)
	if !known && family == "evm" && app.chains.config.BaseChainID > 0 {
		chain.key = fmt.Sprintf("eip155:%d", app.chains.config.BaseChainID)
		chain.name = app.chainName(chain.key)
	}
	display, _ := app.chainDisplay(chain.key)
	report := adminChainReport{
		Key: chain.key, Name: chain.name, DeploymentID: deploymentID, Family: family,
		Status: "live", ExplorerTx: display.ExplorerTx, ExplorerAddress: display.ExplorerAddress,
		Alerts: []adminChainAlert{}, Forecast: []adminForecastRow{}, SponsoredLeagues: []adminSponsoredLeague{},
		Schedules: []adminScheduleForecast{}, Addresses: []adminChainAddress{}, ReadErrors: []string{},
		Signer: emptySigner(), SponsorshipGap: "0",
	}
	var snapshot chaindashboarddata.Snapshot
	if app.ChainDashboard == nil {
		report.ReadErrors = append(report.ReadErrors, "dashboard database source is unavailable")
		return report, snapshot, false
	}
	var err error
	snapshot, err = app.ChainDashboard.Snapshot(ctx, deploymentID, now)
	if err != nil {
		slog.Warn("admin chain dashboard database read failed", "deployment", deploymentID, "err", err)
		report.ReadErrors = append(report.ReadErrors, "database snapshot failed")
		return report, snapshot, false
	}
	return report, snapshot, true
}

func (app *App) baseChainReport(ctx context.Context, now time.Time, deploymentID string) adminChainReport {
	report, snapshot, snapshotKnown := app.chainReportBase(ctx, now, deploymentID, "evm")
	expected := app.chains.config.BaseExpected
	if expected != nil && expected.ChainID == app.chains.config.BaseChainID {
		admin := expected.Roles.Admin
		if expected.AdminSafe.Address != nil {
			admin = *expected.AdminSafe.Address
		}
		report.MultisigAddress = stringPointer(admin)
		if expected.AdminSafe.Address != nil || expected.ChainID == 8453 {
			report.MultisigLabel = "Safe"
			report.MultisigURL = "https://app.safe.global/home?safe=base:" + admin
		} else {
			report.MultisigLabel = "Admin"
			report.MultisigURL = strings.Replace(report.ExplorerAddress, "{}", admin, 1)
		}
	}
	if app.GatewayClient == nil {
		report.ReadErrors = append(report.ReadErrors, "Base RPC is unavailable")
		return finalizeChainReport(report, snapshot, now, snapshotKnown)
	}
	opts := &bind.CallOpts{Context: ctx}
	paused, err := app.GatewayClient.Gateway.Paused(opts)
	if err != nil {
		report.ReadErrors = append(report.ReadErrors, "paused state read failed")
	} else {
		report.Paused = &paused
	}
	allocable, err := app.GatewayClient.Gateway.AllocablePrizepool(opts)
	if err != nil {
		report.ReadErrors = append(report.ReadErrors, "allocable treasury read failed")
	} else {
		report.Allocable = bigStringPointer(allocable)
	}
	active, activeErr := app.GatewayClient.Gateway.ActivePrizepool(opts)
	merkle, merkleErr := app.GatewayClient.Gateway.MerkleLiability(opts)
	if activeErr == nil && merkleErr == nil {
		report.HeldOpen = bigStringPointer(new(big.Int).Add(active, merkle))
	} else {
		report.ReadErrors = append(report.ReadErrors, "open league liability read failed")
	}
	implementation, implErr := app.GatewayClient.EthClient.StorageAt(ctx, app.GatewayClient.Address, implementationSlot, nil)
	if implErr != nil || len(implementation) < common.AddressLength {
		report.ReadErrors = append(report.ReadErrors, "implementation read failed")
	} else {
		address := common.BytesToAddress(implementation[len(implementation)-common.AddressLength:]).Hex()
		report.Version = &address
		if expected != nil && expected.Implementation != "" {
			matches := strings.EqualFold(address, expected.Implementation)
			report.VersionMatches = &matches
		}
	}
	report.Signer = app.baseSigner(ctx, now, snapshot.OperationCount)
	if report.Signer.Error != nil {
		report.ReadErrors = append(report.ReadErrors, *report.Signer.Error)
	}
	report.Addresses = app.baseAddresses(opts, report.Version, expected, &report)
	return finalizeChainReport(report, snapshot, now, snapshotKnown)
}

func (app *App) baseSigner(ctx context.Context, now time.Time, operations uint64) adminChainSigner {
	if app.SignerHealth == nil {
		return emptySigner()
	}
	source := app.SignerHealth
	report, err := signerhealth.Read(ctx, source.Chain, source.Address, source.Thresholds)
	if err != nil {
		message := "signer balance or gas price read failed"
		return adminChainSigner{Configured: true, Address: source.Address.Hex(), Asset: "ETH", Decimals: 18, Level: "unknown", Error: &message, Operations: []adminSignerOperation{}, Projection: []adminProjectionPoint{}}
	}
	feeCap := signerhealth.FeeCap(report.GasPrice)
	costs := make([]chaindashboard.OperationCost, 0, len(signerhealth.Operations))
	for _, operation := range signerhealth.Operations {
		costs = append(costs, chaindashboard.OperationCost{Name: operation.Name, Cost: new(big.Int).Mul(feeCap, new(big.Int).SetUint64(operation.Gas))})
	}
	assessed := chaindashboard.AssessSigner(chaindashboard.SignerInput{Now: now, Balance: report.Balance, Costs: costs, OperationCount: operations, Warn: source.Thresholds.Warn, Critical: source.Thresholds.Critical})
	return signerResponse(source.Address.Hex(), "ETH", 18, report.Balance, "fee cap × gas per operation", assessed)
}

func emptySigner() adminChainSigner {
	return adminChainSigner{Configured: false, Level: "unknown", TopUp30Days: "0", Operations: []adminSignerOperation{}, Projection: []adminProjectionPoint{}}
}

func (app *App) baseAddresses(opts *bind.CallOpts, implementation *string, expected *BaseDeploymentExpected, report *adminChainReport) []adminChainAddress {
	proxy := app.GatewayClient.Address.Hex()
	proxyExpected, implementationExpected := "", (*string)(nil)
	if expected != nil {
		proxyExpected = expected.Proxy
		implementationExpected = optionalString(expected.Implementation)
	}
	rows := []adminChainAddress{
		addressRow("Gateway proxy", proxy, proxyExpected, "Users and the scheduler call this address"),
		addressRowOptional("Implementation (EIP-1967)", implementation, implementationExpected, "Live proxy implementation"),
	}
	if expected != nil {
		for _, role := range expectedBaseRoles(expected) {
			rows = append(rows, app.baseRoleRow(opts, role.label, role.address, role.id, role.note, report))
		}
	}
	pending, err := app.GatewayClient.Gateway.PendingUpgrade(opts)
	if err != nil {
		rows = append(rows, adminChainAddress{Role: "Pending upgrade", Note: "Live read failed", Check: "read_failed"})
		report.ReadErrors = append(report.ReadErrors, "pending upgrade read failed")
	} else if pending.Exists {
		address := pending.NewImplementation.Hex()
		rows = append(rows, adminChainAddress{Role: "Pending upgrade", Address: &address, Note: "Awaiting Safe approval", Check: "unverified"})
		report.PendingUpgrade = &adminPendingUpgrade{Implementation: address, DataHash: common.BytesToHash(pending.DataHash[:]).Hex()}
		if data, err := pendingUpgradeCalldata(opts.Context, app.GatewayClient.EthClient, app.GatewayClient.Address, pending); err == nil {
			report.PendingUpgrade.Data = &data
		} else {
			slog.Warn("admin chain dashboard pending upgrade data read failed", "err", err)
			report.ReadErrors = append(report.ReadErrors, "pending upgrade data read failed")
		}
	} else {
		rows = append(rows, adminChainAddress{Role: "Pending upgrade", Note: "None proposed", Check: "unverified"})
	}
	feeRecipient, feeErr := app.GatewayClient.Gateway.FeeRecipient(opts)
	paymentToken, tokenErr := app.GatewayClient.Gateway.PaymentToken(opts)
	rows = append(rows,
		liveBaseAddress("Fee recipient", feeRecipient, feeErr, expectedValue(expected, func(value *BaseDeploymentExpected) string { return value.FeeRecipient }), "Protocol fees and PRO purchases", report),
		liveBaseAddress("Payment token", paymentToken, tokenErr, expectedValue(expected, func(value *BaseDeploymentExpected) string { return value.PaymentToken }), "Payment token; 6 decimals", report),
	)
	if price, err := app.GatewayClient.Gateway.ProPrice(opts); err == nil {
		value := price.String()
		row := adminChainAddress{Role: "PRO price", Value: &value, Note: "Atomic USDC", Check: "unverified"}
		if expected != nil && expected.ProPrice != "" {
			row.Expected = stringPointer(expected.ProPrice)
			row.Check = addressCheck(value == expected.ProPrice)
		}
		rows = append(rows, row)
	} else {
		rows = append(rows, adminChainAddress{Role: "PRO price", Note: "Live read failed", Check: "read_failed"})
		report.ReadErrors = append(report.ReadErrors, "PRO price read failed")
	}
	return rows
}

type baseRoleExpectation struct {
	label   string
	address string
	id      [32]byte
	note    string
}

func expectedBaseRoles(expected *BaseDeploymentExpected) []baseRoleExpectation {
	candidates := []baseRoleExpectation{
		{label: "Admin", address: expected.Roles.Admin, note: "DEFAULT_ADMIN_ROLE"},
		{label: "Maintainer", address: expected.Roles.Maintainer, id: [32]byte(crypto.Keccak256Hash([]byte("MAINTAINER_ROLE"))), note: "MAINTAINER_ROLE"},
		{label: "Signer", address: expected.Roles.Signer, id: [32]byte(crypto.Keccak256Hash([]byte("SIGNER_ROLE"))), note: "SIGNER_ROLE; vouchers and settlements"},
	}
	roles := make([]baseRoleExpectation, 0, len(candidates))
	for _, candidate := range candidates {
		if candidate.address != "" {
			roles = append(roles, candidate)
		}
	}
	return roles
}

func (app *App) baseRoleRow(opts *bind.CallOpts, role, address string, roleID [32]byte, note string, report *adminChainReport) adminChainAddress {
	row := addressRow(role, address, address, note)
	hasRole, err := app.GatewayClient.Gateway.HasRole(opts, roleID, common.HexToAddress(address))
	if err != nil {
		row = addressReadFailed(row, report, role+" role read failed")
	} else if !hasRole {
		row.Check = "mismatch"
		row.Note += "; role missing on chain"
	}
	return row
}

func liveBaseAddress(role string, address common.Address, err error, expected, note string, report *adminChainReport) adminChainAddress {
	if err != nil {
		return addressReadFailed(adminChainAddress{Role: role, Note: "Live read failed"}, report, role+" read failed")
	}
	value := address.Hex()
	return addressRow(role, value, expected, note)
}

func (app *App) solanaChainReport(ctx context.Context, now time.Time, deploymentID string, deployment solanaprogram.Deployment) adminChainReport {
	report, snapshot, snapshotKnown := app.chainReportBase(ctx, now, deploymentID, "solana")
	report.MultisigLabel, report.MultisigURL = "Squads", "https://app.squads.so/"
	program := solanatx.PublicKey(deployment.Program).String()
	report.Version = &program
	if app.chains.config.SolanaRPC == nil {
		report.ReadErrors = append(report.ReadErrors, "Solana RPC is unavailable")
		return finalizeChainReport(report, snapshot, now, snapshotKnown)
	}
	rpc := app.chains.config.SolanaRPC
	accounts, _, err := rpc.Accounts(ctx, []solanatx.PublicKey{deployment.Config, deployment.TreasuryVault, deployment.RentVault(), deployment.Program}, solanatx.Confirmed)
	if err != nil {
		report.ReadErrors = append(report.ReadErrors, "Solana account read failed")
		return finalizeChainReport(report, snapshot, now, snapshotKnown)
	}
	var live solanaprogram.Config
	if accounts[0] == nil {
		report.ReadErrors = append(report.ReadErrors, "Config account is absent")
	} else if decoded, decodeErr := solanaprogram.DecodeConfig(accounts[0].Data); decodeErr != nil {
		report.ReadErrors = append(report.ReadErrors, "Config account decode failed")
	} else {
		live = decoded
		report.Paused = &live.Paused
		admin := solanatx.PublicKey(live.Admin).String()
		report.MultisigAddress = &admin
	}
	if accounts[1] == nil {
		report.ReadErrors = append(report.ReadErrors, "treasury account is absent")
	} else if amount, ok := solanaTokenAmount(accounts[1].Data); !ok {
		report.ReadErrors = append(report.ReadErrors, "treasury account decode failed")
	} else {
		value := strconv.FormatUint(amount, 10)
		report.Allocable = &value
	}
	if snapshot.OpenPrizePool != nil {
		report.HeldOpen = bigStringPointer(snapshot.OpenPrizePool)
	}
	report.Signer = app.solanaSigner(ctx, now, live, snapshot.OperationCount)
	if report.Signer.Error != nil {
		report.ReadErrors = append(report.ReadErrors, *report.Signer.Error)
	}
	report.Addresses = solanaAddresses(deployment, live, accounts, rpc, ctx, &report)
	return finalizeChainReport(report, snapshot, now, snapshotKnown)
}

func (app *App) solanaSigner(ctx context.Context, now time.Time, live solanaprogram.Config, operations uint64) adminChainSigner {
	address := solanatx.PublicKey(live.SettlementAuthority)
	if address == (solanatx.PublicKey{}) {
		return emptySigner()
	}
	balance, err := app.chains.config.SolanaRPC.Balance(ctx, address, solanatx.Confirmed)
	if err != nil {
		message := "signer balance read failed"
		return adminChainSigner{Configured: true, Address: address.String(), Asset: "SOL", Decimals: 9, Level: "unknown", Error: &message, Operations: []adminSignerOperation{}, Projection: []adminProjectionPoint{}}
	}
	costs := []chaindashboard.OperationCost{
		{Name: "create_league", Cost: new(big.Int).SetUint64(solanatx.LamportsPerSignature)},
		{Name: "publish_settlement", Cost: new(big.Int).SetUint64(solanatx.LamportsPerSignature)},
		{Name: "cancel_league", Cost: new(big.Int).SetUint64(solanatx.LamportsPerSignature)},
	}
	thresholds := app.chains.config.SignerThresholds
	assessed := chaindashboard.AssessSigner(chaindashboard.SignerInput{Now: now, Balance: new(big.Int).SetUint64(balance), Costs: costs, OperationCount: operations, Warn: thresholds.Warn, Critical: thresholds.Critical})
	return signerResponse(address.String(), "SOL", 9, new(big.Int).SetUint64(balance), "5,000 lamport base fee + 0 priority fee", assessed)
}

func signerResponse(address, asset string, decimals int, balance *big.Int, basis string, report chaindashboard.SignerReport) adminChainSigner {
	response := adminChainSigner{
		Configured: true, Address: address, Asset: asset, Decimals: decimals,
		BalanceAtomic: balance.String(), OperationsPerDay: report.OperationsPerDay,
		DaysLeft: report.DaysLeft, EmptyAt: report.EmptyAt, Level: report.Level,
		TopUp30Days: report.TopUp30Days.String(), CostBasis: basis,
		Operations: []adminSignerOperation{}, Projection: []adminProjectionPoint{},
	}
	if report.OperationsLeft != nil {
		value := report.OperationsLeft.String()
		response.OperationsLeft = &value
	}
	for _, operation := range report.Runways {
		response.Operations = append(response.Operations, adminSignerOperation{Name: operation.Name, CostAtomic: operation.Cost.String(), Left: operation.Left.String()})
	}
	for _, point := range report.Projection {
		response.Projection = append(response.Projection, adminProjectionPoint{Day: point.Day, BalanceAtomic: point.Balance.String()})
	}
	return response
}

func solanaAddresses(deployment solanaprogram.Deployment, live solanaprogram.Config, accounts []*solanatx.Account, rpc *solanatx.RPC, ctx context.Context, report *adminChainReport) []adminChainAddress {
	program := deployment.Program.String()
	config := deployment.Config.String()
	treasury := deployment.TreasuryVault.String()
	rent := deployment.RentVault().String()
	mint := deployment.PaymentMint.String()
	adminExpected := ""
	rows := []adminChainAddress{
		addressRow("Program ID", program, "", "Committed value is unavailable for this cluster"),
		addressRow("Event authority", deployment.EventAuthority().String(), "", "Anchor event CPI authority"),
		addressRow("Config PDA", config, "", pausedNote(live.Paused)),
		addressRow("Treasury", treasury, "", "Allocable USDC for seeds"),
		addressRow("Payment mint", mint, "", "Payment mint; 6 decimals"),
		addressRow("Token program", deployment.TokenProgram.String(), "", "Payment-token program"),
		addressRow("System program", solanatx.SystemProgram.String(), "", "Native SOL transfers"),
	}
	if len(accounts) <= 3 || accounts[3] == nil {
		rows[0] = addressReadFailed(rows[0], report, "program account read failed")
	}
	if len(accounts) == 0 || accounts[0] == nil || report.Paused == nil {
		rows[2].Check = "read_failed"
	}
	if len(accounts) <= 1 || accounts[1] == nil || report.Allocable == nil {
		rows[3].Check = "read_failed"
	}
	if live != (solanaprogram.Config{}) {
		admin := solanatx.PublicKey(live.Admin).String()
		adminExpected = admin
		maintainer := solanatx.PublicKey(live.Maintainer).String()
		signer := solanatx.PublicKey(live.SettlementAuthority).String()
		voucherSigner := solanatx.PublicKey(live.VoucherSigner).String()
		paymentMint := solanatx.PublicKey(live.PaymentMint).String()
		rows = append(rows,
			addressRow("Config admin", admin, "", "set_roles and withdraw_rent_vault"),
			addressRow("Maintainer", maintainer, "", "Pauses, sets the PRO price, and funds rent"),
			addressRow("Signer", signer, "", "Settlement authority; pays transaction fees"),
			addressRow("Voucher signer", voucherSigner, deployment.VoucherSigner.String(), "Signs off-chain vouchers"),
			addressRow("Payment mint (live Config)", paymentMint, mint, "Config payment mint"),
		)
		rows = append(rows, solanaFeeRows(deployment, live)...)
		price := strconv.FormatUint(live.ProPrice, 10)
		rows = append(rows, adminChainAddress{Role: "PRO price", Value: &price, Note: "Atomic USDC", Check: "unverified"})
	}
	rentNote := "Rent vault balance unavailable"
	if len(accounts) > 2 && accounts[2] != nil {
		rentNote = fmt.Sprintf("%d lamports", accounts[2].Lamports)
	} else {
		report.ReadErrors = append(report.ReadErrors, "rent vault balance read failed")
	}
	rentRow := addressRow("Rent vault", rent, "", rentNote)
	if len(accounts) <= 2 || accounts[2] == nil {
		rentRow.Check = "read_failed"
	}
	rows = append(rows, rentRow)
	if len(accounts) > 3 && accounts[3] != nil {
		if dataAddress, ok := programDataAddress(accounts[3].Data); ok {
			programData := dataAddress.String()
			row := adminChainAddress{Role: "Program data", Address: &programData, Note: "Upgradeable loader data", Check: "unverified"}
			if details, _, err := rpc.Accounts(ctx, []solanatx.PublicKey{dataAddress}, solanatx.Confirmed); err == nil && details[0] != nil {
				authority, size, free, parsed := programDataDetails(details[0].Data)
				if parsed {
					row.Note = fmt.Sprintf("%d bytes; %d bytes free", size, free)
					rows = append(rows, row, upgradeAuthorityRow(authority, adminExpected))
					return rows
				}
			}
			row.Check = "read_failed"
			report.ReadErrors = append(report.ReadErrors, "program data read failed")
			rows = append(rows, row)
		} else {
			rows = append(rows, adminChainAddress{Role: "Program data", Note: "Live read failed", Check: "read_failed"})
			report.ReadErrors = append(report.ReadErrors, "program data address decode failed")
		}
	}
	return rows
}

func solanaFeeRows(deployment solanaprogram.Deployment, live solanaprogram.Config) []adminChainAddress {
	recipient := solanatx.PublicKey(live.FeeRecipient)
	return []adminChainAddress{
		addressRow("Fee recipient", recipient.String(), "", "Protocol fee wallet"),
		addressRow("Fee destination", deployment.TokenAccount(recipient).String(), deployment.FeeDestination.String(), "Fee recipient payment-token account"),
	}
}

func upgradeAuthorityRow(authority *solanatx.PublicKey, expected string) adminChainAddress {
	if authority == nil {
		return adminChainAddress{Role: "Upgrade authority", Note: "No upgrade authority (immutable)", Expected: optionalString(expected), Check: "mismatch"}
	}
	return addressRow("Upgrade authority", authority.String(), expected, "Squads vault")
}

func pausedNote(paused bool) string {
	if paused {
		return "Config is paused"
	}
	return "Config is live"
}

func solanaTokenAmount(data []byte) (uint64, bool) {
	if len(data) < 72 {
		return 0, false
	}
	return binary.LittleEndian.Uint64(data[64:72]), true
}

func programDataAddress(data []byte) (solanatx.PublicKey, bool) {
	if len(data) < 36 || binary.LittleEndian.Uint32(data[:4]) != 2 {
		return solanatx.PublicKey{}, false
	}
	return solanatx.PublicKey(data[4:36]), true
}

func programDataDetails(data []byte) (*solanatx.PublicKey, int, int, bool) {
	if len(data) < 45 || binary.LittleEndian.Uint32(data[:4]) != 3 {
		return nil, 0, 0, false
	}
	var authority *solanatx.PublicKey
	if data[12] == 1 {
		value := solanatx.PublicKey(data[13:45])
		authority = &value
	}
	program := data[45:]
	deployed := len(program)
	for deployed > 0 && program[deployed-1] == 0 {
		deployed--
	}
	return authority, len(program), len(program) - deployed, true
}

func finalizeChainReport(report adminChainReport, snapshot chaindashboarddata.Snapshot, now time.Time, snapshotKnown bool) adminChainReport {
	allocable := parseBigPointer(report.Allocable)
	if snapshotKnown && allocable != nil {
		demands, planningErr := scheduleForecastDemands(snapshot, now, now.Add(7*24*time.Hour))
		forecast, err := chaindashboard.BuildForecast(chaindashboard.ForecastInput{Allocable: allocable, Demands: demands})
		if planningErr != nil {
			err = planningErr
		}
		if err != nil {
			report.ReadErrors = append(report.ReadErrors, "schedule forecast failed")
		} else {
			report.ForecastKnown = true
			report.SeedsSevenDays = forecast.Total.String()
			report.MinimumTopUp = forecast.MinimumTopUp.String()
			if forecast.FirstShort != nil {
				report.FirstShortAt = &forecast.FirstShort.At
			}
			for _, row := range forecast.Rows {
				var after *string
				if row.AllocableAfter != nil {
					value := row.AllocableAfter.String()
					after = &value
				}
				report.Forecast = append(report.Forecast, adminForecastRow{At: row.At, Name: row.Name, Amount: row.Amount.String(), AllocableAfter: after, Uncovered: row.Uncovered})
			}
			report.Schedules = scheduleForecasts(snapshot.Jobs, forecast.Rows)
			if forecast.FirstShort != nil {
				seed, total, topUp := forecast.FirstShort.Amount.String(), forecast.Total.String(), forecast.MinimumTopUp.String()
				report.Alerts = append(report.Alerts, adminChainAlert{Kind: "treasury_short", Level: "critical", At: &forecast.FirstShort.At, Seed: &seed, Allocable: report.Allocable, SevenDayTotal: &total, MinimumTopUp: &topUp})
			}
		}
	}
	for _, league := range snapshot.Sponsored {
		row := sponsoredResponse(league, now, report.Family)
		report.SponsoredLeagues = append(report.SponsoredLeagues, row)
		if row.State == "open" {
			report.SponsoredOpen++
			if row.Missing != "0" {
				report.SponsoredUnder++
				gap, _ := new(big.Int).SetString(row.Missing, 10)
				current, _ := new(big.Int).SetString(report.SponsorshipGap, 10)
				report.SponsorshipGap = new(big.Int).Add(current, gap).String()
			}
		}
	}
	if report.Signer.Configured && (report.Signer.Level == "warn" || report.Signer.Level == "critical") {
		level := report.Signer.Level
		fund := report.Signer.TopUp30Days
		report.Alerts = append(report.Alerts, adminChainAlert{Kind: "signer_low", Level: level, EmptyAt: report.Signer.EmptyAt, Fund30Days: &fund})
	}
	if len(report.ReadErrors) > 0 {
		report.Status = "read_error"
	} else if report.Paused != nil && *report.Paused {
		report.Status = "paused"
	}
	return report
}

func scheduleForecastDemands(snapshot chaindashboarddata.Snapshot, now, until time.Time) ([]chaindashboard.ForecastDemand, error) {
	jobs := make(map[uuid.UUID]models.ScheduledJob, len(snapshot.Jobs))
	for _, job := range snapshot.Jobs {
		jobs[job.ID] = job
	}
	demands := make([]chaindashboard.ForecastDemand, 0, len(snapshot.Jobs)+len(snapshot.OpenFailures))
	for _, fire := range snapshot.OpenFailures {
		job, ok := jobs[fire.JobID]
		if !ok || job.SponsorAmountCents <= 0 {
			continue
		}
		demands = append(demands, forecastDemand(job, now))
	}
	for _, job := range snapshot.Jobs {
		if !job.Enabled || job.SponsorAmountCents <= 0 {
			continue
		}
		fires, err := plannedScheduleFires(job, now, until)
		if err != nil {
			return nil, fmt.Errorf("forecast %s: %w", job.DisplayName, err)
		}
		for _, at := range fires {
			demands = append(demands, forecastDemand(job, at))
		}
	}
	return demands, nil
}

func plannedScheduleFires(job models.ScheduledJob, now, until time.Time) ([]time.Time, error) {
	if job.LastFireAt == nil {
		return nil, nil
	}
	first, ok, err := nextFireFromCursor(job, now)
	if err != nil || !ok {
		return nil, err
	}
	decision, err := schedule.PlanFire(job, now)
	if err != nil {
		return nil, err
	}
	cursor := scheduleCursor(job, now)
	fires := []time.Time{}
	if decision.Mint != nil {
		fires = append(fires, now)
		cursor = decision.Mint.FireAt
		if job.OneShot {
			return fires, nil
		}
	} else if decision.Skip != nil {
		cursor = decision.Skip.FireAt
		if job.OneShot {
			return fires, nil
		}
	}
	next := first
	if decision.Mint != nil || decision.Skip != nil {
		next, ok, err = schedule.NextFire(job, cursor)
		if err != nil || !ok {
			return fires, err
		}
	}
	// The engine mints, and so reserves the seed, one announce lead before
	// each fire.
	lead := schedule.MintLead(job)
	for {
		mintAt := next.Add(-lead)
		if mintAt.After(until) {
			return fires, nil
		}
		if mintAt.Before(now) {
			mintAt = now
		}
		fires = append(fires, mintAt)
		if job.OneShot {
			return fires, nil
		}
		cursor = next
		next, ok, err = schedule.NextFire(job, cursor)
		if err != nil || !ok {
			return fires, err
		}
	}
}

func forecastDemand(job models.ScheduledJob, at time.Time) chaindashboard.ForecastDemand {
	amount := new(big.Int).Mul(big.NewInt(int64(job.SponsorAmountCents)), big.NewInt(10_000))
	return chaindashboard.ForecastDemand{At: at, SourceID: job.ID.String(), Name: job.DisplayName, Amount: amount}
}

func sponsoredResponse(league chaindashboarddata.SponsoredLeague, now time.Time, family string) adminSponsoredLeague {
	requested := new(big.Int).Mul(new(big.Int).SetUint64(uint64(league.SponsorRequestedCents)), big.NewInt(10_000))
	applied := new(big.Int).Mul(new(big.Int).SetUint64(uint64(league.SponsorAppliedCents)), big.NewInt(10_000))
	missing := new(big.Int).Sub(requested, applied)
	if missing.Sign() < 0 {
		missing.SetInt64(0)
	}
	state := "settled"
	if league.CancelledAt != nil {
		state = "cancelled"
	} else if league.IsOpen(now) {
		state = "open"
	} else if league.EndTime.After(now) {
		state = "funding_closed"
	}
	return adminSponsoredLeague{
		ID: league.ID, Name: league.Name, NativeReference: nativeLeagueReference(league, family), State: state,
		Requested: requested.String(), Applied: applied.String(), Missing: missing.String(), Players: league.ParticipantCount,
		EnrollmentEnd: league.EnrollmentEnd,
	}
}

func nativeLeagueReference(league chaindashboarddata.SponsoredLeague, family string) string {
	if family == "evm" && league.ContractLeagueID != nil {
		return strconv.FormatUint(*league.ContractLeagueID, 10)
	}
	if family == "solana" && len(league.NativeReference) == 32 {
		return solanatx.PublicKey(league.NativeReference).String()
	}
	return ""
}

func scheduleForecasts(jobs []models.ScheduledJob, rows []chaindashboard.ForecastRow) []adminScheduleForecast {
	byJob := map[string][]time.Time{}
	for _, row := range rows {
		byJob[row.SourceID] = append(byJob[row.SourceID], row.At)
	}
	out := []adminScheduleForecast{}
	for _, job := range jobs {
		runs := byJob[job.ID.String()]
		if len(runs) == 0 || job.SponsorAmountCents <= 0 {
			continue
		}
		seed := new(big.Int).Mul(big.NewInt(int64(job.SponsorAmountCents)), big.NewInt(10_000))
		total := new(big.Int).Mul(seed, big.NewInt(int64(len(runs))))
		out = append(out, adminScheduleForecast{ID: job.ID.String(), Name: job.DisplayName, Seed: seed.String(), Runs: runs, Total: total.String()})
	}
	return out
}

func addressRow(role, actual, expected, note string) adminChainAddress {
	row := adminChainAddress{Role: role, Address: stringPointer(actual), Note: note, Check: "unverified"}
	if expected != "" {
		row.Expected = stringPointer(expected)
		row.Check = addressCheck(equalAddress(actual, expected))
	}
	return row
}

func addressRowOptional(role string, actual, expected *string, note string) adminChainAddress {
	row := adminChainAddress{Role: role, Address: actual, Expected: expected, Note: note, Check: "unverified"}
	if actual == nil {
		row.Check = "read_failed"
		return row
	}
	if actual != nil && expected != nil {
		row.Check = addressCheck(equalAddress(*actual, *expected))
	}
	return row
}

func addressCheck(matches bool) string {
	if matches {
		return "match"
	}
	return "mismatch"
}

func addressReadFailed(row adminChainAddress, report *adminChainReport, message string) adminChainAddress {
	row.Check = "read_failed"
	if !strings.Contains(row.Note, "read failed") {
		row.Note += "; live read failed"
	}
	report.ReadErrors = append(report.ReadErrors, message)
	return row
}

func equalAddress(left, right string) bool {
	return strings.EqualFold(strings.TrimSpace(left), strings.TrimSpace(right))
}

func parseBigPointer(value *string) *big.Int {
	if value == nil {
		return nil
	}
	parsed, ok := new(big.Int).SetString(*value, 10)
	if !ok {
		return nil
	}
	return parsed
}

func stringPointer(value string) *string { return &value }

func optionalString(value string) *string {
	if value == "" {
		return nil
	}
	return &value
}

func expectedValue(deployment *BaseDeploymentExpected, read func(*BaseDeploymentExpected) string) string {
	if deployment == nil {
		return ""
	}
	return read(deployment)
}

func bigStringPointer(value *big.Int) *string {
	text := value.String()
	return &text
}
