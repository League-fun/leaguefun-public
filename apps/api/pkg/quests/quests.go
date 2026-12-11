// Package quests decides the state of each Reward Hub quest for one player
// (docs/DECISIONS.md, 2026-11-20). It is pure: the store reads the facts, the
// handler verifies X and Discord, and this package decides what a claim pays.
//
// A quest row holds the copy and the XP an operator can edit. Spec holds what
// the code verifies, so an edit to a row cannot point a quest at another
// account or another fee.
package quests

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/League-fun/leaguefun/apps/api/pkg/distribution"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/xfollow"
)

// Spec is what the code verifies for one seeded quest.
type Spec struct {
	Kind models.QuestKind
	// Target is the X account a follow quest checks.
	Target string
	// FeeCents is the entry fee a fee_tier quest needs.
	FeeCents uint
	// Streak is the number of consecutive wins a win_streak quest needs.
	Streak int
}

// Specs holds every quest that post_migrate.sql seeds, by ID. A row with no
// spec is never served. TestSeededQuestsMatchSpecs keeps the two in step.
var Specs = map[string]Spec{
	"x_follow":       {Kind: models.QuestKindXFollow, Target: xfollow.Handle},
	"follow_cervefi": {Kind: models.QuestKindXFollow, Target: "cervefi"},
	// The ID is the ledger key, so it keeps the handle the quest first named
	// (docs/DECISIONS.md, 2026-11-23): a new ID pays a second time.
	"follow_samdotfi":   {Kind: models.QuestKindXFollow, Target: "2140samuel"},
	"discord_join":      {Kind: models.QuestKindDiscordJoin},
	"profile":           {Kind: models.QuestKindProfile},
	"first_free_league": {Kind: models.QuestKindFirstFreeLeague},
	"win":               {Kind: models.QuestKindWinLadder},
	"finish_first":      {Kind: models.QuestKindFinishFirst},
	"win_streak_3":      {Kind: models.QuestKindWinStreak, Streak: 3},
	"play_10_usdc":      {Kind: models.QuestKindFeeTier, FeeCents: 1000},
	"play_20_usdc":      {Kind: models.QuestKindFeeTier, FeeCents: 2000},
	"repost":            {Kind: models.QuestKindRepost},
}

// MinFinishers is how many finishers a paid league needs before a win, a
// first place or a fee tier in it counts for a quest. A small league between
// alt accounts is a cheap win.
const MinFinishers = 10

// DefaultPfpIndex is the profile icon every account registers with
// (packages/core signup.ts DEFAULT_PFP_INDEX). Any other icon is one the
// player chose.
const DefaultPfpIndex = 1

// State is what the player can do with a quest now.
type State string

const (
	// Available: the claim verifies an external account first (X, Discord).
	Available State = "available"
	// Claimable: the player met the condition, and a claim pays.
	Claimable State = "claimable"
	// Completed: every level the quest has is paid.
	Completed State = "completed"
	// Locked: the player has not met the condition yet.
	Locked State = "locked"
	// Unavailable: this server cannot verify the quest.
	Unavailable State = "unavailable"
)

// Env says which external checks this server can run.
type Env struct {
	XFollow bool
	Discord bool
}

// LeagueResult is one scheduled public league the player finished: no entry
// code, not unlisted, no Discord gate, not cancelled. EntryFee is in cents.
type LeagueResult struct {
	LeagueID  models.LeagueID
	EntryFee  uint
	Rank      int
	Finishers int
	Ladder    distribution.Ladder
}

// Facts is what the store reads for one player.
type Facts struct {
	User models.User
	// Paid is the quest levels the ledger already holds, by quest ID.
	Paid map[string]map[int]bool
	// Leagues is in end-time order, oldest first.
	Leagues []LeagueResult
	// BarLeagues is the paid leagues the paid-league bar counts. It is read
	// here so the Reward Hub costs one store call.
	BarLeagues int
	// Repost is the repost quest's current post, nil when there is none.
	Repost *models.RepostPost
}

// Pay is one quest level a claim pays.
type Pay struct {
	// Level is the ledger key of the level: 1 for a one-time quest, the win
	// count (at) for a ladder step.
	Level int
	XP    float64
}

// AccountKind is the network of the external account a quest verifies: "x"
// for every X follow quest, "discord" for discord_join, "" for none. One
// account of a kind pays one League.fun account (models.QuestAccount).
func AccountKind(kind models.QuestKind) string {
	switch kind {
	case models.QuestKindXFollow:
		return "x"
	case models.QuestKindDiscordJoin:
		return "discord"
	}
	return ""
}

