package main

import (
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func TestWithBaseDeploymentBindsOnlyTheStatementsThatNameIt(t *testing.T) {
	plain := "CREATE INDEX IF NOT EXISTS x ON y (z);"
	if got, ok := withBaseDeployment(plain, ""); !ok || got != plain {
		t.Fatalf("plain statement = %q, %v", got, ok)
	}
	seed := "INSERT INTO scheduled_jobs (deployment_id) VALUES (" + baseDeploymentToken + ");"
	if _, ok := withBaseDeployment(seed, ""); ok {
		t.Fatal("a seed ran with no Base deployment")
	}
	if got, ok := withBaseDeployment(seed, "lfd1_ab"); !ok || got != "INSERT INTO scheduled_jobs (deployment_id) VALUES ('lfd1_ab');" {
		t.Fatalf("bound seed = %q, %v", got, ok)
	}
}

// Every production seed names the Base deployment, so none can insert a
// schedule the NOT NULL column refuses.
func TestEverySeededScheduleNamesTheBaseDeployment(t *testing.T) {
	seeds := 0
	for _, line := range strings.Split(postMigrateSQL, "\n") {
		if !strings.HasPrefix(line, "INSERT INTO scheduled_jobs") {
			continue
		}
		seeds++
		if !strings.Contains(line, "deployment_id) VALUES") || !strings.Contains(line, baseDeploymentToken) {
			t.Errorf("seed names no deployment: %.80s", line)
		}
	}
	if seeds == 0 {
		t.Fatal("no schedule seeds found")
	}
}

func TestConfiguredBaseDeploymentReadsTheGatewayIdentity(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("APP_CONFIG_PATH", filepath.Join(dir, "absent.yaml"))
	if _, found, err := configuredBaseDeployment(); found || err != nil {
		t.Fatalf("absent config = %v, %v; want a schema-only run", found, err)
	}

	path := filepath.Join(dir, "config.yaml")
	proxy := "0xc62d6349d3564bd06ace93f1c1ab6de30edd85eb"
	body := "contract:\n  gateway_contract_address: \"" + proxy + "\"\n  gateway_chain_id: \"8453\"\n"
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("APP_CONFIG_PATH", path)
	base, found, err := configuredBaseDeployment()
	if err != nil || !found {
		t.Fatalf("configured base = %v, %v", found, err)
	}
	const reviewedMainnet = "lfd1_be35998f99fa5ab3cb4a95427e874cdbad830417d1361614c773bb74a64d5219"
	if base.Identity.ID != reviewedMainnet {
		t.Fatalf("Base deployment = %s, want the reviewed mainnet row %s", base.Identity.ID, reviewedMainnet)
	}

	if err := os.WriteFile(path, []byte("contract:\n  gateway_contract_address: \"nope\"\n  gateway_chain_id: \"8453\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := configuredBaseDeployment(); err == nil {
		t.Fatal("a malformed Gateway address named a Base deployment")
	}
}

// A schedule that predates the column gets the Base deployment before the
// hook makes it NOT NULL, and the seeds name the same deployment.
func TestSchedulesGetTheBaseDeploymentBeforeTheColumnIsRequired(t *testing.T) {
	database := migrationTestDatabase(t)
	migrateFreshDatabase(t, database)
	var jobs int64
	if err := database.Model(&models.ScheduledJob{}).Count(&jobs).Error; err != nil || jobs != 0 {
		t.Fatalf("a schema-only run seeded %d schedule(s): %v", jobs, err)
	}

	proxy := make([]byte, 20)
	proxy[19] = 7
	base, err := chainidentity.EVMRegistration(big.NewInt(84532), proxy)
	if err != nil {
		t.Fatal(err)
	}
	if err := registerBaseDeployment(database, base); err != nil {
		t.Fatal(err)
	}
	baseID := string(base.Identity.ID)
	if err := postMigrateSeeds(database, baseID); err != nil {
		t.Fatal(err)
	}
	var unnamed int64
	if err := database.Model(&models.ScheduledJob{}).Where("deployment_id <> ?", baseID).Count(&unnamed).Error; err != nil || unnamed != 0 {
		t.Fatalf("%d seeded schedule(s) name another deployment: %v", unnamed, err)
	}

	// A box whose schedules predate the column.
	if err := database.Exec("ALTER TABLE scheduled_jobs ALTER COLUMN deployment_id DROP NOT NULL").Error; err != nil {
		t.Fatal(err)
	}
	if err := database.Exec("UPDATE scheduled_jobs SET deployment_id = NULL").Error; err != nil {
		t.Fatal(err)
	}
	if err := assignScheduleDeployments(database, nil); err == nil {
		t.Fatal("schedules with no deployment passed with no config.yaml to name one")
	}
	if err := assignScheduleDeployments(database, &base); err != nil {
		t.Fatal(err)
	}
	if err := postMigrate(database); err != nil {
		t.Fatal(err)
	}
	if err := database.Model(&models.ScheduledJob{}).Where("deployment_id <> ?", baseID).Count(&unnamed).Error; err != nil || unnamed != 0 {
		t.Fatalf("%d schedule(s) kept no deployment: %v", unnamed, err)
	}
	if err := database.Exec("UPDATE scheduled_jobs SET deployment_id = NULL").Error; err == nil {
		t.Fatal("the post-migrate hook left scheduled_jobs.deployment_id nullable")
	}
}
