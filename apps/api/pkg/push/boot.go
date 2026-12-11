package push

import (
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/webpush"
)

// FromConfig builds the dispatcher both binaries use, or returns nil when push
// is not configured.
//
// A nil *Dispatcher is the DORMANT state, and it is a real one rather than a
// degraded one: Deliver, Close and every other method are nil-safe, and
// notifications.deliver skips a nil Pusher outright. Local dev and CI never set
// a VAPID key, so they run the notification system exactly as it behaved before
// push existed — no goroutines, no HTTP client, no keys in memory.
//
// A MISCONFIGURED key, by contrast, is an error and not a dormancy: keys that
// are present but do not form a valid pair mean every push would be signed
// under an identity no push service accepts, and the only symptom would be
// silence. The caller decides whether that is fatal — the API and scheduler
// both log it loudly and continue, because a wrong push key must not take down
// a service that is otherwise moving money.
func FromConfig(cfg config.Push, s store.Store, tokenDecimals uint8, log *slog.Logger) (*Dispatcher, error) {
	if !cfg.Enabled() {
		return nil, nil
	}

	key, err := webpush.ParseVAPIDKeys(cfg.VAPIDPublicKey, cfg.VAPIDPrivateKey)
	if err != nil {
		return nil, fmt.Errorf("push: VAPID keys: %w", err)
	}

	// A dedicated HTTP client, not http.DefaultClient: these calls go to third
	// parties whose latency we do not control, and they must not share a
	// connection pool or a timeout policy with the RPC and Privy calls that
	// serve user requests.
	client, err := webpush.NewClient(key, cfg.Subject, &http.Client{
		Timeout: 15 * time.Second,
		Transport: &http.Transport{
			MaxIdleConns:        32,
			MaxIdleConnsPerHost: 8,
			IdleConnTimeout:     90 * time.Second,
		},
	})
	if err != nil {
		return nil, fmt.Errorf("push: client: %w", err)
	}

	return New(Config{
		Store:         s,
		Sender:        client,
		Log:           log,
		TokenDecimals: tokenDecimals,
	})
}
