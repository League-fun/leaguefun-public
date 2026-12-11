package kpireport

import (
	"context"
	"errors"
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

const (
	testEVMWallet     = "0xAbC0000000000000000000000000000000000001"
	testEVMNormalized = "0xabc0000000000000000000000000000000000001"
	testSolanaWallet  = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"
)

type walletSourceStub struct {
	evm         []privy.EmbeddedWallet
	evmByUser   map[models.UserID][]privy.EmbeddedWallet
	solana      []string
	evmErrors   []error
	solanaError error
	evmCalls    int
	solanaCalls int
	calledUsers []models.UserID
}

func (s *walletSourceStub) GetEmbeddedWallets(_ context.Context, userID models.UserID) ([]privy.EmbeddedWallet, error) {
	call := s.evmCalls
	s.evmCalls++
	s.calledUsers = append(s.calledUsers, userID)
	if call < len(s.evmErrors) && s.evmErrors[call] != nil {
		return nil, s.evmErrors[call]
	}
	if s.evmByUser != nil {
		return s.evmByUser[userID], nil
	}
	return s.evm, nil
}

func (s *walletSourceStub) GetSolanaEmbeddedWallets(context.Context, models.UserID) ([]string, error) {
	s.solanaCalls++
	if s.solanaError != nil {
		return nil, s.solanaError
	}
	return s.solana, nil
}

func TestSyncWalletsStoresBothFamilies(t *testing.T) {
	db, userID := walletSyncTestDB(t)
	src := &walletSourceStub{
		evm:    []privy.EmbeddedWallet{{Address: testEVMWallet}},
		solana: []string{testSolanaWallet},
	}

	synced, err := SyncWallets(context.Background(), db, src, 1)
	if err != nil {
		t.Fatalf("SyncWallets: %v", err)
	}
	if synced != 1 {
		t.Fatalf("synced = %d, want 1", synced)
	}

	var wallets []models.KPIWallet
	if err := db.Where("user_id = ?", userID).Order("family").Find(&wallets).Error; err != nil {
		t.Fatal(err)
	}
	if len(wallets) != 2 {
		t.Fatalf("wallets = %+v, want two rows", wallets)
	}
	if wallets[0].Family != uint8(chainidentity.FamilyEVM) || wallets[0].Address != testEVMNormalized {
		t.Errorf("EVM wallet = %+v", wallets[0])
	}
	if wallets[1].Family != uint8(chainidentity.FamilySolana) || wallets[1].Address != testSolanaWallet {
		t.Errorf("Solana wallet = %+v", wallets[1])
	}
	assertSuccessfulWalletSync(t, db, userID)
}

func TestSyncWalletsNoEmbeddedWallet(t *testing.T) {
	db, userID := walletSyncTestDB(t)
	src := &walletSourceStub{
		evmErrors:   []error{privy.ErrNoEmbeddedWallet},
		solanaError: privy.ErrNoEmbeddedWallet,
	}

	synced, err := SyncWallets(context.Background(), db, src, 1)
	if err != nil {
		t.Fatalf("SyncWallets: %v", err)
	}
	if synced != 1 {
		t.Fatalf("synced = %d, want 1", synced)
	}

	var count int64
	if err := db.Model(&models.KPIWallet{}).Where("user_id = ?", userID).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("wallet count = %d, want 0", count)
	}
	assertSuccessfulWalletSync(t, db, userID)
}

func TestSyncWalletsStoresSolanaWhenEVMWalletIsMissing(t *testing.T) {
	db, userID := walletSyncTestDB(t)
	src := &walletSourceStub{
		evmErrors: []error{privy.ErrNoEmbeddedWallet},
		solana:    []string{testSolanaWallet},
	}

	synced, err := SyncWallets(context.Background(), db, src, 1)
	if err != nil {
		t.Fatalf("SyncWallets: %v", err)
	}
	if synced != 1 {
		t.Fatalf("synced = %d, want 1", synced)
	}

	var wallets []models.KPIWallet
	if err := db.Where("user_id = ?", userID).Find(&wallets).Error; err != nil {
		t.Fatal(err)
	}
	if len(wallets) != 1 || wallets[0].Family != uint8(chainidentity.FamilySolana) || wallets[0].Address != testSolanaWallet {
		t.Fatalf("wallets = %+v, want the Solana wallet", wallets)
	}
	assertSuccessfulWalletSync(t, db, userID)
}

