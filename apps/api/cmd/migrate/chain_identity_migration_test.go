package main

import (
	"bufio"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/db"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/dbmigrate"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/settlement"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/stdlib"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
)

func TestChainIdentityFreshMigrationAndIdempotency(t *testing.T) {
	database := migrationTestDatabase(t)
	migrateFreshDatabase(t, database)
	assertChainIdentitySchema(t, database)
	assertReviewedCapabilityDeployments(t, database)
	assertSchemaSnapshot(t, database)

	if err := postMigrate(database); err != nil {
		t.Fatalf("second post-migrate: %v", err)
	}
	assertChainIdentitySchema(t, database)
	assertReviewedCapabilityDeployments(t, database)
	assertSchemaSnapshot(t, database)
}

func TestReviewedCapabilityDeploymentConflictFailsClosed(t *testing.T) {
	database := migrationTestDatabase(t)
	migrateFreshDatabase(t, database)
	const mainnetID = "lfd1_be35998f99fa5ab3cb4a95427e874cdbad830417d1361614c773bb74a64d5219"
	if err := database.Model(&models.ChainDeployment{}).Where("id = ?", mainnetID).
		Update("manifest_path", "conflicting/manifest.json").Error; err != nil {
		t.Fatal(err)
	}
	if err := postMigrate(database); err == nil || !strings.Contains(err.Error(), "conflicts with immutable capability identity") {
		t.Fatalf("post-migrate conflict error = %v", err)
	}
}

func TestChainIdentityRestoredMigration(t *testing.T) {
	database := migrationTestDatabase(t)
	migrateFreshDatabase(t, database)

	wallet := "0xAAbbCCDDeeFF0011223344556677889900aABbCc"
	user := models.User{PrivyUserID: "did:privy:legacy", Username: "legacy", WalletAddress: &wallet}
	if err := database.Create(&user).Error; err != nil {
		t.Fatalf("seed legacy user: %v", err)
	}
	zeroWallet := "0x0000000000000000000000000000000000000000"
	zeroUser := models.User{PrivyUserID: "did:privy:zero-wallet", Username: "zero-wallet", WalletAddress: &zeroWallet}
	if err := database.Create(&zeroUser).Error; err != nil {
		t.Fatalf("seed zero legacy wallet: %v", err)
	}

	rollback := []string{
		"ALTER TABLE leagues DROP COLUMN IF EXISTS deployment_id CASCADE",
		"ALTER TABLE leagues DROP COLUMN IF EXISTS native_league_reference CASCADE",
		"ALTER TABLE pending_leagues DROP COLUMN IF EXISTS deployment_id CASCADE",
		"ALTER TABLE pending_leagues DROP COLUMN IF EXISTS native_league_reference CASCADE",
		"DROP TABLE IF EXISTS deployment_cursors CASCADE",
		"DROP TABLE IF EXISTS user_chain_wallets CASCADE",
		"DROP TABLE IF EXISTS chain_deployments CASCADE",
	}
	for _, statement := range rollback {
		if err := database.Exec(statement).Error; err != nil {
			t.Fatalf("restore legacy shape with %q: %v", statement, err)
		}
	}

	migrations := shippedMigrations(t)
	version, sql := chainIdentityMigration(t, migrations)
	if err := database.Exec("DELETE FROM schema_migrations WHERE version = ?", version).Error; err != nil {
		t.Fatal(err)
	}
	result, err := dbmigrate.Run(database, migrations, dbmigrate.Options{})
	if err != nil {
		t.Fatalf("run restored migration: %v", err)
	}
	if len(result.Applied) != 1 || result.Applied[0] != version {
		t.Fatalf("applied migrations = %v, want [%s]", result.Applied, version)
	}
	assertChainDeploymentUpdateGuard(t, database)
	if err := preMigrate(database); err != nil {
		t.Fatal(err)
	}
	if err := database.AutoMigrate(allModels()...); err != nil {
		t.Fatal(err)
	}
	if err := postMigrate(database); err != nil {
		t.Fatal(err)
	}

	var legacyWallet models.UserChainWallet
	if err := database.First(&legacyWallet, "user_id = ?", user.PrivyUserID).Error; err != nil {
		t.Fatalf("read legacy wallet: %v", err)
	}
	if legacyWallet.Family != uint8(chainidentity.FamilyEVM) || fmt.Sprintf("%x", legacyWallet.AddressBytes) != "aabbccddeeff0011223344556677889900aabbcc" {
		t.Fatalf("legacy wallet = family %d address %x", legacyWallet.Family, legacyWallet.AddressBytes)
	}
	if legacyWallet.Provenance != "legacy" || legacyWallet.OwnershipVerifiedAt != nil {
		t.Fatalf("legacy provenance = %s, verified = %v", legacyWallet.Provenance, legacyWallet.OwnershipVerifiedAt)
	}
	var zeroWalletCount int64
	if err := database.Model(&models.UserChainWallet{}).Where("user_id = ?", zeroUser.PrivyUserID).Count(&zeroWalletCount).Error; err != nil {
		t.Fatal(err)
	}
	if zeroWalletCount != 0 {
		t.Fatalf("zero legacy wallet backfill count = %d, want 0", zeroWalletCount)
	}
	var restoredZeroUser models.User
	if err := database.First(&restoredZeroUser, "privy_user_id = ?", zeroUser.PrivyUserID).Error; err != nil {
		t.Fatal(err)
	}
	if restoredZeroUser.WalletAddress == nil || *restoredZeroUser.WalletAddress != zeroWallet {
		t.Fatalf("legacy zero wallet column changed: %v", restoredZeroUser.WalletAddress)
	}

	if err := database.Exec(sql).Error; err != nil {
		t.Fatalf("repeat migration SQL: %v", err)
	}
	if err := postMigrate(database); err != nil {
		t.Fatalf("repeat post-migrate: %v", err)
	}
	if err := requireRowDeployments(database); err != nil {
		t.Fatal(err)
	}
	var walletCount int64
	if err := database.Model(&models.UserChainWallet{}).Where("user_id = ?", user.PrivyUserID).Count(&walletCount).Error; err != nil {
		t.Fatal(err)
	}
	if walletCount != 1 {
		t.Fatalf("legacy wallet count = %d, want 1", walletCount)
	}

	assertChainIdentityConstraints(t, database, user)
	assertSchemaSnapshot(t, database)
}

