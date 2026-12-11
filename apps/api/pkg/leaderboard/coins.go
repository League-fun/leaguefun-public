package leaderboard

import (
	"encoding/json"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// CollectCoinIDs returns the de-duplicated set of coin ids a league's scoring
// can read: every participant's captain and players, and every coin a swap
// event names. A benched coin still owns the segment it scored before the swap,
// so its baseline price must be in the snapshot map; without it the segment
// scores as zero. A reserve that never took the field is named by no event and
// is not fetched.
//
// The returned order is unspecified: callers feed it to snapshot lookups keyed
// by coin id (GetClosestAtOrBefore / GetLatestByCoins), which are
// order-independent.
func CollectCoinIDs(participants []models.LeagueParticipant) []models.CoinID {
	set := make(map[models.CoinID]struct{})
	addParticipantCoins(set, participants)
	return coinSetToSlice(set)
}

// CollectResolutionCoinIDs is CollectCoinIDs plus every coin the match rows
// name. resolveRound scores a participant the league no longer lists from the
// match row alone, and those coins reach no participant slot, so without them
// every baseline lookup for that side misses and the side scores zero.
func CollectResolutionCoinIDs(participants []models.LeagueParticipant, rows []models.MatchParticipant) []models.CoinID {
	set := make(map[models.CoinID]struct{})
	addParticipantCoins(set, participants)
	for _, mp := range rows {
		addCoin(set, mp.Captain)
		for _, coin := range mp.Players {
			addCoin(set, coin)
		}
	}
	return coinSetToSlice(set)
}

func addParticipantCoins(set map[models.CoinID]struct{}, participants []models.LeagueParticipant) {
	for _, p := range participants {
		addCoin(set, p.Captain)
		for _, coin := range p.Players {
			addCoin(set, coin)
		}
		if p.SwapEvents == "" {
			continue
		}
		var events []models.SwapEvent
		// The scorer decodes the same column again, and on the resolve path
		// LineupAt a third time. Two or three decodes of a few events per row
		// cost less than the snapshot queries around them, and keeping each
		// caller's input the row itself keeps its corrupt-column fallback in
		// one place. A corrupt column here only means no extra ids.
		if err := json.Unmarshal([]byte(p.SwapEvents), &events); err != nil {
			continue
		}
		for _, ev := range events {
			addCoin(set, ev.IncomingCoinID)
			addCoin(set, ev.OutgoingCoinID)
		}
	}
}

// addCoin drops the empty id. A malformed swap event carrying "" would
// otherwise put it in every snapshot query the league makes.
func addCoin(set map[models.CoinID]struct{}, coin models.CoinID) {
	if coin == "" {
		return
	}
	set[coin] = struct{}{}
}

func coinSetToSlice(set map[models.CoinID]struct{}) []models.CoinID {
	ids := make([]models.CoinID, 0, len(set))
	for c := range set {
		ids = append(ids, c)
	}
	return ids
}
