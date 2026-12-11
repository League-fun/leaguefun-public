package quests

import (
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// winLevels is the seeded "win" ladder (post_migrate.sql).
const winLevels = `{"steps":[{"at":1,"xp":50},{"at":6,"xp":300},{"at":16,"xp":700},{"at":36,"xp":1600}],"every":25,"every_xp":2000}`

func winQuest() models.Quest {
	return models.Quest{ID: "win", Kind: models.QuestKindWinLadder, Levels: winLevels}
}

func TestLevels(t *testing.T) {
	l, err := ParseLevels(winLevels)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ wins, reached int }{
		{0, 0}, {1, 1}, {5, 1}, {6, 2}, {16, 3}, {35, 3}, {36, 4}, {60, 4}, {61, 5}, {85, 5}, {86, 6}, {1036, 44},
	} {
		if got := l.Reached(tc.wins); got != tc.reached {
			t.Errorf("Reached(%d) = %d, want %d", tc.wins, got, tc.reached)
		}
	}
	for _, tc := range []struct {
		level, at int
		xp        float64
	}{{1, 1, 50}, {2, 6, 300}, {3, 16, 700}, {4, 36, 1600}, {5, 61, 2000}, {6, 86, 2000}} {
		if at, xp, ok := l.Level(tc.level); !ok || at != tc.at || xp != tc.xp {
			t.Errorf("Level(%d) = %d, %v, %v; want %d, %v", tc.level, at, xp, ok, tc.at, tc.xp)
		}
	}
}

func TestLevelsValidate(t *testing.T) {
	for _, bad := range []string{
		`{}`,
		`{"steps":[{"at":0,"xp":5}]}`,
		`{"steps":[{"at":3,"xp":5},{"at":3,"xp":5}]}`,
		`{"steps":[{"at":1,"xp":-1}]}`,
		`{"steps":[{"at":1,"xp":1}],"every":25}`,
		`{"steps":[{"at":1,"xp":1}],"every_xp":5}`,
		`not json`,
	} {
		if _, err := ParseLevels(bad); err == nil {
			t.Errorf("ParseLevels(%s) accepted a bad ladder", bad)
		}
	}
}

// win makes n counting leagues, each won (rank 1 of 10).
func win(n int) []LeagueResult {
	out := make([]LeagueResult, n)
	for i := range out {
		out[i] = LeagueResult{EntryFee: 500, Rank: 1, Finishers: MinFinishers, Ladder: distribution.DefaultLadder()}
	}
	return out
}

func lose() LeagueResult {
	return LeagueResult{EntryFee: 500, Rank: 10, Finishers: MinFinishers, Ladder: distribution.DefaultLadder()}
}

func TestWinLadderPaysEveryReachedUnpaidLevel(t *testing.T) {
	st, _ := Evaluate(winQuest(), Facts{Leagues: win(16)}, Env{})
	if st.State != Claimable || st.XP != 50+300+700 || len(st.Pay) != 3 || st.Progress != 16 {
		t.Fatalf("16 wins, none paid: %+v; want claimable for levels 1-3 (1050 XP)", st)
	}
	// Levels are keyed on their win count: 1, 6, 16.
	st, _ = Evaluate(winQuest(), Facts{Leagues: win(16), Paid: map[string]map[int]bool{"win": {1: true, 6: true}}}, Env{})
	if st.State != Claimable || len(st.Pay) != 1 || st.Pay[0] != (Pay{Level: 16, XP: 700}) || st.Level != 2 {
		t.Fatalf("16 wins, 2 paid: %+v; want the 16-win level only", st)
	}
	st, _ = Evaluate(winQuest(), Facts{Leagues: win(16), Paid: map[string]map[int]bool{"win": {1: true, 6: true, 16: true}}}, Env{})
	if st.State != Locked || st.Target != 36 || st.XP != 1600 || st.Pay != nil {
		t.Fatalf("16 wins, 3 paid: %+v; want locked toward 36 wins for 1600", st)
	}
	st, _ = Evaluate(winQuest(), Facts{}, Env{})
	if st.State != Locked || st.Target != 1 || st.XP != 50 {
		t.Fatalf("no wins: %+v; want locked toward 1 win", st)
	}
}