func TestSyncWalletsDeduplicatesAddressesPerUser(t *testing.T) {
	db, userID := walletSyncTestDB(t)
	src := &walletSourceStub{
		evm: []privy.EmbeddedWallet{
			{Address: testEVMWallet},
			{Address: testEVMWallet},
		},
		solana: []string{testSolanaWallet, testSolanaWallet},
	}

	synced, err := SyncWallets(context.Background(), db, src, 1)
	if err != nil {
		t.Fatalf("SyncWallets: %v", err)
	}
	if synced != 1 {
		t.Fatalf("synced = %d, want 1", synced)
	}

	var count int64
	if err := db.Model(&models.KPIWallet{}).Where("user_id = ?", userID).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 2 {
		t.Fatalf("wallet count = %d, want 2", count)
	}
	assertSuccessfulWalletSync(t, db, userID)
}

func TestSyncWalletsSharedAddressSyncsBothUsers(t *testing.T) {
	db, userIDs := walletSyncTestUsers(t, 2)
	src := &walletSourceStub{evm: []privy.EmbeddedWallet{{Address: testEVMWallet}}}

	synced, err := SyncWallets(context.Background(), db, src, 2)
	if err != nil {
		t.Fatalf("SyncWallets: %v", err)
	}
	if synced != 2 {
		t.Fatalf("synced = %d, want 2", synced)
	}
	for _, userID := range userIDs {
		assertSuccessfulWalletSync(t, db, userID)
	}

	var count int64
	if err := db.Model(&models.KPIWallet{}).Where("family = ? AND address = ?", chainidentity.FamilyEVM, testEVMNormalized).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("shared wallet count = %d, want 1", count)
	}
}

func TestSyncWalletsWriteErrorDoesNotStopNextUser(t *testing.T) {
	db, userIDs := walletSyncTestUsers(t, 2)
	firstWallet := testEVMWallet
	secondWallet := "0xAbC0000000000000000000000000000000000002"
	src := &walletSourceStub{evmByUser: map[models.UserID][]privy.EmbeddedWallet{
		userIDs[0]: {{Address: firstWallet}},
		userIDs[1]: {{Address: secondWallet}},
	}}
	callbackName := "kpi_wallet_write_error_" + uuid.NewString()
	if err := db.Callback().Create().Before("gorm:create").Register(callbackName, func(tx *gorm.DB) {
		if tx.Statement.Table != "kpi_wallets" {
			return
		}
		rows, ok := tx.Statement.Dest.(*[]models.KPIWallet)
		if ok && len(*rows) > 0 && (*rows)[0].UserID == userIDs[0] {
			_ = tx.AddError(errors.New("forced wallet write error"))
		}
	}); err != nil {
		t.Fatalf("register callback: %v", err)
	}
	t.Cleanup(func() {
		if err := db.Callback().Create().Remove(callbackName); err != nil {
			t.Errorf("remove callback: %v", err)
		}
	})

	synced, err := SyncWallets(context.Background(), db, src, 2)
	if err == nil {
		t.Fatal("SyncWallets error is nil")
	}
	if synced != 1 {
		t.Fatalf("synced = %d, want 1", synced)
	}
	assertFailedWalletSync(t, db, userIDs[0])
	assertSuccessfulWalletSync(t, db, userIDs[1])
}

func TestSyncWalletsChoosesNeverSyncedBeforeRecentError(t *testing.T) {
	db, userIDs := walletSyncTestUsers(t, 2)
	olderErroredUser := userIDs[0]
	neverSyncedUser := userIDs[1]
	if err := db.Create(&models.KPIWalletSync{
		UserID: olderErroredUser, SyncedAt: time.Now().UTC().Add(-time.Hour), Error: "Privy unavailable",
	}).Error; err != nil {
		t.Fatal(err)
	}
	src := &walletSourceStub{}

	synced, err := SyncWallets(context.Background(), db, src, 1)
	if err != nil {
		t.Fatalf("SyncWallets: %v", err)
	}
	if synced != 1 {
		t.Fatalf("synced = %d, want 1", synced)
	}
	if len(src.calledUsers) != 1 || src.calledUsers[0] != neverSyncedUser {
		t.Fatalf("called users = %v, want [%s]", src.calledUsers, neverSyncedUser)
	}
}

