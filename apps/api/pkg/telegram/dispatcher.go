package telegram

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// Sender is Client narrowed to what the dispatcher uses, so tests can
// substitute a recorder without an HTTP server — the same seam pkg/push uses
// for webpush.Client.
type Sender interface {
	SendMessage(ctx context.Context, chatID int64, text, previewURL string) error
}

// announcement is one broadcast: the message, and the link whose Open Graph
// card is the point of it. The two travel together because Telegram only
// honours `prefer_large_media` when the URL is named explicitly — passing the
// text alone would leave that flag decoration (see client.SendMessage).
type announcement struct {
	text       string
	previewURL string
}

// Dispatcher fans one announcement out to every group chat the bot currently
// belongs to.
//
// This is deliberately NOT built on pkg/push's Dispatcher despite the
// surface-level similarity (both are "broadcast a notification, bounded,
// non-blocking, prune the dead"). That one fans out to N *devices* behind a
// per-user preference join and a VAPID-encrypted body; this fans out to N
// *chats* with one sendMessage call and no per-recipient audience query at
// all. Forcing them through one abstraction would mean a shared interface
// with two different keys, two different wire formats, and one of them
// implementing methods the other has no use for.
type Dispatcher struct {
	store       store.Store
	sender      Sender
	log         *slog.Logger
	sendTimeout time.Duration

	jobs chan announcement
	wg   sync.WaitGroup

	// mu guards closed. Announce and Close both take it for their entire
	// check-then-act, which is what makes them mutually exclusive rather
	// than racing: Announce either observes closed==false and completes its
	// send under the lock (Close cannot proceed to close(jobs) until
	// Announce releases it), or observes closed==true and returns without
	// touching jobs at all. See Announce's doc comment for the failure this
	// closes.
	mu        sync.Mutex
	closed    bool
	closeOnce sync.Once
}

const (
	defaultWorkers     = 2
	defaultQueue       = 16
	defaultSendTimeout = 10 * time.Second
)

// FromConfig builds the dispatcher, or returns nil when Telegram is not
// configured — the DORMANT state, and a real one: Announce and Close are both
// nil-receiver-safe, so every call site can use *Dispatcher unconditionally
// exactly like pkg/push.Pusher. Also returns nil for a nil Store: unlike a
// missing bot token (a normal, expected deployment state), a nil store here
// is a programming error at the call site, and starting workers anyway would
// only defer the failure to the first job, nil-panicking inside a goroutine
// instead of surfacing at construction.
func FromConfig(cfg config.Telegram, s store.Store, log *slog.Logger) *Dispatcher {
	if !cfg.Enabled() || s == nil {
		return nil
	}
	if log == nil {
		log = slog.Default()
	}
	d := &Dispatcher{
		store:       s,
		sender:      NewClient(cfg.BotToken, defaultSendTimeout),
		log:         log,
		sendTimeout: defaultSendTimeout,
		jobs:        make(chan announcement, defaultQueue),
	}
	for i := 0; i < defaultWorkers; i++ {
		d.wg.Add(1)
		go d.worker()
	}
	return d
}

// Announce enqueues text for delivery to every active chat. Never blocks: a
// full queue drops the announcement and logs it, because the caller here is
// always inside a chain-event handler (announcePublishedLeague) that must not
// stall on a Telegram outage.
//
// The closed check under mu is load-bearing, not defensive style: a plain
// `select { case d.jobs <- text: default: }` does NOT protect a send on a
// CLOSED channel — that panics unconditionally, select or not, the instant
// jobs is closed. scheduler/main.go defers Close() and routines() explicitly
// ABANDONS a guarded runner that overruns its 50s shutdown drain budget
// rather than waiting for it — so a goroutine still inside
// announcePublishedLeague when that happens would reach this call after
// Close() already ran, and graceful shutdown would panic instead. (pkg/push's
// Dispatcher.Deliver has the identical exposure against the same jobs-channel
// pattern; out of scope for this package to fix, but worth knowing the shape
// repeats.)
func (d *Dispatcher) Announce(text, previewURL string) {
	if d == nil {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return
	}
	select {
	case d.jobs <- announcement{text: text, previewURL: previewURL}:
	default:
		// A text snippet, so the log identifies WHICH announcement was lost.
		d.log.Warn("telegram queue full, dropping announcement", "text", truncate(text, 60))
	}
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

// Close stops accepting work and waits for in-flight sends to finish.
func (d *Dispatcher) Close() {
	if d == nil {
		return
	}
	d.closeOnce.Do(func() {
		d.mu.Lock()
		d.closed = true
		d.mu.Unlock()
		close(d.jobs)
		d.wg.Wait()
	})
}

func (d *Dispatcher) worker() {
	defer d.wg.Done()
	for job := range d.jobs {
		d.run(job)
	}
}

// run resolves the audience fresh on every send — group membership changes
// between announcements, sometimes because of the very last announcement —
// and sends sequentially. Sequential, not fanned out further: this dispatcher
// already bounds concurrency at the WORKER level (defaultWorkers), and a
// handful of group chats per send does not need a second layer of
// parallelism inside one job.
//
// listCtx bounds only the audience read, not the sends that follow — each
// send gets its OWN independently-derived timeout (see the loop below)
// rather than one shared to a single parent deadline. A shared parent would
// silently truncate any broadcast past ~12 chats: 12 sequential 10s sends
// exhaust a 2-minute deadline, and every chat after that fails instantly
// with "context deadline exceeded" — counted as a real failure, never
// retried, with nothing in the log distinguishing it from scattered
// transient errors.
func (d *Dispatcher) run(a announcement) {
	listCtx, listCancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer listCancel()

	chats, err := d.store.Telegram().ListActiveChats(listCtx)
	if err != nil {
		d.log.Error("telegram: load active chats", "err", err)
		return
	}
	if len(chats) == 0 {
		return
	}

	var sent, gone, failed int
	for _, chat := range chats {
		sendCtx, sendCancel := context.WithTimeout(context.Background(), d.sendTimeout)
		err := d.sender.SendMessage(sendCtx, chat.ChatID, a.text, a.previewURL)
		sendCancel()

		switch {
		case err == nil:
			sent++
		case errors.Is(err, ErrChatGone):
			// The bot can never reach this chat again. Prune now: left in
			// place it would be retried on every future league_published,
			// forever, for a chat it will never deliver to. time.Now(), not
			// a Telegram-supplied timestamp: this eventAt is OUR OWN
			// observation of unreachability via a failed send, not a
			// my_chat_member event, and "now" always outranks whatever
			// event_at the row already carries.
			gone++
			pruneCtx, pruneCancel := context.WithTimeout(context.Background(), d.sendTimeout)
			if err := d.store.Telegram().RemoveChat(pruneCtx, chat.ChatID, time.Now()); err != nil {
				d.log.Warn("telegram: prune gone chat", "err", err)
			}
			pruneCancel()
		default:
			failed++
			d.log.Warn("telegram: send failed", "err", err)
		}
	}

	d.log.Info("telegram announcement delivered",
		"chats", len(chats), "sent", sent, "pruned", gone, "failed", failed)
}
