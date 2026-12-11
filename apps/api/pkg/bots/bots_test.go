package bots

import (
	"fmt"
	"math/rand/v2"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/quests"
)

func seeded(seed uint64) *rand.Rand { return rand.New(rand.NewPCG(seed, seed^0x9e3779b97f4a7c15)) }

// The bot name lists are a copy of the sign-up lists. A drift would give bots
// a name shape no new player can have.
func TestNameListsMatchCore(t *testing.T) {
	const path = "../../../../packages/core/src/username.ts"
	src, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	for _, list := range []struct {
		name string
		got  []string
	}{{"GIVEN_NAMES", givenNames}, {"MEME_TOKENS", memeTokens}} {
		block := regexp.MustCompile(`export const ` + list.name + `[^=]*=\s*\[([\s\S]*?)\];`).FindStringSubmatch(string(src))
		if block == nil {
			t.Fatalf("%s does not declare %s", path, list.name)
		}
		var want []string
		for _, m := range regexp.MustCompile(`"([^"]*)"`).FindAllStringSubmatch(block[1], -1) {
			want = append(want, m[1])
		}
		if !slices.Equal(list.got, want) {
			t.Errorf("%s differs from %s in %s; copy the list", list.name, list.name, path)
		}
	}
}

func TestMeasureNameStyle(t *testing.T) {
	style := MeasureNameStyle([]string{"Degen Gino", "Rosa Wagmi", "satoshi_fan99", "CryptoKing", "moon_walker"})
	if style.DefaultShare != 0.4 {
		t.Errorf("DefaultShare = %v, want 0.4", style.DefaultShare)
	}
	for _, w := range []string{"satoshi", "fan", "Crypto", "King", "moon", "walker"} {
		if !slices.Contains(style.Words, w) {
			t.Errorf("Words %v misses %q", style.Words, w)
		}
	}
	if style.UnderscoreShare < 0.66 || style.UnderscoreShare > 0.67 {
		t.Errorf("UnderscoreShare = %v, want 2/3", style.UnderscoreShare)
	}
	if empty := MeasureNameStyle(nil); empty.DefaultShare != 1 {
		t.Errorf("an empty sample gives DefaultShare %v, want 1", empty.DefaultShare)
	}
}

func TestMeasureNameStyleDropsDenylistedWords(t *testing.T) {
	style := MeasureNameStyle([]string{"LeagueAdmin", "official_support", "ok"})
	if len(style.Words) != 0 {
		t.Errorf("Words = %v, want none", style.Words)
	}
}

func TestTakenRefusesLookAlikes(t *testing.T) {
	taken := NewTaken([]string{"Degen Gino", "moon_walker"})
	for _, name := range []string{"degen gino", "DegenGino", "Degen Gina", "moonwalker", "moon_walker1", "Moon-Walker"} {
		if !taken.Collides(name) {
			t.Errorf("Collides(%q) = false, want true", name)
		}
	}
	for _, name := range []string{"Rosa Wagmi", "moon_runner"} {
		if taken.Collides(name) {
			t.Errorf("Collides(%q) = true, want false", name)
		}
	}
}

func TestNewUsernameIsUniqueAndAdded(t *testing.T) {
	rng := seeded(1)
	style := MeasureNameStyle([]string{"satoshi_fan99", "CryptoKing", "Degen Gino"})
	taken := NewTaken([]string{"Degen Gino"})
	seen := map[string]bool{}
	for range 300 {
		name, ok := NewUsername(rng, style, taken)
		if !ok {
			t.Fatal("NewUsername found no free name")
		}
		if seen[strings.ToLower(name)] {
			t.Fatalf("NewUsername returned %q twice", name)
		}
		seen[strings.ToLower(name)] = true
		if !taken.Collides(name) {
			t.Fatalf("NewUsername did not add %q to taken", name)
		}
	}
}

func coinList(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = "coin-" + string(rune('a'+i%26)) + string(rune('a'+i/26))
	}
	return out
}

func TestPickTeamShape(t *testing.T) {
	rng := seeded(2)
	league := League{Coins: coinList(20)}
	for i := range 50 {
		style := StyleOf(fmt.Sprintf("lfbot:%d", i))
		team, err := PickTeam(rng, fmt.Sprintf("lfbot:%d", i), league)
		if err != nil {
			t.Fatal(err)
		}
		all := append([]string{team.Captain}, team.Players...)
		if len(team.Players) != PlayerCount || len(slices.Compact(slices.Sorted(slices.Values(all)))) != TeamSize {
			t.Fatalf("%s: team %+v is not 5 distinct coins", style, team)
		}
		for _, short := range team.Shorts {
			if !slices.Contains(all, short) {
				t.Fatalf("%s: short %q is not on the team", style, short)
			}
		}
		if len(team.Shorts) > 2 {
			t.Fatalf("%s: %d shorts, want at most 2", style, len(team.Shorts))
		}
	}
}

