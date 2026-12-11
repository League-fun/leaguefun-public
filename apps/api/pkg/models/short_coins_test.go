package models

import (
	"reflect"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
)

// NormalizeShortCoins must never return nil. A nil pgarray.StringArray encodes
// as SQL NULL and the column is NOT NULL, so a nil result is an INSERT error
// rather than an empty set.
func TestNormalizeShortCoins_NeverNil(t *testing.T) {
	cases := map[string][]CoinID{
		"NilInput":   nil,
		"EmptyInput": {},
	}
	for name, in := range cases {
		t.Run(name, func(t *testing.T) {
			got := NormalizeShortCoins(in)
			if got == nil {
				t.Fatal("NormalizeShortCoins returned nil; the column is NOT NULL")
			}
			if len(got) != 0 {
				t.Errorf("got %v; want an empty set", got)
			}
		})
	}
}

func TestNormalizeShortCoins_SortsAndDeduplicates(t *testing.T) {
	got := NormalizeShortCoins([]CoinID{"sol", "btc", "sol", "eth", "btc"})
	want := pgarray.StringArray{"btc", "eth", "sol"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %v; want %v", got, want)
	}
}

// An empty coin id is not a coin. Dropping it keeps a malformed request from
// writing a row that no lookup can ever match.
func TestNormalizeShortCoins_DropsEmptyIDs(t *testing.T) {
	got := NormalizeShortCoins([]CoinID{"", "btc", ""})
	want := pgarray.StringArray{"btc"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %v; want %v", got, want)
	}
}

func TestIsShort(t *testing.T) {
	set := pgarray.StringArray{"btc", "eth"}
	cases := []struct {
		coin CoinID
		want bool
	}{
		{"btc", true},
		{"eth", true},
		{"sol", false},
		{"", false},
	}
	for _, tc := range cases {
		if got := IsShort(set, tc.coin); got != tc.want {
			t.Errorf("IsShort(%v, %q) = %v; want %v", set, tc.coin, got, tc.want)
		}
	}
	if IsShort(nil, "btc") {
		t.Error("IsShort(nil, btc) = true; want false")
	}
}

// StarterShorts drops every bench coin. This is the filter that stops a
// non-owner response and a match row from naming a reserve.
func TestStarterShorts_KeepsOnlyStarters(t *testing.T) {
	players := pgarray.StringArray{"eth", "sol", "ada", "xrp"}
	set := pgarray.StringArray{"btc", "sol", "doge", "ltc"}

	got := StarterShorts("btc", players, set)
	want := pgarray.StringArray{"btc", "sol"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %v; want %v (doge and ltc are bench coins)", got, want)
	}
}

func TestStarterShorts_NeverNil(t *testing.T) {
	players := pgarray.StringArray{"eth", "sol", "ada", "xrp"}
	for name, set := range map[string]pgarray.StringArray{
		"NilSet":       nil,
		"EmptySet":     {},
		"BenchOnlySet": {"doge"},
	} {
		t.Run(name, func(t *testing.T) {
			got := StarterShorts("btc", players, set)
			if got == nil {
				t.Fatal("StarterShorts returned nil; the column is NOT NULL")
			}
			if len(got) != 0 {
				t.Errorf("got %v; want an empty set", got)
			}
		})
	}
}
