package main

// Reorg confirmation gate.
//
// A money event delivered over the live WS subscription is held here until it is
// `confirmations` blocks deep, then committed, and only if the canonical block
// at its height still carries the hash it was seen at. A shallow reorg therefore
// drops the buffered event before it reaches the database, instead of leaving a
// confirmed participant, reward, claim or pro-purchase row that references an
// event no longer on chain.
//
// depth 0, for an instant-finality dev chain, makes submit() commit immediately.
// The post-reconnect catch-up scan (catchup.go, also depth-gated) re-commits
// anything still buffered when the WS drops.

import (
	"context"
	"fmt"

	"github.com/ethereum/go-ethereum/common"
)

// pendingEvent is a money event from the WS subscription that the
// confirmationGate holds until it reaches confirmation depth.
type pendingEvent struct {
	key   eventKey
	block uint64
	hash  common.Hash // block hash the event was seen at; rechecked at maturity
	desc  string      // label for logs
	// handle commits the event's side-effects. It owns any deliberate-skip
	// policy, such as Claimed's amount-mismatch sentinel, and returns nil for
	// "handled or skipped on purpose". A non-nil error forces a subscription
	// reconnect, after which the catch-up scan re-commits the event.
	handle func(context.Context) error
}

// confirmationGate defers committing live-WS money events until they are `depth`
// blocks deep and still on the canonical chain. depth==0 disables the gate:
// submit() runs the handler immediately.
//
// Not safe for concurrent use: submit and drain are called only from the single
// runSubscription goroutine's select loop.
type confirmationGate struct {
	depth   uint64
	pending []pendingEvent
}

func newConfirmationGate(depth uint64) *confirmationGate {
	return &confirmationGate{depth: depth}
}

// lowWaterBlock returns the lowest block among buffered events, and true if any
// are buffered. It is the floor the catch-up cursor must not advance past: a
// buffered event is not yet in the database, so a cursor beyond it would let the
// next reconnect's catch-up skip the event and lose it. depth==0 keeps pending
// empty, so this returns false and constrains nothing.
func (g *confirmationGate) lowWaterBlock() (uint64, bool) {
	if len(g.pending) == 0 {
		return 0, false
	}
	low := g.pending[0].block
	for _, ev := range g.pending[1:] {
		if ev.block < low {
			low = ev.block
		}
	}
	return low, true
}

// submit either commits the event immediately (depth==0), drops it if it was
// already reorged out before we buffered it (removed log), or buffers it for a
// later drain once it reaches confirmation depth. The error return is non-nil
// only on the immediate-commit path, propagating the handler's own error.
func (g *confirmationGate) submit(ctx context.Context, ev pendingEvent, removed bool) error {
	if g.depth == 0 {
		return ev.handle(ctx)
	}
	if removed {
		// The reorg signal arrived before the commit, so drop any buffered copy.
		if g.remove(ev.key) {
			logf("Reorg gate: %s removed before confirmation — dropped\n", ev.desc)
		}
		return nil
	}
	// Replace any prior entry for this key, such as a removed-then-readded log,
	// so a re-delivery refreshes the block hash checked at maturity.
	g.remove(ev.key)
	g.pending = append(g.pending, ev)
	return nil
}

// remove drops the buffered event with key k, returning whether one was present.
func (g *confirmationGate) remove(k eventKey) bool {
	for i := range g.pending {
		if g.pending[i].key == k {
			g.pending = append(g.pending[:i], g.pending[i+1:]...)
			return true
		}
	}
	return false
}

// drain commits every buffered event that has reached confirmation depth and is
// still canonical. hashAt resolves the canonical block hash at a height. An
// event whose canonical hash no longer matches the one it was seen at was
// reorged out and is dropped without committing. A transient hashAt error leaves
// the event buffered for the next drain. A handler error aborts the drain and is
// returned, forcing a reconnect; the failing event and every later one stay
// buffered so the post-reconnect catch-up re-commits them.
func (g *confirmationGate) drain(ctx context.Context, head uint64, hashAt func(context.Context, uint64) (common.Hash, error)) error {
	if g.depth == 0 || len(g.pending) == 0 || head < g.depth {
		return nil
	}
	maxConfirmed := head - g.depth
	var remaining []pendingEvent
	var commitErr error
	for _, ev := range g.pending {
		if commitErr != nil {
			remaining = append(remaining, ev) // drain aborted — keep the rest buffered
			continue
		}
		if ev.block > maxConfirmed {
			remaining = append(remaining, ev) // not deep enough yet
			continue
		}
		canonical, err := hashAt(ctx, ev.block)
		if err != nil {
			remaining = append(remaining, ev) // transient RPC error — retry next drain
			continue
		}
		if canonical != ev.hash {
			logf("Reorg gate: %s reorged out (block %d hash changed) — dropped without committing\n", ev.desc, ev.block)
			continue
		}
		if err := ev.handle(ctx); err != nil {
			remaining = append(remaining, ev)
			commitErr = fmt.Errorf("reorg gate commit %s: %w", ev.desc, err)
			continue
		}
		logf("Reorg gate: committed %s at depth %d\n", ev.desc, head-ev.block)
	}
	g.pending = remaining
	return commitErr
}
