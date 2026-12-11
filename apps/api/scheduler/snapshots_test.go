package main

import (
	"slices"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// A coin that enters the top coins before any league lists it must be
// snapshotted, or it has no 24h baseline on the day a league adds it.
func TestCoinsToSnapshotIncludesTopCoinsOutsideEveryLeague(t *testing.T) {
	leagues := []models.League{
		{SupportedCoins: []models.CoinID{"bitcoin", "ethereum"}},
		{SupportedCoins: []models.CoinID{"ethereum", "solana"}},
	}
	top := []models.CoinID{"bitcoin", "sonic-3"}

	got := coinsToSnapshot(leagues, top)

	want := []models.CoinID{"bitcoin", "ethereum", "solana", "sonic-3"}
	if !slices.Equal(got, want) {
		t.Fatalf("coinsToSnapshot = %v, want %v", got, want)
	}
}

// A failed top-coins read passes nil. The league coins still go out, because
// scoring reads them.
func TestCoinsToSnapshotWithoutTopCoinsKeepsLeagueCoins(t *testing.T) {
	leagues := []models.League{{SupportedCoins: []models.CoinID{"solana", "bitcoin"}}}

	got := coinsToSnapshot(leagues, nil)

	want := []models.CoinID{"bitcoin", "solana"}
	if !slices.Equal(got, want) {
		t.Fatalf("coinsToSnapshot = %v, want %v", got, want)
	}
}