// RefID is the ledger reference of one paid level.
func RefID(questID string, level int) string {
	return questID + ":" + strconv.Itoa(level)
}

// ParseRefID splits a ledger reference into its quest ID and level.
func ParseRefID(ref string) (string, int, bool) {
	i := strings.LastIndexByte(ref, ':')
	if i <= 0 {
		return "", 0, false
	}
	level, err := strconv.Atoi(ref[i+1:])
	if err != nil || level < 1 {
		return "", 0, false
	}
	return ref[:i], level, true
}

// Status is a quest's state for one player. Level is the number of paid
// levels. XP is what a claim pays now, or what the next level pays. Pay is
// the levels a claim pays now; it is empty unless the state is Available or
// Claimable.
type Status struct {
	State    State
	Level    int
	Progress int
	Target   int
	XP       float64
	Pay      []Pay
}

// Evaluate decides a quest's status. ok is false for a quest the code does
// not know.
func Evaluate(q models.Quest, f Facts, env Env) (Status, bool) {
	spec, ok := Specs[q.ID]
	if !ok || spec.Kind != q.Kind {
		return Status{}, false
	}
	paid := f.Paid[q.ID]
	switch spec.Kind {
	case models.QuestKindXFollow:
		return external(q, paid, env.XFollow), true
	case models.QuestKindDiscordJoin:
		return external(q, paid, env.Discord), true
	case models.QuestKindWinLadder:
		return ladder(q, paid, wins(f.Leagues)), true
	case models.QuestKindRepost:
		return repost(q, f), true
	}
	progress, target := conditionProgress(spec, f)
	return oneTime(q, paid, progress, target), true
}

func conditionProgress(spec Spec, f Facts) (int, int) {
	switch spec.Kind {
	case models.QuestKindProfile:
		// 0 shows no icon and 1 is the default, so only a higher index is a
		// choice.
		return boolInt(f.User.PfpIndex > DefaultPfpIndex), 1
	case models.QuestKindFirstFreeLeague:
		return boolInt(slices.ContainsFunc(f.Leagues, func(r LeagueResult) bool { return r.EntryFee == 0 })), 1
	case models.QuestKindFinishFirst:
		return boolInt(slices.ContainsFunc(f.Leagues, func(r LeagueResult) bool { return counts(r) && r.Rank == 1 })), 1
	case models.QuestKindWinStreak:
		return min(bestStreak(f.Leagues), spec.Streak), spec.Streak
	case models.QuestKindFeeTier:
		return boolInt(slices.ContainsFunc(f.Leagues, func(r LeagueResult) bool { return counts(r) && r.EntryFee == spec.FeeCents })), 1
	}
	return 0, 1
}

func external(q models.Quest, paid map[int]bool, can bool) Status {
	switch {
	case paid[1]:
		return Status{State: Completed, Level: 1, Progress: 1, Target: 1, XP: q.XP}
	case !can:
		return Status{State: Unavailable, Target: 1, XP: q.XP}
	}
	return Status{State: Available, Target: 1, XP: q.XP, Pay: []Pay{{Level: 1, XP: q.XP}}}
}

// repost pays once per post, and only the current post. The level is the
// tweet ID. It stays locked until the League.fun follow quest is paid, so the
// player follows before reposting (docs/DECISIONS.md, 2026-11-21). The claim
// checks no repost: the founder chose to pay the click.
func repost(q models.Quest, f Facts) Status {
	if f.Repost == nil {
		return Status{State: Unavailable, Target: 1, XP: q.XP}
	}
	level := int(f.Repost.TweetID)
	switch {
	case f.Paid[q.ID][level]:
		return Status{State: Completed, Level: 1, Progress: 1, Target: 1, XP: q.XP}
	case !f.Paid[RepostRequires][1]:
		return Status{State: Locked, Target: 1, XP: q.XP}
	}
	return Status{State: Claimable, Progress: 1, Target: 1, XP: q.XP, Pay: []Pay{{Level: level, XP: q.XP}}}
}

// RepostRequires is the quest that must be paid before the repost quest.
const RepostRequires = "x_follow"

func oneTime(q models.Quest, paid map[int]bool, progress, target int) Status {
	switch {
	case paid[1]:
		return Status{State: Completed, Level: 1, Progress: target, Target: target, XP: q.XP}
	case progress >= target:
		return Status{State: Claimable, Progress: progress, Target: target, XP: q.XP, Pay: []Pay{{Level: 1, XP: q.XP}}}
	}
	return Status{State: Locked, Progress: progress, Target: target, XP: q.XP}
}

