// Package xfollow decides whether a player follows an X account from an
// eligible account. A follow of League.fun is the condition for joining a free
// public league (docs/DECISIONS.md, 2026-11-03 and 2026-11-06). The Reward Hub
// follow quests use the same check, with League.fun or a founder as the target
// (docs/DECISIONS.md, 2026-11-20).
//
// The gate fails closed. A free league pays treasury money, so a check that
// gets no answer asks the player to try again and lets nobody through.
package xfollow

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
)

// Handle is the X account a player must follow to join a free public league.
const Handle = "Leaguedotfun"

// Status is the gate's answer. The refusals are also the API's error codes.
type Status string

const (
	Pass         Status = "pass"
	NotLinked    Status = "x_not_linked"
	NotFollowing Status = "x_not_following"
	NotEligible  Status = "x_account_not_eligible"
	Unavailable  Status = "x_check_unavailable"
)

// An X account below either limit does not pass the gate. A farm's accounts
// are created in bulk, so a new or empty account is no sign of a player. The
// player's copy names neither limit (docs/DECISIONS.md, 2026-11-06 and
// 2026-11-26).
const (
	MinAccountAge = 3 * 24 * time.Hour
	MinFollowers  = 50
)

// ErrAccountUnavailable is X's answer for a suspended, unavailable or unknown
// account. It is an answer, not an outage, so a retry cannot change it soon.
var ErrAccountUnavailable = errors.New("x account is unavailable")

var errDailyCap = fmt.Errorf("the daily cap of %d vendor checks is spent", DailyCallCap)

// Gate answers for one player: does the player's X account follow target?
// recheck is the player saying "I followed": it asks the vendor again instead
// of reusing a cached refusal.
type Gate interface {
	Check(ctx context.Context, did models.UserID, target string, recheck bool) Result
}

// Result is the gate's answer. AccountID is X's own user ID for the checked
// account, or empty when the gate read none. A quest records it, so one X
// account pays one League.fun account, whatever its handle becomes.
type Result struct {
	Status    Status
	AccountID string
}

// Account is what the gate reads from an X profile.
type Account struct {
	// ID is X's user ID of the account that holds the handle now.
	ID        string
	CreatedAt time.Time
	Followers int
}

// Checker reads the X account with this screen name. Account returns
// ErrAccountUnavailable for an account X will not show.
type Checker interface {
	Follows(ctx context.Context, screenName, target string) (bool, error)
	Account(ctx context.Context, screenName string) (Account, error)
}

// reportEvery bounds the Sentry events one failure source sends. A dead key or
// a renamed handle fails every check, and each check would otherwise be an
// event.
const reportEvery = time.Minute

// Every vendor call is paid, and a signed-in player can ask as often as the
// route's rate limit allows. Spent credits close free leagues, so the cache
// and the cap are what keep them open. A refusal is cached briefly because
// it is what a flood re-asks for; a follow is cached longer because it rarely
// changes.
const (
	followTTL  = 10 * time.Minute
	refusalTTL = 30 * time.Second
	// accountTTL bounds how long a suspension goes unseen on an account that
	// passed. A farm's accounts join league after league.
	accountTTL = 24 * time.Hour
	// suspendedTTL slows the calls of a farm's suspended accounts; HandleDailyCap
	// bounds them. "Check again" still reads a lifted suspension after
	// recheckAfter.
	suspendedTTL = time.Hour
	// recheckAfter is how old a refusal must be before "I followed" asks again,
	// so a double click costs one vendor call.
	recheckAfter = 5 * time.Second
	// maxCached bounds the cache's memory; past it the cache starts empty.
	maxCached = 50_000
	// DailyCallCap bounds the vendor bill at about $20 a UTC day. Past it the
	// gate answers Unavailable until midnight UTC (docs/KEYS.md §2.20).
	DailyCallCap = 20_000
	// HandleDailyCap stops one X account from spending DailyCallCap, which
	// would close free leagues until midnight UTC. Past it the account gets
	// Unavailable, because an expired answer is no answer. With the recheck
	// allowance, spending the whole cap takes about 1,000 accounts. The
	// allowance is keyed on X's user ID, not the handle: Privy can keep a
	// handle that another X account now holds, and that player must not spend
	// the holder's allowance.
	HandleDailyCap = 10
	// RecheckDailyCap is an account's separate allowance of "I followed"
	// checks, so a player refused all day can still be seen to follow.
	RecheckDailyCap = 10
)

type answer struct {
	follows bool
	at      time.Time
}

// accountAnswer is what X said about an account. A suspension can end and
// followers can arrive, so neither answer lasts as long as a pass.
type accountAnswer struct {
	Account
	unavailable bool
	at          time.Time
}

func (a accountAnswer) canChange() bool {
	return a.unavailable || a.Followers < MinFollowers
}

func (a accountAnswer) eligible(now time.Time) bool {
	return !a.canChange() && now.Sub(a.CreatedAt) >= MinAccountAge
}