// An operator who inserts or removes a step neither re-pays a level nor skips
// one, because each level is keyed on its win count.
func TestWinLadderSurvivesAStepEdit(t *testing.T) {
	q := winQuest()
	q.Levels = `{"steps":[{"at":1,"xp":50},{"at":3,"xp":150},{"at":6,"xp":300},{"at":16,"xp":700},{"at":36,"xp":1600}],"every":25,"every_xp":2000}`
	paid := map[string]map[int]bool{"win": {1: true, 6: true, 16: true, 36: true}}
	st, _ := Evaluate(q, Facts{Leagues: win(36), Paid: paid}, Env{})
	if len(st.Pay) != 1 || st.Pay[0] != (Pay{Level: 3, XP: 150}) {
		t.Fatalf("after inserting a 3-win step: %+v; want only the new step", st)
	}
	q.Levels = `{"steps":[{"at":1,"xp":50},{"at":16,"xp":700},{"at":36,"xp":1600}],"every":25,"every_xp":2000}`
	st, _ = Evaluate(q, Facts{Leagues: win(16), Paid: map[string]map[int]bool{"win": {1: true, 6: true}}}, Env{})
	if len(st.Pay) != 1 || st.Pay[0] != (Pay{Level: 16, XP: 700}) {
		t.Fatalf("after removing the 6-win step: %+v; want the 16-win level", st)
	}
}

func TestOnlyCountingLeaguesWin(t *testing.T) {
	small := LeagueResult{EntryFee: 500, Rank: 1, Finishers: MinFinishers - 1, Ladder: distribution.DefaultLadder()}
	free := LeagueResult{EntryFee: 0, Rank: 1, Finishers: 50, Ladder: distribution.DefaultLadder()}
	// Rank 4 of 10 is outside the default top 30%.
	outside := LeagueResult{EntryFee: 500, Rank: 4, Finishers: 10, Ladder: distribution.DefaultLadder()}
	st, _ := Evaluate(winQuest(), Facts{Leagues: []LeagueResult{small, free, outside}}, Env{})
	if st.Progress != 0 {
		t.Fatalf("wins = %d, want 0", st.Progress)
	}
	inside := LeagueResult{EntryFee: 500, Rank: 3, Finishers: 10, Ladder: distribution.DefaultLadder()}
	if st, _ := Evaluate(winQuest(), Facts{Leagues: []LeagueResult{inside}}, Env{}); st.Progress != 1 {
		t.Fatalf("rank 3 of 10: wins = %d, want 1", st.Progress)
	}
}

func TestWinStreak(t *testing.T) {
	q := models.Quest{ID: "win_streak_3", Kind: models.QuestKindWinStreak, XP: 250}
	broken := append(append(win(2), lose()), win(2)...)
	if st, _ := Evaluate(q, Facts{Leagues: broken}, Env{}); st.State != Locked || st.Progress != 2 {
		t.Fatalf("W W L W W: %+v; want locked at 2", st)
	}
	// A free league between two wins neither breaks nor extends the run.
	free := LeagueResult{EntryFee: 0, Rank: 50, Finishers: 50}
	run := append(append(win(2), free), win(1)...)
	if st, _ := Evaluate(q, Facts{Leagues: run}, Env{}); st.State != Claimable || st.Progress != 3 {
		t.Fatalf("W W free W: %+v; want claimable", st)
	}
}

func TestOneTimeLeagueQuests(t *testing.T) {
	first := models.Quest{ID: "finish_first", Kind: models.QuestKindFinishFirst, XP: 200}
	firstFree := models.Quest{ID: "first_free_league", Kind: models.QuestKindFirstFreeLeague, XP: 25}
	fee10 := models.Quest{ID: "play_10_usdc", Kind: models.QuestKindFeeTier, XP: 50}
	second := LeagueResult{EntryFee: 1000, Rank: 2, Finishers: 10, Ladder: distribution.DefaultLadder()}
	facts := Facts{Leagues: []LeagueResult{second, {EntryFee: 0, Rank: 9, Finishers: 2}}}

	if st, _ := Evaluate(first, facts, Env{}); st.State != Locked {
		t.Fatalf("finish_first at rank 2: %s", st.State)
	}
	if st, _ := Evaluate(firstFree, facts, Env{}); st.State != Claimable || st.XP != 25 {
		t.Fatalf("first_free_league: %+v", st)
	}
	if st, _ := Evaluate(fee10, facts, Env{}); st.State != Claimable {
		t.Fatalf("play_10_usdc: %s", st.State)
	}
	paid := facts
	paid.Paid = map[string]map[int]bool{"play_10_usdc": {1: true}}
	if st, _ := Evaluate(fee10, paid, Env{}); st.State != Completed || st.Pay != nil {
		t.Fatalf("paid play_10_usdc: %+v", st)
	}
}

