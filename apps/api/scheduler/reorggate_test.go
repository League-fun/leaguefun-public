package main

import (
	"context"
	"errors"
	"testing"

	"github.com/ethereum/go-ethereum/common"
)

// hashOf builds a deterministic, distinguishable block hash for a (block, fork)
// pair so tests can simulate a reorg by changing the fork id at a height.
func hashOf(block uint64, fork byte) common.Hash {
	var h common.Hash
	h[0] = byte(block)
	h[31] = fork
	return h
}

// canonical returns a hashAt that reports the original fork (fork 0) for every
// height — i.e. no reorg occurred.
func canonical() func(context.Context, uint64) (common.Hash, error) {
	return func(_ context.Context, block uint64) (common.Hash, error) {
		return hashOf(block, 0), nil
	}
}

func ev(block uint64, fork byte, calls *[]uint64) pendingEvent {
	return pendingEvent{
		key:   eventKey{block: block, idx: 0},
		block: block,
		hash:  hashOf(block, fork),
		desc:  "test event",
		handle: func(context.Context) error {
			*calls = append(*calls, block)
			return nil
		},
	}
}

// Depth 0 disables the gate entirely: submit commits immediately and drain is a
// no-op. This is the property that keeps the instant-finality dev/test chain
// behaving as if there were no gate.
func TestConfirmationGate_DepthZeroCommitsImmediately(t *testing.T) {
	var calls []uint64
	g := newConfirmationGate(0)
	if err := g.submit(context.Background(), ev(100, 0, &calls), false); err != nil {
		t.Fatalf("submit: %v", err)
	}
	if len(calls) != 1 || calls[0] != 100 {
		t.Fatalf("expected immediate commit of block 100, got %v", calls)
	}
	if len(g.pending) != 0 {
		t.Fatalf("expected nothing buffered at depth 0, got %d", len(g.pending))
	}
	// drain is a no-op at depth 0.
	if err := g.drain(context.Background(), 200, canonical()); err != nil {
		t.Fatalf("drain: %v", err)
	}
}

// With a gate, submit buffers without committing; the event commits only once a
// drain sees it at >= depth blocks deep and still canonical.
func TestConfirmationGate_BuffersUntilDepth(t *testing.T) {
	var calls []uint64
	g := newConfirmationGate(5)
	if err := g.submit(context.Background(), ev(100, 0, &calls), false); err != nil {
		t.Fatalf("submit: %v", err)
	}
	if len(calls) != 0 {
		t.Fatalf("expected no immediate commit while gated, got %v", calls)
	}

	// head=104 → depth 4 < 5: still buffered.
	if err := g.drain(context.Background(), 104, canonical()); err != nil {
		t.Fatalf("drain: %v", err)
	}
	if len(calls) != 0 || len(g.pending) != 1 {
		t.Fatalf("expected still buffered at depth 4, calls=%v pending=%d", calls, len(g.pending))
	}

	// head=105 → depth 5 == 5: commits and is removed from the buffer.
	if err := g.drain(context.Background(), 105, canonical()); err != nil {
		t.Fatalf("drain: %v", err)
	}
	if len(calls) != 1 || calls[0] != 100 {
		t.Fatalf("expected commit of block 100 at depth 5, got %v", calls)
	}
	if len(g.pending) != 0 {
		t.Fatalf("expected buffer empty after commit, got %d", len(g.pending))
	}
}

// A reorg that rewrites the event's block before it matures must drop the event
// without ever committing it — the core protection.
func TestConfirmationGate_ReorgDropsEvent(t *testing.T) {
	var calls []uint64
	g := newConfirmationGate(5)
	if err := g.submit(context.Background(), ev(100, 0, &calls), false); err != nil {
		t.Fatalf("submit: %v", err)
	}
	// At maturity the canonical chain reports a DIFFERENT hash at height 100
	// (fork 1) — the event was reorged out.
	reorged := func(_ context.Context, block uint64) (common.Hash, error) {
		return hashOf(block, 1), nil
	}
	if err := g.drain(context.Background(), 105, reorged); err != nil {
		t.Fatalf("drain: %v", err)
	}
	if len(calls) != 0 {
		t.Fatalf("expected reorged event to be dropped, got commit %v", calls)
	}
	if len(g.pending) != 0 {
		t.Fatalf("expected buffer empty after drop, got %d", len(g.pending))
	}
}

