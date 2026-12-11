package gormstore_test

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/quests"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
)

func (f xpFixture) quest(id string) models.Quest {
	f.t.Helper()
	all, err := f.st.XP().Quests(context.Background())
	if err != nil {
		f.t.Fatal(err)
	}
	for _, q := range all {
		if q.ID == id {
			return q
		}
	}
	f.t.Fatalf("quest %q is not seeded", id)
	return models.Quest{}
}

// questUser is a user whose quest rows the test removes.
func (f xpFixture) questUser(xp float64) models.UserID {
	id := f.user(xp)
	f.t.Cleanup(func() {
		f.db.Exec("DELETE FROM quest_accounts WHERE user_id = ?", id)
		f.db.Exec("DELETE FROM notifications WHERE user_id = ?", id)
	})
	return id
}

func (f xpFixture) claim(id models.UserID, q models.Quest, account string, levels ...int) (models.Notification, error) {
	if len(levels) == 0 {
		levels = []int{1}
	}
	pay := make([]quests.Pay, len(levels))
	for i, level := range levels {
		pay[i] = quests.Pay{Level: level, XP: q.XP + float64(level)}
	}
	_, n, err := f.st.XP().ClaimQuest(context.Background(), store.QuestClaim{UserID: id, Quest: q, Pay: pay, AccountKind: quests.AccountKind(q.Kind), AccountID: account})
	return n, err
}