func TestPickTeamRefusesShortLists(t *testing.T) {
	if _, err := PickTeam(seeded(3), "lfbot:x", League{Coins: coinList(4)}); err != ErrTooFewCoins {
		t.Fatalf("err = %v, want ErrTooFewCoins", err)
	}
}

// 100 bots in one league must not look like one player: no two hold the same
// team, and no captain leads more than the cap.
func TestPickTeamVarietyOverAHundredBots(t *testing.T) {
	rng := seeded(4)
	coins := coinList(30)
	realPicks := map[string]int{coins[0]: 40, coins[1]: 25, coins[2]: 10}
	change := map[string]float64{coins[3]: 0.12, coins[4]: -0.08}
	league := League{Coins: coins, RealPicks: realPicks, Change24h: change, PlannedBots: 100}
	captains := map[string]int{}
	keys := map[string]bool{}
	for i := range 100 {
		team, err := PickTeam(rng, fmt.Sprintf("lfbot:%d", i), league)
		if err != nil {
			t.Fatal(err)
		}
		if keys[team.key()] {
			t.Fatalf("bot %d repeats team %s", i, team.key())
		}
		keys[team.key()] = true
		captains[team.Captain]++
		league.BotTeams = append(league.BotTeams, team)
	}
	for coin, n := range captains {
		if n > 15 {
			t.Errorf("%d bots captain %s, want at most 15", n, coin)
		}
	}
	if len(captains) < 10 {
		t.Errorf("only %d distinct captains in 100 bots", len(captains))
	}
}

func loyalBotID(t *testing.T) string {
	t.Helper()
	for i := range 1000 {
		if id := fmt.Sprintf("lfbot:loyal-%d", i); StyleOf(id) == StyleLoyal {
			return id
		}
	}
	t.Fatal("no loyal bot id in 1000 tries")
	return ""
}

func TestLoyalBotKeepsItsFavorites(t *testing.T) {
	coins := coinList(26)
	bot := loyalBotID(t)
	a := map[string]int{}
	for seed := range uint64(50) {
		team, err := PickTeam(seeded(seed), bot, League{Coins: coins})
		if err != nil {
			t.Fatal(err)
		}
		for _, c := range append([]string{team.Captain}, team.Players...) {
			a[c]++
		}
	}
	favorites, others := 0, 0
	for _, c := range coins {
		if loyalTo(bot, c) {
			favorites += a[c]
		} else {
			others += a[c]
		}
	}
	if favorites <= others/2 {
		t.Errorf("favorites picked %d times against %d for the rest", favorites, others)
	}
}

func TestStyleOfIsStableAndCoversEveryStyle(t *testing.T) {
	seen := map[Style]int{}
	for i := range 2000 {
		id := fmt.Sprintf("lfbot:%d", i)
		s := StyleOf(id)
		known := false
		for _, w := range styleWeights {
			known = known || w.style == s
		}
		if !known {
			t.Fatalf("StyleOf returned unknown style %q", s)
		}
		if StyleOf(id) != s {
			t.Fatalf("StyleOf(%q) changed between calls", id)
		}
		seen[s]++
	}
	for _, w := range styleWeights {
		share := float64(seen[w.style]) / 2000
		if share < w.weight-0.05 || share > w.weight+0.05 {
			t.Errorf("%s holds %.2f of bots, want about %.2f", w.style, share, w.weight)
		}
	}
	if len(seen) != len(styleWeights) {
		t.Errorf("saw %d styles, want %d", len(seen), len(styleWeights))
	}
}

func TestJoinTimesStayInsideTheWindow(t *testing.T) {
	now := time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC)
	start, end := now.Add(-time.Hour), now.Add(12*time.Hour)
	times := JoinTimes(seeded(6), 200, now, start, end)
	if len(times) != 200 {
		t.Fatalf("got %d times, want 200", len(times))
	}
	distinct := map[time.Time]bool{}
	for _, at := range times {
		if at.Before(now.Add(joinLeadIn)) || at.After(end.Add(-joinTailGuard)) {
			t.Fatalf("join at %s is outside the open window", at)
		}
		distinct[at] = true
	}
	if len(distinct) < 190 {
		t.Errorf("only %d distinct join times in 200", len(distinct))
	}
}