// A `removed` log delivered before confirmation drops the buffered copy.
func TestConfirmationGate_RemovedBeforeConfirmationDrops(t *testing.T) {
	var calls []uint64
	g := newConfirmationGate(5)
	_ = g.submit(context.Background(), ev(100, 0, &calls), false)
	if len(g.pending) != 1 {
		t.Fatalf("setup: expected 1 buffered, got %d", len(g.pending))
	}
	// Re-delivery with removed=true for the same key drops it.
	if err := g.submit(context.Background(), ev(100, 0, &calls), true); err != nil {
		t.Fatalf("submit removed: %v", err)
	}
	if len(g.pending) != 0 {
		t.Fatalf("expected removed event dropped, got %d buffered", len(g.pending))
	}
	if err := g.drain(context.Background(), 105, canonical()); err != nil {
		t.Fatalf("drain: %v", err)
	}
	if len(calls) != 0 {
		t.Fatalf("expected no commit after removal, got %v", calls)
	}
}

// A transient hashAt error leaves the event buffered to retry on the next drain.
func TestConfirmationGate_TransientHashErrorRetries(t *testing.T) {
	var calls []uint64
	g := newConfirmationGate(5)
	_ = g.submit(context.Background(), ev(100, 0, &calls), false)

	flaky := func(_ context.Context, block uint64) (common.Hash, error) {
		return common.Hash{}, errors.New("rpc down")
	}
	if err := g.drain(context.Background(), 105, flaky); err != nil {
		t.Fatalf("drain should swallow transient hashAt error, got %v", err)
	}
	if len(calls) != 0 || len(g.pending) != 1 {
		t.Fatalf("expected event retained on transient error, calls=%v pending=%d", calls, len(g.pending))
	}
	// Next drain with a healthy RPC commits it.
	if err := g.drain(context.Background(), 105, canonical()); err != nil {
		t.Fatalf("drain: %v", err)
	}
	if len(calls) != 1 {
		t.Fatalf("expected commit on retry, got %v", calls)
	}
}

// A handler error aborts the drain and keeps the event (and any later ones)
// buffered so the post-reconnect catch-up re-commits them.
func TestConfirmationGate_HandlerErrorAbortsAndRetains(t *testing.T) {
	g := newConfirmationGate(5)
	wantErr := errors.New("db down")
	g.pending = []pendingEvent{
		{key: eventKey{block: 100}, block: 100, hash: hashOf(100, 0), desc: "first",
			handle: func(context.Context) error { return wantErr }},
		{key: eventKey{block: 101}, block: 101, hash: hashOf(101, 0), desc: "second",
			handle: func(context.Context) error { return nil }},
	}
	err := g.drain(context.Background(), 110, canonical())
	if !errors.Is(err, wantErr) {
		t.Fatalf("expected handler error propagated, got %v", err)
	}
	// Both stay buffered: the failing one and the not-yet-attempted later one.
	if len(g.pending) != 2 {
		t.Fatalf("expected both events retained after abort, got %d", len(g.pending))
	}
}

// Partial maturity: a deep event commits while a shallower one stays buffered,
// in a single drain pass.
func TestConfirmationGate_PartialMaturity(t *testing.T) {
	var calls []uint64
	g := newConfirmationGate(5)
	_ = g.submit(context.Background(), ev(100, 0, &calls), false) // matures at head>=105
	_ = g.submit(context.Background(), ev(103, 0, &calls), false) // matures at head>=108

	if err := g.drain(context.Background(), 106, canonical()); err != nil {
		t.Fatalf("drain: %v", err)
	}
	if len(calls) != 1 || calls[0] != 100 {
		t.Fatalf("expected only block 100 committed at head 106, got %v", calls)
	}
	if len(g.pending) != 1 || g.pending[0].block != 103 {
		t.Fatalf("expected block 103 still buffered, got %+v", g.pending)
	}
}