func TestDSNWithDatabasePreservesQuotedValues(t *testing.T) {
	tests := []struct {
		name     string
		dsn      string
		password string
	}{
		{
			name:     "keyword value",
			dsn:      "host=localhost user=root password='space / query? value' dbname=old sslmode=disable application_name='path/segment'",
			password: "space / query? value",
		},
		{
			name:     "URL value",
			dsn:      "postgres://root:p%2Fa%3Fss@localhost:5432/old?sslmode=disable&application_name=path%2Fsegment",
			password: "p/a?ss",
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			config, err := dsnWithDatabase(test.dsn, "scratch_database")
			if err != nil {
				t.Fatal(err)
			}
			if config.Database != "scratch_database" || config.Password != test.password {
				t.Fatalf("rewritten database/password = %q/%q", config.Database, config.Password)
			}
			if config.RuntimeParams["application_name"] != "path/segment" {
				t.Fatalf("rewritten application_name = %q", config.RuntimeParams["application_name"])
			}
		})
	}
}

func assertChainIdentityConstraints(t *testing.T, database *gorm.DB, user models.User) {
	t.Helper()
	network, err := chainidentity.EVMNetworkIdentity(big.NewInt(8453))
	if err != nil {
		t.Fatal(err)
	}
	execution := []byte{0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11}
	domain, err := settlement.DeploymentDomain(settlement.Deployment{
		Family:           settlement.FamilyEVM,
		NetworkIdentity:  network,
		ExecutionAddress: execution,
	})
	if err != nil {
		t.Fatal(err)
	}
	id, err := chainidentity.DeploymentIDFromDomain(domain)
	if err != nil {
		t.Fatal(err)
	}
	stored, err := chainidentity.ValidateStoredDeployment(chainidentity.StoredDeployment{
		ID:               id,
		Family:           chainidentity.FamilyEVM,
		NetworkIdentity:  network,
		ExecutionAddress: execution,
	})
	if err != nil {
		t.Fatal(err)
	}
	evidencePath := "_verified"
	executionBytes := stored.ExecutionAddress.Bytes32()
	deployment := models.ChainDeployment{
		ID:               string(stored.ID),
		Family:           uint8(stored.Family),
		NetworkIdentity:  stored.NetworkIdentity[:],
		ExecutionAddress: executionBytes[12:],
		RegistryKey:      "base-mainnet-example",
		ManifestPath:     "fixtures/deployment.json",
		EvidenceKind:     "observed",
		EvidencePath:     &evidencePath,
	}
	if err := database.Create(&deployment).Error; err != nil {
		t.Fatalf("insert deployment: %v", err)
	}
	mutatedExecution := append([]byte(nil), execution...)
	mutatedExecution[0] ^= 0xff
	if err := database.Model(&models.ChainDeployment{}).Where("id = ?", deployment.ID).Update("execution_address", mutatedExecution).Error; err == nil {
		t.Fatal("deployment execution identity update passed immutable database guard")
	}
	if err := database.Model(&models.ChainDeployment{}).Where("id = ?", deployment.ID).Update("manifest_path", "fixtures/corrected-deployment.json").Error; err != nil {
		t.Fatalf("deployment provenance metadata correction was rejected: %v", err)
	}

	lineageExecution := append([]byte(nil), execution...)
	lineageExecution[0] = 0x22
	lineageDomain, err := settlement.DeploymentDomain(settlement.Deployment{
		Family:           settlement.FamilyEVM,
		NetworkIdentity:  network,
		ExecutionAddress: lineageExecution,
	})
	if err != nil {
		t.Fatal(err)
	}
	lineageID, err := chainidentity.DeploymentIDFromDomain(lineageDomain)
	if err != nil {
		t.Fatal(err)
	}
	lineageTarget := models.ChainDeployment{
		ID:               string(lineageID),
		Family:           uint8(chainidentity.FamilyEVM),
		NetworkIdentity:  network[:],
		ExecutionAddress: lineageExecution,
		RegistryKey:      "base-mainnet-lineage-target",
		ManifestPath:     "fixtures/lineage-target.json",
		EvidenceKind:     "intended",
	}
	if err := database.Create(&lineageTarget).Error; err != nil {
		t.Fatalf("insert lineage target: %v", err)
	}
	if err := database.Model(&models.ChainDeployment{}).Where("id = ?", deployment.ID).Update("supersedes_id", lineageTarget.ID).Error; err == nil {
		t.Fatal("deployment lineage update passed immutable database guard")
	}

	now := time.Now().UTC().Truncate(time.Microsecond)
	deploymentID := deployment.ID
	league := models.League{
		Name:                  "identity schema league",
		EnrollmentStart:       now,
		EnrollmentEnd:         now.Add(time.Hour),
		StartTime:             now.Add(time.Hour),
		EndTime:               now.Add(2 * time.Hour),
		SupportedCoins:        pgarray.StringArray{"bitcoin"},
		LeagueType:            "scheduled",
		DeploymentID:          deploymentID,
		NativeLeagueReference: make([]byte, 32),
	}
	if _, err := chainidentity.ParseNativeLeagueReference(chainidentity.FamilyEVM, league.NativeLeagueReference); err != nil {
		t.Fatal(err)
	}
	if err := database.Create(&league).Error; err != nil {
		t.Fatalf("zero EVM native league reference: %v", err)
	}

	invalidWallet := models.UserChainWallet{
		UserID:          user.PrivyUserID,
		Family:          uint8(chainidentity.FamilySolana),
		AddressBytes:    make([]byte, 31),
		Provenance:      "legacy",
		FirstObservedAt: now,
	}
	if err := database.Create(&invalidWallet).Error; err == nil {
		t.Fatal("31-byte Solana wallet passed database constraint")
	}
	invalidSolanaDeployment := models.ChainDeployment{
		ID:               "lfd1_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
		Family:           uint8(chainidentity.FamilySolana),
		NetworkIdentity:  append([]byte{1}, make([]byte, 31)...),
		ExecutionAddress: append([]byte{2}, make([]byte, 31)...),
		RegistryKey:      "solana-without-configuration",
		ManifestPath:     "fixtures/solana.json",
		EvidenceKind:     "intended",
	}
	if err := database.Create(&invalidSolanaDeployment).Error; err == nil {
		t.Fatal("Solana deployment without configuration passed database constraint")
	}
	if err := database.Delete(&models.User{}, "privy_user_id = ?", user.PrivyUserID).Error; err == nil {
		t.Fatal("user deletion ignored wallet RESTRICT constraint")
	}

	otherNetwork, err := chainidentity.EVMNetworkIdentity(big.NewInt(84532))
	if err != nil {
		t.Fatal(err)
	}
	supersedes := deployment.ID
	crossNetwork := models.ChainDeployment{
		ID:               "lfd1_ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
		Family:           uint8(chainidentity.FamilyEVM),
		NetworkIdentity:  otherNetwork[:],
		ExecutionAddress: execution,
		RegistryKey:      "base-sepolia-replacement",
		ManifestPath:     "fixtures/deployment.json",
		EvidenceKind:     "intended",
		SupersedesID:     &supersedes,
	}
	if err := database.Create(&crossNetwork).Error; err == nil {
		t.Fatal("cross-network lineage passed database constraint")
	}
}

