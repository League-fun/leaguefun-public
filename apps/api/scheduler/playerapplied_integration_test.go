package main

import (
	"context"
	"math/big"
	"math/rand/v2"
	"os"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// playerAppliedJoin is one Base league with two accounts and one wallet.
type playerAppliedJoin struct {
	store        store.Store
	db           *gorm.DB
	league       models.League
	deployment   string
	payer, other models.UserID
	player       common.Address
	event        *gateway.GatewayPlayerApplied
}

func (j playerAppliedJoin) writeTeam(t *testing.T, user models.UserID) {
	t.Helper()
	if err := j.store.PendingLeagueParticipant().Create(context.Background(), models.PendingLeagueParticipant{
		LeagueID: j.league.ID, UserID: user, Captain: "btc", Players: pgarray.StringArray{"eth", "bnb", "sol", "xrp"},
		WalletAddress: wallet.Normalize(j.player.Hex()),
	}); err != nil {
		t.Fatal(err)
	}
}

// requirePayerOnly fails unless the payer alone joined, the other account's
// team still waits, the pool holds one contribution, and the event is marked.
func (j playerAppliedJoin) requirePayerOnly(t *testing.T) {
	t.Helper()
	ctx := context.Background()
	if joined, err := j.store.LeagueParticipant().Exists(ctx, j.league.ID, j.payer); err != nil || !joined {
		t.Fatalf("the payer's team was not confirmed: %t %v", joined, err)
	}
	if joined, err := j.store.LeagueParticipant().Exists(ctx, j.league.ID, j.other); err != nil || joined {
		t.Fatalf("the other account's team was confirmed: %t %v", joined, err)
	}
	if pending, err := j.store.PendingLeagueParticipant().Exists(ctx, j.league.ID, j.other); err != nil || !pending {
		t.Fatalf("the other account's pending team is gone: %t %v", pending, err)
	}
	var prizePool string
	if err := j.db.Raw("SELECT prize_pool::text FROM leagues WHERE id = ?", j.league.ID).Scan(&prizePool).Error; err != nil {
		t.Fatal(err)
	}
	if prizePool != "9500000" {
		t.Fatalf("prize_pool = %s, want one contribution of 9500000", prizePool)
	}
	if done, err := j.store.ContractEvent().IsProcessed(ctx, j.event.Raw.TxHash.Hex(), int(j.event.Raw.Index)); err != nil || !done {
		t.Fatalf("the event was not marked processed: %t %v", done, err)
	}
}

// newPlayerAppliedJoin needs TEST_MIRROR_DSN.
func newPlayerAppliedJoin(t *testing.T) playerAppliedJoin {
	t.Helper()
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the PlayerApplied tests")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	db := st.(interface{ Gorm() *gorm.DB }).Gorm()
	payer := models.UserID("did:privy:replay-payer-" + uuid.NewString())
	other := models.UserID("did:privy:replay-other-" + uuid.NewString())
	for _, user := range []models.UserID{payer, other} {
		if _, err := st.User().Create(ctx, user, "rp-"+uuid.NewString()[:8], nil); err != nil {
			t.Fatal(err)
		}
	}
	proxy := uuid.New()
	registration, err := chainidentity.EVMRegistration(big.NewInt(int64(rand.Uint32()>>1)+100_000), append(proxy[:], 0, 0, 0, 0))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.(interface {
		RegisterChainDeployment(context.Context, chainidentity.Registration) error
	}).RegisterChainDeployment(ctx, registration); err != nil {
		t.Fatal(err)
	}
	code := "REPL12"
	now := time.Now()
	contractID := rand.Uint64N(1 << 40)
	league, err := st.League().Create(ctx, models.League{
		Name: "replay-league-" + uuid.NewString()[:8], LeagueType: "custom", EntryCode: &code, ContractLeagueID: &contractID,
		SupportedCoins: []models.CoinID{"bitcoin"}, EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour),
		StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour), DeploymentID: string(registration.Identity.ID),
	})
	if err != nil {
		t.Fatal(err)
	}
	player := common.BytesToAddress(uuid.New().NodeID())
	txHash := common.BytesToHash([]byte(uuid.NewString()))
	t.Cleanup(func() {
		db.Exec("DELETE FROM contract_events WHERE tx_hash = ?", txHash.Hex())
		db.Exec("DELETE FROM league_applications WHERE league_id = ?", league.ID)
		db.Exec("DELETE FROM league_participants WHERE league_id = ?", league.ID)
		db.Exec("DELETE FROM pending_league_participants WHERE league_id = ?", league.ID)
	})
	return playerAppliedJoin{
		store: st, db: db, league: league, deployment: string(registration.Identity.ID), payer: payer, other: other, player: player,
		event: &gateway.GatewayPlayerApplied{
			LeagueId: new(big.Int).SetUint64(contractID), Player: player, PrizePoolContribution: big.NewInt(9_500_000),
			Raw: types.Log{TxHash: txHash, Index: 4},
		},
	}
}

