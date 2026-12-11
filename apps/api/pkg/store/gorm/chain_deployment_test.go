package gormstore

import (
	"context"
	"errors"
	"math/big"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/settlement"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func TestGetChainDeploymentPostgres(t *testing.T) {
	databaseConfig, databaseName := isolatedChainDeploymentDatabase(t)
	databasePool := stdlib.OpenDB(*databaseConfig)
	t.Cleanup(func() { _ = databasePool.Close() })
	database, err := gorm.Open(postgres.New(postgres.Config{Conn: databasePool}), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	store := &gormStore{db: database}
	var connectedDatabase string
	if err := store.db.Raw("SELECT current_database()").Scan(&connectedDatabase).Error; err != nil || connectedDatabase != databaseName {
		t.Fatalf("deployment reader database = %q, want %q: %v", connectedDatabase, databaseName, err)
	}

	network, err := settlement.EVMNetworkIdentity(commonBigInt(8453))
	if err != nil {
		t.Fatal(err)
	}
	execution := []byte{0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11}
	domain, err := settlement.DeploymentDomain(settlement.Deployment{Family: settlement.FamilyEVM, NetworkIdentity: network, ExecutionAddress: execution})
	if err != nil {
		t.Fatal(err)
	}
	id, err := chainidentity.DeploymentIDFromDomain(domain)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.db.Exec(`INSERT INTO chain_deployments
		(id, family, network_identity, execution_address, configuration_address)
		VALUES (?, ?, ?, ?, NULL)`, string(id), uint8(chainidentity.FamilyEVM), network[:], execution).Error; err != nil {
		t.Fatal(err)
	}

	stored, err := store.GetChainDeployment(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := chainidentity.ValidateStoredDeployment(stored); err != nil {
		t.Fatal(err)
	}
	stored.ExecutionAddress[0] ^= 0xff
	again, err := store.GetChainDeployment(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	if again.ExecutionAddress[0] != execution[0] {
		t.Fatal("returned address bytes alias database scan storage")
	}

	missing := chainidentity.DeploymentID("lfd1_" + strings.Repeat("f", 64))
	if _, err := store.GetChainDeployment(context.Background(), missing); !errors.Is(err, gorm.ErrRecordNotFound) {
		t.Fatalf("missing deployment error = %v", err)
	}
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := store.GetChainDeployment(canceled, id); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled read error = %v", err)
	}
}

func isolatedChainDeploymentDatabase(t *testing.T) (*pgx.ConnConfig, string) {
	t.Helper()
	baseDSN := os.Getenv("TEST_CHAIN_IDENTITY_DSN")
	if baseDSN == "" {
		baseDSN = os.Getenv("TEST_MIGRATION_DSN")
	}
	if baseDSN == "" {
		t.Skip("set TEST_CHAIN_IDENTITY_DSN or TEST_MIGRATION_DSN for the chain deployment reader test")
	}
	adminConfig, err := pgx.ParseConfig(baseDSN)
	if err != nil {
		t.Fatalf("parse test DSN: %v", err)
	}
	admin, err := pgx.ConnectConfig(context.Background(), adminConfig)
	if err != nil {
		t.Fatalf("connect test database server: %v", err)
	}
	databaseName := "lf_gatewaycapability_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	identifier := pgx.Identifier{databaseName}.Sanitize()
	if _, err := admin.Exec(context.Background(), "CREATE DATABASE "+identifier); err != nil {
		admin.Close(context.Background())
		t.Fatalf("create isolated database: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		var current string
		config := adminConfig.Copy()
		config.Database = databaseName
		probe, probeErr := pgx.ConnectConfig(ctx, config)
		if probeErr == nil {
			probeErr = probe.QueryRow(ctx, "SELECT current_database()").Scan(&current)
			_ = probe.Close(ctx)
		}
		if probeErr != nil || current != databaseName {
			t.Errorf("refuse to drop unverified scratch database %q: current=%q err=%v", databaseName, current, probeErr)
			_ = admin.Close(ctx)
			return
		}
		if _, dropErr := admin.Exec(ctx, "DROP DATABASE "+identifier+" WITH (FORCE)"); dropErr != nil {
			t.Errorf("drop isolated database %q: %v", databaseName, dropErr)
		}
		_ = admin.Close(ctx)
	})

	testConfig := adminConfig.Copy()
	testConfig.Database = databaseName
	connection, err := pgx.ConnectConfig(context.Background(), testConfig)
	if err != nil {
		t.Fatalf("connect isolated database: %v", err)
	}
	defer connection.Close(context.Background())
	var current string
	if err := connection.QueryRow(context.Background(), "SELECT current_database()").Scan(&current); err != nil || current != databaseName {
		t.Fatalf("isolated database verification: current=%q err=%v", current, err)
	}
	_, err = connection.Exec(context.Background(), `CREATE TABLE chain_deployments (
		id text PRIMARY KEY,
		family smallint NOT NULL,
		network_identity bytea NOT NULL,
		execution_address bytea NOT NULL,
		configuration_address bytea NULL
	)`)
	if err != nil {
		t.Fatalf("create chain deployments fixture: %v", err)
	}
	return testConfig, databaseName
}

func commonBigInt(value int64) *big.Int {
	return big.NewInt(value)
}
