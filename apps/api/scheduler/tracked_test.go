package main

import (
	"context"
	"errors"
	"math/big"
	"slices"
	"sync"
	"testing"
	"time"

	sentry "github.com/getsentry/sentry-go"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// hbRecorder is a SchedulerHeartbeatRepo that records each Upsert and can be
// told to return an error, so the tracked() wrapper's success and
// heartbeat-failure branches are both exercisable without a DB.
type hbRecorder struct {
	mu    sync.Mutex
	names []string
	err   error
}

func (r *hbRecorder) Upsert(_ context.Context, tickerName string, _ *uint64) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.names = append(r.names, tickerName)
	return r.err
}

func (r *hbRecorder) recorded() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.names...)
}

// hbFakeStore reuses the package's base fakeStore (sync_test.go) but overrides
// SchedulerHeartbeat so tracked()'s heartbeat upsert lands on hbRecorder instead
// of the base's panic stub.
type hbFakeStore struct {
	*fakeStore
	hb *hbRecorder
}

func (s *hbFakeStore) SchedulerHeartbeat() store.SchedulerHeartbeatRepo { return s.hb }

// TestTrackedRunsWorkAndRecordsHeartbeat: the wrapped work fn runs, and a
// heartbeat row is upserted under the ticker name on successful completion.
func TestTrackedRunsWorkAndRecordsHeartbeat(t *testing.T) {
	hb := &hbRecorder{}
	s := &hbFakeStore{fakeStore: newFakeStore(), hb: hb}

	var ran bool
	tracked(s, "snapshot", func() { ran = true })()

	if !ran {
		t.Fatal("tracked did not invoke the work fn")
	}
	if got := hb.recorded(); len(got) != 1 || got[0] != "snapshot" {
		t.Fatalf("heartbeat upserts = %v; want exactly [\"snapshot\"]", got)
	}
}

// A job that returns an error has still ticked, so trackedErr writes its
// heartbeat and returns normally. The cron monitor, not the liveness probe,
// reports the failed run.
func TestTrackedErrWritesHeartbeatWhenTheJobFails(t *testing.T) {
	hb := &hbRecorder{}
	s := &hbFakeStore{fakeStore: newFakeStore(), hb: hb}

	var ran bool
	trackedErr(s, "reconcile", func() error {
		ran = true
		return errors.New("solvency check aborted: read chain head failed: 429")
	})()

	if !ran {
		t.Fatal("trackedErr did not invoke the work fn")
	}
	if got := hb.recorded(); len(got) != 1 || got[0] != "reconcile" {
		t.Fatalf("heartbeat upserts = %v; want exactly [\"reconcile\"]", got)
	}
}

// The reconcile job's solvency check aborts on an RPC 429, and its cron monitor
// must record the failed run (docs/DECISIONS.md, 2026-11-16, cron monitors, #2).
func TestTrackedErrChecksInAnAbortedSolvencyRunAsError(t *testing.T) {
	tr := &recordingTransport{}
	teardown, err := errtrack.EnableForTest(tr)
	if err != nil {
		t.Fatalf("EnableForTest: %v", err)
	}
	t.Cleanup(teardown)
	chain := &fakeSolvencyChain{referralPool: big.NewInt(0), leagues: map[uint64]gateway.IGatewayLeague{}}
	deps := solvencyTestDeps(chain, &fakeTokenBalance{balance: big.NewInt(100)})
	deps.latestBlock = func(context.Context) (uint64, error) { return 0, errors.New("429 Too Many Requests") }
	s := &hbFakeStore{fakeStore: newFakeStore(), hb: &hbRecorder{}}

	captureSchedulerOutput(t, func() {
		trackedErr(s, "reconcile", func() error {
			return checkSolvency(context.Background(), newSolvencyStore(nil, nil), deps)
		})()
	})
	errtrack.Flush(2 * time.Second)

	var statuses []sentry.CheckInStatus
	for _, e := range tr.captured() {
		if e.CheckIn != nil && e.CheckIn.MonitorSlug == "scheduler-reconcile" {
			statuses = append(statuses, e.CheckIn.Status)
		}
	}
	if len(statuses) == 0 || statuses[len(statuses)-1] != sentry.CheckInStatusError || slices.Contains(statuses, sentry.CheckInStatusOK) {
		t.Fatalf("scheduler-reconcile check-ins = %v, want a terminal error and no ok", statuses)
	}
}

// TestTrackedSurvivesHeartbeatError: a heartbeat upsert failure is logged, not
// fatal — the work still ran and tracked returns normally.
func TestTrackedSurvivesHeartbeatError(t *testing.T) {
	hb := &hbRecorder{err: context.DeadlineExceeded}
	s := &hbFakeStore{fakeStore: newFakeStore(), hb: hb}

	var ran bool
	tracked(s, "cleanup", func() { ran = true })() // must not panic despite the upsert error

	if !ran {
		t.Fatal("tracked did not invoke the work fn when the heartbeat upsert fails")
	}
	if got := hb.recorded(); len(got) != 1 || got[0] != "cleanup" {
		t.Fatalf("heartbeat upserts = %v; want exactly [\"cleanup\"]", got)
	}
}
