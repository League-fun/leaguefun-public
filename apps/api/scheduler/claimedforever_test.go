package main

// `claimed` is the one fire status nothing settles later: retryFailedFires steps
// past it and ClaimForManualMint refuses it as on-the-wire. So every path that
// claims a fire and then gives up has to settle what it claimed, or the league
// is lost until somebody writes an UPDATE.
//
// The coin-pool half of this was fixed by reading the pool before the claim.
// This is the half that was left: the signer nonce.

import (
	"context"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// The signer nonce is read once per batch, at the top of scheduleTiers, AFTER
// planOneJob has claimed every fire in it. An RPC blip there returned before any
// SetOutcome and before releaseUnattempted, so the whole batch — including a
// league an operator opened from POST /admin/leagues — stayed `claimed` forever.
func TestClaimedForever_ANonceReadFailureSettlesTheWholeBatch(t *testing.T) {
	vs, auth := newNonceTestSigner(t)
	chain := &fakeLeagueChain{startNonce: 5, failNonceRead: true}
	st := newNonceFakeStore()

	if err := scheduleTiers(context.Background(), st, vs, auth, chain, engineMints(3)); err == nil {
		t.Fatal("a failed nonce read reported success")
	}

	if len(st.fireRepo.outcomes) != 3 {
		t.Fatalf("settled %d fires, want 3 — an unsettled fire is a league nothing can recover",
			len(st.fireRepo.outcomes))
	}
	for _, got := range st.fireRepo.outcomes {
		if got.status != models.FireFailed {
			t.Errorf("fire %s settled %q, want failed so the next tick retries it",
				got.fireAt.Format("15:04:05"), got.status)
		}
		if got.reason == "" {
			t.Error("a failed fire must record why, or an operator cannot act on it")
		}
	}
	if len(chain.broadcastNonces) != 0 {
		t.Fatalf("broadcast %d leagues in a batch that never read a nonce", len(chain.broadcastNonces))
	}
}
