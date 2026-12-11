package models

import (
	"sort"

	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
)

// short_coins is the set of coin ids on a row that the player bets DOWN on;
// every other coin is Up, so an empty set needs no backfill. The direction
// belongs to the coin, not the slot: a swap permutes slots and never touches
// the set (docs/DECISIONS.md (2026-09-06, a coin can go Up or Down)). league_participants,
// pending_league_participants and match_participants carry the column; the
// match row holds the starters' part, because the match endpoints serve that
// row verbatim to a rival.

// NormalizeShortCoins returns the storage form of a set: sorted, unique, and
// never nil, because a nil pgarray.StringArray encodes as SQL NULL and the
// column is NOT NULL.
func NormalizeShortCoins(in []CoinID) pgarray.StringArray {
	seen := make(map[CoinID]struct{}, len(in))
	out := make(pgarray.StringArray, 0, len(in))
	for _, coin := range in {
		if coin == "" {
			continue
		}
		if _, dup := seen[coin]; dup {
			continue
		}
		seen[coin] = struct{}{}
		out = append(out, string(coin))
	}
	sort.Strings(out)
	return out
}

// IsShort reports whether coin is a Down position in set.
func IsShort(set pgarray.StringArray, coin CoinID) bool {
	for _, c := range set {
		if c == string(coin) {
			return true
		}
	}
	return false
}

// StarterShorts returns the part of set that names the captain or a player.
// A match row and a non-owner response carry this part, because reserves are
// owner-only and an unfiltered set would leak the bench. Sorted, unique and
// never nil, like NormalizeShortCoins.
func StarterShorts(captain CoinID, players pgarray.StringArray, set pgarray.StringArray) pgarray.StringArray {
	starters := make(map[CoinID]struct{}, 1+len(players))
	starters[captain] = struct{}{}
	for _, p := range players {
		starters[CoinID(p)] = struct{}{}
	}

	kept := make([]CoinID, 0, len(set))
	for _, c := range set {
		if _, ok := starters[CoinID(c)]; ok {
			kept = append(kept, CoinID(c))
		}
	}
	return NormalizeShortCoins(kept)
}
