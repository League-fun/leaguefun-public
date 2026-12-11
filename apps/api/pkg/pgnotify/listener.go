package pgnotify

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

// Listener holds a single dedicated pgx connection and multiplexes
// incoming NOTIFY messages to registered subscribers.
//
// All LISTEN commands are issued during construction (before the run loop
// starts) so that Subscribe never touches the connection — making it safe
// to call from concurrent HTTP handler goroutines.
//
// If the underlying Postgres connection drops while the application context
// is still live (e.g. under high parallel test load or a transient network
// hiccup), the background run loop reconnects automatically with a fixed
// retry interval. Without this, the first connection loss permanently
// silenced all future NOTIFY dispatch, causing every confirm-endpoint
// long-poll to time out with 408 until the process was restarted.
type Listener struct {
	dsn      string
	channels []string
	mu       sync.Mutex        // guards subs
	subs     map[string][]*Sub // channel → waiting subs

	// connMu guards conn. A dedicated mutex (not mu) is used because the run
	// loop blocks in WaitForNotification on the connection and must not hold a
	// lock that Subscribe/Cancel need for the whole wait. Without it, Close()
	// races run()/reconnect() on conn (data race + possible nil deref on
	// shutdown).
	connMu sync.Mutex
	conn   *pgx.Conn
}

// currentConn returns the live connection under connMu (nil after Close).
func (l *Listener) currentConn() *pgx.Conn {
	l.connMu.Lock()
	defer l.connMu.Unlock()
	return l.conn
}

// setConn swaps the live connection under connMu.
func (l *Listener) setConn(c *pgx.Conn) {
	l.connMu.Lock()
	defer l.connMu.Unlock()
	l.conn = c
}

// Sub is a pending subscription returned by Subscribe.
// The caller must consume it via Ready() or release it with Cancel() to avoid a
// memory leak.
type Sub struct {
	l       *Listener
	channel string
	pred    func(string) bool
	ready   chan struct{}
}

// Ready returns the channel that is closed when a matching notification
// arrives. Callers may select on this channel alongside other cases (e.g. a
// poll ticker) to implement hybrid NOTIFY + poll wait loops.
func (s *Sub) Ready() <-chan struct{} {
	return s.ready
}

// NewListener connects to Postgres, issues LISTEN for each named channel,
// then starts the background dispatch loop. ctx should be the application-
// lifetime context; cancelling it shuts the listener down cleanly.
func NewListener(ctx context.Context, dsn string, channels ...string) (*Listener, error) {
	conn, err := pgx.Connect(ctx, dsn)
	if err != nil {
		return nil, fmt.Errorf("pgnotify: connect: %w", err)
	}

	for _, ch := range channels {
		if _, err := conn.Exec(ctx, "LISTEN "+ch); err != nil {
			conn.Close(ctx)
			return nil, fmt.Errorf("pgnotify: LISTEN %s: %w", ch, err)
		}
	}

	l := &Listener{
		dsn:      dsn,
		channels: channels,
		conn:     conn,
		subs:     make(map[string][]*Sub),
	}

	go l.run(ctx)
	return l, nil
}

// Subscribe registers a predicate-based subscription on channel.
// It is safe to call concurrently from multiple goroutines.
// The returned *Sub must be consumed via Ready() or released with Cancel().
func (l *Listener) Subscribe(channel string, pred func(string) bool) *Sub {
	sub := &Sub{
		l:       l,
		channel: channel,
		pred:    pred,
		ready:   make(chan struct{}),
	}
	l.mu.Lock()
	l.subs[channel] = append(l.subs[channel], sub)
	l.mu.Unlock()
	return sub
}

// Cancel unregisters this subscription without waiting.
func (s *Sub) Cancel() {
	s.l.mu.Lock()
	defer s.l.mu.Unlock()
	s.l.unregisterLocked(s)
}