// A replay after the promotion committed but before the marker landed finds a
// pending team that another account wrote on the wallet since. The Gateway
// admits a wallet once, so that team never paid and must wait.
func TestPlayerAppliedReplayKeepsTheFirstAccountOnASharedWallet_Integration(t *testing.T) {
	join := newPlayerAppliedJoin(t)
	ctx := context.Background()
	db, txHash := join.db, join.event.Raw.TxHash
	join.writeTeam(t, join.payer)
	if err := handlePlayerApplied(ctx, join.store, join.event); err != nil {
		t.Fatal(err)
	}

	if err := db.Exec("DELETE FROM contract_events WHERE tx_hash = ?", txHash.Hex()).Error; err != nil {
		t.Fatal(err)
	}
	join.writeTeam(t, join.other)
	otherLeague := "apply-voucher-" + uuid.NewString()
	walletText := join.player.Hex()
	if err := db.Create(&models.Voucher{
		Digest: otherLeague, WalletAddress: &walletText, Selector: hexutil.Encode(gateway.SelectorApplyLeague),
		Deadline: time.Now().Add(time.Hour), ExpectedValue: "0", Signature: "0x",
	}).Error; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Exec("DELETE FROM vouchers WHERE digest = ?", otherLeague) })
	if err := handlePlayerApplied(ctx, join.store, join.event); err != nil {
		t.Fatal(err)
	}

	var consumed int64
	if err := db.Model(&models.Voucher{}).Where("digest = ? AND consumed_at IS NOT NULL", otherLeague).Count(&consumed).Error; err != nil {
		t.Fatal(err)
	}
	if consumed != 0 {
		t.Fatal("the replay consumed the wallet's voucher for another league")
	}
	join.requirePayerOnly(t)
}

// A Merkle join arrives while a second account's pending team is on the wallet.
// The Gateway took the payment, so the event cannot wait for a later delivery:
// the application names the payer.
func TestPlayerAppliedOnAnAmbiguousWalletConfirmsTheApplicant_Integration(t *testing.T) {
	join := newPlayerAppliedJoin(t)
	join.writeTeam(t, join.other)
	join.writeTeam(t, join.payer)
	identity := uuid.New()
	if err := join.db.Create(&models.LeagueApplication{
		DeploymentID: join.deployment, LeagueID: join.league.ID, WalletAddress: wallet.Normalize(join.player.Hex()), UserID: join.payer,
		ApplicationID: append(identity[:], identity[:]...), VoucherExpiresAt: time.Now().Add(time.Hour),
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := handlePlayerApplied(context.Background(), join.store, join.event); err != nil {
		t.Fatal(err)
	}
	join.requirePayerOnly(t)
}

// The application's owner paid and its team is gone. The only pending team on
// the wallet belongs to another account, which never paid, so it must wait.
func TestPlayerAppliedKeepsAnotherAccountOffAnApplicantsWallet_Integration(t *testing.T) {
	join := newPlayerAppliedJoin(t)
	ctx := context.Background()
	join.writeTeam(t, join.other)
	identity := uuid.New()
	if err := join.db.Create(&models.LeagueApplication{
		DeploymentID: join.deployment, LeagueID: join.league.ID, WalletAddress: wallet.Normalize(join.player.Hex()), UserID: join.payer,
		ApplicationID: append(identity[:], identity[:]...), VoucherExpiresAt: time.Now().Add(time.Hour),
	}).Error; err != nil {
		t.Fatal(err)
	}
	if err := handlePlayerApplied(ctx, join.store, join.event); err != nil {
		t.Fatal(err)
	}
	if joined, err := join.store.LeagueParticipant().Exists(ctx, join.league.ID, join.other); err != nil || joined {
		t.Fatalf("the other account's team was confirmed: %t %v", joined, err)
	}
	if pending, err := join.store.PendingLeagueParticipant().Exists(ctx, join.league.ID, join.other); err != nil || !pending {
		t.Fatalf("the other account's pending team is gone: %t %v", pending, err)
	}
}

// A delayed rejection of a join on one wallet must not delete the team that the
// same account wrote on another wallet since.
func TestDeleteOnWalletKeepsATeamOnAnotherWallet_Integration(t *testing.T) {
	join := newPlayerAppliedJoin(t)
	ctx := context.Background()
	join.writeTeam(t, join.payer)
	repo := join.store.PendingLeagueParticipant()
	if err := repo.DeleteOnWallet(ctx, join.league.ID, join.payer, "0x000000000000000000000000000000000000dead"); err != nil {
		t.Fatal(err)
	}
	if pending, err := repo.Exists(ctx, join.league.ID, join.payer); err != nil || !pending {
		t.Fatalf("the team on the other wallet is gone: %t %v", pending, err)
	}
	if err := repo.DeleteOnWallet(ctx, join.league.ID, join.payer, wallet.Normalize(join.player.Hex())); err != nil {
		t.Fatal(err)
	}
	if pending, err := repo.Exists(ctx, join.league.ID, join.payer); err != nil || pending {
		t.Fatalf("the team on the named wallet remains: %t %v", pending, err)
	}
}
