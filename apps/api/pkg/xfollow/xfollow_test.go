package xfollow

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
)

// The zero fakeChecker's account is eligible: the zero creation date, and
// MinFollowers less followersShort.
type fakeChecker struct {
	follows        bool
	err            error
	calls          int
	createdAt      time.Time
	followersShort int
	accountErr     error
	accountCalls   int
	id             string
}

// Account answers with the ID that privy.MockResolver gives the same handle,
// unless the test set id: the handle's owner is then another account.
func (f *fakeChecker) Account(_ context.Context, screenName string) (Account, error) {
	f.accountCalls++
	id := f.id
	if id == "" {
		id = "mock-x:" + strings.ToLower(screenName)
	}
	return Account{ID: id, CreatedAt: f.createdAt, Followers: MinFollowers - f.followersShort}, f.accountErr
}

func (f *fakeChecker) Follows(context.Context, string, string) (bool, error) {
	f.calls++
	return f.follows, f.err
}

// failingResolver is a Privy outage.
type failingResolver struct{ privy.MockResolver }

func (*failingResolver) GetXAccount(context.Context, models.UserID) (privy.XAccount, error) {
	return privy.XAccount{}, errors.New("privy down")
}

const did = models.UserID("did:privy:player")

func TestLiveGate(t *testing.T) {
	cases := []struct {
		name    string
		setup   func(*privy.MockResolver)
		checker *fakeChecker
		want    Status
	}{
		{"no X account", func(*privy.MockResolver) {}, &fakeChecker{}, NotLinked},
		{"no X account, Farcaster linked", func(m *privy.MockResolver) { m.SetFarcasterFID(did, 42) }, &fakeChecker{}, NotLinked},
		{"linked, unnamed", func(m *privy.MockResolver) { m.SetXHandle(did, "") }, &fakeChecker{}, Unavailable},
		{"linked, follows", func(m *privy.MockResolver) { m.SetXHandle(did, "alice") }, &fakeChecker{follows: true}, Pass},
		{"linked, does not follow", func(m *privy.MockResolver) { m.SetXHandle(did, "alice") }, &fakeChecker{}, NotFollowing},
		{"vendor error", func(m *privy.MockResolver) { m.SetXHandle(did, "alice") }, &fakeChecker{err: errors.New("503")}, Unavailable},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mock := &privy.MockResolver{}
			tc.setup(mock)
			gate := NewLiveGate(mock, tc.checker)
			if got := gate.Check(context.Background(), did, Handle, false).Status; got != tc.want {
				t.Fatalf("Check = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestLiveGate_PrivyErrorAsksForARetry(t *testing.T) {
	gate := NewLiveGate(&failingResolver{}, &fakeChecker{})
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != Unavailable {
		t.Fatalf("Check = %q, want %q", got, Unavailable)
	}
}

func TestLiveGate_ReportsOncePerSourcePerInterval(t *testing.T) {
	gate := NewLiveGate(&privy.MockResolver{}, &fakeChecker{})
	clock := time.Unix(0, 0)
	gate.now = func() time.Time { return clock }

	if !gate.shouldReport("vendor") {
		t.Fatal("the first failure must report")
	}
	if gate.shouldReport("vendor") {
		t.Fatal("a second failure inside the interval must not report")
	}
	if !gate.shouldReport("privy") {
		t.Fatal("another source reports on its own")
	}
	clock = clock.Add(reportEvery)
	if !gate.shouldReport("vendor") {
		t.Fatal("a failure after the interval must report again")
	}
}

func TestDevGate(t *testing.T) {
	gate := NewDevGate()
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != Pass {
		t.Fatalf("an untouched player must pass, got %q", got)
	}
	gate.Set(did, NotFollowing)
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != NotFollowing {
		t.Fatalf("Check = %q, want %q", got, NotFollowing)
	}
}

func TestTwitterAPIIO(t *testing.T) {
	cases := []struct {
		name    string
		status  int
		body    string
		want    bool
		wantErr bool
	}{
		{"follows", 200, `{"data":{"following":true,"followed_by":false},"status":"success","message":""}`, true, false},
		{"does not follow", 200, `{"data":{"following":false,"followed_by":true},"status":"success"}`, false, false},
		{"status error at HTTP 200", 200, `{"status":"error","msg":"user not found"}`, false, true},
		{"out of credits", 402, `{"error":"Unauthorized","message":"Credits is not enough"}`, false, true},
		{"not JSON", 200, `<html>`, false, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/twitter/user/check_follow_relationship" {
					t.Errorf("path = %q", r.URL.Path)
				}
				if got := r.Header.Get("x-api-key"); got != "key" {
					t.Errorf("x-api-key = %q", got)
				}
				q := r.URL.Query()
				if q.Get("source_user_name") != "alice" || q.Get("target_user_name") != "cervefi" {
					t.Errorf("query = %v", q)
				}
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()

			client := NewTwitterAPIIO("key")
			client.BaseURL = srv.URL
			got, err := client.Follows(context.Background(), "@alice", "@cervefi")
			if (err != nil) != tc.wantErr {
				t.Fatalf("err = %v, wantErr %v", err, tc.wantErr)
			}
			if got != tc.want {
				t.Fatalf("Follows = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestLiveGate_CachesAnswersByHandle(t *testing.T) {
	mock := &privy.MockResolver{}
	mock.SetXHandle(did, "Alice")
	checker := &fakeChecker{}
	gate := NewLiveGate(mock, checker)
	clock := time.Unix(0, 0)
	gate.now = func() time.Time { return clock }
	check := func() Status { return gate.Check(context.Background(), did, Handle, false).Status }

	check()
	check()
	if checker.calls != 1 {
		t.Fatalf("a refusal inside its TTL asked the vendor again: %d calls", checker.calls)
	}
	clock = clock.Add(refusalTTL)
	checker.follows = true
	if got := check(); got != Pass || checker.calls != 2 {
		t.Fatalf("after the refusal TTL: %q with %d calls, want pass with 2", got, checker.calls)
	}
	clock = clock.Add(followTTL - time.Second)
	mock.SetXHandle(did, "alice")
	check()
	if checker.calls != 2 {
		t.Fatalf("a follow inside its TTL asked the vendor again, or the key is case-sensitive: %d calls", checker.calls)
	}
}

func TestLiveGate_DailyCapAsksForARetryUntilTheNextDay(t *testing.T) {
	mock := &privy.MockResolver{}
	checker := &fakeChecker{}
	gate := NewLiveGate(mock, checker)
	clock := time.Date(2026, 11, 3, 23, 0, 0, 0, time.UTC)
	gate.now = func() time.Time { return clock }
	gate.calls, gate.day = DailyCallCap, "2026-11-03"

	mock.SetXHandle(did, "bob")
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != Unavailable || checker.calls != 0 {
		t.Fatalf("past the cap: %q with %d calls, want %q with no call", got, checker.calls, Unavailable)
	}
	clock = clock.Add(2 * time.Hour)
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != NotFollowing || checker.calls != 1 {
		t.Fatalf("the next UTC day: %q with %d calls, want x_not_following with 1", got, checker.calls)
	}
}

// "I followed" must reach the vendor, not the refusal the page just showed.
func TestLiveGate_RecheckSkipsACachedRefusal(t *testing.T) {
	mock := &privy.MockResolver{}
	mock.SetXHandle(did, "carol")
	checker := &fakeChecker{}
	gate := NewLiveGate(mock, checker)
	clock := time.Unix(0, 0)
	gate.now = func() time.Time { return clock }

	if got := gate.Check(context.Background(), did, Handle, false).Status; got != NotFollowing {
		t.Fatalf("first check = %q", got)
	}
	gate.Check(context.Background(), did, Handle, true)
	if checker.calls != 1 {
		t.Fatalf("a double click asked the vendor again: %d calls", checker.calls)
	}
	clock = clock.Add(recheckAfter)
	checker.follows = true
	if got := gate.Check(context.Background(), did, Handle, true).Status; got != Pass || checker.calls != 2 {
		t.Fatalf("I followed after %s: %q with %d calls, want pass with 2", recheckAfter, got, checker.calls)
	}
	checker.follows = false
	gate.Check(context.Background(), did, Handle, true)
	if checker.calls != 2 {
		t.Fatalf("a recheck asked again over a cached follow: %d calls", checker.calls)
	}
}

func TestLiveGate_HandleCapAsksForARetry(t *testing.T) {
	mock := &privy.MockResolver{}
	mock.SetXHandle(did, "dave")
	checker := &fakeChecker{}
	gate := NewLiveGate(mock, checker)
	clock := time.Date(2026, 11, 3, 12, 0, 0, 0, time.UTC)
	gate.now = func() time.Time { return clock }

	var got Status
	for range HandleDailyCap + 5 {
		got = gate.Check(context.Background(), did, Handle, false).Status
		clock = clock.Add(refusalTTL)
	}
	if got != Unavailable {
		t.Fatalf("past the cap: %q, want %q", got, Unavailable)
	}
	if total := checker.calls + checker.accountCalls; total != HandleDailyCap {
		t.Fatalf("one handle made %d vendor calls, want the cap of %d", total, HandleDailyCap)
	}
	if gate.calls != HandleDailyCap {
		t.Fatalf("the box counted %d calls, want %d", gate.calls, HandleDailyCap)
	}
}

func TestLiveGate_AnExpiredFollowPastTheCapPassesNobody(t *testing.T) {
	now := time.Date(2026, 11, 6, 12, 0, 0, 0, time.UTC)
	checker := &fakeChecker{follows: true}
	gate := accountGate(checker, now)
	clock := now
	gate.now = func() time.Time { return clock }

	if got := gate.Check(context.Background(), did, Handle, false).Status; got != Pass {
		t.Fatalf("Check = %q, want pass", got)
	}
	gate.perHandle["mock-x:erin"] = HandleDailyCap
	clock = clock.Add(followTTL)
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != Unavailable {
		t.Fatalf("after the follow expired: %q, want %q", got, Unavailable)
	}
}

func TestLiveGate_FollowingAfterTheHandleCapStillPasses(t *testing.T) {
	mock := &privy.MockResolver{}
	mock.SetXHandle(did, "erin")
	checker := &fakeChecker{}
	gate := NewLiveGate(mock, checker)
	clock := time.Date(2026, 11, 3, 12, 0, 0, 0, time.UTC)
	gate.now = func() time.Time { return clock }

	for range HandleDailyCap {
		gate.Check(context.Background(), did, Handle, false)
		clock = clock.Add(refusalTTL)
	}
	checker.follows = true
	clock = clock.Add(time.Minute)
	if got := gate.Check(context.Background(), did, Handle, true).Status; got != Pass {
		t.Fatalf("a player who followed is still refused: %q", got)
	}
	// The follow is remembered, so the join passes without another call.
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != Pass {
		t.Fatalf("the join after the follow = %q", got)
	}
}

func TestLiveGate_RecheckAllowanceIsBounded(t *testing.T) {
	mock := &privy.MockResolver{}
	mock.SetXHandle(did, "frank")
	checker := &fakeChecker{}
	gate := NewLiveGate(mock, checker)
	clock := time.Date(2026, 11, 3, 12, 0, 0, 0, time.UTC)
	gate.now = func() time.Time { return clock }

	for range RecheckDailyCap + 5 {
		gate.Check(context.Background(), did, Handle, true)
		clock = clock.Add(recheckAfter)
	}
	if total := checker.calls + checker.accountCalls; total != RecheckDailyCap {
		t.Fatalf("rechecks made %d vendor calls, want the allowance of %d", total, RecheckDailyCap)
	}
}

func accountGate(checker *fakeChecker, now time.Time) *LiveGate {
	mock := &privy.MockResolver{}
	mock.SetXHandle(did, "erin")
	gate := NewLiveGate(mock, checker)
	gate.now = func() time.Time { return now }
	return gate
}

func TestLiveGate_Account(t *testing.T) {
	now := time.Date(2026, 11, 6, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		name    string
		checker *fakeChecker
		want    Status
		follows int
	}{
		{"a day under the minimum", &fakeChecker{follows: true, createdAt: now.Add(-MinAccountAge + 24*time.Hour)}, NotEligible, 0},
		{"a second under the minimum", &fakeChecker{follows: true, createdAt: now.Add(-MinAccountAge + time.Second)}, NotEligible, 0},
		{"exactly the minimum", &fakeChecker{follows: true, createdAt: now.Add(-MinAccountAge)}, Pass, 1},
		{"old enough, no follow", &fakeChecker{createdAt: now.Add(-MinAccountAge)}, NotFollowing, 1},
		{"one follower short", &fakeChecker{follows: true, followersShort: 1}, NotEligible, 0},
		{"exactly the minimum followers", &fakeChecker{follows: true}, Pass, 1},
		{"suspended", &fakeChecker{follows: true, accountErr: ErrAccountUnavailable}, NotEligible, 0},
		{"vendor error", &fakeChecker{accountErr: errors.New("vendor down")}, Unavailable, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := accountGate(tc.checker, now).Check(context.Background(), did, Handle, false).Status; got != tc.want {
				t.Fatalf("Check = %q, want %q", got, tc.want)
			}
			if tc.checker.calls != tc.follows {
				t.Fatalf("follow calls = %d, want %d", tc.checker.calls, tc.follows)
			}
		})
	}
}

func TestLiveGate_AnAccountIsReadOncePerTTL(t *testing.T) {
	now := time.Date(2026, 11, 6, 12, 0, 0, 0, time.UTC)
	checker := &fakeChecker{follows: true, createdAt: now.Add(-24 * time.Hour)}
	gate := accountGate(checker, now)
	clock := now
	gate.now = func() time.Time { return clock }

	for range 3 {
		if got := gate.Check(context.Background(), did, Handle, true).Status; got != NotEligible {
			t.Fatalf("Check = %q, want %q", got, NotEligible)
		}
		clock = clock.Add(time.Hour)
	}
	if checker.accountCalls != 1 {
		t.Fatalf("account reads = %d, want 1", checker.accountCalls)
	}
	clock = now.Add(2 * 24 * time.Hour)
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != Pass {
		t.Fatalf("after the account aged: %q, want pass", got)
	}
}

func TestLiveGate_ASuspensionAfterAPassIsSeenAfterTheTTL(t *testing.T) {
	now := time.Date(2026, 11, 6, 12, 0, 0, 0, time.UTC)
	checker := &fakeChecker{follows: true}
	gate := accountGate(checker, now)
	clock := now
	gate.now = func() time.Time { return clock }

	gate.Check(context.Background(), did, Handle, false)
	checker.accountErr = ErrAccountUnavailable
	clock = clock.Add(accountTTL - time.Second)
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != Pass {
		t.Fatalf("inside the TTL: %q, want pass", got)
	}
	clock = clock.Add(time.Second)
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != NotEligible {
		t.Fatalf("after the TTL: %q, want %q", got, NotEligible)
	}
}

func TestLiveGate_ASuspensionCanEnd(t *testing.T) {
	now := time.Date(2026, 11, 6, 12, 0, 0, 0, time.UTC)
	checker := &fakeChecker{follows: true, accountErr: ErrAccountUnavailable}
	gate := accountGate(checker, now)
	clock := now
	gate.now = func() time.Time { return clock }

	gate.Check(context.Background(), did, Handle, false)
	clock = clock.Add(suspendedTTL - time.Second)
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != NotEligible || checker.accountCalls != 1 {
		t.Fatalf("inside the TTL: %q with %d reads, want the cached refusal", got, checker.accountCalls)
	}
	checker.accountErr = nil
	clock = clock.Add(time.Second)
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != Pass {
		t.Fatalf("after the TTL: %q, want pass", got)
	}
}

func TestLiveGate_CheckAgainSeesALiftedSuspension(t *testing.T) {
	now := time.Date(2026, 11, 6, 12, 0, 0, 0, time.UTC)
	checker := &fakeChecker{follows: true, accountErr: ErrAccountUnavailable}
	gate := accountGate(checker, now)
	clock := now
	gate.now = func() time.Time { return clock }

	gate.Check(context.Background(), did, Handle, false)
	checker.accountErr = nil
	clock = clock.Add(recheckAfter)
	if got := gate.Check(context.Background(), did, Handle, true).Status; got != Pass {
		t.Fatalf("Check = %q, want pass", got)
	}
}

func TestLiveGate_ASuspendedHandlePastItsCapPassesNobody(t *testing.T) {
	now := time.Date(2026, 11, 6, 0, 0, 0, 0, time.UTC)
	checker := &fakeChecker{follows: true, accountErr: ErrAccountUnavailable}
	gate := accountGate(checker, now)
	clock := now
	gate.now = func() time.Time { return clock }

	for range HandleDailyCap + 5 {
		if got := gate.Check(context.Background(), did, Handle, false).Status; got == Pass {
			t.Fatal("a suspended account passed")
		}
		clock = clock.Add(suspendedTTL)
	}
	if checker.accountCalls != HandleDailyCap {
		t.Fatalf("account reads = %d, want the cap of %d", checker.accountCalls, HandleDailyCap)
	}
}

func TestLiveGate_FollowersCanArrive(t *testing.T) {
	now := time.Date(2026, 11, 6, 12, 0, 0, 0, time.UTC)
	checker := &fakeChecker{follows: true, followersShort: 1}
	gate := accountGate(checker, now)
	clock := now
	gate.now = func() time.Time { return clock }

	gate.Check(context.Background(), did, Handle, false)
	checker.followersShort = 0
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != NotEligible || checker.accountCalls != 1 {
		t.Fatalf("inside the TTL: %q with %d reads, want the cached refusal", got, checker.accountCalls)
	}
	clock = clock.Add(refusalTTL)
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != Pass {
		t.Fatalf("after the TTL: %q, want pass", got)
	}
}

func TestLiveGate_DailyCapStopsTheAccountCheck(t *testing.T) {
	now := time.Date(2026, 11, 6, 12, 0, 0, 0, time.UTC)
	checker := &fakeChecker{createdAt: now}
	gate := accountGate(checker, now)
	gate.day, gate.calls = now.Format(time.DateOnly), DailyCallCap

	if got := gate.Check(context.Background(), did, Handle, false).Status; got != Unavailable {
		t.Fatalf("Check = %q, want %q", got, Unavailable)
	}
	if checker.accountCalls != 0 {
		t.Fatalf("account reads = %d, want 0", checker.accountCalls)
	}
}

func TestTwitterAPIIO_Account(t *testing.T) {
	cases := []struct {
		name    string
		status  int
		body    string
		want    Account
		wantErr error
		fails   bool
	}{
		{name: "the vendor's date format", status: 200, body: `{"data":{"id":"42","createdAt":"2007-12-19T20:20:32.000000Z","followers":12},"status":"success"}`, want: Account{ID: "42", CreatedAt: time.Date(2007, 12, 19, 20, 20, 32, 0, time.UTC), Followers: 12}},
		{name: "no followers", status: 200, body: `{"data":{"id":"42","createdAt":"2007-12-19T20:20:32.000000Z","followers":0},"status":"success"}`, want: Account{ID: "42", CreatedAt: time.Date(2007, 12, 19, 20, 20, 32, 0, time.UTC)}},
		{name: "no user id", status: 200, body: `{"data":{"createdAt":"2007-12-19T20:20:32.000000Z","followers":12},"status":"success"}`, fails: true},
		{name: "no followers field", status: 200, body: `{"data":{"createdAt":"2007-12-19T20:20:32.000000Z"},"status":"success"}`, fails: true},
		{name: "suspended", status: 200, body: `{"data":{"unavailable":true,"message":"This account is suspended","unavailableReason":"Suspended"},"status":"success"}`, wantErr: ErrAccountUnavailable},
		{name: "unknown handle", status: 200, body: `{"status":"error","msg":"user not found"}`, wantErr: ErrAccountUnavailable},
		{name: "unknown handle, other wording", status: 200, body: `{"status":"error","message":"User not found."}`, wantErr: ErrAccountUnavailable},
		{name: "another vendor error", status: 200, body: `{"status":"error","msg":"try later"}`, fails: true},
		{name: "no date", status: 200, body: `{"data":{},"status":"success"}`, fails: true},
		{name: "the classic date format", status: 200, body: `{"data":{"id":"42","createdAt":"Wed Dec 19 20:20:32 +0000 2007","followers":12},"status":"success"}`, want: Account{ID: "42", CreatedAt: time.Date(2007, 12, 19, 20, 20, 32, 0, time.UTC), Followers: 12}},
		{name: "a date in no known format", status: 200, body: `{"data":{"createdAt":"garbage","followers":12},"status":"success"}`, fails: true},
		{name: "out of credits", status: 402, body: `{"message":"Credits is not enough"}`, fails: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/twitter/user/info" {
					t.Errorf("path = %q", r.URL.Path)
				}
				if got := r.Header.Get("x-api-key"); got != "key" {
					t.Errorf("x-api-key = %q", got)
				}
				if got := r.URL.Query().Get("userName"); got != "alice" {
					t.Errorf("userName = %q", got)
				}
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()

			client := NewTwitterAPIIO("key")
			client.BaseURL = srv.URL
			got, err := client.Account(context.Background(), "@alice")
			switch {
			case tc.wantErr != nil:
				if !errors.Is(err, tc.wantErr) {
					t.Fatalf("err = %v, want %v", err, tc.wantErr)
				}
			case tc.fails:
				if err == nil || errors.Is(err, ErrAccountUnavailable) {
					t.Fatalf("err = %v, want a failure the gate cannot answer on", err)
				}
			default:
				if err != nil || !got.CreatedAt.Equal(tc.want.CreatedAt) || got.Followers != tc.want.Followers {
					t.Fatalf("Account = %+v, %v, want %+v", got, err, tc.want)
				}
			}
		})
	}
}

// "Check again" spends the recheck allowance. A page load has its own, so a
// player who pressed it through an outage gets in after a reload.
func TestLiveGate_RechecksInAnOutageLeaveThePageAllowance(t *testing.T) {
	now := time.Date(2026, 11, 6, 12, 0, 0, 0, time.UTC)
	checker := &fakeChecker{follows: true, accountErr: errors.New("vendor down")}
	gate := accountGate(checker, now)

	for range RecheckDailyCap + 5 {
		if got := gate.Check(context.Background(), did, Handle, true).Status; got != Unavailable {
			t.Fatalf("during the outage: %q, want %q", got, Unavailable)
		}
	}
	if checker.accountCalls != RecheckDailyCap {
		t.Fatalf("account reads = %d, want the allowance of %d", checker.accountCalls, RecheckDailyCap)
	}
	checker.accountErr = nil
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != Pass {
		t.Fatalf("after the outage: %q, want pass", got)
	}
}

func TestClosedGate_RefusesAndReports(t *testing.T) {
	gate := NewClosedGate()
	if got := gate.Check(context.Background(), did, Handle, false).Status; got != Unavailable {
		t.Fatalf("Check = %q, want %q", got, Unavailable)
	}
	if gate.shouldReport("config") {
		t.Fatal("the closed gate did not report the refusal")
	}
}

// One account passes as a handle, renames, and a new account claims the handle.
func TestLiveGate_ARecycledHandleInheritsNoAccount(t *testing.T) {
	const other, third = models.UserID("did:privy:other"), models.UserID("did:privy:third")
	now := time.Date(2026, 11, 6, 12, 0, 0, 0, time.UTC)
	mock := &privy.MockResolver{}
	mock.SetXHandle(did, "foo")
	mock.SetXHandle(other, "foo")
	mock.SetXHandle(third, "foo")
	checker := &fakeChecker{follows: true}
	gate := NewLiveGate(mock, checker)
	gate.now = func() time.Time { return now }

	if got := gate.Check(context.Background(), did, Handle, false).Status; got != Pass {
		t.Fatalf("the first account: %q, want pass", got)
	}
	checker.followersShort = MinFollowers
	if got := gate.Check(context.Background(), other, Handle, false).Status; got != NotEligible {
		t.Fatalf("the new account: %q, want %q", got, NotEligible)
	}
	checker.followersShort, checker.follows = 0, false
	if got := gate.Check(context.Background(), third, Handle, false).Status; got != NotFollowing {
		t.Fatalf("the follow: %q, want %q", got, NotFollowing)
	}
}

func TestLiveGate_AFollowCheckFailureAsksForARetry(t *testing.T) {
	now := time.Date(2026, 11, 6, 12, 0, 0, 0, time.UTC)
	checker := &fakeChecker{err: errors.New("vendor down")}
	if got := accountGate(checker, now).Check(context.Background(), did, Handle, false).Status; got != Unavailable {
		t.Fatalf("Check = %q, want %q", got, Unavailable)
	}
}

func TestLiveGate_AHandleOutOfAllowanceWithNoAnswerAsksForARetry(t *testing.T) {
	now := time.Date(2026, 11, 6, 12, 0, 0, 0, time.UTC)
	checker := &fakeChecker{follows: true}
	gate := accountGate(checker, now)
	gate.day = now.Format(time.DateOnly)
	gate.perHandle["mock-x:erin"] = HandleDailyCap

	if got := gate.Check(context.Background(), did, Handle, false).Status; got != Unavailable {
		t.Fatalf("Check = %q, want %q", got, Unavailable)
	}
	if checker.accountCalls+checker.calls != 0 {
		t.Fatalf("vendor calls = %d, want 0", checker.accountCalls+checker.calls)
	}
}

// A follow of League.fun must not pay a founder follow quest, so each target
// has its own answer. The account check is the same for every target and is
// read once.
func TestLiveGate_AnswersEachTargetOnItsOwn(t *testing.T) {
	mock := &privy.MockResolver{}
	mock.SetXHandle(did, "Alice")
	checker := &targetChecker{follows: map[string]bool{Handle: true}}
	gate := NewLiveGate(mock, checker)

	if got := gate.Check(context.Background(), did, Handle, false); got.Status != Pass || got.AccountID != "mock-x:alice" {
		t.Fatalf("League.fun = %+v, want pass for alice's X user ID", got)
	}
	if got := gate.Check(context.Background(), did, "cervefi", false); got.Status != NotFollowing {
		t.Fatalf("cervefi = %q, want %q: the League.fun answer was reused", got.Status, NotFollowing)
	}
	if checker.followCalls != 2 || checker.accountCalls != 1 {
		t.Fatalf("follow calls = %d, account calls = %d; want 2 and 1", checker.followCalls, checker.accountCalls)
	}
}

type targetChecker struct {
	follows      map[string]bool
	followCalls  int
	accountCalls int
}

func (c *targetChecker) Follows(_ context.Context, _, target string) (bool, error) {
	c.followCalls++
	return c.follows[target], nil
}

func (c *targetChecker) Account(_ context.Context, screenName string) (Account, error) {
	c.accountCalls++
	return Account{ID: "mock-x:" + strings.ToLower(screenName), Followers: MinFollowers}, nil
}

func TestDevGate_Handles(t *testing.T) {
	gate := NewDevGate()
	a, b := models.UserID("did:privy:a"), models.UserID("did:privy:b")
	if ra, rb := gate.Check(context.Background(), a, Handle, false), gate.Check(context.Background(), b, Handle, false); ra.AccountID == "" || ra.AccountID == rb.AccountID {
		t.Fatalf("default handles = %q and %q, want two distinct handles", ra.AccountID, rb.AccountID)
	}
	gate.SetHandle(a, "Shared")
	gate.SetHandle(b, "shared")
	if ra, rb := gate.Check(context.Background(), a, Handle, false), gate.Check(context.Background(), b, Handle, false); ra.AccountID != "shared" || rb.AccountID != "shared" {
		t.Fatalf("set handles = %q and %q, want shared twice", ra.AccountID, rb.AccountID)
	}
	gate.Set(a, NotLinked)
	if got := gate.Check(context.Background(), a, Handle, false); got.AccountID != "" {
		t.Fatalf("an unlinked account reports handle %q", got.AccountID)
	}
}

// xAccount is a linked X account whose handle a test can rename.
type xAccount struct {
	privy.MockResolver
	acct privy.XAccount
}

func (r *xAccount) GetXAccount(context.Context, models.UserID) (privy.XAccount, error) {
	return r.acct, nil
}

// A renamed X account keeps its ID, so a quest that keyed on it cannot pay a
// second League.fun account after a rename.
func TestLiveGate_ReportsXsUserIDAcrossARename(t *testing.T) {
	resolver := &xAccount{acct: privy.XAccount{Handle: "alice", ID: "1460283925"}}
	gate := NewLiveGate(resolver, &fakeChecker{follows: true, id: "1460283925"})
	before := gate.Check(context.Background(), did, Handle, true)
	resolver.acct.Handle = "alice_renamed"
	after := gate.Check(context.Background(), did, Handle, true)
	if before.AccountID != "1460283925" || after.AccountID != before.AccountID {
		t.Fatalf("account IDs = %q then %q; want 1460283925 both times", before.AccountID, after.AccountID)
	}
}

// An X account with no ID cannot be told apart from another, so the gate
// gives no answer rather than pay on a handle.
func TestLiveGate_RefusesAnAccountWithNoID(t *testing.T) {
	gate := NewLiveGate(&xAccount{acct: privy.XAccount{Handle: "alice"}}, &fakeChecker{follows: true})
	if got := gate.Check(context.Background(), did, Handle, true); got.Status != Unavailable || got.AccountID != "" {
		t.Fatalf("result = %+v, want Unavailable with no account ID", got)
	}
}

// Privy keeps the handle from the last X sign-in. When another X account now
// holds that handle, the gate refuses rather than verify one account and pay
// another's ID.
func TestLiveGate_RefusesAHandleThatAnotherAccountHolds(t *testing.T) {
	resolver := &xAccount{acct: privy.XAccount{Handle: "alice", ID: "1460283925"}}
	gate := NewLiveGate(resolver, &fakeChecker{follows: true, createdAt: time.Unix(0, 0), id: "999"})
	if got := gate.Check(context.Background(), did, Handle, true); got.Status != NotEligible {
		t.Fatalf("status = %q, want %q", got.Status, NotEligible)
	}
}

// A recheck reads the profile again even when a warm answer says eligible, so
// a handle that moved to another account since is refused.
func TestLiveGate_ARecheckSeesAHandleThatMovedSinceTheLastRead(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	resolver := &xAccount{acct: privy.XAccount{Handle: "alice", ID: "1460283925"}}
	checker := &fakeChecker{follows: true, createdAt: time.Unix(0, 0), id: "1460283925"}
	gate := NewLiveGate(resolver, checker)
	gate.now = func() time.Time { return now }
	if got := gate.Check(context.Background(), did, Handle, true); got.Status != Pass {
		t.Fatalf("first check = %q, want pass", got.Status)
	}
	checker.id = "999" // another account took the handle
	now = now.Add(followTTL + time.Minute)
	if got := gate.Check(context.Background(), did, Handle, true); got.Status != NotEligible {
		t.Fatalf("recheck after the handle moved = %q, want %q", got.Status, NotEligible)
	}
}

// A follow answer belongs to one X account. Another account that takes the
// handle within the cache window does not inherit "follows".
func TestLiveGate_AFollowAnswerDoesNotPassToTheNextHolderOfTheHandle(t *testing.T) {
	resolver := &xAccount{acct: privy.XAccount{Handle: "alice", ID: "1"}}
	checker := &fakeChecker{follows: true, createdAt: time.Unix(0, 0), id: "1"}
	gate := NewLiveGate(resolver, checker)
	if got := gate.Check(context.Background(), did, Handle, false); got.Status != Pass {
		t.Fatalf("first account = %q, want pass", got.Status)
	}
	resolver.acct.ID, checker.id, checker.follows = "2", "2", false
	if got := gate.Check(context.Background(), did, Handle, false); got.Status != NotFollowing {
		t.Fatalf("second account on the same handle = %q, want %q", got.Status, NotFollowing)
	}
}

// A fresh follow read on a recheck comes with a fresh profile read. Without
// it, a cached profile of account A would vouch for account B, which took the
// handle and follows, and the quest would pay A.
func TestLiveGate_AFreshFollowReadReadsTheProfileAgain(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	resolver := &xAccount{acct: privy.XAccount{Handle: "alice", ID: "A"}}
	checker := &fakeChecker{createdAt: time.Unix(0, 0), id: "A"}
	gate := NewLiveGate(resolver, checker)
	gate.now = func() time.Time { return now }
	if got := gate.Check(context.Background(), did, Handle, true); got.Status != NotFollowing {
		t.Fatalf("A without the follow = %q, want %q", got.Status, NotFollowing)
	}
	checker.id, checker.follows = "B", true // B took the handle and follows
	now = now.Add(time.Minute)
	if got := gate.Check(context.Background(), did, Handle, true); got.Status != NotEligible {
		t.Fatalf("recheck after the handle moved = %q, want %q", got.Status, NotEligible)
	}
}

// xAccounts links each player to its own X account.
type xAccounts struct {
	privy.MockResolver
	accts map[models.UserID]privy.XAccount
}

func (r *xAccounts) GetXAccount(_ context.Context, user models.UserID) (privy.XAccount, error) {
	return r.accts[user], nil
}

// Privy keeps a handle from the last X sign-in. A player whose handle another
// X account now holds is refused, and spends only that player's own allowance,
// never the holder's.
func TestLiveGate_AStaleHandleCannotSpendTheHoldersAllowance(t *testing.T) {
	const holder = models.UserID("did:privy:holder")
	resolver := &xAccounts{accts: map[models.UserID]privy.XAccount{
		did:    {Handle: "erin", ID: "old-x-id"},
		holder: {Handle: "erin", ID: "mock-x:erin"},
	}}
	gate := NewLiveGate(resolver, &fakeChecker{follows: true})
	clock := time.Date(2026, 11, 21, 12, 0, 0, 0, time.UTC)
	gate.now = func() time.Time { return clock }

	for range RecheckDailyCap + 5 {
		if got := gate.Check(context.Background(), did, Handle, true).Status; got != NotEligible && got != Unavailable {
			t.Fatalf("the stale player's recheck = %q, want a refusal", got)
		}
		clock = clock.Add(recheckAfter)
	}
	if got := gate.Check(context.Background(), holder, Handle, true).Status; got != Pass {
		t.Fatalf("the handle's holder = %q, want %q", got, Pass)
	}
}