// unregisterLocked removes s from l.subs. Must be called with mu held.
func (l *Listener) unregisterLocked(s *Sub) {
	list := l.subs[s.channel]
	for i, sub := range list {
		if sub == s {
			l.subs[s.channel] = append(list[:i], list[i+1:]...)
			return
		}
	}
}

// reconnect closes the broken connection (best-effort) and dials a fresh one,
// re-issuing LISTEN on every registered channel. Called by run() after a
// WaitForNotification error while the application context is still live.
// Returns the new connection on success, or an error if the application
// context was cancelled before a connection could be established.
//
// The first reconnect attempt is made immediately (no initial sleep) to
// minimise the window during which pg_notify signals are missed. Subsequent
// attempts back off by retryInterval so we do not hammer the DB on a sustained
// outage.
func (l *Listener) reconnect(ctx context.Context) (*pgx.Conn, error) {
	const retryInterval = 2 * time.Second

	// Best-effort close of the broken connection — ignore errors.
	if c := l.currentConn(); c != nil {
		c.Close(context.Background())
		l.setConn(nil)
	}

	for attempt := 0; ; attempt++ {
		// First attempt: try immediately to minimise the notify-loss window.
		// Subsequent attempts: wait retryInterval before retrying.
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(retryInterval):
			}
		} else {
			// Still honour context cancellation on the first attempt.
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			default:
			}
		}

		conn, err := pgx.Connect(ctx, l.dsn)
		if err != nil {
			fmt.Printf("pgnotify: reconnect failed: %v — retrying in %s\n", err, retryInterval)
			continue
		}

		allOK := true
		for _, ch := range l.channels {
			if _, err := conn.Exec(ctx, "LISTEN "+ch); err != nil {
				fmt.Printf("pgnotify: LISTEN %s after reconnect failed: %v — retrying\n", ch, err)
				conn.Close(context.Background())
				allOK = false
				break
			}
		}
		if !allOK {
			continue
		}

		fmt.Println("pgnotify: reconnected successfully")
		return conn, nil
	}
}

// run is the background dispatch goroutine.
// It receives NOTIFY messages from Postgres and closes the ready channel of
// any matching subscriber. On connection loss it reconnects automatically
// (while the application context is still live) so that confirm-endpoint
// long-polls are not permanently silenced by a transient connection drop.
func (l *Listener) run(ctx context.Context) {
	for {
		conn := l.currentConn()
		if conn == nil {
			// Closed concurrently — nothing left to wait on.
			return
		}
		notif, err := conn.WaitForNotification(ctx)
		if err != nil {
			// Check whether the application is shutting down.
			select {
			case <-ctx.Done():
				// Normal shutdown — exit cleanly.
				return
			default:
			}

			// Unexpected connection loss (network glitch, Postgres restart,
			// overloaded connection pool under high parallel load, etc.).
			// Log loudly and attempt to reconnect.
			fmt.Printf("pgnotify: WaitForNotification error: %v — reconnecting\n", err)
			newConn, reconnErr := l.reconnect(ctx)
			if reconnErr != nil {
				// Application context was cancelled during reconnect — exit.
				return
			}
			l.setConn(newConn)
			// Resume the loop with the fresh connection.
			continue
		}

		l.mu.Lock()
		list := l.subs[notif.Channel]
		var remaining []*Sub
		for _, sub := range list {
			if sub.pred(notif.Payload) {
				close(sub.ready)
			} else {
				remaining = append(remaining, sub)
			}
		}
		l.subs[notif.Channel] = remaining
		l.mu.Unlock()
	}
}

// Close shuts down the underlying connection. Safe to race with run()/reconnect()
// — conn access is serialized via connMu and a nil conn (already closed) is a
// no-op.
func (l *Listener) Close(ctx context.Context) error {
	l.connMu.Lock()
	defer l.connMu.Unlock()
	if l.conn == nil {
		return nil
	}
	err := l.conn.Close(ctx)
	l.conn = nil
	return err
}
