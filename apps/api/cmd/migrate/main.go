// Command migrate brings a database schema up to date, and it is the whole of
// that job: a deploy runs this one-shot and nothing else touches the schema.
//
// Four steps, in order:
//
//  1. the numbered migrations in db/migrations, under the schema_migrations
//     ledger (pkg/dbmigrate). They run FIRST because they transform a schema
//     that AutoMigrate then brings up to the models.
//  2. a pre-migrate hook for what AutoMigrate cannot create (the badge_tier enum).
//  3. AutoMigrate over every model — the additive structure, from the structs.
//  4. a post-migrate hook for foreign keys, expression indexes and seed rows
//     that struct tags cannot express.
//
// config.yaml's Gateway identity names the Base deployment, the only one a box
// runs. Before AutoMigrate it goes on every schedule and open PRO purchase that
// names no deployment, so the hook can make those columns NOT NULL. After the
// hook its row is registered, the seeds that name it run, and they name it on
// every older league and EVM purchase before those columns become NOT NULL. A
// run with no config.yaml is schema only.
//
// It is run explicitly, never at api/scheduler startup, so the two services
// never race on the schema.
//
// Step 1 used to live in apps/api/apply-migrations.sh, which needs a checkout
// beside a compose project — something no deployed box has. A schema transform
// was therefore an SSH session timed by hand against a deploy, which is not a
// deploy but a procedure. pkg/dbmigrate's header explains what makes running
// them unattended safe, and what it refuses to do without a person.
package main