// LiveGate reads the X account from Privy and asks the Checker.
type LiveGate struct {
	privy   privy.WalletResolver
	checker Checker
	now     func() time.Time

	mu        sync.Mutex
	reported  map[string]time.Time
	answers   map[string]answer
	accounts  map[string]accountAnswer
	day       string
	calls     int
	perHandle map[string]int
	rechecks  map[string]int
}

// NewClosedGate is the gate of a server that has the vendor key and no Privy
// secret, so it cannot run the check. It lets nobody through, and reports every
// refusal source like any other check with no answer.
func NewClosedGate() *LiveGate {
	return NewLiveGate(nil, nil)
}

// NewLiveGate builds the production gate.
func NewLiveGate(resolver privy.WalletResolver, checker Checker) *LiveGate {
	return &LiveGate{
		privy:     resolver,
		checker:   checker,
		now:       time.Now,
		reported:  map[string]time.Time{},
		answers:   map[string]answer{},
		accounts:  map[string]accountAnswer{},
		perHandle: map[string]int{},
		rechecks:  map[string]int{},
	}
}

func (g *LiveGate) Check(ctx context.Context, did models.UserID, target string, recheck bool) Result {
	if g.privy == nil {
		return Result{Status: g.noAnswer(ctx, "config", did, errors.New("the vendor key is set and PRIVY_APP_SECRET is not"))}
	}
	acct, err := g.privy.GetXAccount(ctx, did)
	switch {
	case errors.Is(err, privy.ErrNoXAccount):
		return Result{Status: NotLinked}
	case err != nil:
		return Result{Status: g.noAnswer(ctx, "privy", did, err)}
	case acct.Handle == "":
		return Result{Status: g.noAnswer(ctx, "no_handle", did, errors.New("linked X account has no handle"))}
	case acct.ID == "":
		return Result{Status: g.noAnswer(ctx, "no_id", did, errors.New("linked X account has no subject"))}
	}
	return Result{Status: g.check(ctx, did, acct, target, recheck), AccountID: acct.ID}
}

func (g *LiveGate) check(ctx context.Context, did models.UserID, acct privy.XAccount, target string, recheck bool) Status {
	// The account answer serves every target. A follow answer serves one.
	key := answerKey(did, acct) + "|" + cacheKey(target)
	follows, ok := g.cached(key, recheck)
	// The follow endpoint takes a handle, not an ID. On a recheck (a quest
	// claim), a fresh follow read comes with a fresh profile read, so the
	// account that passes the follow is the account whose ID the quest pays
	// (docs/DECISIONS.md, 2026-11-20, quests row 16). A plain join pays no XP
	// and keeps the cache.
	if status, decided := g.checkAccount(ctx, did, acct, recheck, recheck && !ok); decided {
		return status
	}
	if !ok {
		if result := g.spend(acct.ID, recheck); result != spent {
			return g.notSpent(ctx, did, result)
		}
		var err error
		follows, err = g.checker.Follows(ctx, acct.Handle, target)
		if err != nil {
			return g.noAnswer(ctx, "vendor", did, err)
		}
		g.remember(key, follows)
	}
	if !follows {
		return NotFollowing
	}
	return Pass
}

// checkAccount runs before the follow check. decided is false when the account
// is eligible, and the follow check then answers.
func (g *LiveGate) checkAccount(ctx context.Context, did models.UserID, acct privy.XAccount, recheck, fresh bool) (status Status, decided bool) {
	key := answerKey(did, acct)
	account, ok := g.cachedAccount(key, recheck)
	if ok && fresh && account.eligible(g.now()) && g.now().Sub(account.at) >= recheckAfter {
		ok = false
	}
	if !ok {
		if result := g.spend(acct.ID, recheck); result != spent {
			return g.notSpent(ctx, did, result), true
		}
		read, err := g.checker.Account(ctx, acct.Handle)
		if err != nil && !errors.Is(err, ErrAccountUnavailable) {
			return g.noAnswer(ctx, "vendor", did, err), true
		}
		account = accountAnswer{Account: read, unavailable: err != nil, at: g.now()}
		g.rememberAccount(key, account)
	}
	if !account.eligible(g.now()) {
		return NotEligible, true
	}
	// Privy keeps the handle from the last X sign-in. When another account now
	// holds it, the follow read would check that account but a quest would
	// pay under this one's ID. The player signs in with X again to refresh
	// it, as for a renamed account (docs/DECISIONS.md, 2026-11-06, row 2).
	if account.ID != acct.ID {
		return NotEligible, true
	}
	return "", false
}

// answerKey ties an answer to the player, X's user ID and the handle. A
// handle can be renamed away and claimed by a new account, which must not
// inherit the old account's age, followers or follow.
func answerKey(did models.UserID, acct privy.XAccount) string {
	return string(did) + "|" + acct.ID + "|" + cacheKey(acct.Handle)
}

func (g *LiveGate) cachedAccount(key string, recheck bool) (accountAnswer, bool) {
	g.mu.Lock()
	account, ok := g.accounts[key]
	g.mu.Unlock()
	if !ok {
		return account, false
	}
	ttl := accountTTL
	switch {
	case account.canChange() && recheck:
		ttl = recheckAfter
	// A recheck that would pass reads the profile again after followTTL, the
	// life of a cached follow, so a quest claim does not trust a day-old
	// answer about who holds the handle (docs/DECISIONS.md, 2026-11-20, quests
	// row 16). A shorter life would spend the recheck allowance on profile
	// reads: each claim would cost two calls.
	case recheck && account.eligible(g.now()):
		ttl = followTTL
	case account.unavailable:
		ttl = suspendedTTL
	case account.canChange():
		ttl = refusalTTL
	}
	return account, g.now().Sub(account.at) < ttl
}

