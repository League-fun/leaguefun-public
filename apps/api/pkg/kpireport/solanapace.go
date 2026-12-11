package kpireport

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

// PacedSolanaReader spaces requests and retries the refusals a busy RPC
// endpoint gives. The reporter shares its Solana endpoint with the API and the
// scheduler, so an unpaced backfill would spend their rate limit
// (docs/DECISIONS.md 2026-11-12, row 24).
type PacedSolanaReader struct {
	reader   SolanaReader
	interval time.Duration
	backoff  time.Duration
	retries  int
	sleep    func(context.Context, time.Duration) error
	now      func() time.Time

	mu   sync.Mutex
	next time.Time
}

// NewPacedSolanaReader sends at most one request per interval. A refused
// request waits backoff, then twice as long for each next retry.
func NewPacedSolanaReader(reader SolanaReader, interval, backoff time.Duration, retries int) *PacedSolanaReader {
	return &PacedSolanaReader{
		reader: reader, interval: interval, backoff: backoff, retries: retries,
		sleep: sleepContext, now: time.Now,
	}
}

func (p *PacedSolanaReader) Call(ctx context.Context, method string, params []any, result any) error {
	return p.do(ctx, func() error { return p.reader.Call(ctx, method, params, result) })
}

func (p *PacedSolanaReader) Slot(ctx context.Context, commitment solanatx.Commitment) (uint64, error) {
	var slot uint64
	err := p.do(ctx, func() error {
		var err error
		slot, err = p.reader.Slot(ctx, commitment)
		return err
	})
	return slot, err
}

func (p *PacedSolanaReader) BlockTime(ctx context.Context, slot uint64) (int64, error) {
	var value int64
	err := p.do(ctx, func() error {
		var err error
		value, err = p.reader.BlockTime(ctx, slot)
		return err
	})
	return value, err
}

func (p *PacedSolanaReader) do(ctx context.Context, request func() error) error {
	wait := p.backoff
	for attempt := 0; ; attempt++ {
		if err := p.waitTurn(ctx); err != nil {
			return err
		}
		err := request()
		if err == nil || attempt >= p.retries || !solanaRefusal(err) {
			return err
		}
		if sleepErr := p.sleep(ctx, wait); sleepErr != nil {
			return errors.Join(err, sleepErr)
		}
		wait *= 2
	}
}

func (p *PacedSolanaReader) waitTurn(ctx context.Context) error {
	p.mu.Lock()
	now := p.now()
	start := p.next
	if start.Before(now) {
		start = now
	}
	p.next = start.Add(p.interval)
	p.mu.Unlock()
	return p.sleep(ctx, start.Sub(now))
}

// solanaRefusal is a rate limit or a node behind the requested slot. Both
// pass on their own; every other error fails the request at once.
func solanaRefusal(err error) bool {
	var status *solanatx.HTTPStatusError
	if errors.As(err, &status) {
		return status.StatusCode == http.StatusTooManyRequests
	}
	return solanatx.IsContextSlotBehind(err)
}

func sleepContext(ctx context.Context, duration time.Duration) error {
	if duration <= 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

var _ SolanaReader = (*PacedSolanaReader)(nil)
