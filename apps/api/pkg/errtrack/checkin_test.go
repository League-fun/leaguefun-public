package errtrack

import (
	"errors"
	"sync"
	"testing"
	"time"

	sentry "github.com/getsentry/sentry-go"
)

// checkIns filters a recorded event stream down to check-ins. sentry-go carries
// them as ordinary events with a CheckIn payload attached, so an assertion that
// just counted events would also count the error the panic test raises.
func checkIns(events []*sentry.Event) []*sentry.CheckIn {
	var out []*sentry.CheckIn
	for _, e := range events {
		if e.CheckIn != nil {
			out = append(out, e.CheckIn)
		}
	}
	return out
}

// fakeClock replaces the throttle clock for one test.
type fakeClock struct {
	mu sync.Mutex
	t  time.Time
}

func (c *fakeClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *fakeClock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

// enableCheckIns is enableRecording with an empty throttle and a fake clock.
// The throttle is package state, so a test that skips the reset sees the
// windows that earlier tests opened.
func enableCheckIns(t *testing.T) (*recordingTransport, *fakeClock) {
	t.Helper()
	tr := enableRecording(t)
	clock := &fakeClock{t: time.Date(2026, 11, 16, 12, 0, 0, 0, time.UTC)}
	resetThrottle := func() {
		checkInMu.Lock()
		checkInStates = map[string]*checkInState{}
		checkInMu.Unlock()
	}
	resetThrottle()
	now = clock.now
	t.Cleanup(func() {
		now = time.Now
		resetThrottle()
	})
	return tr, clock
}

func statuses(cs []*sentry.CheckIn) []sentry.CheckInStatus {
	out := make([]sentry.CheckInStatus, len(cs))
	for i, c := range cs {
		out[i] = c.Status
	}
	return out
}

func wantStatuses(t *testing.T, tr *recordingTransport, want ...sentry.CheckInStatus) []*sentry.CheckIn {
	t.Helper()
	got := checkIns(tr.captured())
	gs := statuses(got)
	if len(gs) != len(want) {
		t.Fatalf("check-in statuses = %v, want %v", gs, want)
	}
	for i := range want {
		if gs[i] != want[i] {
			t.Fatalf("check-in statuses = %v, want %v", gs, want)
		}
	}
	return got
}

func TestMonitorRun_DormantRunsWorkAndSendsNothing(t *testing.T) {
	// No Init, no DSN: the package is dormant. This is the state local dev and
	// CI run in, so "the job still runs" is the assertion that matters most.
	ran := false
	MonitorRun("scheduler-reconcile", func() { ran = true })

	if !ran {
		t.Fatal("work did not run while dormant — a dormant tracker must not stop the job")
	}
}

func TestMonitorRun_SendsInProgressThenOK(t *testing.T) {
	tr, _ := enableCheckIns(t)

	MonitorRun("scheduler-reconcile", func() {})

	got := checkIns(tr.captured())
	if len(got) != 2 {
		t.Fatalf("got %d check-ins, want 2 (in_progress then ok)", len(got))
	}
	if got[0].Status != sentry.CheckInStatusInProgress {
		t.Errorf("first check-in status = %q, want %q", got[0].Status, sentry.CheckInStatusInProgress)
	}
	if got[1].Status != sentry.CheckInStatusOK {
		t.Errorf("second check-in status = %q, want %q", got[1].Status, sentry.CheckInStatusOK)
	}
	for i, c := range got {
		if c.MonitorSlug != "scheduler-reconcile" {
			t.Errorf("check-in %d slug = %q, want scheduler-reconcile", i, c.MonitorSlug)
		}
	}
	// The terminal check-in must reuse the ID the opening one issued. A fresh
	// ID would leave the first check-in open forever, and the monitor would
	// eventually report a timeout for a run that actually succeeded.
	if got[0].ID != got[1].ID {
		t.Errorf("terminal check-in has ID %q, want the opening ID %q", got[1].ID, got[0].ID)
	}
}

// TestMonitorRun_DroppedStartSendsNoTerminalCheckIn pins finishCheckIn's nil-id
// guard. A terminal check-in with no opening check-in would open a second,
// unrelated check-in on the monitor, which then reports a false timeout.
func TestMonitorRun_DroppedStartSendsNoTerminalCheckIn(t *testing.T) {
	tr, _ := enableCheckIns(t)
	t.Cleanup(func() { sentry.CurrentHub().BindClient(nil) })
	sentry.CurrentHub().Client().AddEventProcessor(func(e *sentry.Event, _ *sentry.EventHint) *sentry.Event {
		if e.CheckIn != nil && e.CheckIn.Status == sentry.CheckInStatusInProgress {
			return nil
		}
		return e
	})

	ran := false
	MonitorRun("scheduler-reconcile", func() { ran = true })

	if !ran {
		t.Fatal("work did not run after its opening check-in was dropped")
	}
	if got := checkIns(tr.captured()); len(got) != 0 {
		t.Fatalf("got %d check-ins, want 0 after the opening check-in was dropped", len(got))
	}
}

// A panicking job must still crash the process exactly as it did before this
// wrapper existed — and must be reported as a FAILED run, not a missing one.
func TestMonitorRun_PanicReportsErrorAndRepanics(t *testing.T) {
	tr, _ := enableCheckIns(t)

	repanicked := false
	func() {
		defer func() {
			if r := recover(); r != nil {
				repanicked = true
				if r != "boom" {
					t.Errorf("re-panicked with %v, want the original value \"boom\"", r)
				}
			}
		}()
		MonitorRun("scheduler-completion", func() { panic("boom") })
	}()

	if !repanicked {
		t.Fatal("panic was swallowed — MonitorRun must never turn a crash into a silent success")
	}

	got := checkIns(tr.captured())
	if len(got) != 2 {
		t.Fatalf("got %d check-ins, want 2 (in_progress then error)", len(got))
	}
	if got[1].Status != sentry.CheckInStatusError {
		t.Errorf("terminal check-in status = %q, want %q", got[1].Status, sentry.CheckInStatusError)
	}
}

// TestMonitorRun_OKInsideWindowSendsNothing pins the throttle. The Solana loops
// run every 10 s, and Sentry drops check-ins over 6 a minute per monitor.
func TestMonitorRun_OKInsideWindowSendsNothing(t *testing.T) {
	tr, clock := enableCheckIns(t)

	MonitorRun("scheduler-solana-events", func() {})
	for range 5 {
		clock.advance(10 * time.Second)
		ran := false
		MonitorRun("scheduler-solana-events", func() { ran = true })
		if !ran {
			t.Fatal("work did not run inside the throttle window")
		}
	}

	wantStatuses(t, tr, sentry.CheckInStatusInProgress, sentry.CheckInStatusOK)
}

func TestMonitorRun_OKAfterWindowSendsPair(t *testing.T) {
	tr, clock := enableCheckIns(t)

	MonitorRun("scheduler-solana-events", func() {})
	clock.advance(checkInWindow)
	MonitorRun("scheduler-solana-events", func() {})

	got := wantStatuses(t, tr,
		sentry.CheckInStatusInProgress, sentry.CheckInStatusOK,
		sentry.CheckInStatusInProgress, sentry.CheckInStatusOK)
	if got[0].ID == got[2].ID {
		t.Error("the second pair reuses the first pair's ID, want a new check-in")
	}
}

// The window is per slug: one loop's check-in does not silence another loop.
func TestMonitorRun_WindowIsPerSlug(t *testing.T) {
	tr, _ := enableCheckIns(t)

	MonitorRun("scheduler-solana-events", func() {})
	MonitorRun("scheduler-solana-settlement", func() {})

	got := wantStatuses(t, tr,
		sentry.CheckInStatusInProgress, sentry.CheckInStatusOK,
		sentry.CheckInStatusInProgress, sentry.CheckInStatusOK)
	if got[2].MonitorSlug != "scheduler-solana-settlement" {
		t.Errorf("second pair slug = %q, want scheduler-solana-settlement", got[2].MonitorSlug)
	}
}

// A failed run inside the window has no in_progress check-in. It must still
// report the failure, with one terminal error check-in.
func TestMonitorRunErr_ErrorInsideWindowSendsErrorCheckIn(t *testing.T) {
	tr, clock := enableCheckIns(t)
	boom := errors.New("boom")

	MonitorRun("scheduler-solana-settlement", func() {})
	clock.advance(10 * time.Second)
	if err := MonitorRunErr("scheduler-solana-settlement", func() error { return boom }); !errors.Is(err, boom) {
		t.Fatalf("MonitorRunErr returned %v, want the work's error", err)
	}

	got := wantStatuses(t, tr,
		sentry.CheckInStatusInProgress, sentry.CheckInStatusOK, sentry.CheckInStatusError)
	if got[2].ID == got[0].ID {
		t.Error("the error check-in reuses the closed pair's ID, want a new check-in")
	}
	if got[2].MonitorSlug != "scheduler-solana-settlement" {
		t.Errorf("error check-in slug = %q, want scheduler-solana-settlement", got[2].MonitorSlug)
	}
}

// After a failure, the next good run reports ok at once, inside the window, so
// the monitor does not stay red for up to a minute.
func TestMonitorRunErr_RecoversAtOnceAfterError(t *testing.T) {
	tr, clock := enableCheckIns(t)

	MonitorRun("scheduler-solana-settlement", func() {})
	clock.advance(10 * time.Second)
	_ = MonitorRunErr("scheduler-solana-settlement", func() error { return errors.New("boom") })
	clock.advance(10 * time.Second)
	MonitorRun("scheduler-solana-settlement", func() {})
	clock.advance(10 * time.Second)
	MonitorRun("scheduler-solana-settlement", func() {})

	wantStatuses(t, tr,
		sentry.CheckInStatusInProgress, sentry.CheckInStatusOK,
		sentry.CheckInStatusError,
		sentry.CheckInStatusInProgress, sentry.CheckInStatusOK)
}

// A panic inside the window re-panics and reports one error check-in.
func TestMonitorRun_PanicInsideWindowReportsErrorAndRepanics(t *testing.T) {
	tr, clock := enableCheckIns(t)

	MonitorRun("scheduler-completion", func() {})
	clock.advance(10 * time.Second)

	repanicked := false
	func() {
		defer func() {
			if r := recover(); r != nil {
				repanicked = true
				if r != "boom" {
					t.Errorf("re-panicked with %v, want the original value \"boom\"", r)
				}
			}
		}()
		MonitorRun("scheduler-completion", func() { panic("boom") })
	}()

	if !repanicked {
		t.Fatal("panic was swallowed inside the throttle window")
	}
	wantStatuses(t, tr,
		sentry.CheckInStatusInProgress, sentry.CheckInStatusOK, sentry.CheckInStatusError)
}

// Concurrent runs of several slugs open one pair per slug. Run with -race.
func TestMonitorRun_ConcurrentRunsOpenOnePairPerSlug(t *testing.T) {
	tr, _ := enableCheckIns(t)
	slugs := []string{"scheduler-solana-events", "scheduler-solana-settlement", "scheduler-refunds"}

	var wg sync.WaitGroup
	for _, slug := range slugs {
		for range 10 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				MonitorRun(slug, func() {})
			}()
		}
	}
	wg.Wait()

	per := map[string]int{}
	for _, c := range checkIns(tr.captured()) {
		per[c.MonitorSlug]++
	}
	for _, slug := range slugs {
		if per[slug] != 2 {
			t.Errorf("slug %s sent %d check-ins, want 2 (one pair)", slug, per[slug])
		}
	}
}

// A failed run whose in_progress check-in was dropped still reports the
// failure, with one terminal error check-in.
func TestMonitorRunErr_DroppedStartStillReportsError(t *testing.T) {
	tr, _ := enableCheckIns(t)
	t.Cleanup(func() { sentry.CurrentHub().BindClient(nil) })
	sentry.CurrentHub().Client().AddEventProcessor(func(e *sentry.Event, _ *sentry.EventHint) *sentry.Event {
		if e.CheckIn != nil && e.CheckIn.Status == sentry.CheckInStatusInProgress {
			return nil
		}
		return e
	})

	_ = MonitorRunErr("scheduler-solana-settlement", func() error { return errors.New("boom") })

	wantStatuses(t, tr, sentry.CheckInStatusError)
}
