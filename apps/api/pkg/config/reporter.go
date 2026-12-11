package config

import (
	"fmt"
	"math/big"
	"os"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
)

const (
	defaultReporterLaunchDate          = "2026-10-01"
	defaultReporterInterval            = time.Hour
	defaultReporterRequestPollInterval = time.Minute
	// One day of Base blocks at 200 ms a block. docs/DECISIONS.md, 2026-11-16,
	// "KPI reporter RPC cost", row 2.
	defaultReporterBaseLogRange uint64 = 432_000
)

func parseReporterLaunchDate(raw string) time.Time {
	launchDate := strings.TrimSpace(raw)
	if launchDate == "" {
		launchDate = defaultReporterLaunchDate
	}
	launch, err := time.Parse(time.DateOnly, launchDate)
	if err != nil {
		panic(fmt.Sprintf("config: reporter.launch_date must use YYYY-MM-DD: %v", err))
	}
	return launch
}

type reporterConfigDoc struct {
	LaunchDate          string `yaml:"launch_date"`
	CloudflareAccountID string `yaml:"cloudflare_account_id"`
	CloudflareSiteTag   string `yaml:"cloudflare_site_tag"`
	CloudflareHost      string `yaml:"cloudflare_host"`
	Interval            string `yaml:"interval"`
	RequestPollInterval string `yaml:"request_poll_interval"`
	BaseLogRange        int64  `yaml:"base_log_range"`
}

type Reporter struct {
	Database                 Database
	BaseRPCURL               string
	GatewayContractAddress   string
	PreviousGatewayAddresses []string
	SolanaDeployments        []SolanaDeployment
	SolanaRPCURL             string
	PrivyAppID               string
	PrivyAppSecret           string
	SentryDSN                string
	ChainID                  *big.Int
	LaunchDate               time.Time
	CloudflareAccountID      string
	CloudflareSiteTag        string
	CloudflareHost           string
	CloudflareToken          string
	Interval                 time.Duration
	RequestPollInterval      time.Duration
	BaseLogRange             uint64
}

func LoadReporter() *Reporter {
	appCfg, _ := LoadConfig(os.Getenv("APP_ENV"), configPath())
	secrets := loadReporterSecrets(reporterSecretsPath())
	errtrack.RegisterSecrets(secrets.PrivyAppSecret, secrets.GatewayRPCURL, secrets.SolanaRPCURL, secrets.CloudflareAnalyticsToken)
	reporterSettlement := appCfg.settlement
	reporterSettlement.PrizeFiles = prizeFilesDoc{}
	settlement := loadSettlement(reporterSettlement, SecretsConfig{SolanaRPCURL: secrets.SolanaRPCURL})

	launch := parseReporterLaunchDate(appCfg.reporter.LaunchDate)
	var err error
	interval := defaultReporterInterval
	if raw := strings.TrimSpace(appCfg.reporter.Interval); raw != "" {
		interval, err = time.ParseDuration(raw)
		if err != nil || interval <= 0 {
			panic(fmt.Sprintf("config: reporter.interval must be a positive duration, got %q", raw))
		}
	}
	requestPollInterval := defaultReporterRequestPollInterval
	if raw := strings.TrimSpace(appCfg.reporter.RequestPollInterval); raw != "" {
		requestPollInterval, err = time.ParseDuration(raw)
		if err != nil || requestPollInterval <= 0 {
			panic(fmt.Sprintf("config: reporter.request_poll_interval must be a positive duration, got %q", raw))
		}
	}
	baseLogRange := defaultReporterBaseLogRange
	if raw := appCfg.reporter.BaseLogRange; raw != 0 {
		if raw < 0 {
			panic(fmt.Sprintf("config: reporter.base_log_range must be a positive block count, got %d", raw))
		}
		baseLogRange = uint64(raw)
	}

	return &Reporter{
		Database:                 loadDatabase(appCfg.dbPools.reporter),
		BaseRPCURL:               requireField("gateway_rpc_url", secrets.GatewayRPCURL),
		GatewayContractAddress:   requireField("gateway_contract_address", appCfg.GatewayContractAddress),
		PreviousGatewayAddresses: normalizePreviousGatewayAddresses(appCfg.GatewayContractAddress, appCfg.PreviousGatewayAddresses),
		SolanaDeployments:        settlement.Solana,
		SolanaRPCURL:             strings.TrimSpace(secrets.SolanaRPCURL),
		PrivyAppID:               requireField("privy_app_id", appCfg.PrivyAppID),
		PrivyAppSecret:           requireField("privy_app_secret", secrets.PrivyAppSecret),
		SentryDSN:                appCfg.SentryDSN,
		ChainID:                  ParseChainID(appCfg.ChainID),
		LaunchDate:               launch,
		CloudflareAccountID:      strings.TrimSpace(appCfg.reporter.CloudflareAccountID),
		CloudflareSiteTag:        strings.TrimSpace(appCfg.reporter.CloudflareSiteTag),
		CloudflareHost:           strings.TrimSpace(appCfg.reporter.CloudflareHost),
		CloudflareToken:          strings.TrimSpace(secrets.CloudflareAnalyticsToken),
		Interval:                 interval,
		RequestPollInterval:      requestPollInterval,
		BaseLogRange:             baseLogRange,
	}
}
