package bots

import (
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"math"
	"math/rand/v2"
	"slices"
	"strings"
)

// TeamSize is the active lineup of a league team: a captain and four players.
const (
	TeamSize    = 5
	PlayerCount = TeamSize - 1
)

// Style is how a bot picks. Each bot keeps one style (StyleOf), so its teams
// across leagues read like one person's habits.
type Style string

const (
	// StyleFavorite follows the coins real players pick most.
	StyleFavorite Style = "favorite"
	// StyleContrarian avoids the coins real players pick most.
	StyleContrarian Style = "contrarian"
	// StyleMomentum follows the coins that rose most in the last 24 hours.
	StyleMomentum Style = "momentum"
	// StyleRandom picks with no preference.
	StyleRandom Style = "random"
	// StyleLoyal comes back to the same few coins in every league.
	StyleLoyal Style = "loyal"
)

// styleWeights sets the share of bots that hold each style.
var styleWeights = []struct {
	style  Style
	weight float64
}{
	{StyleFavorite, 0.30},
	{StyleMomentum, 0.20},
	{StyleRandom, 0.20},
	{StyleContrarian, 0.15},
	{StyleLoyal, 0.15},
}

// StyleOf is the style of one bot. It is a function of the bot's id, so a
// bot keeps its style in every league with nothing stored.
func StyleOf(botID string) Style {
	x := unitHash("style|" + botID)
	for _, w := range styleWeights {
		if x < w.weight {
			return w.style
		}
		x -= w.weight
	}
	return StyleRandom
}

// Team is one lineup. Shorts names the coins the bot bets down on. Every
// short is on the team.
type Team struct {
	Captain string
	Players []string
	Shorts  []string
}

// key identifies a team regardless of slot order.
func (t Team) key() string {
	players := slices.Sorted(slices.Values(t.Players))
	shorts := slices.Sorted(slices.Values(t.Shorts))
	return t.Captain + "|" + strings.Join(players, ",") + "|" + strings.Join(shorts, ",")
}

// League is what a bot sees of a league when it picks.
type League struct {
	// Coins is the league's supported coin list.
	Coins []string
	// RealPicks counts how many real players hold each coin. A captain
	// counts twice.
	RealPicks map[string]int
	// Change24h is each coin's price change over the last day, as a
	// fraction. A coin with no data is missing from the map.
	Change24h map[string]float64
	// BotTeams are the teams bots already hold in this league.
	BotTeams []Team
	// PlannedBots is how many bots the league will hold in all.
	PlannedBots int
}

// ErrTooFewCoins means the league lists fewer coins than a team needs.
var ErrTooFewCoins = errors.New("bots: the league lists fewer than 5 coins")

// maxTeamAttempts bounds the redraws that look for a team inside the caps.
const maxTeamAttempts = 40

// captainShareCap is the largest share of a league's bots with one captain.
const captainShareCap = 0.15

// PickTeam draws a team for one bot. It tries maxTeamAttempts draws for a
// team that no other bot holds and whose captain leads fewer than
// captainShareCap of the bots, rounded up, with a floor of 2. When no draw
// meets both rules, as in a short coin list, it keeps a team that breaks one.
// A bot does not need a team of its own: a real player can copy any team.
func PickTeam(rng *rand.Rand, botID string, league League) (Team, error) {
	style := StyleOf(botID)
	coins := uniqueCoins(league.Coins)
	if len(coins) < TeamSize {
		return Team{}, ErrTooFewCoins
	}
	captains := map[string]int{}
	held := map[string]bool{}
	for _, t := range league.BotTeams {
		captains[t.Captain]++
		held[t.key()] = true
	}
	captainCap := max(2, int(math.Ceil(captainShareCap*float64(max(league.PlannedBots, len(league.BotTeams)+1)))))

	var fallback Team
	haveFallback := false
	for range maxTeamAttempts {
		team := drawTeam(rng, botID, style, coins, league)
		if held[team.key()] {
			continue
		}
		if captains[team.Captain] < captainCap {
			return team, nil
		}
		if !haveFallback {
			fallback, haveFallback = team, true
		}
	}
	if haveFallback {
		return fallback, nil
	}
	return drawTeam(rng, botID, style, coins, league), nil
}

func uniqueCoins(in []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(in))
	for _, c := range in {
		if c == "" || seen[c] {
			continue
		}
		seen[c] = true
		out = append(out, c)
	}
	return out
}

