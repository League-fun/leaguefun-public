package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"testing"
	"time"
)

// These tests exercise runServer's graceful-shutdown behavior end-to-end
// over a real loopback listener — no DB, no RPC, no gin. They confirm the three
// properties the drain contract rests on: an in-flight request is drained to
// completion, new connections are refused once shutdown begins, and a stuck
// request cannot hold the process past the drain budget.

// freeAddr reserves an ephemeral loopback port and frees it, returning the
// address for runServer's ListenAndServe to rebind. The reserve→close→rebind
// window is microseconds on loopback, so a collision is effectively impossible
// in a test — the standard pattern for picking a free port for a server under test.
func freeAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve ephemeral port: %v", err)
	}
	addr := ln.Addr().String()
	if err := ln.Close(); err != nil {
		t.Fatalf("free ephemeral port: %v", err)
	}
	return addr
}

// waitForServer blocks until addr accepts a TCP connection or a short deadline
// passes, so tests don't race runServer's background ListenAndServe bind.
func waitForServer(t *testing.T, addr string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		conn, err := net.DialTimeout("tcp", addr, 100*time.Millisecond)
		if err == nil {
			conn.Close()
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("server at %s never became ready", addr)
}

// TestRunServerDrainsInFlightRequest: a request already inside a slow handler
// when ctx is cancelled must complete with 200, and runServer must not return
// until it has.
func TestRunServerDrainsInFlightRequest(t *testing.T) {
	handlerStarted := make(chan struct{})
	handlerRelease := make(chan struct{})

	mux := http.NewServeMux()
	mux.HandleFunc("/slow", func(w http.ResponseWriter, r *http.Request) {
		close(handlerStarted)
		<-handlerRelease
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("done"))
	})

	addr := freeAddr(t)
	srv := &http.Server{Addr: addr, Handler: mux}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	runDone := make(chan error, 1)
	go func() { runDone <- runServer(ctx, srv, 5*time.Second) }()
	waitForServer(t, addr)

	type result struct {
		status int
		err    error
	}
	reqDone := make(chan result, 1)
	go func() {
		resp, err := http.Get("http://" + addr + "/slow")
		if err != nil {
			reqDone <- result{err: err}
			return
		}
		_, _ = io.ReadAll(resp.Body)
		resp.Body.Close()
		reqDone <- result{status: resp.StatusCode}
	}()

	<-handlerStarted // the request is now inside the handler
	cancel()         // begin graceful shutdown mid-request

	// runServer must keep draining, not return, while the handler is still running.
	select {
	case <-runDone:
		t.Fatal("runServer returned before draining the in-flight request")
	case <-time.After(150 * time.Millisecond):
	}

	close(handlerRelease) // let the handler finish

	select {
	case r := <-reqDone:
		if r.err != nil {
			t.Fatalf("in-flight request failed during drain: %v", r.err)
		}
		if r.status != http.StatusOK {
			t.Fatalf("in-flight request status = %d; want 200", r.status)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("in-flight request never completed")
	}

	select {
	case err := <-runDone:
		if err != nil {
			t.Fatalf("runServer returned error: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("runServer did not return after the drain completed")
	}
}

// TestRunServerRefusesConnectionsAfterShutdown: once shutdown has completed the
// listener is closed, so a fresh connection is refused.
func TestRunServerRefusesConnectionsAfterShutdown(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })

	addr := freeAddr(t)
	srv := &http.Server{Addr: addr, Handler: mux}
	ctx, cancel := context.WithCancel(context.Background())

	runDone := make(chan error, 1)
	go func() { runDone <- runServer(ctx, srv, 5*time.Second) }()
	waitForServer(t, addr)

	// Sanity: the server serves before shutdown. Fresh client so no pooled
	// keep-alive connection lingers to confuse the post-shutdown probe.
	pre := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}, Timeout: time.Second}
	resp, err := pre.Get("http://" + addr + "/")
	if err != nil {
		t.Fatalf("pre-shutdown request failed: %v", err)
	}
	resp.Body.Close()

	cancel() // no in-flight requests → Shutdown completes promptly
	select {
	case err := <-runDone:
		if err != nil {
			t.Fatalf("runServer returned error: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("runServer did not return after shutdown")
	}

	// A new connection must now be refused.
	post := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}, Timeout: 500 * time.Millisecond}
	if resp, err := post.Get("http://" + addr + "/"); err == nil {
		resp.Body.Close()
		t.Fatal("server still accepting connections after shutdown; want refusal")
	}
}

// TestRunServerForcesExitAfterDrainBudget: a request stuck past the drain budget
// must not hold runServer forever — Shutdown gives up at the budget and runServer
// returns a (non-nil, deadline-exceeded) error so the process can exit.
func TestRunServerForcesExitAfterDrainBudget(t *testing.T) {
	handlerStarted := make(chan struct{})
	handlerRelease := make(chan struct{})
	defer close(handlerRelease) // release the stuck handler at test end

	mux := http.NewServeMux()
	mux.HandleFunc("/stuck", func(w http.ResponseWriter, r *http.Request) {
		close(handlerStarted)
		<-handlerRelease // blocked well past the drain budget
	})

	addr := freeAddr(t)
	srv := &http.Server{Addr: addr, Handler: mux}
	ctx, cancel := context.WithCancel(context.Background())

	runDone := make(chan error, 1)
	go func() { runDone <- runServer(ctx, srv, 150*time.Millisecond) }()
	waitForServer(t, addr)

	go func() {
		// This request will hang inside the handler; the client goroutine exits
		// once the handler is released at test end.
		if resp, err := http.Get("http://" + addr + "/stuck"); err == nil {
			resp.Body.Close()
		}
	}()

	<-handlerStarted
	cancel() // shutdown while a request is stuck

	start := time.Now()
	select {
	case err := <-runDone:
		if err == nil {
			t.Fatal("runServer returned nil; want a deadline-exceeded error when the drain budget expires on a stuck request")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("runServer did not force-exit after the drain budget elapsed")
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("runServer took %s to give up; want ~150ms drain budget", elapsed)
	}
}

// A zero ReadHeaderTimeout lets a client that never finishes its headers hold a
// connection forever. Read and write timeouts stay zero for the long polls.
func TestNewServerSetsTimeouts(t *testing.T) {
	srv := newServer(":0", http.NotFoundHandler())
	if srv.ReadHeaderTimeout <= 0 {
		t.Errorf("ReadHeaderTimeout = %s, want > 0", srv.ReadHeaderTimeout)
	}
	if srv.IdleTimeout <= 0 {
		t.Errorf("IdleTimeout = %s, want > 0", srv.IdleTimeout)
	}
	if srv.ReadTimeout != 0 || srv.WriteTimeout != 0 {
		t.Errorf("ReadTimeout = %s, WriteTimeout = %s, want 0", srv.ReadTimeout, srv.WriteTimeout)
	}
}
