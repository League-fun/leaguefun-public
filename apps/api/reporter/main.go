package main

import (
	"context"
	"fmt"
	"log"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/ethclient"
	"github.com/ethereum/go-ethereum/rpc"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/cloudflare"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/kpireport"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

const (
	baseRPCTimeout = 30 * time.Second

	solanaRPCInterval = 250 * time.Millisecond
	solanaRPCBackoff  = time.Second
	solanaRPCRetries  = 4
)

func main() {
	os.Exit(run())
}

func run() int {
	if len(os.Args) > 1 && os.Args[1] == "--extract-secrets" {
		if len(os.Args) != 4 {
			fmt.Fprintln(os.Stderr, "usage: reporter --extract-secrets <source> <destination>")
			return 2
		}
		if err := config.ExtractReporterSecrets(os.Args[2], os.Args[3]); err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		return 0
	}
	initLogging()
	cfg := config.LoadReporter()

	errtrackEnabled := errtrack.Init(errtrack.Options{
		DSN: cfg.SentryDSN, Environment: errtrack.EnvironmentForChain(cfg.ChainID), Service: "reporter",
	})
	defer errtrack.Flush(2 * time.Second)
	defer errtrack.RecoverRepanic()
	if errtrackEnabled {
		enableErrorForwarding()
	}

	deps, closeDeps, err := buildDeps(cfg)
	if err != nil {
		slog.Error("reporter configuration failed", "error", err)
		return 1
	}
	defer closeDeps()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer stop()
	RunLoop(ctx, deps, cfg.Interval, cfg.RequestPollInterval, time.Now)
	slog.Info("reporter stopped")
	return 0
}

func buildDeps(cfg *config.Reporter) (Deps, func(), error) {
	db, err := gormstore.Open(cfg.Database.DSN(), cfg.Database.Pool, &gorm.Config{DisableAutomaticPing: true})
	if err != nil {
		return Deps{}, func() {}, err
	}
	sqlDB, err := db.DB()
	if err != nil {
		return Deps{}, func() {}, err
	}

	baseClient, err := newBaseClient(
		cfg.BaseRPCURL,
		cfg.GatewayContractAddress,
		&http.Client{Timeout: baseRPCTimeout},
	)
	if err != nil {
		_ = sqlDB.Close()
		return Deps{}, func() {}, err
	}
	closeDeps := func() {
		baseClient.Close()
		_ = sqlDB.Close()
	}

	var solanaRPC kpireport.SolanaReader
	if cfg.SolanaRPCURL != "" {
		rpc, rpcErr := solanatx.NewRPC(cfg.SolanaRPCURL, nil)
		if rpcErr != nil {
			closeDeps()
			return Deps{}, func() {}, rpcErr
		}
		solanaRPC = kpireport.NewPacedSolanaReader(rpc, solanaRPCInterval, solanaRPCBackoff, solanaRPCRetries)
	}

	walletClient := privy.New(cfg.PrivyAppID, cfg.PrivyAppSecret, nil)
	visits := cloudflare.New(
		cfg.CloudflareToken, cfg.CloudflareAccountID, cfg.CloudflareSiteTag, cfg.CloudflareHost, nil,
	)
	deps := Deps{
		DB:         db,
		LaunchDate: cfg.LaunchDate,
		Logger:     slog.Default(),
		SyncWallets: func(ctx context.Context) error {
			synced, syncErr := kpireport.SyncWallets(ctx, db, walletClient, kpireport.DefaultWalletSyncBudget)
			slog.Info("KPI wallets synchronized", "count", synced)
			return syncErr
		},
		IndexBaseTransfers: func(ctx context.Context) error {
			paymentToken, callErr := baseClient.Gateway.PaymentToken(&bind.CallOpts{Context: ctx})
			if callErr != nil {
				return fmt.Errorf("read Base payment token: %w", callErr)
			}
			exclusions, loadErr := kpireport.LoadBaseExclusions(
				ctx, baseClient.Gateway, baseClient.EthClient, db, cfg.GatewayContractAddress,
				cfg.PreviousGatewayAddresses, cfg.LaunchDate, cfg.BaseLogRange,
			)
			if loadErr != nil {
				return loadErr
			}
			return kpireport.IndexBaseTransfers(
				ctx, baseClient.EthClient, db, paymentToken, exclusions, cfg.LaunchDate, cfg.BaseLogRange,
			)
		},
		IndexSolanaTransfers: func(ctx context.Context, now time.Time, force bool) error {
			if len(cfg.SolanaDeployments) == 0 {
				return nil
			}
			if solanaRPC == nil {
				return fmt.Errorf("Solana RPC is not configured")
			}
			return kpireport.IndexSolanaTransfers(ctx, solanaRPC, db, cfg.SolanaDeployments, cfg.LaunchDate, now, force)
		},
		ComputeDay: func(ctx context.Context, day time.Time) (kpireport.Row, map[string]string, error) {
			return kpireport.ComputeDayForChains(ctx, db, day, visits, len(cfg.SolanaDeployments) > 0)
		},
	}
	return deps, closeDeps, nil
}

func newBaseClient(rpcURL, contractAddress string, httpClient *http.Client) (*gateway.Client, error) {
	rpcClient, err := rpc.DialOptions(context.Background(), rpcURL, rpc.WithHTTPClient(httpClient))
	if err != nil {
		return nil, fmt.Errorf("connect to Base RPC: %w", err)
	}
	ethClient := ethclient.NewClient(rpcClient)
	address := common.HexToAddress(contractAddress)
	contract, err := gateway.NewGateway(address, ethClient)
	if err != nil {
		ethClient.Close()
		return nil, fmt.Errorf("bind Base Gateway: %w", err)
	}
	return &gateway.Client{EthClient: ethClient, Gateway: contract, Address: address}, nil
}

func initLogging() {
	log.SetOutput(errtrack.RedactingWriter(os.Stderr))
	slog.SetDefault(slog.New(slog.NewJSONHandler(errtrack.RedactingWriter(os.Stderr), reporterLogOptions())))
}

func enableErrorForwarding() {
	slog.SetDefault(slog.New(errtrack.NewSlogHandler(
		slog.NewJSONHandler(errtrack.RedactingWriter(os.Stderr), reporterLogOptions()),
	)))
}

func reporterLogOptions() *slog.HandlerOptions {
	location := time.UTC
	name := os.Getenv("LOG_TZ")
	if name == "" {
		name = "Europe/Rome"
	}
	if configured, err := time.LoadLocation(name); err == nil {
		location = configured
	}
	return &slog.HandlerOptions{ReplaceAttr: func(groups []string, attr slog.Attr) slog.Attr {
		if len(groups) == 0 && attr.Key == slog.TimeKey {
			if value, ok := attr.Value.Any().(time.Time); ok {
				attr.Value = slog.StringValue(value.In(location).Format(time.RFC3339))
			}
		}
		return attr
	}}
}