func TestProfile(t *testing.T) {
	q := models.Quest{ID: "profile", Kind: models.QuestKindProfile, XP: 15}
	if st, _ := Evaluate(q, Facts{User: models.User{Username: "Gino", PfpIndex: DefaultPfpIndex}}, Env{}); st.State != Locked {
		t.Fatalf("default icon: %s", st.State)
	}
	if st, _ := Evaluate(q, Facts{User: models.User{Username: "Gino", PfpIndex: 4}}, Env{}); st.State != Claimable {
		t.Fatalf("chosen icon: %s", st.State)
	}
}

func TestExternalQuests(t *testing.T) {
	x := models.Quest{ID: "x_follow", Kind: models.QuestKindXFollow, XP: 100}
	if st, _ := Evaluate(x, Facts{}, Env{}); st.State != Unavailable {
		t.Fatalf("no X check: %s", st.State)
	}
	if st, _ := Evaluate(x, Facts{}, Env{XFollow: true}); st.State != Available || len(st.Pay) != 1 {
		t.Fatalf("X check on: %+v", st)
	}
	paid := Facts{Paid: map[string]map[int]bool{"x_follow": {1: true}}}
	if st, _ := Evaluate(x, paid, Env{}); st.State != Completed {
		t.Fatalf("paid follow with the check off: %s", st.State)
	}
	discord := models.Quest{ID: "discord_join", Kind: models.QuestKindDiscordJoin, XP: 15}
	if st, _ := Evaluate(discord, Facts{}, Env{XFollow: true}); st.State != Unavailable {
		t.Fatalf("no guild: %s", st.State)
	}
}

func TestUnknownQuestIsNotServed(t *testing.T) {
	if _, ok := Evaluate(models.Quest{ID: "nope", Kind: models.QuestKindXFollow}, Facts{}, Env{}); ok {
		t.Fatal("a quest with no spec was evaluated")
	}
	if _, ok := Evaluate(models.Quest{ID: "x_follow", Kind: models.QuestKindProfile}, Facts{}, Env{}); ok {
		t.Fatal("a row whose kind differs from its spec was evaluated")
	}
}

func TestRefID(t *testing.T) {
	if id, level, ok := ParseRefID(RefID("win", 12)); !ok || id != "win" || level != 12 {
		t.Fatalf("round trip = %q %d %v", id, level, ok)
	}
	for _, bad := range []string{"win", ":1", "win:0", "win:x"} {
		if _, _, ok := ParseRefID(bad); ok {
			t.Errorf("ParseRefID(%q) accepted", bad)
		}
	}
}

func TestRepost(t *testing.T) {
	q := models.Quest{ID: "repost", Kind: models.QuestKindRepost, XP: 25}
	const tweet = int64(1891234567890123456) // above 2^53, as real tweet IDs are
	post := &models.RepostPost{TweetID: tweet}
	followed := map[string]map[int]bool{RepostRequires: {1: true}}

	if st, _ := Evaluate(q, Facts{Paid: followed}, Env{}); st.State != Unavailable {
		t.Errorf("no post: state %s, want unavailable", st.State)
	}
	if st, _ := Evaluate(q, Facts{Paid: map[string]map[int]bool{}, Repost: post}, Env{}); st.State != Locked {
		t.Errorf("no follow: state %s, want locked", st.State)
	}
	st, _ := Evaluate(q, Facts{Paid: followed, Repost: post}, Env{})
	if st.State != Claimable || len(st.Pay) != 1 || int64(st.Pay[0].Level) != tweet || st.Pay[0].XP != 25 {
		t.Fatalf("followed: %+v", st)
	}
	if id, level, ok := ParseRefID(RefID(q.ID, st.Pay[0].Level)); !ok || id != "repost" || int64(level) != tweet {
		t.Fatalf("ref round trip: %q %d %v", id, level, ok)
	}
	paid := map[string]map[int]bool{RepostRequires: {1: true}, "repost": {int(tweet): true}}
	if st, _ := Evaluate(q, Facts{Paid: paid, Repost: post}, Env{}); st.State != Completed {
		t.Errorf("paid post: state %s, want completed", st.State)
	}
	// A newer post is a new quest, even when the older one was paid.
	if st, _ := Evaluate(q, Facts{Paid: paid, Repost: &models.RepostPost{TweetID: tweet + 1}}, Env{}); st.State != Claimable {
		t.Errorf("newer post: state %s, want claimable", st.State)
	}
}
