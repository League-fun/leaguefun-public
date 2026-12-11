package main

import (
	"context"
	"sync/atomic"
	"testing"
	"time"
)

// These tests cover guardedRunner's graceful-shutdown drain seam. They are
// fully hermetic — no DB, no RPC — and race-clean: every
// "must still be blocked" assertion relies on a token that provably cannot be
// acquired yet (the work goroutine has not been released), so there is no timing
// flake, only a bounded wait that a regression would exceed.

// TestGuardedRunnerDrainWaitsForInFlight proves drain blocks until the in-flight
// run has actually finished, then returns true. The work fn signals completion
// via an atomic that must already be observable once drain returns.
func TestGuardedRunnerDrainWaitsForInFlight(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	var completed atomic.Bool

	trigger, drain := guardedRunner("skip", func() {
		close(started)
		<-release
		completed.Store(true)
	})

	trigger()
	<-started // the run is now in flight

	drainReturned := make(chan bool, 1)
	go func() { drainReturned <- drain(context.Background()) }()

	// drain cannot return: the work goroutine still holds the busy token and will
	// not release it until we close(release).
	select {
	case <-drainReturned:
		t.Fatal("drain returned before the in-flight run completed")
	case <-time.After(100 * time.Millisecond):
	}
	if completed.Load() {
		t.Fatal("work completed before it was released")
	}

	close(release) // let the in-flight run finish

	select {
	case ok := <-drainReturned:
		if !ok {
			t.Fatal("drain returned false; want true after a clean completion")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("drain did not return after the run completed")
	}
	if !completed.Load() {
		t.Fatal("drain returned true but the run had not completed — token released too early")
	}
}

// TestGuardedRunnerDrainTimesOutOnStuckWork proves drain returns false when the
// in-flight run does not finish within the drain context's budget.
func TestGuardedRunnerDrainTimesOutOnStuckWork(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	defer close(release) // unblock the stuck goroutine at test end

	trigger, drain := guardedRunner("skip", func() {
		close(started)
		<-release // never released before drain's budget expires
	})

	trigger()
	<-started

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	if drain(ctx) {
		t.Fatal("drain returned true for a stuck run; want false on timeout")
	}
}

// TestGuardedRunnerTriggerAfterDrainSkipped proves that once drain has
// succeeded (acquiring and never releasing the token), a later trigger is a
// no-op: no new run may start after a successful drain.
func TestGuardedRunnerTriggerAfterDrainSkipped(t *testing.T) {
	var runs atomic.Int32

	trigger, drain := guardedRunner("skip", func() { runs.Add(1) })

	// Drain an idle runner: acquires the token immediately.
	if !drain(context.Background()) {
		t.Fatal("drain on an idle runner returned false; want true")
	}

	// The token is now held forever, so trigger must fall into the skip branch.
	trigger()
	time.Sleep(100 * time.Millisecond) // give any errantly-spawned goroutine time to run
	if got := runs.Load(); got != 0 {
		t.Fatalf("work ran %d time(s) after a successful drain; want 0 (trigger must skip)", got)
	}
}

// TestGuardedRunnerSkipsWhileBusy: concurrent triggers
// while a run is in flight must skip rather than stack a second run.
func TestGuardedRunnerSkipsWhileBusy(t *testing.T) {
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	defer close(release)
	var runs atomic.Int32

	trigger, _ := guardedRunner("skip", func() {
		runs.Add(1)
		started <- struct{}{} // first run signals; a second (buggy) run would block here, not race
		<-release
	})

	trigger() // first run starts
	<-started
	trigger() // busy → must skip
	trigger() // busy → must skip

	time.Sleep(100 * time.Millisecond)
	if got := runs.Load(); got != 1 {
		t.Fatalf("work ran %d time(s); want 1 (triggers while busy must skip)", got)
	}
}