func TestSyncWalletsUserMissingFromPrivyIsSyncedWithNoWallets(t *testing.T) {
	db, userID := walletSyncTestDB(t)
	missing := &privy.StatusError{StatusCode: http.StatusNotFound}
	src := &walletSourceStub{evmErrors: []error{missing}, solanaError: missing}

	synced, err := SyncWallets(context.Background(), db, src, 1)
	if err != nil {
		t.Fatalf("SyncWallets: %v", err)
	}
	if synced != 1 {
		t.Fatalf("synced = %d, want 1", synced)
	}
	var count int64
	if err := db.Model(&models.KPIWallet{}).Where("user_id = ?", userID).Count(&count).Error; err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("wallet count = %d, want 0", count)
	}
	assertSuccessfulWalletSync(t, db, userID)
}

func TestSyncWalletsPrivyErrorRetriesLater(t *testing.T) {
	db, userID := walletSyncTestDB(t)
	httpError := &privy.StatusError{StatusCode: http.StatusServiceUnavailable}
	src := &walletSourceStub{
		evm:       []privy.EmbeddedWallet{{Address: testEVMWallet}},
		evmErrors: []error{httpError},
		solana:    []string{testSolanaWallet},
	}

	synced, err := SyncWallets(context.Background(), db, src, 1)
	if synced != 0 || err == nil {
		t.Fatalf("first SyncWallets = (%d, %v), want (0, error)", synced, err)
	}
	var failed models.KPIWalletSync
	if err := db.First(&failed, "user_id = ?", userID).Error; err != nil {
		t.Fatal(err)
	}
	if failed.Error == "" {
		t.Fatal("failed sync error is empty")
	}
	if err := db.Model(&models.KPIWalletSync{}).Where("user_id = ?", userID).
		Update("synced_at", time.Now().UTC().Add(-25*time.Hour)).Error; err != nil {
		t.Fatal(err)
	}

	synced, err = SyncWallets(context.Background(), db.Where("users.privy_user_id = ?", userID), src, 1)
	if err != nil {
		t.Fatalf("retry SyncWallets: %v", err)
	}
	if synced != 1 || src.evmCalls != 2 {
		t.Fatalf("retry = %d synced and %d EVM calls, want 1 and 2", synced, src.evmCalls)
	}
	assertSuccessfulWalletSync(t, db, userID)
}

func TestSyncWalletsRetriesMissingFamilyAfterNeverSyncedUsers(t *testing.T) {
	db, userIDs := walletSyncTestUsers(t, 2)
	incompleteUser, neverSyncedUser := userIDs[0], userIDs[1]
	old := time.Now().UTC().Add(-25 * time.Hour)
	if err := db.Create(&models.KPIWalletSync{UserID: incompleteUser, SyncedAt: old}).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.KPIWallet{
		UserID: incompleteUser, Family: uint8(chainidentity.FamilyEVM), Address: testEVMNormalized, SyncedAt: old,
	}).Error; err != nil {
		t.Fatal(err)
	}
	candidates, err := listWalletSyncUsers(
		t.Context(), db.Where("users.privy_user_id IN ?", userIDs), time.Now().UTC().Add(-24*time.Hour), 2,
	)
	if err != nil {
		t.Fatal(err)
	}
	got := []models.UserID{candidates[0].PrivyUserID, candidates[1].PrivyUserID}
	if want := []models.UserID{neverSyncedUser, incompleteUser}; !reflect.DeepEqual(got, want) {
		t.Fatalf("candidates = %v, want %v", got, want)
	}
}

const testExternalWallet = "0xDEF0000000000000000000000000000000000002"

// joinLeagueFrom records a league join of userID paid from address.
func joinLeagueFrom(t *testing.T, db *gorm.DB, userID models.UserID, address string, joinedAt time.Time) {
	t.Helper()
	var deployment string
	if err := db.Raw("SELECT id FROM chain_deployments ORDER BY id LIMIT 1").Scan(&deployment).Error; err != nil || deployment == "" {
		t.Fatalf("no seeded chain deployment: %v", err)
	}
	league := models.League{
		DeploymentID: deployment,
		Name:         "kpi-wallet-league-" + uuid.NewString(), EnrollmentStart: joinedAt.Add(-time.Hour),
		EnrollmentEnd: joinedAt.Add(time.Hour), StartTime: joinedAt.Add(time.Hour), EndTime: joinedAt.Add(2 * time.Hour),
		SupportedCoins: pgarray.StringArray{"bitcoin"}, LeagueType: "scheduled",
	}
	if err := db.Create(&league).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Create(&models.LeagueParticipant{
		LeagueID: league.ID, UserID: userID, JoinedAt: joinedAt, Captain: "bitcoin",
		Players: pgarray.StringArray{"ethereum"}, WalletAddress: address, SwapEvents: "[]",
	}).Error; err != nil {
		t.Fatal(err)
	}
}