import (
	_ "embed"
	"flag"
	"fmt"
	"os"
	"strings"

	dbfiles "github.com/League-fun/leaguefun/apps/api/db"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/dbmigrate"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

// resolveDSN returns the explicit --dsn / $DATABASE_URL if set, otherwise it
// builds one from the same POSTGRES_* env vars the api/scheduler use, so the
// migrate compose service needs no extra wiring beyond compose.yaml's shared
// x-postgres-env anchor.
func resolveDSN(flagDSN string) string {
	if flagDSN != "" {
		return flagDSN
	}
	db := config.Database{
		Host:     os.Getenv("POSTGRES_HOST"),
		User:     os.Getenv("POSTGRES_USER"),
		Password: os.Getenv("POSTGRES_PASSWORD"),
		Name:     os.Getenv("POSTGRES_DB"),
		SSLMode:  os.Getenv("POSTGRES_SSLMODE"),
	}
	if db.Host == "" {
		return ""
	}
	return db.DSN()
}

// postMigrateSQL holds the constraints (CHECK/UNIQUE/FK), secondary indexes,
// and seed rows that AutoMigrate doesn't create from struct tags. Every
// non-comment line is one self-contained, idempotent statement (DO-block
// guarded constraints, CREATE ... IF NOT EXISTS indexes, ON CONFLICT seeds),
// so it's safe to run on every migrate. Generated from the canonical schema
// inventory; names match prod exactly so the first prod run is a no-op.
//
//go:embed post_migrate.sql
var postMigrateSQL string

// allModels is the full set of tables AutoMigrate manages. Order doesn't matter
// for AutoMigrate (it resolves dependencies), but is grouped for readability.
func allModels() []any {
	return []any{
		&models.User{},
		&models.ChainDeployment{},
		&models.UserChainWallet{},
		&models.League{},
		&models.PendingLeague{},
		&models.LeagueParticipant{},
		&models.PendingLeagueParticipant{},
		&models.CoinSnapshot{},
		&models.Match{},
		&models.MatchParticipant{},
		&models.LeagueLeaderboard{},
		&models.XPLedgerEntry{},
		&models.XPGrantRecord{},
		&models.Quest{},
		&models.QuestAccount{},
		&models.RepostPost{},
		&models.InviteVoid{},
		&models.LeagueReward{},
		&models.ReferralCredit{},
		&models.ReferralClaim{},
		&models.ReferralBalance{},
		&models.ReferralBalanceScope{},
		&models.Notification{},
		&models.PushSubscription{},
		&models.NotificationPreference{},
		&models.TelegramChat{},
		&models.TelegramAnnouncement{},
		&models.DiscordPost{},
		&models.Voucher{},
		&models.ContractEvent{},
		&models.ChainSyncState{},
		&models.DeploymentCursor{},
		&models.SettlementList{},
		&models.SettlementLeaf{},
		&models.SchedulerHeartbeat{},
		&models.PendingProPurchase{},
		&models.ProPurchase{},
		&models.ProCode{},
		&models.BotAllocation{},
		&models.BotEntry{},
		&models.AdminAuditLog{},
		&models.AdminUser{},
		&models.AdminSession{},
		&models.ScheduledJob{},
		&models.ScheduledJobFire{},
		&models.LeagueApplication{},
		&models.LeagueCancelRequest{},
		&models.SolanaLeagueCreate{},
		&models.SolanaSponsoredTokenAccount{},
		&models.UserSeenDay{},
		&models.KPIWallet{},
		&models.KPIWalletSync{},
		&models.KPITransfer{},
		&models.KPICursor{},
		&models.KPIDay{},
		&models.KPIRecomputeRequest{},
	}
}

// preMigrate creates objects AutoMigrate cannot: the badge_tier enum type.
// Idempotent so re-runs are no-ops.
func preMigrate(db *gorm.DB) error {
	const enum = `
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'badge_tier') THEN
        CREATE TYPE badge_tier AS ENUM ('rookie', 'expert', 'master', 'pro');
    END IF;
END $$;`
	return db.Exec(enum).Error
}

// postMigrate runs the constraints/indexes/seeds in postMigrateSQL. Each
// non-empty, non-comment line is one idempotent statement, executed
// individually (avoids multi-statement protocol limits and pinpoints failures).
// The statements that name the Base deployment wait for postMigrateSeeds.
func postMigrate(db *gorm.DB) error {
	return runPostMigrate(db, func(stmt string) (string, bool) {
		return stmt, !strings.Contains(stmt, baseDeploymentToken)
	})
}

// postMigrateSeeds runs the statements that name the Base deployment, once its
// row is registered. A run with no Base deployment skips them.
func postMigrateSeeds(db *gorm.DB, base string) error {
	return runPostMigrate(db, func(stmt string) (string, bool) {
		if !strings.Contains(stmt, baseDeploymentToken) {
			return "", false
		}
		return withBaseDeployment(stmt, base)
	})
}

func runPostMigrate(db *gorm.DB, pick func(string) (string, bool)) error {
	for i, line := range strings.Split(postMigrateSQL, "\n") {
		stmt := strings.TrimSpace(line)
		if stmt == "" || strings.HasPrefix(stmt, "--") {
			continue
		}
		stmt, ok := pick(stmt)
		if !ok {
			continue
		}
		if err := db.Exec(stmt).Error; err != nil {
			return fmt.Errorf("post-migrate stmt %d (%.60s): %w", i+1, stmt, err)
		}
	}
	return nil
}

func main() {
	flagDSN := flag.String("dsn", os.Getenv("DATABASE_URL"), "PostgreSQL DSN (defaults to $DATABASE_URL, else built from POSTGRES_* env)")
	verbose := flag.Bool("v", false, "verbose SQL logging")
	baseline := flag.String("baseline", "", "record every migration at or below this 3-digit prefix as applied, run none, and exit")
	flag.Parse()

	dsn := resolveDSN(*flagDSN)
	if dsn == "" {
		fmt.Fprintln(os.Stderr, "migrate: no DSN (set --dsn, $DATABASE_URL, or POSTGRES_HOST/USER)")
		os.Exit(2)
	}

	cfg := &gorm.Config{}
	if *verbose {
		cfg.Logger = logger.Default.LogMode(logger.Info)
	}

	db, err := gorm.Open(postgres.Open(dsn), cfg)
	if err != nil {
		fmt.Fprintf(os.Stderr, "migrate: connect: %v\n", err)
		os.Exit(1)
	}

	all, err := dbmigrate.Load(dbfiles.Migrations)
	if err != nil {
		fmt.Fprintf(os.Stderr, "migrate: load migrations: %v\n", err)
		os.Exit(1)
	}

	if *baseline != "" {
		recorded, berr := dbmigrate.Baseline(db, all, *baseline)
		if berr != nil {
			fmt.Fprintf(os.Stderr, "migrate: baseline: %v\n", berr)
			os.Exit(1)
		}
		fmt.Printf("==> baselined %d migration(s) through %s, applied none\n", len(recorded), *baseline)
		for _, v := range recorded {
			fmt.Println("    recorded", v)
		}
		return
	}

	// Numbered migrations run BEFORE AutoMigrate, which is the order
	// apply-migrations.sh used and the one dev/ci-local.sh asserts: they
	// transform a schema AutoMigrate then brings up to the models.
	fmt.Println("==> numbered migrations")
	if _, rerr := dbmigrate.Run(db, all, dbmigrate.Options{
		Logf: func(f string, a ...any) { fmt.Printf("    "+f+"\n", a...) },
	}); rerr != nil {
		fmt.Fprintf(os.Stderr, "migrate: %v\n", rerr)
		os.Exit(1)
	}

	fmt.Println("==> pre-migrate hook (enum types)")
	if err := preMigrate(db); err != nil {
		fmt.Fprintf(os.Stderr, "migrate: pre-hook: %v\n", err)
		os.Exit(1)
	}

	base, found, err := configuredBaseDeployment()
	if err != nil {
		fmt.Fprintf(os.Stderr, "migrate: Base deployment: %v\n", err)
		os.Exit(1)
	}
	var baseRegistration *chainidentity.Registration
	baseID := ""
	if found {
		baseRegistration, baseID = &base, string(base.Identity.ID)
		fmt.Println("==> Base deployment", baseID)
	} else {
		fmt.Println("==> no config.yaml: schema only, no Base deployment and no seeds that name it")
	}
	if err := assignScheduleDeployments(db, baseRegistration); err != nil {
		fmt.Fprintf(os.Stderr, "migrate: assign schedules: %v\n", err)
		os.Exit(1)
	}
	if err := assignPendingPurchaseDeployments(db, baseRegistration); err != nil {
		fmt.Fprintf(os.Stderr, "migrate: assign open PRO purchases: %v\n", err)
		os.Exit(1)
	}

	fmt.Println("==> AutoMigrate")
	if err := db.AutoMigrate(allModels()...); err != nil {
		fmt.Fprintf(os.Stderr, "migrate: automigrate: %v\n", err)
		os.Exit(1)
	}

	fmt.Println("==> post-migrate hook (constraints, indexes, seeds)")
	if err := postMigrate(db); err != nil {
		fmt.Fprintf(os.Stderr, "migrate: post-hook: %v\n", err)
		os.Exit(1)
	}

	// After the hook, because the configured Base deployment may be one of the
	// reviewed rows it writes, and those carry their own registry keys. Before
	// the seeds, whose foreign key names it.
	if found {
		if err := registerBaseDeployment(db, base); err != nil {
			fmt.Fprintf(os.Stderr, "migrate: register Base deployment: %v\n", err)
			os.Exit(1)
		}
		if err := postMigrateSeeds(db, baseID); err != nil {
			fmt.Fprintf(os.Stderr, "migrate: seeds: %v\n", err)
			os.Exit(1)
		}
	}
	if err := requireRowDeployments(db); err != nil {
		fmt.Fprintf(os.Stderr, "migrate: require league and PRO purchase deployments: %v\n", err)
		os.Exit(1)
	}

	fmt.Println("==> done")
}