func drawTeam(rng *rand.Rand, botID string, style Style, coins []string, league League) Team {
	weights := make([]float64, len(coins))
	for i, coin := range coins {
		weights[i] = coinWeight(botID, style, coin, league) * jitter(rng)
	}
	chosen := weightedSample(rng, coins, weights, TeamSize)

	// The captain is the pick the bot likes most, with noise. One time in
	// four the bot captains a coin at random from its five.
	captainIdx := 0
	if rng.Float64() < 0.25 {
		captainIdx = rng.IntN(len(chosen))
	} else {
		best := -1.0
		for i, coin := range chosen {
			w := coinWeight(botID, style, coin, league) * jitter(rng)
			if w > best {
				best, captainIdx = w, i
			}
		}
	}
	team := Team{Captain: chosen[captainIdx]}
	for i, coin := range chosen {
		if i != captainIdx {
			team.Players = append(team.Players, coin)
		}
	}
	rng.Shuffle(len(team.Players), func(i, j int) {
		team.Players[i], team.Players[j] = team.Players[j], team.Players[i]
	})
	team.Shorts = drawShorts(rng, style, team, league)
	return team
}

// coinWeight is how much a bot of this style wants a coin, before noise.
func coinWeight(botID string, style Style, coin string, league League) float64 {
	picks := float64(league.RealPicks[coin])
	switch style {
	case StyleFavorite:
		return math.Pow(1+picks, 1.3)
	case StyleContrarian:
		return 1 / math.Pow(1+picks, 0.9)
	case StyleMomentum:
		change, ok := league.Change24h[coin]
		if !ok {
			return 1
		}
		return math.Exp(math.Max(-3, math.Min(3, 8*change)))
	case StyleLoyal:
		if loyalTo(botID, coin) {
			return 5
		}
		return 1
	default:
		return 1
	}
}

// loyalTo is a stable choice of about one coin in four for each bot, so a
// loyal bot keeps the same favorites from league to league.
func loyalTo(botID, coin string) bool {
	return unitHash("loyal|"+botID+"|"+coin) < 0.25
}

// unitHash maps s to a stable number in [0, 1). SHA-256 spreads short,
// similar inputs evenly, which a fast hash such as FNV does not.
func unitHash(s string) float64 {
	sum := sha256.Sum256([]byte(s))
	return float64(binary.BigEndian.Uint64(sum[:8])>>11) / float64(1<<53)
}

// jitter is a log-normal factor around 1, so two bots of one style differ.
func jitter(rng *rand.Rand) float64 {
	return math.Exp(rng.NormFloat64() * 0.45)
}

// weightedSample draws n distinct items, each draw in proportion to weight.
func weightedSample(rng *rand.Rand, items []string, weights []float64, n int) []string {
	items = slices.Clone(items)
	weights = slices.Clone(weights)
	out := make([]string, 0, n)
	for len(out) < n && len(items) > 0 {
		total := 0.0
		for _, w := range weights {
			total += w
		}
		x := rng.Float64() * total
		idx := len(items) - 1
		for i, w := range weights {
			if x < w {
				idx = i
				break
			}
			x -= w
		}
		out = append(out, items[idx])
		items = slices.Delete(items, idx, idx+1)
		weights = slices.Delete(weights, idx, idx+1)
	}
	return out
}

// drawShorts picks 0 to 2 coins of the team to bet down on. A momentum bot
// shorts the team's coins that fell. The others short at random, a
// contrarian more often.
func drawShorts(rng *rand.Rand, style Style, team Team, league League) []string {
	all := append([]string{team.Captain}, team.Players...)
	if style == StyleMomentum && len(league.Change24h) > 0 {
		var fell []string
		for _, coin := range team.Players {
			if change, ok := league.Change24h[coin]; ok && change < -0.02 {
				fell = append(fell, coin)
			}
		}
		rng.Shuffle(len(fell), func(i, j int) { fell[i], fell[j] = fell[j], fell[i] })
		return fell[:min(2, len(fell))]
	}
	p0, p1 := 0.6, 0.3
	if style == StyleContrarian {
		p0, p1 = 0.4, 0.4
	}
	x := rng.Float64()
	count := 2
	switch {
	case x < p0:
		count = 0
	case x < p0+p1:
		count = 1
	}
	if count == 0 {
		return []string{}
	}
	// A captain short is rare: most players short a support coin.
	candidates := team.Players
	if rng.Float64() < 0.1 {
		candidates = all
	}
	pool := slices.Clone(candidates)
	rng.Shuffle(len(pool), func(i, j int) { pool[i], pool[j] = pool[j], pool[i] })
	return pool[:count]
}
