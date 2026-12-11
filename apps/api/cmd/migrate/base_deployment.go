package main

import (
	"context"
	"fmt"
	"strings"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/ethereum/go-ethereum/common"
	"gorm.io/gorm"
)

// baseDeploymentToken in post_migrate.sql stands for the Base deployment ID a
// seed row names. Only config.yaml names that deployment.
const baseDeploymentToken = "{{base_deployment}}"

// configuredBaseDeployment derives the Base deployment config.yaml names. found
// is false on a run with no config.yaml, which is a schema-only run.
func configuredBaseDeployment() (chainidentity.Registration, bool, error) {
	identity, found, err := config.LoadGatewayIdentity()
	if err != nil || !found {
		return chainidentity.Registration{}, false, err
	}
	if !common.IsHexAddress(identity.Address) {
		return chainidentity.Registration{}, false, fmt.Errorf("gateway_contract_address %q is not an EVM address", identity.Address)
	}
	registration, err := chainidentity.EVMRegistration(identity.ChainID, common.HexToAddress(identity.Address).Bytes())
	return registration, err == nil, err
}

// assignScheduleDeployments names the Base deployment on every schedule that
// names none, so the hook can make scheduled_jobs.deployment_id NOT NULL. A
// schedule with no deployment and no config.yaml to name one stops the run.
func assignScheduleDeployments(db *gorm.DB, base *chainidentity.Registration) error {
	if !db.Migrator().HasTable("scheduled_jobs") {
		return nil
	}
	// A ledger can record 040 on a schema that never ran it.
	if err := db.Exec("ALTER TABLE scheduled_jobs ADD COLUMN IF NOT EXISTS deployment_id TEXT").Error; err != nil {
		return err
	}
	var unassigned int64
	if err := db.Table("scheduled_jobs").Where("deployment_id IS NULL").Count(&unassigned).Error; err != nil {
		return err
	}
	if unassigned == 0 {
		return nil
	}
	if base == nil {
		return fmt.Errorf("%d schedule(s) name no deployment and no config.yaml names the Base deployment", unassigned)
	}
	return db.Exec("UPDATE scheduled_jobs SET deployment_id = ? WHERE deployment_id IS NULL", string(base.Identity.ID)).Error
}

// assignPendingPurchaseDeployments names the deployment on every open PRO
// purchase that names none, so the hook can make the column NOT NULL. Only the
// Base path writes an EVM wallet, and a box runs one Solana deployment for the
// Solana path. An open purchase this cannot name stops the run: deleting it
// would drop the PRO grant of a payment already on its way.
func assignPendingPurchaseDeployments(db *gorm.DB, base *chainidentity.Registration) error {
	if !db.Migrator().HasTable("pending_pro_purchases") {
		return nil
	}
	// A ledger can record 041 on a schema that never ran it.
	if err := db.Exec("ALTER TABLE pending_pro_purchases ADD COLUMN IF NOT EXISTS deployment_id TEXT").Error; err != nil {
		return err
	}
	if base != nil {
		if err := db.Exec(`UPDATE pending_pro_purchases SET deployment_id = ?
			WHERE deployment_id IS NULL AND wallet_address ~* '^0x[0-9a-f]{40}$'`, string(base.Identity.ID)).Error; err != nil {
			return err
		}
	}
	if db.Migrator().HasTable("chain_deployments") {
		if err := db.Exec(`UPDATE pending_pro_purchases SET deployment_id = (SELECT id FROM chain_deployments WHERE family = 2)
			WHERE deployment_id IS NULL AND wallet_address !~* '^0x[0-9a-f]{40}$'
			AND (SELECT count(*) FROM chain_deployments WHERE family = 2) = 1`).Error; err != nil {
			return err
		}
	}
	var unassigned int64
	if err := db.Table("pending_pro_purchases").Where("deployment_id IS NULL").Count(&unassigned).Error; err != nil {
		return err
	}
	if unassigned > 0 {
		return fmt.Errorf("%d open PRO purchase(s) name no deployment, and neither config.yaml nor a single Solana deployment names one", unassigned)
	}
	return nil
}

// requireRowDeployments makes leagues.deployment_id and
// pro_purchases.deployment_id NOT NULL. It runs after the seeds, which name the
// Base deployment on every EVM row, because the foreign key needs that row
// registered first. AutoMigrate never tightens an existing column.
func requireRowDeployments(db *gorm.DB) error {
	for _, table := range []string{"leagues", "pro_purchases"} {
		var unassigned int64
		if err := db.Table(table).Where("deployment_id IS NULL").Count(&unassigned).Error; err != nil {
			return err
		}
		if unassigned > 0 {
			return fmt.Errorf("%d %s row(s) name no deployment: config.yaml names no Base deployment, or a Solana purchase has no single Solana deployment", unassigned, table)
		}
		if err := db.Exec("ALTER TABLE " + table + " ALTER COLUMN deployment_id SET NOT NULL").Error; err != nil {
			return err
		}
	}
	return nil
}

// registerBaseDeployment writes the Base deployment row before the seeds and
// the foreign key that name it. A stored row with another identity stops the
// run, as it stops the services' boot.
func registerBaseDeployment(db *gorm.DB, base chainidentity.Registration) error {
	registrar := gormstore.NewStoreFromDB(db).(interface {
		RegisterChainDeployment(context.Context, chainidentity.Registration) error
	})
	return registrar.RegisterChainDeployment(context.Background(), base)
}

// withBaseDeployment binds the Base deployment into one post-migrate
// statement. ok is false for a statement that needs the deployment on a run
// that has none.
func withBaseDeployment(statement, base string) (string, bool) {
	if !strings.Contains(statement, baseDeploymentToken) {
		return statement, true
	}
	if base == "" {
		return "", false
	}
	return strings.ReplaceAll(statement, baseDeploymentToken, "'"+base+"'"), true
}
