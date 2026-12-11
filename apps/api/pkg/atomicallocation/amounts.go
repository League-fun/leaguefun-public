// Package atomicallocation computes allocation policy 1 in atomic token units,
// one floored amount per winning rank
// (docs/DECISIONS.md, 2026-09-23 #6).
//
// It supports the power-law ladder and fixed paid places. It divides the pool
// directly, so integer division leaves the remainder unpaid.
package atomicallocation

import (
	"errors"
	"math"
	"math/big"

	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// weightScale fixes each curve weight as an integer, so the division is exact
// big-integer arithmetic after one rounding per weight.
const weightScale = uint64(1_000_000_000_000_000)

var (
	errRanks = errors.New("atomicallocation: ranks must be positive and ascending")
	errFee   = errors.New("atomicallocation: the fee must be below 10000 bps")
)

// Amounts splits pool over a leaderboard. ranks are the competition ranks in
// leaderboard order. feeBps sets the ladder floor and does not affect a fixed
// split. A position past the winner cutoff gets zero.
func Amounts(pool *big.Int, ranks []int, ladder distribution.Ladder, feeBps uint16) ([]*big.Int, error) {
	if feeBps >= 10000 {
		return nil, errFee
	}
	amounts := make([]*big.Int, len(ranks))
	for i := range amounts {
		amounts[i] = new(big.Int)
	}
	rows := make([]models.LeagueLeaderboard, len(ranks))
	for i, rank := range ranks {
		if rank < 1 || (i > 0 && rank < ranks[i-1]) {
			return nil, errRanks
		}
		rows[i] = models.LeagueLeaderboard{Rank: rank}
	}
	shape := ladder.Normalized()
	groups := distribution.FixedGroups(rows, shape)
	winners := distribution.WinnerCutoffFor(rows, shape)
	if winners < 1 || pool == nil || pool.Sign() <= 0 {
		return amounts, nil
	}
	if shape.Fixed() {
		return fixedAmounts(pool, groups, amounts), nil
	}
	weights := make([]*big.Int, winners)
	sumWeight := new(big.Int)
	for i := range weights {
		weight := math.Round(float64(weightScale) * distribution.PowerLawWeight(i+1, shape))
		weights[i] = new(big.Int).SetUint64(uint64(weight))
		sumWeight.Add(sumWeight, weights[i])
	}
	floorBps := distribution.FloorBpsFor(len(ranks), int(feeBps))
	floorApplied := winners*floorBps <= 10000
	excess := big.NewInt(int64(10000 - winners*floorBps))
	// A tie group shares the mean of its positions' weights. With the floor,
	// share = (floorBps + (10000 - W*floorBps) * meanWeight / sumWeight) / 10000;
	// without it, share = meanWeight / sumWeight.
	for start := 0; start < winners; {
		end := start
		groupWeight := new(big.Int)
		for end < winners && ranks[end] == ranks[start] {
			groupWeight.Add(groupWeight, weights[end])
			end++
		}
		numerator := new(big.Int).Set(groupWeight)
		denominator := new(big.Int).Mul(big.NewInt(int64(end-start)), sumWeight)
		if floorApplied {
			numerator.Mul(big.NewInt(int64(floorBps)), denominator)
			numerator.Add(numerator, new(big.Int).Mul(excess, groupWeight))
			denominator.Mul(denominator, big.NewInt(10000))
		}
		amount := numerator.Mul(numerator, pool)
		amount.Quo(amount, denominator)
		for i := start; i < end; i++ {
			amounts[i].Set(amount)
		}
		start = end
	}
	return amounts, nil
}

func fixedAmounts(pool *big.Int, groups []distribution.FixedGroup, amounts []*big.Int) []*big.Int {
	for _, group := range groups {
		numerator := new(big.Int).Mul(pool, big.NewInt(int64(group.Weight)))
		denominator := big.NewInt(int64(group.TotalWeight * (group.End - group.Start)))
		amount := numerator.Quo(numerator, denominator)
		for i := group.Start; i < group.End; i++ {
			amounts[i].Set(amount)
		}
	}
	return amounts
}
