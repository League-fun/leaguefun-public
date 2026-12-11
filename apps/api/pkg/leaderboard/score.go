package leaderboard

import (
	"encoding/json"
	"fmt"
	"sort"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// CalculateScore returns the unitless portfolio strength for one participant
// (e.g. 0.125 = +12.5%). It dispatches on p.ScoringVersion: v1 is the
// (end-baseline)/baseline algorithm; v2 is the segment-sum algorithm that
// walks per-slot swap events.
//
// The function is the single source of truth for "strength" across the
// scoring pipeline: scheduler/matchmaker.go uses it to score matches,
// scheduler/leaderboard.go uses it for end-of-league LP, and
// api/handlers/participation.go::HandleLeaderboard uses it for the live
// in-progress leaderboard.
//
// Inputs:
//   - p: the participation row (Captain, Players, ScoringVersion, SwapEvents).
//   - leagueStart: league.StartTime. A swap event before it is ignored:
//     nothing is scored before kickoff, and the event's close price predates
//     the baseline, so walking it would charge a pre-league move. An event at
//     StartTime counts, as the handler's gate says it does.
//   - asOf: the instant `current` prices. A swap event after it is ignored,
//     and the slot scores the coin that held it at that instant, so a round
//     resolved late still scores the lineup of its own window. The window has
//     one gap at its end: resolveRound may run up to 5 minutes before
//     match_time. A swap made in those last minutes can miss the round it
//     precedes while its segment still counts toward the cumulative standings,
//     and `current` resolves to the newest snapshot at or before the run
//     rather than at match_time. Zero means "now": every event counts and the
//     final coin is the row's.
//   - baseline: map[coin]CoinSnapshot at league.StartTime
//     (typically from CoinSnapshot.GetClosestAtOrBefore at StartTime).
//   - current: map[coin]CoinSnapshot at the "now" timestamp the caller wants
//     to score against — for in-progress leagues, GetLatestByCoins; for the
//     end-of-league computation, GetClosestAtOrBefore at EndTime.
func CalculateScore(p models.LeagueParticipant, leagueStart, asOf time.Time, baseline map[models.CoinID]models.CoinSnapshot, current map[models.CoinID]models.CoinSnapshot) float64 {
	if p.ScoringVersion >= 2 {
		return calculateScoreV2(p, leagueStart, asOf, baseline, current)
	}
	return calculateScoreV1(p, baseline, current)
}

// bucketEvents splits a row's swap events per slot into the ones scored at
// asOf and the ones after it, each sorted by OccurredAt so segment chaining is
// deterministic regardless of insertion order. Events sharing one OccurredAt
// (a coordinated swap) sort stably. An event before leagueStart is dropped:
// written by a handler that had no kickoff gate, and the lineup it left is the
// one that scores from the baseline. A zero asOf keeps every event.
func bucketEvents(events []models.SwapEvent, leagueStart, asOf time.Time) (scored, later map[string][]models.SwapEvent) {
	scored = make(map[string][]models.SwapEvent, 5)
	later = make(map[string][]models.SwapEvent, 5)
	for _, ev := range events {
		if ev.OccurredAt.Before(leagueStart) {
			continue
		}
		if !asOf.IsZero() && ev.OccurredAt.After(asOf) {
			later[ev.Slot] = append(later[ev.Slot], ev)
			continue
		}
		scored[ev.Slot] = append(scored[ev.Slot], ev)
	}
	byTime := func(slotEvents []models.SwapEvent) {
		sort.SliceStable(slotEvents, func(i, j int) bool {
			return slotEvents[i].OccurredAt.Before(slotEvents[j].OccurredAt)
		})
	}
	for _, slotEvents := range scored {
		byTime(slotEvents)
	}
	for _, slotEvents := range later {
		byTime(slotEvents)
	}
	return scored, later
}

// occupantAt is the coin that held a slot at asOf: the outgoing coin of the
// earliest later event, or the row's current coin when nothing moved since.
func occupantAt(later map[string][]models.SwapEvent, slotLabel string, current models.CoinID) models.CoinID {
	if evs := later[slotLabel]; len(evs) > 0 {
		return evs[0].OutgoingCoinID
	}
	return current
}

// LineupAt returns the captain and players a row scored with at asOf: the
// lineup a match card must show beside a score computed at that instant. A
// version 1 row has no slot timeline and returns the row's own lineup.
func LineupAt(p models.LeagueParticipant, leagueStart, asOf time.Time) (models.CoinID, []string) {
	players := make([]string, len(p.Players))
	copy(players, p.Players)
	if p.ScoringVersion < 2 || p.SwapEvents == "" {
		return p.Captain, players
	}
	var events []models.SwapEvent
	if err := json.Unmarshal([]byte(p.SwapEvents), &events); err != nil {
		return p.Captain, players
	}
	_, later := bucketEvents(events, leagueStart, asOf)
	captain := occupantAt(later, "captain", p.Captain)
	for i := range players {
		players[i] = string(occupantAt(later, fmt.Sprintf("players[%d]", i), models.CoinID(players[i])))
	}
	return captain, players
}

// coinGain returns (current-base)/base for a single coin slot. When base is
// zero (coin absent from baseline map — GetClosestAtOrBefore found no snapshot
// at or before StartTime) the contribution is treated as 0 rather than NaN or
// ±Inf, which encoding/json rejects.
func coinGain(base, cur float64) float64 {
	if base == 0 {
		return 0
	}
	return (cur - base) / base
}

// signedGain returns one segment's gain with the coin's direction applied: a
// coin in p.ShortCoins is Down and scores (base-cur)/base, every other coin is
// Up and scores coinGain unchanged. It is the one place the direction reaches
// the arithmetic, so a Down coin cannot score Up on one path and Down on
// another. The caller doubles the captain AFTER the sign.
func signedGain(p models.LeagueParticipant, coin models.CoinID, base, cur float64) float64 {
	gain := coinGain(base, cur)
	if models.IsShort(p.ShortCoins, coin) {
		return -gain
	}
	return gain
}

// calculateScoreV1 is the (end-baseline)/baseline algorithm for leagues with
// ScoringVersion 1. DO NOT MODIFY: those leagues' scores must stay
// reproducible. Division goes through signedGain (and so coinGain) so a
// missing baseline snapshot yields 0 instead of NaN/±Inf.
//
// The sign lives here as well as in v2 because two paths reach v1 with a set
// that can be non-empty. Live: v2's own fallback below, on a corrupt
// swap_events column, with the participant row and its full set. Defensive:
// scheduler/matchmaker.go's scoringRow, which rebuilds a participant from the
// match row with no ScoringVersion, for a player no repository method can
// currently remove. Without the sign either path scores every Down coin as Up
// while the league leaderboard scores it as Down. An empty set reproduces the
// unsigned values exactly, which score_test.go pins.
func calculateScoreV1(p models.LeagueParticipant, baseline map[models.CoinID]models.CoinSnapshot, current map[models.CoinID]models.CoinSnapshot) float64 {
	var total float64

	// coin score = (current_value - start_value) / start_value, signed by direction.

	total += 2 * signedGain(p, p.Captain, baseline[p.Captain].CoinValue, current[p.Captain].CoinValue)

	for _, coin := range p.Players {
		total += signedGain(p, coin, baseline[coin].CoinValue, current[coin].CoinValue)
	}

	return total / float64(1+len(p.Players))
}

// calculateScoreV2 implements the segment-sum scoring algorithm, walking
// per-slot swap events.
func calculateScoreV2(p models.LeagueParticipant, leagueStart, asOf time.Time, baseline map[models.CoinID]models.CoinSnapshot, current map[models.CoinID]models.CoinSnapshot) float64 {
	var events []models.SwapEvent
	if p.SwapEvents != "" {
		if err := json.Unmarshal([]byte(p.SwapEvents), &events); err != nil {
			// Defensive: a corrupt JSONB string should not crash scoring. Fall
			// back to v1 — equivalent to "no events" for a uniform-baseline league.
			fmt.Printf("[leaderboard] CalculateScoreV2: corrupt swap_events for league %s user %s: %v — falling back to v1\n", p.LeagueID, p.UserID, err)
			return calculateScoreV1(p, baseline, current)
		}
	}

	eventsBySlot, laterBySlot := bucketEvents(events, leagueStart, asOf)

	slotScore := func(slotLabel string, finalCoin models.CoinID, captainSlot bool) float64 {
		slotEvents := eventsBySlot[slotLabel]
		finalCoin = occupantAt(laterBySlot, slotLabel, finalCoin)

		// The sign is looked up per segment, not once per slot: a slot holds
		// different coins over its life. The captain doubling comes after.

		// No events: single segment from league baseline to current for finalCoin.
		// signedGain guards against a zero baseline (a missing snapshot yields
		// CoinValue==0).
		if len(slotEvents) == 0 {
			seg := signedGain(p, finalCoin, baseline[finalCoin].CoinValue, current[finalCoin].CoinValue)
			if captainSlot {
				seg *= 2
			}
			return seg
		}

		var total float64

		firstEv := slotEvents[0]
		seg0 := signedGain(p, firstEv.OutgoingCoinID, baseline[firstEv.OutgoingCoinID].CoinValue, firstEv.OutgoingClosePrice)
		if captainSlot {
			seg0 *= 2
		}
		total += seg0

		for k := 1; k < len(slotEvents); k++ {
			prev := slotEvents[k-1]
			curr := slotEvents[k]
			// A middle segment belongs to the coin that entered at prev and
			// leaves at curr.
			seg := signedGain(p, prev.IncomingCoinID, prev.IncomingBaselinePrice, curr.OutgoingClosePrice)
			if captainSlot {
				seg *= 2
			}
			total += seg
		}

		lastEv := slotEvents[len(slotEvents)-1]
		segN := signedGain(p, finalCoin, lastEv.IncomingBaselinePrice, current[finalCoin].CoinValue)
		if captainSlot {
			segN *= 2
		}
		total += segN

		return total
	}

	var grandTotal float64
	grandTotal += slotScore("captain", p.Captain, true)
	for i := 0; i < len(p.Players); i++ {
		grandTotal += slotScore(fmt.Sprintf("players[%d]", i), models.CoinID(p.Players[i]), false)
	}

	return grandTotal / float64(1+len(p.Players))
}
