package main

import (
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/getsentry/sentry-go"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
)

type fakeReferralPool struct {
	pool   *big.Int
	err    error
	blocks []int64
}

func (c *fakeReferralPool) ReferralPool(opts *bind.CallOpts) (*big.Int, error) {
	c.blocks = append(c.blocks, opts.BlockNumber.Int64())
	return c.pool, c.err
}

// runMirrorCheck runs one check and returns the difference it kept, the log and
// the events it added to tr.
func runMirrorCheck(t *testing.T, tr *recordingTransport, chain *fakeReferralPool, pending int64, previous string) (string, string, []*sentry.Event) {
	t.Helper()
	before := len(tr.captured())
	var seen string
	out := captureSchedulerOutput(t, func() {
		seen = checkReferralMirror(context.Background(), chain, 90, pending, previous)
	})
	errtrack.Flush(2 * time.Second)
	return seen, out, tr.captured()[before:]
}

func TestReferralMirrorCheckPassesWhenPendingEqualsThePool(t *testing.T) {
	chain := &fakeReferralPool{pool: big.NewInt(150_000)}
	seen, out, events := runMirrorCheck(t, enableDailyWarnings(t), chain, 150_000, "")
	if seen != "" || len(events) != 0 || !strings.Contains(out, "referral mirror: OK at block 90") {
		t.Fatalf("a matching mirror kept %q, sent %d event(s), logged %s", seen, len(events), out)
	}
	if len(chain.blocks) != 1 || chain.blocks[0] != 90 {
		t.Fatalf("reads used blocks %v, want one read at the pinned block 90", chain.blocks)
	}
}

// The mainnet drift (docs/DECISIONS.md, 2026-11-17): the database holds
// 25,850,000 pending and the pool holds 24,100,000. The first run waits,
// because an event in flight looks the same; the second run with the same
// difference alerts. The difference stays by owner decision, so Sentry gets it
// once a day and the log has it on every run.
func TestReferralMirrorCheckAlertsOnADifferenceSeenTwice(t *testing.T) {
	chain := &fakeReferralPool{pool: big.NewInt(24_100_000)}
	tr := enableDailyWarnings(t)

	first, out, events := runMirrorCheck(t, tr, chain, 25_850_000, "")
	if len(events) != 0 || strings.Contains(out, "ALERT") || first != "1750000" {
		t.Fatalf("the first sighting kept %q and sent %d event(s); it must wait for a second run. log: %s", first, len(events), out)
	}
	second, out, events := runMirrorCheck(t, tr, chain, 25_850_000, first)
	if len(events) != 1 || second != "1750000" {
		t.Fatalf("the second sighting sent %d event(s) and kept %q, want one event", len(events), second)
	}
	for _, want := range []string{"db_pending=25850000 referral_pool=24100000 difference=1750000", "do NOT auto-correct"} {
		if !strings.Contains(out, want) {
			t.Errorf("the alert lacks %q: %s", want, out)
		}
	}
	if want := []string{"referral-mirror-mismatch", "1750000"}; !equalStrings(events[0].Fingerprint, want) {
		t.Errorf("fingerprint = %v, want %v: it names the difference", events[0].Fingerprint, want)
	}
	if events[0].Level != sentry.LevelWarning {
		t.Errorf("level = %q, want warning", events[0].Level)
	}

	// A referrer earns between two runs: both amounts move, the gap stays.
	chain.pool = big.NewInt(24_225_000)
	if _, out, events := runMirrorCheck(t, tr, chain, 25_975_000, second); len(events) != 0 || !strings.Contains(out, "db_pending=25975000 referral_pool=24225000 difference=1750000") {
		t.Fatalf("a third run on the same day sent %d event(s), want the log line alone. log: %s", len(events), out)
	}

	// A gap that closed between two runs was an event in flight.
	chain.pool = big.NewInt(25_975_000)
	closed, out, events := runMirrorCheck(t, tr, chain, 25_975_000, first)
	if len(events) != 0 || closed != "" || strings.Contains(out, "ALERT") {
		t.Fatalf("a closed gap sent %d event(s) and kept %q. log: %s", len(events), closed, out)
	}
}

// A failed read asserts nothing and keeps the difference a later run confirms.
func TestReferralMirrorCheckKeepsADifferenceThroughAFailedRead(t *testing.T) {
	chain := &fakeReferralPool{pool: big.NewInt(40)}
	tr := enableDailyWarnings(t)
	first, _, _ := runMirrorCheck(t, tr, chain, 100, "")

	chain.err = errors.New("rpc down")
	during, out, events := runMirrorCheck(t, tr, chain, 100, first)
	if len(events) != 0 || during != first {
		t.Fatalf("a failed read sent %d event(s) and kept %q, want %q. log: %s", len(events), during, first, out)
	}

	chain.err = nil
	if _, _, events := runMirrorCheck(t, tr, chain, 100, during); len(events) != 1 {
		t.Fatalf("the run after the failed read sent %d event(s), want the confirmed alert", len(events))
	}
}

// The known drift stands and warns once a day. A new mirror error changes the
// difference. It must reach Sentry on the same day, as its own issue, and not
// wait behind the daily limit of the standing one.
func TestReferralMirrorCheckWarnsAgainWhenTheDifferenceChanges(t *testing.T) {
	chain := &fakeReferralPool{pool: big.NewInt(24_100_000)}
	tr := enableDailyWarnings(t)
	standing, _, _ := runMirrorCheck(t, tr, chain, 25_850_000, "")
	standing, _, events := runMirrorCheck(t, tr, chain, 25_850_000, standing)
	if len(events) != 1 {
		t.Fatalf("the standing difference sent %d event(s), want 1", len(events))
	}

	changed, out, events := runMirrorCheck(t, tr, chain, 25_975_000, standing)
	if len(events) != 0 || strings.Contains(out, "ALERT") || changed != "1875000" {
		t.Fatalf("the first run with a new difference kept %q and sent %d event(s); it must wait for a second run. log: %s", changed, len(events), out)
	}
	_, _, events = runMirrorCheck(t, tr, chain, 25_975_000, changed)
	if len(events) != 1 {
		t.Fatalf("a changed difference seen twice sent %d event(s) on the day of the standing warning, want 1", len(events))
	}
	if want := []string{"referral-mirror-mismatch", "1875000"}; !equalStrings(events[0].Fingerprint, want) {
		t.Errorf("fingerprint = %v, want %v", events[0].Fingerprint, want)
	}
	if _, _, events := runMirrorCheck(t, tr, chain, 25_975_000, changed); len(events) != 0 {
		t.Fatalf("the changed difference sent %d more event(s) on the same day, want none", len(events))
	}
}