// A short window makes every join due at once. A join placed after the
// lead-in could land after the enrollment closes, and the tick drops it.
func TestJoinTimesInAShortWindowAreDueAtOnce(t *testing.T) {
	now := time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC)
	for _, end := range []time.Duration{10 * time.Second, time.Minute, 3 * time.Minute} {
		for _, at := range JoinTimes(seeded(7), 5, now, now.Add(-time.Hour), now.Add(end)) {
			if !at.Equal(now) {
				t.Fatalf("window %s: join at %s, want %s", end, at, now)
			}
		}
	}
	opens := now.Add(time.Minute)
	for _, at := range JoinTimes(seeded(7), 5, now, opens, opens.Add(time.Minute)) {
		if !at.Equal(opens) {
			t.Fatalf("join at %s, want the open at %s", at, opens)
		}
	}
}

func TestAddRefusalNeedsTimeForTheJoin(t *testing.T) {
	now := time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC)
	league := xpOnlyLeague(now)
	league.EnrollmentEnd = now.Add(MinJoinWindow - time.Second)
	if got := AddRefusal(league, now); got != RefusalEnrollmentClosing {
		t.Errorf("AddRefusal = %q, want %q", got, RefusalEnrollmentClosing)
	}
	if got := LeagueRefusal(league, now); got != "" {
		t.Errorf("LeagueRefusal = %q: a due join must still be written", got)
	}
	league.EnrollmentEnd = now.Add(MinJoinWindow)
	if got := AddRefusal(league, now); got != "" {
		t.Errorf("AddRefusal = %q, want none", got)
	}
}

func TestPickPfp(t *testing.T) {
	if got := PickPfp(seeded(8), nil); got != quests.DefaultPfpIndex {
		t.Errorf("no sample gives %d, want %d", got, quests.DefaultPfpIndex)
	}
	if got := PickPfp(seeded(8), []int{7}); got != 7 {
		t.Errorf("a sample of [7] gives %d", got)
	}
}

func xpOnlyLeague(now time.Time) models.League {
	id := uint64(7)
	return models.League{
		EntryFee:         0,
		PrizePool:        "0",
		ContractLeagueID: &id,
		SupportedCoins:   pgarray.StringArray{"bitcoin", "ethereum", "solana", "dogecoin", "cardano"},
		EnrollmentStart:  now.Add(-time.Hour),
		EnrollmentEnd:    now.Add(time.Hour),
	}
}

func TestLeagueRefusal(t *testing.T) {
	now := time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC)
	code := "ABC123"
	guild := "123"
	cancelled := now.Add(-time.Minute)
	cases := []struct {
		name   string
		change func(*models.League)
		want   string
	}{
		{"xp-only and open", func(*models.League) {}, ""},
		{"not open yet", func(l *models.League) { l.EnrollmentStart = now.Add(time.Hour) }, ""},
		{"paid", func(l *models.League) { l.EntryFee = 500 }, RefusalNotXPOnly},
		{"private", func(l *models.League) { l.EntryCode = &code }, RefusalNotXPOnly},
		{"sponsored", func(l *models.League) { l.SponsorAmountUSDT = 10 }, RefusalNotXPOnly},
		{"sponsor requested", func(l *models.League) { l.SponsorRequestedUSDT = 10 }, RefusalNotXPOnly},
		{"money in the pool", func(l *models.League) { l.PrizePool = "1" }, RefusalNotXPOnly},
		{"not on chain", func(l *models.League) { l.ContractLeagueID = nil }, RefusalNotLive},
		{"hidden", func(l *models.League) { l.Hidden = true }, RefusalHidden},
		{"cancelled", func(l *models.League) { l.CancelledAt = &cancelled }, RefusalCancelled},
		{"discord gated", func(l *models.League) { l.DiscordGuildID = &guild }, RefusalDiscordGated},
		{"enrollment closed", func(l *models.League) { l.EnrollmentEnd = now }, RefusalEnrollmentClosed},
		{"four coins", func(l *models.League) { l.SupportedCoins = l.SupportedCoins[:4] }, RefusalTooFewCoins},
		{"a coin twice", func(l *models.League) { l.SupportedCoins[4] = "bitcoin" }, RefusalTooFewCoins},
	}
	for _, tc := range cases {
		league := xpOnlyLeague(now)
		tc.change(&league)
		if got := LeagueRefusal(league, now); got != tc.want {
			t.Errorf("%s: LeagueRefusal = %q, want %q", tc.name, got, tc.want)
		}
	}
}