func TestSyncWalletsStoresAnExternalPayWallet(t *testing.T) {
	db, userID := walletSyncTestDB(t)
	joinLeagueFrom(t, db, userID, testExternalWallet, time.Now().UTC().Add(-time.Hour))
	src := &walletSourceStub{evm: []privy.EmbeddedWallet{{Address: testEVMWallet}}}

	if _, err := SyncWallets(context.Background(), db.Where("users.privy_user_id = ?", userID), src, 1); err != nil {
		t.Fatalf("SyncWallets: %v", err)
	}
	var addresses []string
	if err := db.Model(&models.KPIWallet{}).Where("user_id = ?", userID).Order("address").
		Pluck("address", &addresses).Error; err != nil {
		t.Fatal(err)
	}
	if want := []string{testEVMNormalized, strings.ToLower(testExternalWallet)}; !reflect.DeepEqual(addresses, want) {
		t.Fatalf("kpi_wallets = %v, want %v", addresses, want)
	}
}

func TestSyncWalletsResyncsAPlayerWhoJoinedFromAnUntrackedWallet(t *testing.T) {
	db, userIDs := walletSyncTestUsers(t, 2)
	joinedLater, unchanged := userIDs[0], userIDs[1]
	recent := time.Now().UTC().Add(-time.Hour)
	for _, userID := range userIDs {
		if err := db.Create(&models.KPIWalletSync{UserID: userID, SyncedAt: recent}).Error; err != nil {
			t.Fatal(err)
		}
		for _, row := range []models.KPIWallet{
			{UserID: userID, Family: uint8(chainidentity.FamilyEVM), Address: "0x" + uuidHexAddress(), SyncedAt: recent},
			{UserID: userID, Family: uint8(chainidentity.FamilySolana), Address: "sol-" + uuid.NewString(), SyncedAt: recent},
		} {
			if err := db.Create(&row).Error; err != nil {
				t.Fatal(err)
			}
		}
	}
	joinLeagueFrom(t, db, joinedLater, testExternalWallet, recent.Add(30*time.Minute))
	joinLeagueFrom(t, db, unchanged, testExternalWallet, recent.Add(-30*time.Minute))

	candidates, err := listWalletSyncUsers(
		t.Context(), db.Where("users.privy_user_id IN ?", userIDs), time.Now().UTC().Add(-24*time.Hour), 2,
	)
	if err != nil {
		t.Fatal(err)
	}
	if len(candidates) != 1 || candidates[0].PrivyUserID != joinedLater {
		t.Fatalf("candidates = %+v, want only %s", candidates, joinedLater)
	}
}

// A pay wallet fills no Privy family. A player with a Solana embedded wallet
// who paid a Base league from an external wallet still lacks an embedded EVM
// wallet, so the 24-hour retry still asks Privy for one; when it comes back as
// the same address, the row becomes a Privy row.
func TestSyncWalletsAPayWalletDoesNotStopTheMissingFamilyRetry(t *testing.T) {
	db, userID := walletSyncTestDB(t)
	joinLeagueFrom(t, db, userID, testExternalWallet, time.Now().UTC().Add(-48*time.Hour))
	src := &walletSourceStub{solana: []string{testSolanaWallet}}
	if _, err := SyncWallets(context.Background(), db.Where("users.privy_user_id = ?", userID), src, 1); err != nil {
		t.Fatalf("SyncWallets: %v", err)
	}
	old := time.Now().UTC().Add(-25 * time.Hour)
	if err := db.Model(&models.KPIWalletSync{}).Where("user_id = ?", userID).Update("synced_at", old).Error; err != nil {
		t.Fatal(err)
	}
	candidates, err := listWalletSyncUsers(
		t.Context(), db.Where("users.privy_user_id = ?", userID), time.Now().UTC().Add(-24*time.Hour), 1,
	)
	if err != nil {
		t.Fatal(err)
	}
	if len(candidates) != 1 {
		t.Fatalf("candidates = %+v; the missing embedded EVM wallet is not retried", candidates)
	}

	src.evm = []privy.EmbeddedWallet{{Address: testExternalWallet}}
	if _, err := SyncWallets(context.Background(), db.Where("users.privy_user_id = ?", userID), src, 1); err != nil {
		t.Fatalf("SyncWallets: %v", err)
	}
	var row models.KPIWallet
	if err := db.Where("user_id = ? AND address = ?", userID, strings.ToLower(testExternalWallet)).First(&row).Error; err != nil {
		t.Fatal(err)
	}
	if row.PayOnly {
		t.Fatal("an embedded wallet the player also paid from is still marked pay-only")
	}
}