// ladder pays every reached level the ledger does not hold. A ladder with no
// repeat ends, and is Completed when every level is paid.
func ladder(q models.Quest, paid map[int]bool, count int) Status {
	levels, err := ParseLevels(q.Levels)
	if err != nil {
		return Status{State: Unavailable}
	}
	// A ladder level is keyed on its win count (at), not its position, so an
	// operator who inserts or removes a step neither pays a level twice nor
	// skips one.
	st := Status{Progress: count, Level: len(paid)}
	reached := levels.Reached(count)
	for level := 1; level <= reached; level++ {
		at, xp, _ := levels.Level(level)
		if paid[at] {
			continue
		}
		st.Pay = append(st.Pay, Pay{Level: at, XP: xp})
		st.XP += xp
	}
	if len(st.Pay) > 0 {
		st.State = Claimable
		st.Target = st.Pay[len(st.Pay)-1].Level
		return st
	}
	at, xp, ok := levels.Level(reached + 1)
	if !ok {
		st.State = Completed
		st.Target = count
		return st
	}
	st.State, st.Target, st.XP = Locked, at, xp
	return st
}

// counts reports whether a league counts for a win quest: paid, with
// MinFinishers or more.
func counts(r LeagueResult) bool {
	return r.EntryFee > 0 && r.Finishers >= MinFinishers
}

func won(r LeagueResult) bool {
	return counts(r) && distribution.WinsAtRank(r.Rank, r.Finishers, r.Ladder)
}

func wins(results []LeagueResult) int {
	n := 0
	for _, r := range results {
		if won(r) {
			n++
		}
	}
	return n
}

// bestStreak is the longest run of wins among the counting leagues the player
// finished. A free or small league neither breaks nor extends the run.
func bestStreak(results []LeagueResult) int {
	best, run := 0, 0
	for _, r := range results {
		if !counts(r) {
			continue
		}
		if won(r) {
			run++
			best = max(best, run)
		} else {
			run = 0
		}
	}
	return best
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// Levels is a ladder quest's quests.levels value. Steps pay in order. Past the
// last step, every Every further wins pays EveryXP, with no end. Every 0 ends
// the ladder at its last step.
type Levels struct {
	Steps   []Step  `json:"steps"`
	Every   int     `json:"every,omitempty"`
	EveryXP float64 `json:"every_xp,omitempty"`
}

// Step is one level: At cumulative wins pay XP.
type Step struct {
	At int     `json:"at"`
	XP float64 `json:"xp"`
}

// ParseLevels reads and validates a levels value.
func ParseLevels(raw string) (Levels, error) {
	var l Levels
	if err := json.Unmarshal([]byte(raw), &l); err != nil {
		return Levels{}, fmt.Errorf("levels: %w", err)
	}
	return l, l.Validate()
}

// Validate refuses a ladder that cannot be paid in order.
func (l Levels) Validate() error {
	if len(l.Steps) == 0 {
		return errors.New("levels: at least one step is required")
	}
	prev := 0
	for i, s := range l.Steps {
		if s.At <= prev {
			return fmt.Errorf("levels: step %d: at must be greater than %d", i+1, prev)
		}
		if s.XP < 0 {
			return fmt.Errorf("levels: step %d: xp must not be negative", i+1)
		}
		prev = s.At
	}
	if l.Every < 0 || l.EveryXP < 0 {
		return errors.New("levels: every and every_xp must not be negative")
	}
	if (l.Every == 0) != (l.EveryXP == 0) {
		return errors.New("levels: set every and every_xp together")
	}
	return nil
}

// Level returns the wins a level needs and what it pays. Levels start at 1.
// ok is false past the end of a ladder with no repeat.
func (l Levels) Level(level int) (at int, xp float64, ok bool) {
	if level < 1 || len(l.Steps) == 0 {
		return 0, 0, false
	}
	if level <= len(l.Steps) {
		s := l.Steps[level-1]
		return s.At, s.XP, true
	}
	if l.Every == 0 {
		return 0, 0, false
	}
	last := l.Steps[len(l.Steps)-1].At
	return last + (level-len(l.Steps))*l.Every, l.EveryXP, true
}

// Reached is the number of levels that count wins reach.
func (l Levels) Reached(count int) int {
	n := 0
	for _, s := range l.Steps {
		if count >= s.At {
			n++
		}
	}
	if n == len(l.Steps) && n > 0 && l.Every > 0 {
		n += (count - l.Steps[n-1].At) / l.Every
	}
	return n
}