func migrateFreshDatabase(t *testing.T, database *gorm.DB) {
	t.Helper()
	migrations := shippedMigrations(t)
	result, err := dbmigrate.Run(database, migrations, dbmigrate.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Applied) != 0 {
		t.Fatalf("fresh database applied migrations: %v", result.Applied)
	}
	if err := preMigrate(database); err != nil {
		t.Fatal(err)
	}
	if err := database.AutoMigrate(allModels()...); err != nil {
		t.Fatal(err)
	}
	if err := postMigrate(database); err != nil {
		t.Fatal(err)
	}
}

func assertChainIdentitySchema(t *testing.T, database *gorm.DB) {
	t.Helper()
	for _, table := range []string{"chain_deployments", "user_chain_wallets", "deployment_cursors"} {
		if !database.Migrator().HasTable(table) {
			t.Fatalf("table %s is absent", table)
		}
	}
	for _, table := range []string{"leagues", "pending_leagues"} {
		for _, column := range []string{"deployment_id", "native_league_reference"} {
			if !database.Migrator().HasColumn(table, column) {
				t.Fatalf("column %s.%s is absent", table, column)
			}
		}
	}
	assertChainDeploymentUpdateGuard(t, database)
}

func assertReviewedCapabilityDeployments(t *testing.T, database *gorm.DB) {
	t.Helper()
	want := map[string]struct {
		registry string
		address  string
	}{
		"lfd1_f8c1aec9d6b6d5891d4704f33970bbe6fcf1f74b4aa1124ab5fbbb868fd9a2e7": {registry: "base-mainnet-retired", address: "0443dc971f0c5d2e36687bd17f9e546c9e64e97a"},
		"lfd1_be35998f99fa5ab3cb4a95427e874cdbad830417d1361614c773bb74a64d5219": {registry: "base-mainnet", address: "c62d6349d3564bd06ace93f1c1ab6de30edd85eb"},
		"lfd1_84a357a861cad00a927dcc3f04fd564e72296936927c6702f485a84fbcb5642b": {registry: "base-sepolia", address: "be655b4a422a48d9dde3c78508540b9dbaad27d7"},
		"lfd1_a315a38eef516559ab7e4d28f3bb9bcbc79d16d0b15e38f837bf1fb88c353b96": {registry: "local-evm", address: "a51c1fc2f0d1a1b8494ed1fe312d7c3a78ed91c0"},
	}
	for id, expected := range want {
		var row models.ChainDeployment
		if err := database.First(&row, "id = ?", id).Error; err != nil {
			t.Fatalf("read reviewed deployment %s: %v", id, err)
		}
		if row.RegistryKey != expected.registry || fmt.Sprintf("%x", row.ExecutionAddress) != expected.address {
			t.Fatalf("reviewed deployment %s = registry %q address %x", id, row.RegistryKey, row.ExecutionAddress)
		}
	}
}