// The seed and pkg/quests must name the same quests with the same kinds: a
// row with no spec is never served, and a spec with no row is a quest nobody
// can claim.
func TestSeededQuestsMatchSpecs(t *testing.T) {
	f := newXPFixture(t)
	all, err := f.st.XP().Quests(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	for _, q := range all {
		spec, ok := quests.Specs[q.ID]
		if !ok || spec.Kind != q.Kind {
			t.Errorf("seeded quest %q (%s) has no matching spec", q.ID, q.Kind)
		}
		if q.Kind == models.QuestKindWinLadder {
			if _, err := quests.ParseLevels(q.Levels); err != nil {
				t.Errorf("quest %q: %v", q.ID, err)
			}
		}
		// The picker offers the starting icon first, and choosing it completes
		// nothing (quests.DefaultPfpIndex), so the copy must say so.
		if q.Kind == models.QuestKindProfile && !strings.Contains(q.Description, "starts with does not count") {
			t.Errorf("profile quest copy %q does not say the starting icon does not count", q.Description)
		}
		// The card opens the URL and the claim checks the spec's target, so
		// the seed must send the player to the account the claim checks.
		if q.Kind == models.QuestKindXFollow {
			if want := "https://x.com/" + spec.Target; q.URL != want {
				t.Errorf("quest %q opens %q, and its claim checks %q", q.ID, q.URL, want)
			}
			if !strings.Contains(q.Description, "@"+spec.Target) {
				t.Errorf("quest %q copy %q does not name @%s", q.ID, q.Description, spec.Target)
			}
		}
		seen[q.ID] = true
	}
	for id := range quests.Specs {
		if !seen[id] {
			t.Errorf("spec %q has no seeded row", id)
		}
	}
}

func TestClaimQuestPaysOnceAndNotifies(t *testing.T) {
	f := newXPFixture(t)
	id := f.questUser(10)
	q := f.quest("profile")

	n, err := f.claim(id, q, "")
	if err != nil {
		t.Fatal(err)
	}
	if n.Type != models.NotifXPAwarded || n.UserID != id {
		t.Fatalf("notification = %+v", n)
	}
	var rows int64
	f.db.Model(&models.Notification{}).Where("user_id = ? AND type = ?", id, models.NotifXPAwarded).Count(&rows)
	if rows != 1 {
		t.Fatalf("notification rows = %d, want 1", rows)
	}
	if _, err := f.claim(id, q, ""); !errors.Is(err, store.ErrQuestClaimed) {
		t.Fatalf("second claim: err = %v, want ErrQuestClaimed", err)
	}
	if xp, ledger := f.balance(id); xp != 10+q.XP+1 || ledger != q.XP+1 {
		t.Fatalf("xp = %v, ledger = %v; want one payment", xp, ledger)
	}
}

func TestClaimQuestConcurrentPaysOnce(t *testing.T) {
	f := newXPFixture(t)
	id := f.questUser(0)
	q := f.quest("finish_first")

	var wg sync.WaitGroup
	errs := make([]error, 4)
	for i := range errs {
		wg.Go(func() { _, errs[i] = f.claim(id, q, "") })
	}
	wg.Wait()
	ok := 0
	for _, err := range errs {
		switch {
		case err == nil:
			ok++
		case !errors.Is(err, store.ErrQuestClaimed):
			t.Fatalf("claim: %v", err)
		}
	}
	if ok != 1 {
		t.Fatalf("%d claims paid, want 1", ok)
	}
	if xp, _ := f.balance(id); xp != q.XP+1 {
		t.Fatalf("xp = %v, want %v", xp, q.XP+1)
	}
}

func TestClaimQuestRefusesABannedPlayer(t *testing.T) {
	f := newXPFixture(t)
	id := f.questUser(5)
	f.db.Model(&models.User{}).Where("privy_user_id = ?", id).Update("xp_banned_at", time.Now())

	if _, err := f.claim(id, f.quest("x_follow"), "banned-handle"); !errors.Is(err, store.ErrXPBanned) {
		t.Fatalf("err = %v, want ErrXPBanned", err)
	}
	var accounts int64
	f.db.Model(&models.QuestAccount{}).Where("user_id = ?", id).Count(&accounts)
	if xp, ledger := f.balance(id); xp != 5 || ledger != 0 || accounts != 0 {
		t.Fatalf("xp = %v, ledger = %v, accounts = %d; want nothing written", xp, ledger, accounts)
	}
}

func TestClaimQuestOneExternalAccountPaysOnePlayer(t *testing.T) {
	f := newXPFixture(t)
	alice, bob := f.questUser(0), f.questUser(0)
	handle := "shared-" + uuid.NewString()[:8]
	follow := f.quest("x_follow")

	if _, err := f.claim(alice, follow, handle); err != nil {
		t.Fatal(err)
	}
	if _, err := f.claim(bob, follow, handle); !errors.Is(err, store.ErrQuestAccountUsed) {
		t.Fatalf("second player: err = %v, want ErrQuestAccountUsed", err)
	}
	// One X account pays one player across every X quest, not one per quest.
	if _, err := f.claim(bob, f.quest("follow_samdotfi"), handle); !errors.Is(err, store.ErrQuestAccountUsed) {
		t.Fatalf("second player, another X quest: err = %v, want ErrQuestAccountUsed", err)
	}
	if _, ledger := f.balance(bob); ledger != 0 {
		t.Fatalf("bob's ledger = %v, want 0", ledger)
	}
	// The same X account can still pay its owner another quest.
	if _, err := f.claim(alice, f.quest("follow_cervefi"), handle); err != nil {
		t.Fatalf("a second quest on the same account: %v", err)
	}
	// A player who claimed with one account and links another gets nothing.
	if _, err := f.claim(alice, follow, handle+"-new"); !errors.Is(err, store.ErrQuestClaimed) {
		t.Fatalf("re-claim with a new account: err = %v, want ErrQuestClaimed", err)
	}
	var accounts int64
	f.db.Model(&models.QuestAccount{}).Where("account_id = ?", handle+"-new").Count(&accounts)
	if accounts != 0 {
		t.Fatal("a refused claim recorded its account")
	}
}

func TestClaimQuestLadderPaysEachLevelOnce(t *testing.T) {
	f := newXPFixture(t)
	id := f.questUser(0)
	win := f.quest("win")
	if _, err := f.claim(id, win, "", 1, 2, 3); err != nil {
		t.Fatal(err)
	}
	if _, err := f.claim(id, win, "", 1, 2, 3, 4); err != nil {
		t.Fatal(err)
	}
	if _, ledger := f.balance(id); ledger != 1+2+3+4 {
		t.Fatalf("ledger = %v, want each level once", ledger)
	}
	facts, err := f.st.XP().QuestFacts(context.Background(), models.User{PrivyUserID: id})
	if err != nil {
		t.Fatal(err)
	}
	if got := facts.Paid["win"]; len(got) != 4 || !got[4] {
		t.Fatalf("paid levels = %v, want 1-4", got)
	}
}

func TestQuestFactsListsPublicFinishedLeagues(t *testing.T) {
	f := newXPFixture(t)
	id := f.questUser(0)
	others := make([]models.UserID, 9)
	for i := range others {
		others[i] = f.questUser(0)
	}
	code := "ABCD12"
	public := f.league(func(l *models.League) { l.EntryFee = 1000; l.WinnerShareBps = 1000 })
	private := f.league(func(l *models.League) { l.EntryCode = &code })
	rows := []models.LeagueLeaderboard{{UserID: id, Rank: 1}}
	for _, o := range others {
		rows = append(rows, models.LeagueLeaderboard{UserID: o})
	}
	if err := f.finalize(public, rows...); err != nil {
		t.Fatal(err)
	}
	if err := f.finalize(private, models.LeagueLeaderboard{UserID: id}); err != nil {
		t.Fatal(err)
	}
	facts, err := f.st.XP().QuestFacts(context.Background(), models.User{PrivyUserID: id})
	if err != nil {
		t.Fatal(err)
	}
	if len(facts.Leagues) != 1 {
		t.Fatalf("leagues = %+v, want the public one only", facts.Leagues)
	}
	if facts.BarLeagues != 1 {
		t.Fatalf("bar leagues = %d, want the public paid league", facts.BarLeagues)
	}
	got := facts.Leagues[0]
	if got.LeagueID != public.ID || got.Rank != 1 || got.Finishers != 10 || got.EntryFee != 1000 || got.Ladder.WinnerShareBps != 1000 {
		t.Fatalf("league = %+v", got)
	}
	history, _, err := f.st.XP().XPHistory(context.Background(), id, nil, 10)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range history {
		if row.Source == models.XPSourceLeague && (row.LeagueName == nil || row.Multiplier == nil || row.LpEarned == nil) {
			t.Fatalf("league row %+v misses its league fields", row)
		}
	}
	if len(history) != 2 {
		t.Fatalf("history = %d rows, want both leagues", len(history))
	}
}

func TestGrantPaysOncePerGrantAndSkipsBans(t *testing.T) {
	f := newXPFixture(t)
	paid, banned := f.questUser(0), f.questUser(0)
	f.db.Model(&models.User{}).Where("privy_user_id = ?", banned).Update("xp_banned_at", time.Now())
	grant := store.XPGrant{ID: uuid.New(), XP: 30, Payload: []byte(`{"source":"grant","xp":30}`)}
	t.Cleanup(func() {
		f.db.Exec("DELETE FROM xp_ledger WHERE ref_id = ?", grant.ID.String())
		f.db.Exec("DELETE FROM xp_grants WHERE id = ?", grant.ID)
	})

	got, err := f.st.XP().Grant(context.Background(), grant)
	if err != nil {
		t.Fatal(err)
	}
	if !contains(got, paid) || contains(got, banned) {
		t.Fatalf("paid users miss %s or include the banned %s", paid, banned)
	}
	// A retry pays nobody: not a player who registered since, nor one unbanned.
	late := f.questUser(0)
	f.db.Model(&models.User{}).Where("privy_user_id = ?", banned).Update("xp_banned_at", nil)
	again, err := f.st.XP().Grant(context.Background(), grant)
	if err != nil || len(again) != 0 {
		t.Fatalf("repeated grant paid %d users (err %v), want 0", len(again), err)
	}
	if xp, _ := f.balance(late); xp != 0 {
		t.Fatalf("a player who registered after the grant got %v XP, want 0", xp)
	}
	if xp, _ := f.balance(paid); xp != 30 {
		t.Fatalf("xp = %v, want 30", xp)
	}
	if xp, _ := f.balance(banned); xp != 0 {
		t.Fatalf("banned xp = %v, want 0", xp)
	}

	one := store.XPGrant{ID: uuid.New(), UserID: &paid, XP: 5, Payload: []byte(`{"source":"grant","xp":5}`)}
	got, err = f.st.XP().Grant(context.Background(), one)
	if err != nil || len(got) != 1 || got[0] != paid {
		t.Fatalf("single grant paid %v (err %v)", got, err)
	}
	if xp, _ := f.balance(paid); xp != 35 {
		t.Fatalf("xp = %v, want 35", xp)
	}
}

func TestXPHistoryPagesNewestFirst(t *testing.T) {
	f := newXPFixture(t)
	id := f.questUser(500)
	for _, q := range []string{"profile", "finish_first", "first_free_league"} {
		if _, err := f.claim(id, f.quest(q), ""); err != nil {
			t.Fatal(err)
		}
	}
	first, earlier, err := f.st.XP().XPHistory(context.Background(), id, nil, 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(first) != 2 || earlier != 500 || first[0].QuestTitle == nil {
		t.Fatalf("page 1 = %d rows, earlier = %v, title = %v", len(first), earlier, first[0].QuestTitle)
	}
	last := first[len(first)-1]
	second, _, err := f.st.XP().XPHistory(context.Background(), id, &store.XPCursor{CreatedAt: last.CreatedAt, ID: last.ID}, 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(second) != 1 || second[0].ID == first[0].ID || second[0].ID == first[1].ID {
		t.Fatalf("page 2 = %+v", second)
	}
}

func TestUpdateQuestWritesTheOperatorFields(t *testing.T) {
	f := newXPFixture(t)
	original := f.quest("win")
	t.Cleanup(func() {
		if _, err := f.st.XP().UpdateQuest(context.Background(), original); err != nil {
			t.Error(err)
		}
	})
	edit := original
	edit.Title, edit.Enabled, edit.Levels = "Win more", false, `{"steps":[{"at":2,"xp":60}]}`
	got, err := f.st.XP().UpdateQuest(context.Background(), edit)
	if err != nil {
		t.Fatal(err)
	}
	if got.Title != "Win more" || got.Enabled || got.Kind != original.Kind {
		t.Fatalf("updated = %+v", got)
	}
	levels, err := quests.ParseLevels(f.quest("win").Levels)
	if err != nil || len(levels.Steps) != 1 || levels.Steps[0].At != 2 {
		t.Fatalf("stored levels = %+v, %v", levels, err)
	}
	if _, err := f.st.XP().UpdateQuest(context.Background(), models.Quest{ID: "nope", Levels: "{}"}); err == nil {
		t.Fatal("an unknown quest was updated")
	}
}

func TestEachLedgerRowReadsOneUser(t *testing.T) {
	f := newXPFixture(t)
	id := f.questUser(0)
	if _, err := f.claim(id, f.quest("profile"), ""); err != nil {
		t.Fatal(err)
	}
	var rows []store.LedgerRow
	err := f.st.XP().EachLedgerRow(context.Background(), &id, func(r store.LedgerRow) error {
		rows = append(rows, r)
		return nil
	})
	if err != nil || len(rows) != 1 || rows[0].RefID != "profile:1" || rows[0].Username == "" || rows[0].Delta == 0 {
		t.Fatalf("rows = %+v, %v", rows, err)
	}
}

func contains(ids []models.UserID, id models.UserID) bool {
	for _, v := range ids {
		if v == id {
			return true
		}
	}
	return false
}

// A league with a fixed prize split counts a win only inside that split. The
// default ladder pays the top 30%, so a second place out of ten would count.
func TestQuestFactsReadTheFixedPrizeSplit(t *testing.T) {
	f := newXPFixture(t)
	id := f.questUser(0)
	league := f.league(func(l *models.League) {
		l.EntryFee = 1000
		l.FixedPrizeSplitBps = pgarray.IntArray{10000}
	})
	rows := []models.LeagueLeaderboard{{UserID: f.questUser(0), Rank: 1}, {UserID: id, Rank: 2}}
	for range 8 {
		rows = append(rows, models.LeagueLeaderboard{UserID: f.questUser(0)})
	}
	for i := range rows {
		rows[i].Rank = i + 1
	}
	if err := f.finalize(league, rows...); err != nil {
		t.Fatal(err)
	}
	facts, err := f.st.XP().QuestFacts(context.Background(), models.User{PrivyUserID: id})
	if err != nil {
		t.Fatal(err)
	}
	if len(facts.Leagues) != 1 {
		t.Fatalf("leagues = %+v, want one", facts.Leagues)
	}
	got := facts.Leagues[0]
	if !reflect.DeepEqual(got.Ladder.FixedSplitBps, []int{10000}) {
		t.Fatalf("fixed split = %v, want [10000]", got.Ladder.FixedSplitBps)
	}
	if distribution.WinsAtRank(got.Rank, got.Finishers, got.Ladder) {
		t.Fatalf("rank %d of %d counts as a win under a winner-takes-all split", got.Rank, got.Finishers)
	}
}
