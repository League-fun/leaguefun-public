package main

import (
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

const (
	reviewedMainnet = "lfd1_be35998f99fa5ab3cb4a95427e874cdbad830417d1361614c773bb74a64d5219"
	mainnetProxy    = "0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB"
	legacyUser      = models.UserID("did:privy:legacy-deployment")
	legacySolana    = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY"
)

// legacyFixture writes rows as they stood before the deployment columns.
type legacyFixture struct {
	t        *testing.T
	database *gorm.DB
}

func newLegacyFixture(t *testing.T) legacyFixture {
	t.Helper()
	database := migrationTestDatabase(t)
	migrateFreshDatabase(t, database)
	for _, table := range []string{"leagues", "pro_purchases", "pending_pro_purchases"} {
		if err := database.Exec("ALTER TABLE " + table + " ALTER COLUMN deployment_id DROP NOT NULL").Error; err != nil {
			t.Fatal(err)
		}
	}
	if _, err := gormstore.NewStoreFromDB(database).User().Create(t.Context(), legacyUser, "legacy", nil); err != nil {
		t.Fatal(err)
	}
	return legacyFixture{t: t, database: database}
}

func (f legacyFixture) league(contractID *uint64) models.LeagueID {
	f.t.Helper()
	end := time.Now().Add(-time.Hour)
	start := end.Add(-48 * time.Hour)
	league := models.League{
		ID: uuid.New(), Name: "legacy-" + uuid.NewString()[:8], EnrollmentStart: start, EnrollmentEnd: start.Add(time.Hour),
		StartTime: start.Add(time.Hour), EndTime: end, EntryFee: 100, SupportedCoins: pgarray.StringArray{"bitcoin"},
		LeagueType: "scheduled", ContractLeagueID: contractID,
	}
	if err := f.database.Omit("DeploymentID").Create(&league).Error; err != nil {
		f.t.Fatal(err)
	}
	return league.ID
}

func (f legacyFixture) purchase(txHash string) {
	f.t.Helper()
	if err := f.database.Exec(`INSERT INTO pro_purchases (user_id, wallet_address, amount, tx_hash, block_number)
		VALUES (?, '0x1111111111111111111111111111111111111111', 1, ?, 1)`, string(legacyUser), txHash).Error; err != nil {
		f.t.Fatal(err)
	}
}

func (f legacyFixture) register(registration chainidentity.Registration) {
	f.t.Helper()
	if err := registerBaseDeployment(f.database, registration); err != nil {
		f.t.Fatal(err)
	}
}

func (f legacyFixture) migrate(base chainidentity.Registration) {
	f.t.Helper()
	if err := postMigrate(f.database); err != nil {
		f.t.Fatal(err)
	}
	f.register(base)
	if err := postMigrateSeeds(f.database, string(base.Identity.ID)); err != nil {
		f.t.Fatal(err)
	}
	if err := requireRowDeployments(f.database); err != nil {
		f.t.Fatal(err)
	}
}

func (f legacyFixture) stored(id models.LeagueID) models.League {
	f.t.Helper()
	var league models.League
	if err := f.database.First(&league, "id = ?", id).Error; err != nil {
		f.t.Fatal(err)
	}
	return league
}

func (f legacyFixture) purchaseDeployment(txHash string) string {
	f.t.Helper()
	var purchase models.ProPurchase
	if err := f.database.First(&purchase, "tx_hash = ?", txHash).Error; err != nil {
		f.t.Fatal(err)
	}
	return purchase.DeploymentID
}

func txHash(b byte) string { return "0x" + strings.Repeat(string("0123456789abcdef"[b%16]), 64) }

// A box runs one Base Gateway, so every older league and EVM purchase takes
// the configured one, even on Base mainnet where a second Gateway is
// registered. A Solana purchase takes the box's one Solana deployment.
func TestLegacyRowsTakeTheConfiguredBaseDeployment(t *testing.T) {
	f := newLegacyFixture(t)
	base, err := chainidentity.EVMRegistration(big.NewInt(8453), common.HexToAddress(mainnetProxy).Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if string(base.Identity.ID) != reviewedMainnet {
		t.Fatalf("mainnet registration = %s, want the reviewed row", base.Identity.ID)
	}
	onChain := f.league(new(uint64(601)))
	offChain := f.league(nil)
	f.purchase(txHash(1))
	solanaTx := strings.Repeat("5", 88)
	f.purchase(solanaTx)

	if err := requireRowDeployments(f.database); err == nil {
		t.Fatal("rows with no deployment passed before the seeds named one")
	}
	solana, err := chainidentity.SolanaRegistration("legacy-solana", legacySolana,
		"Fq5NVJDgxypU8o2MzyHmGpkdvJyZKXiE1jFhbzCqUyUJ", "7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2")
	if err != nil {
		t.Fatal(err)
	}
	f.register(solana)
	f.migrate(base)
	f.migrate(base)

	league := f.stored(onChain)
	if league.DeploymentID != reviewedMainnet ||
		common.BytesToHash(league.NativeLeagueReference) != common.BigToHash(big.NewInt(601)) {
		t.Errorf("league with a contract ID = %s %x, want %s and its contract ID", league.DeploymentID, league.NativeLeagueReference, reviewedMainnet)
	}
	if league := f.stored(offChain); league.DeploymentID != reviewedMainnet || league.NativeLeagueReference != nil {
		t.Errorf("league with no contract ID = %s %x, want %s and no reference", league.DeploymentID, league.NativeLeagueReference, reviewedMainnet)
	}
	if got := f.purchaseDeployment(txHash(1)); got != reviewedMainnet {
		t.Errorf("EVM purchase = %s, want %s", got, reviewedMainnet)
	}
	if got := f.purchaseDeployment(solanaTx); got != string(solana.Identity.ID) {
		t.Errorf("Solana purchase = %s, want %s", got, solana.Identity.ID)
	}
	for _, table := range []string{"leagues", "pro_purchases"} {
		if err := f.database.Exec("UPDATE " + table + " SET deployment_id = NULL").Error; err == nil {
			t.Errorf("%s.deployment_id is still nullable", table)
		}
	}
}

// An open purchase takes the Base deployment when it names an EVM wallet and
// the box's one Solana deployment otherwise; one that neither names stops the
// run, and the hook then requires the column.
func TestOpenPurchasesGetTheirDeploymentBeforeTheColumnIsRequired(t *testing.T) {
	f := newLegacyFixture(t)
	open := func(wallet string) {
		t.Helper()
		if err := f.database.Exec(`INSERT INTO pending_pro_purchases (user_id, wallet_address, amount) VALUES (?, ?, 1)`,
			string(legacyUser), wallet).Error; err != nil {
			t.Fatal(err)
		}
	}
	const evmWallet = "0x2222222222222222222222222222222222222222"
	open(evmWallet)
	open(legacySolana)

	base, err := chainidentity.EVMRegistration(big.NewInt(999002), common.HexToAddress("0x5200000000000000000000000000000000000052").Bytes())
	if err != nil {
		t.Fatal(err)
	}
	f.register(base)
	if err := assignPendingPurchaseDeployments(f.database, nil); err == nil {
		t.Fatal("open purchases with no deployment passed with no config.yaml to name one")
	}
	if err := assignPendingPurchaseDeployments(f.database, &base); err == nil {
		t.Fatal("a Solana purchase passed with no Solana deployment to name")
	}
	solana, err := chainidentity.SolanaRegistration("legacy-solana", legacySolana,
		"Fq5NVJDgxypU8o2MzyHmGpkdvJyZKXiE1jFhbzCqUyUJ", "7Np41oeYqPefeNQEHSv1UDhYrehxin3NStELsSKCT4K2")
	if err != nil {
		t.Fatal(err)
	}
	f.register(solana)
	if err := assignPendingPurchaseDeployments(f.database, &base); err != nil {
		t.Fatal(err)
	}
	for wallet, want := range map[string]string{evmWallet: string(base.Identity.ID), legacySolana: string(solana.Identity.ID)} {
		var pending models.PendingProPurchase
		if err := f.database.First(&pending, "wallet_address = ?", wallet).Error; err != nil || pending.DeploymentID != want {
			t.Errorf("open purchase of %s = %q, want %s: %v", wallet, pending.DeploymentID, want, err)
		}
	}
	if err := postMigrate(f.database); err != nil {
		t.Fatal(err)
	}
	if err := f.database.Exec("UPDATE pending_pro_purchases SET deployment_id = NULL").Error; err == nil {
		t.Fatal("the post-migrate hook left pending_pro_purchases.deployment_id nullable")
	}
}