func assertChainDeploymentUpdateGuard(t *testing.T, database *gorm.DB) {
	t.Helper()
	var count int64
	if err := database.Raw(`SELECT count(*) FROM pg_trigger WHERE tgname = 'chain_deployments_identity_immutable' AND tgrelid = 'chain_deployments'::regclass AND NOT tgisinternal`).Scan(&count).Error; err != nil {
		t.Fatalf("inspect chain deployment update guard: %v", err)
	}
	if count != 1 {
		t.Fatalf("chain deployment update guard count = %d, want 1", count)
	}
}

// assertSchemaSnapshot executes the same catalog queries as the schema-drift
// job against the migrated PostgreSQL database. Reading the query and golden
// from db/ keeps this an executable drift check, not a source-text assertion.
func assertSchemaSnapshot(t *testing.T, database *gorm.DB) {
	t.Helper()
	_, sourceFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("resolve migration test source path")
	}
	dbDir := filepath.Clean(filepath.Join(filepath.Dir(sourceFile), "..", "..", "db"))
	queryBytes, err := os.ReadFile(filepath.Join(dbDir, "schema-snapshot.sql"))
	if err != nil {
		t.Fatalf("read schema snapshot query: %v", err)
	}
	wantBytes, err := os.ReadFile(filepath.Join(dbDir, "schema.snapshot.txt"))
	if err != nil {
		t.Fatalf("read schema snapshot golden: %v", err)
	}

	var output []string
	var statement strings.Builder
	scanner := bufio.NewScanner(strings.NewReader(string(queryBytes)))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		switch {
		case strings.HasPrefix(line, `\echo `):
			output = append(output, strings.TrimPrefix(line, `\echo `))
		case line == "" || strings.HasPrefix(line, "--"):
			continue
		default:
			statement.WriteString(line)
			statement.WriteByte('\n')
			if !strings.HasSuffix(line, ";") {
				continue
			}
			rows, queryErr := database.Raw(statement.String()).Rows()
			if queryErr != nil {
				t.Fatalf("run schema snapshot query: %v", queryErr)
			}
			for rows.Next() {
				var value string
				if scanErr := rows.Scan(&value); scanErr != nil {
					rows.Close()
					t.Fatalf("scan schema snapshot row: %v", scanErr)
				}
				output = append(output, value)
			}
			if rowsErr := rows.Err(); rowsErr != nil {
				rows.Close()
				t.Fatalf("read schema snapshot rows: %v", rowsErr)
			}
			rows.Close()
			statement.Reset()
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatalf("parse schema snapshot query: %v", err)
	}
	if statement.Len() != 0 {
		t.Fatal("schema snapshot query ended with an incomplete statement")
	}

	got := strings.Join(output, "\n") + "\n"
	want := strings.ReplaceAll(string(wantBytes), "\r\n", "\n")
	if got != want {
		t.Fatalf("migrated PostgreSQL schema drifted from db/schema.snapshot.txt\nregenerate with ./db/regen-schema-snapshot.sh")
	}
}

