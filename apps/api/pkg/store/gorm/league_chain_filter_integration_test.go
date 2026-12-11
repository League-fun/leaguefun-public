package gormstore_test

import (
	"context"
	"math/big"
	"os"
	"sort"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// The admin league list filters by chain in SQL, through the league's
// deployment: two deployments on one chain match it, and another chain of the
// same family does not.
func TestLeagueList_ChainFilter_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_LEAGUE_DSN")
	if dsn == "" {
		t.Skip("set TEST_LEAGUE_DSN (a cmd/migrate-migrated Postgres) to run the league chain filter test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	registrar := st.(interface {
		RegisterChainDeployment(context.Context, chainidentity.Registration) error
	})
	evm := func(chainID int64) chainidentity.Registration {
		t.Helper()
		proxy := uuid.New()
		registration, err := chainidentity.EVMRegistration(big.NewInt(chainID), append(proxy[:], 9, 9, 9, 9))
		if err != nil {
			t.Fatal(err)
		}
		return registration
	}
	solana := func(genesis string) chainidentity.Registration {
		t.Helper()
		seed := uuid.New()
		registration, err := chainidentity.SolanaRegistration("filter-"+uuid.NewString()[:8], genesis,
			"3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut", solanatx.EncodeBase58(append(seed[:], seed[:]...)))
		if err != nil {
			t.Fatal(err)
		}
		return registration
	}
	const devnet = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"
	sepoliaA, sepoliaB, mainnet := evm(84532), evm(84532), evm(8453)
	solanaDevnet, solanaOther := solana(devnet), solana("4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY")
	deployments := map[string]chainidentity.Registration{
		"sepolia-a": sepoliaA, "sepolia-b": sepoliaB, "mainnet": mainnet, "devnet": solanaDevnet, "other": solanaOther,
	}
	for _, registration := range deployments {
		if err := registrar.RegisterChainDeployment(ctx, registration); err != nil {
			t.Fatal(err)
		}
	}

	prefix := "chainf-" + uuid.NewString()[:8]
	now := time.Now()
	create := func(suffix string, deployment string) {
		t.Helper()
		reference := uuid.New()
		league := models.League{
			Name: prefix + "-" + suffix, LeagueType: "scheduled", SupportedCoins: []models.CoinID{"bitcoin"},
			EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour), StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour),
			DeploymentID: deployment, NativeLeagueReference: append(reference[:], reference[:]...),
		}
		created, err := st.League().Create(ctx, league)
		if err != nil {
			t.Fatalf("create %s: %v", suffix, err)
		}
		t.Cleanup(func() { db.Delete(&models.League{}, "id = ?", created.ID) })
	}
	for suffix, registration := range deployments {
		create(suffix, string(registration.Identity.ID))
	}
	chainOf := func(registration chainidentity.Registration) *store.ChainIdentity {
		network := registration.Identity.NetworkIdentity
		return &store.ChainIdentity{Family: uint8(registration.Identity.Family), NetworkIdentity: network[:]}
	}

	cases := []struct {
		name  string
		chain store.LeagueChainFilter
		want  []string
	}{
		{"no filter", store.LeagueChainFilter{}, []string{"devnet", "mainnet", "other", "sepolia-a", "sepolia-b"}},
		{"Base Sepolia", store.LeagueChainFilter{Chain: chainOf(sepoliaA)}, []string{"sepolia-a", "sepolia-b"}},
		{"Base mainnet", store.LeagueChainFilter{Chain: chainOf(mainnet)}, []string{"mainnet"}},
		{"Solana devnet", store.LeagueChainFilter{Chain: chainOf(solanaDevnet)}, []string{"devnet"}},
		{"one deployment", store.LeagueChainFilter{DeploymentID: string(sepoliaB.Identity.ID)}, []string{"sepolia-b"}},
		{"chain and deployment disagree", store.LeagueChainFilter{Chain: chainOf(mainnet), DeploymentID: string(sepoliaA.Identity.ID)}, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			leagues, err := st.League().List(ctx, store.LeagueFilter{Name: prefix, Chain: tc.chain}, nil)
			if err != nil {
				t.Fatal(err)
			}
			var got []string
			for _, league := range leagues {
				got = append(got, league.Name[len(prefix)+1:])
			}
			sort.Strings(got)
			if len(got) != len(tc.want) {
				t.Fatalf("leagues = %v, want %v", got, tc.want)
			}
			for i := range got {
				if got[i] != tc.want[i] {
					t.Fatalf("leagues = %v, want %v", got, tc.want)
				}
			}
		})
	}
}
