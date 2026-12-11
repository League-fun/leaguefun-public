package bots

import (
	"math/rand/v2"

	"github.com/League-fun/leaguefun/apps/api/pkg/quests"
)

// PickPfp draws a profile icon from the icons real players hold, so bots
// keep the default icon as often as real players do. With no sample it
// returns the default.
func PickPfp(rng *rand.Rand, realPfps []int) int {
	if len(realPfps) == 0 {
		return quests.DefaultPfpIndex
	}
	return max(0, realPfps[rng.IntN(len(realPfps))])
}