func shippedMigrations(t *testing.T) []dbmigrate.Migration {
	t.Helper()
	migrations, err := dbmigrate.Load(db.Migrations)
	if err != nil {
		t.Fatal(err)
	}
	return migrations
}

func chainIdentityMigration(t *testing.T, migrations []dbmigrate.Migration) (string, string) {
	t.Helper()
	for _, migration := range migrations {
		// Exact version: another branch's migration also carries prefix 031.
		if migration.Version == "031_chain_identity_foundation" {
			return migration.Version, migration.SQL
		}
	}
	t.Fatal("031_chain_identity_foundation is absent")
	return "", ""
}

func migrationTestDatabase(t *testing.T) *gorm.DB {
	t.Helper()
	dsn := os.Getenv("TEST_MIGRATE_DSN")
	if dsn == "" {
		t.Skip("TEST_MIGRATE_DSN not set")
	}
	name := "chain_identity_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	admin, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	adminPool, err := admin.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := adminPool.Close(); err != nil {
			t.Errorf("close PostgreSQL admin pool: %v", err)
		}
	})
	scratchConfig, err := dsnWithDatabase(dsn, name)
	if err != nil {
		t.Fatal(err)
	}
	quotedName := pgx.Identifier{name}.Sanitize()
	if err := admin.Exec("CREATE DATABASE " + quotedName).Error; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := admin.Exec("DROP DATABASE IF EXISTS " + quotedName + " WITH (FORCE)").Error; err != nil {
			t.Errorf("drop PostgreSQL scratch database: %v", err)
		}
	})
	databasePool := stdlib.OpenDB(*scratchConfig)
	t.Cleanup(func() {
		if err := databasePool.Close(); err != nil {
			t.Errorf("close PostgreSQL scratch pool: %v", err)
		}
	})
	database, err := gorm.Open(postgres.New(postgres.Config{Conn: databasePool}), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	var currentDatabase string
	if err := database.Raw("SELECT current_database()").Scan(&currentDatabase).Error; err != nil {
		t.Fatalf("verify PostgreSQL scratch database: %v", err)
	}
	if currentDatabase != name {
		t.Fatalf("PostgreSQL test connected to %q, want isolated scratch %q", currentDatabase, name)
	}
	return database
}

func dsnWithDatabase(dsn, name string) (*pgx.ConnConfig, error) {
	config, err := pgx.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("parse PostgreSQL test DSN: %w", err)
	}
	config.Database = name
	return config, nil
}
