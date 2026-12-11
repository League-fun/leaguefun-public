package main

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

type seededCreate struct {
	store   store.Store
	db      *gorm.DB
	chain   *solanaChain
	pending models.PendingLeague
	event   solanaprogram.Event
	marker  models.ContractEvent
}

// newSeededCreate needs TEST_MIRROR_DSN. It writes a free sponsored pending
// league and the LeagueCreated event that lands it with seed in its pool.
func newSeededCreate(t *testing.T, seed uint64) seededCreate {
	t.Helper()
	dsn := os.Getenv("TEST_MIRROR_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIRROR_DSN (a cmd/migrate-migrated Postgres) to run the Solana create seed tests")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	db := st.(interface{ Gorm() *gorm.DB }).Gorm()
	id := uuid.New()
	registration, err := chainidentity.SolanaRegistration("seed-"+id.String()[:8], "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY",
		"3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut", solanatx.EncodeBase58(append(id[:], id[:]...)))
	if err != nil {
		t.Fatal(err)
	}
	if err := st.(interface {
		RegisterChainDeployment(context.Context, chainidentity.Registration) error
	}).RegisterChainDeployment(ctx, registration); err != nil {
		t.Fatal(err)
	}
	deployment := string(registration.Identity.ID)
	var address solanaprogram.PublicKey
	copy(address[:], append(id[:], id[:]...))
	now := time.Now()
	pending := models.PendingLeague{
		ID: models.LeagueID(uuid.New()), DeploymentID: &deployment, NativeLeagueReference: address[:],
		Name: "seeded-" + id.String()[:8], LeagueType: "scheduled", SupportedCoins: []models.CoinID{"bitcoin"},
		EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour), StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour),
		SponsorAmountUSDT: uint(seed / 10_000),
	}
	if err := db.Create(&pending).Error; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		db.Exec("DELETE FROM pending_leagues WHERE id = ?", pending.ID)
		db.Exec("DELETE FROM leagues WHERE id = ?", pending.ID)
	})
	var signature solanatx.Signature
	copy(signature[:], address[:])
	signature[2] ^= 0x3c
	event := solanaprogram.Event{Name: "LeagueCreated", Signature: signature, Slot: 1, Ordinal: 0, League: address, TreasurySeed: seed}
	return seededCreate{
		store: st, db: db, pending: pending, event: event,
		chain:  &solanaChain{store: st, db: db, deployment: solanaprogram.Deployment{ID: chainidentity.DeploymentID(deployment)}},
		marker: eventMarker(event.Slot, event.Signature.String(), uint(event.Ordinal), "SolanaLeagueCreated"),
	}
}

func (s seededCreate) requirePool(t *testing.T, want string, wantSponsorCents uint) {
	t.Helper()
	var row struct {
		PrizePool         string
		SponsorAmountUsdt uint
	}
	if err := s.db.Raw("SELECT prize_pool, sponsor_amount_usdt FROM leagues WHERE id = ?", s.pending.ID).Scan(&row).Error; err != nil {
		t.Fatal(err)
	}
	if row.PrizePool != want || row.SponsorAmountUsdt != wantSponsorCents {
		t.Fatalf("prize_pool = %s, sponsor_amount_usdt = %d; want %s and %d", row.PrizePool, row.SponsorAmountUsdt, want, wantSponsorCents)
	}
}

// The program puts the treasury seed in the pool at create. A free sponsored
// league showed $0 payouts because prize_pool stayed '0'. A replay of the
// event credits nothing more.
func TestSolanaCreateCreditsTheTreasurySeedOnce_Integration(t *testing.T) {
	create := newSeededCreate(t, 50_000_000)
	ctx := context.Background()
	for range 2 {
		if err := create.chain.onCreated(ctx, create.event, create.marker); err != nil {
			t.Fatal(err)
		}
	}
	create.requirePool(t, "50000000", 5000)
}

// A league promoted without its seed credit, as after a crash between the
// promotion and the marker, gets the credit on the retry.
func TestSolanaCreateRetryAfterPromotionCreditsTheSeed_Integration(t *testing.T) {
	create := newSeededCreate(t, 50_000_000)
	ctx := context.Background()
	if _, err := promoteLeague(ctx, create.store, create.pending.ID, nil, nil, ""); err != nil {
		t.Fatal(err)
	}
	create.requirePool(t, "0", 5000)
	if err := create.chain.onCreated(ctx, create.event, create.marker); err != nil {
		t.Fatal(err)
	}
	create.requirePool(t, "50000000", 5000)
}

// The boot repair and a retried create both write the seed. Whichever runs
// first wins, and the pool holds the seed once.
func TestSolanaSeedRepairAndRetriedCreateCreditTheSeedOnce_Integration(t *testing.T) {
	create := newSeededCreate(t, 50_000_000)
	ctx := context.Background()
	if _, err := promoteLeague(ctx, create.store, create.pending.ID, nil, nil, ""); err != nil {
		t.Fatal(err)
	}
	create.chain.repairSeedCredits(ctx)
	create.requirePool(t, "50000000", 5000)
	if err := create.chain.onCreated(ctx, create.event, create.marker); err != nil {
		t.Fatal(err)
	}
	create.requirePool(t, "50000000", 5000)
	create.chain.repairSeedCredits(ctx)
	create.requirePool(t, "50000000", 5000)
}

// A scheduler without the seed credit marked the create processed. The boot
// repair credits the seed, and leaves a paid league alone.
func TestSolanaSeedRepairCreditsAPromotedFreeLeagueOnly_Integration(t *testing.T) {
	create := newSeededCreate(t, 50_000_000)
	paid := newSeededCreate(t, 50_000_000)
	ctx := context.Background()
	if err := paid.db.Model(&models.PendingLeague{}).Where("id = ?", paid.pending.ID).Update("entry_fee", 1000).Error; err != nil {
		t.Fatal(err)
	}
	for _, c := range []seededCreate{create, paid} {
		if _, err := promoteLeague(ctx, c.store, c.pending.ID, nil, nil, ""); err != nil {
			t.Fatal(err)
		}
		if _, err := c.store.ContractEvent().MarkProcessed(ctx, c.marker); err != nil {
			t.Fatal(err)
		}
	}
	create.chain.repairSeedCredits(ctx)
	paid.chain.repairSeedCredits(ctx)
	create.requirePool(t, "50000000", 5000)
	paid.requirePool(t, "0", 5000)
}

func TestSolanaCreateWithoutASeedLeavesThePoolEmpty_Integration(t *testing.T) {
	create := newSeededCreate(t, 0)
	if err := create.chain.onCreated(context.Background(), create.event, create.marker); err != nil {
		t.Fatal(err)
	}
	create.requirePool(t, "0", 0)
}