func (g *LiveGate) rememberAccount(key string, account accountAnswer) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if len(g.accounts) >= maxCached {
		g.accounts = map[string]accountAnswer{}
	}
	g.accounts[key] = account
}

// X handles are case-insensitive.
func cacheKey(handle string) string { return strings.ToLower(handle) }

// cached reports a handle's answer while it is fresh.
func (g *LiveGate) cached(key string, recheck bool) (bool, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	a, ok := g.answers[key]
	if !ok {
		return false, false
	}
	ttl := refusalTTL
	switch {
	case a.follows:
		ttl = followTTL
	case recheck:
		ttl = recheckAfter
	}
	if g.now().Sub(a.at) >= ttl {
		return false, false
	}
	return a.follows, true
}

func (g *LiveGate) remember(key string, follows bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if len(g.answers) >= maxCached {
		g.answers = map[string]answer{}
	}
	g.answers[key] = answer{follows: follows, at: g.now()}
}

type spendResult int

const (
	spent spendResult = iota
	handleSpent
	boxSpent
)

// spend counts one vendor call against today's caps: the X account's own
// allowance (a recheck has a separate one) and the box's.
func (g *LiveGate) spend(accountID string, recheck bool) spendResult {
	g.mu.Lock()
	defer g.mu.Unlock()
	if day := g.now().UTC().Format(time.DateOnly); day != g.day {
		g.day, g.calls = day, 0
		g.perHandle, g.rechecks = map[string]int{}, map[string]int{}
	}
	key := accountID
	counter, limit := g.perHandle, HandleDailyCap
	if recheck {
		counter, limit = g.rechecks, RecheckDailyCap
	}
	switch {
	case counter[key] >= limit:
		return handleSpent
	case g.calls >= DailyCallCap:
		return boxSpent
	}
	g.calls++
	counter[key]++
	return spent
}

// notSpent answers a check with no vendor call left. One handle past its cap is
// routine and reports nothing; the box's cap is an incident.
func (g *LiveGate) notSpent(ctx context.Context, did models.UserID, result spendResult) Status {
	if result == handleSpent {
		return Unavailable
	}
	return g.noAnswer(ctx, "budget", did, errDailyCap)
}

// noAnswer reports a check that could not answer, and returns Unavailable. The
// API forwards no slog record to Sentry, and a revoked or empty key would
// otherwise close free leagues with nothing to say so.
func (g *LiveGate) noAnswer(ctx context.Context, source string, did models.UserID, err error) Status {
	slog.Error("x follow gate: check failed, asking the player to try again", "source", source, "user", did, "err", err)
	// A client that hung up is not an outage.
	if ctx.Err() == nil && g.shouldReport(source) {
		errtrack.CaptureMessageWithFingerprint(ctx, "x follow gate has no answer ("+source+"): "+err.Error(),
			[]string{"xfollow", source}, map[string]string{"source": source})
	}
	return Unavailable
}

func (g *LiveGate) shouldReport(source string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := g.now()
	if last, ok := g.reported[source]; ok && now.Sub(last) < reportEvery {
		return false
	}
	g.reported[source] = now
	return true
}

// DevGate is the local stack's gate. A player passes until a test sets
// another status through POST /dev/user/x-follow, so suites that never touch
// X keep joining free leagues. The status applies to every target. The handle
// is the one a test set, or one made from the DID, so two players never share
// an X account unless a test says so.
type DevGate struct {
	mu       sync.Mutex
	statuses map[models.UserID]Status
	handles  map[models.UserID]string
}

func NewDevGate() *DevGate {
	return &DevGate{statuses: map[models.UserID]Status{}, handles: map[models.UserID]string{}}
}

func (g *DevGate) Set(did models.UserID, status Status) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.statuses[did] = status
}

// SetHandle sets the X account the gate reports for the player. In dev the
// handle stands in for X's user ID.
func (g *DevGate) SetHandle(did models.UserID, handle string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.handles[did] = cacheKey(handle)
}

func (g *DevGate) Check(_ context.Context, did models.UserID, _ string, _ bool) Result {
	g.mu.Lock()
	defer g.mu.Unlock()
	status, ok := g.statuses[did]
	if !ok {
		status = Pass
	}
	if status == NotLinked {
		return Result{Status: status}
	}
	handle, ok := g.handles[did]
	if !ok {
		handle = cacheKey("dev:" + string(did))
	}
	return Result{Status: status, AccountID: handle}
}

// ParseStatus accepts the statuses by their wire names.
func ParseStatus(s string) (Status, bool) {
	switch Status(s) {
	case Pass, NotLinked, NotFollowing, NotEligible, Unavailable:
		return Status(s), true
	}
	return "", false
}