// uuidHexAddress returns 40 random hex characters.
func uuidHexAddress() string {
	return strings.ReplaceAll(uuid.NewString()+uuid.NewString(), "-", "")[:40]
}

func TestSyncWalletsStoresAScrubbedError(t *testing.T) {
	db, userID := walletSyncTestDB(t)
	const rpcURL = "https://rpc.example.invalid/v2/wallet-sync-secret-0123456789"
	errtrack.RegisterSecrets(rpcURL)
	src := &walletSourceStub{evmErrors: []error{errors.New(`Post "` + rpcURL + `": dial tcp: connection refused`)}}

	if _, err := SyncWallets(context.Background(), db, src, 1); err == nil {
		t.Fatal("SyncWallets returned no error for a failing source")
	}
	var syncRow models.KPIWalletSync
	if err := db.First(&syncRow, "user_id = ?", userID).Error; err != nil {
		t.Fatal(err)
	}
	if strings.Contains(syncRow.Error, "wallet-sync-secret") || !strings.Contains(syncRow.Error, "connection refused") {
		t.Fatalf("stored error = %q, want the cause without the URL key", syncRow.Error)
	}
}

func walletSyncTestDB(t *testing.T) (*gorm.DB, models.UserID) {
	t.Helper()
	db, userIDs := walletSyncTestUsers(t, 1)
	return db, userIDs[0]
}

func walletSyncTestUsers(t *testing.T, count int) (*gorm.DB, []models.UserID) {
	t.Helper()
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN to run the wallet sync test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	if sqlDB, err := st.(interface{ Gorm() *gorm.DB }).Gorm().DB(); err == nil {
		t.Cleanup(func() { _ = sqlDB.Close() })
	}
	db := st.(interface{ Gorm() *gorm.DB }).Gorm().Begin()
	if db.Error != nil {
		t.Fatal(db.Error)
	}
	t.Cleanup(func() { db.Rollback() })
	suffix := uuid.NewString()
	userIDs := make([]models.UserID, 0, count)
	for i := range count {
		userID := models.UserID("did:privy:kpi-wallet-" + suffix + "-" + string(rune('a'+i)))
		user := models.User{
			PrivyUserID: userID,
			Username:    "kpi-wallet-" + suffix + "-" + string(rune('a'+i)),
			CreatedAt:   time.Date(1900, time.January, 1+i, 0, 0, 0, 0, time.UTC),
		}
		if err := db.Create(&user).Error; err != nil {
			t.Fatal(err)
		}
		userIDs = append(userIDs, userID)
	}
	return db, userIDs
}

func assertSuccessfulWalletSync(t *testing.T, db *gorm.DB, userID models.UserID) {
	t.Helper()
	var syncRow models.KPIWalletSync
	if err := db.First(&syncRow, "user_id = ?", userID).Error; err != nil {
		t.Fatal(err)
	}
	if syncRow.Error != "" || syncRow.SyncedAt.IsZero() {
		t.Fatalf("sync row = %+v, want a successful timestamp", syncRow)
	}
}

func assertFailedWalletSync(t *testing.T, db *gorm.DB, userID models.UserID) {
	t.Helper()
	var syncRow models.KPIWalletSync
	if err := db.First(&syncRow, "user_id = ?", userID).Error; err != nil {
		t.Fatal(err)
	}
	if syncRow.Error == "" || syncRow.SyncedAt.IsZero() {
		t.Fatalf("sync row = %+v, want an error and timestamp", syncRow)
	}
}

var _ WalletSource = (*walletSourceStub)(nil)
