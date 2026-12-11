package handlers_test

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/api/middleware"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// telegramWebhookFakeStore exposes only Telegram() — embedding the nil
// store.Store interface makes any other call nil-panic, surfacing an
// unexpected access, exactly as HandleTelegramWebhook must never make one.
type telegramWebhookFakeStore struct {
	store.Store
	repo *telegramWebhookFakeRepo
}

func (f *telegramWebhookFakeStore) Telegram() store.TelegramRepo { return f.repo }

type telegramWebhookFakeRepo struct {
	store.TelegramRepo
	mu       sync.Mutex
	upserts  []models.TelegramChat
	removals []int64
	// upsertErr/removeErr, when set, make the corresponding call fail — how
	// TestHandleTelegramWebhook_StoreErrorIsA5xxNotA200 exercises the error
	// path.
	upsertErr error
	removeErr error
}

func (r *telegramWebhookFakeRepo) UpsertChat(_ context.Context, chatID int64, chatType, title string, _ time.Time) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.upsertErr != nil {
		return r.upsertErr
	}
	r.upserts = append(r.upserts, models.TelegramChat{ChatID: chatID, Type: chatType, Title: title})
	return nil
}

func (r *telegramWebhookFakeRepo) RemoveChat(_ context.Context, chatID int64, _ time.Time) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.removeErr != nil {
		return r.removeErr
	}
	r.removals = append(r.removals, chatID)
	return nil
}

const testWebhookSecret = "test-webhook-secret"

func newTelegramWebhookApp(repo *telegramWebhookFakeRepo) *handlers.App {
	fs := &telegramWebhookFakeStore{repo: repo}
	return handlers.New(fs, nil, nil, nil, nil, nil, nil, nil, 6, nil, testWebhookSecret, "", 0)
}

// postWebhook routes through a real gin engine rather than calling the
// handler directly against a bare Context. That distinction matters here
// specifically: a plain c.Status(code) (no body write) is only flushed to the
// ResponseWriter by gin's OWN end-of-chain WriteHeaderNow, which a
// directly-invoked handler never triggers — asserting rec.Code against a
// bare Context would silently read httptest's 200 zero-value on every
// non-2xx-with-body path this handler has (401, and the 200s-with-no-body).
//
// middleware.ErrorsMiddleware() is registered here for the same reason:
// HandleTelegramWebhook's store-error branches call c.Error(err) and
// return, with no status of their own — production only turns that into a
// 5xx because api/main.go registers this middleware globally
// (router.Use(middleware.ErrorsMiddleware())). A bare gin.New() without it
// would silently answer 200 on a genuine store failure, which is exactly
// backwards for a webhook: Telegram only retries a non-2xx, so a 200 here
// means a real membership change is lost forever, not delayed.
func postWebhook(app *handlers.App, secretHeader, body string) *httptest.ResponseRecorder {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.Use(middleware.ErrorsMiddleware())
	router.POST("/telegram/webhook", app.HandleTelegramWebhook)

	req := httptest.NewRequest(http.MethodPost, "/telegram/webhook", bytes.NewReader([]byte(body)))
	if secretHeader != "" {
		req.Header.Set("X-Telegram-Bot-Api-Secret-Token", secretHeader)
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

func TestHandleTelegramWebhook_WrongSecretIsUnauthorized(t *testing.T) {
	repo := &telegramWebhookFakeRepo{}
	app := newTelegramWebhookApp(repo)

	rec := postWebhook(app, "wrong-secret", `{"update_id":1}`)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
	if len(repo.upserts) != 0 || len(repo.removals) != 0 {
		t.Fatal("an unauthenticated call must never touch the store")
	}
}

func TestHandleTelegramWebhook_MissingSecretIsUnauthorized(t *testing.T) {
	rec := postWebhook(newTelegramWebhookApp(&telegramWebhookFakeRepo{}), "", `{"update_id":1}`)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
}

func TestHandleTelegramWebhook_BotAddedToGroupUpsertsTheChat(t *testing.T) {
	repo := &telegramWebhookFakeRepo{}
	app := newTelegramWebhookApp(repo)

	body := `{
		"update_id": 1,
		"my_chat_member": {
			"chat": {"id": -100555, "type": "supergroup", "title": "The League"},
			"new_chat_member": {"status": "member"}
		}
	}`
	rec := postWebhook(app, testWebhookSecret, body)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if len(repo.upserts) != 1 || repo.upserts[0].ChatID != -100555 || repo.upserts[0].Title != "The League" {
		t.Fatalf("upserts = %+v, want one row for chat -100555", repo.upserts)
	}
}

func TestHandleTelegramWebhook_BotKickedRemovesTheChat(t *testing.T) {
	repo := &telegramWebhookFakeRepo{}
	app := newTelegramWebhookApp(repo)

	body := `{
		"update_id": 2,
		"my_chat_member": {
			"chat": {"id": -100555, "type": "supergroup", "title": "The League"},
			"new_chat_member": {"status": "kicked"}
		}
	}`
	rec := postWebhook(app, testWebhookSecret, body)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if len(repo.removals) != 1 || repo.removals[0] != -100555 {
		t.Fatalf("removals = %v, want [-100555]", repo.removals)
	}
}

func TestHandleTelegramWebhook_PrivateChatIsIgnored(t *testing.T) {
	repo := &telegramWebhookFakeRepo{}
	app := newTelegramWebhookApp(repo)

	// A player opening a DM with the bot also fires my_chat_member — must
	// never end up on the broadcast list.
	body := `{
		"update_id": 3,
		"my_chat_member": {
			"chat": {"id": 42, "type": "private", "title": ""},
			"new_chat_member": {"status": "member"}
		}
	}`
	rec := postWebhook(app, testWebhookSecret, body)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if len(repo.upserts) != 0 {
		t.Fatalf("upserts = %+v, a private chat must never be stored", repo.upserts)
	}
}

func TestHandleTelegramWebhook_NonMyChatMemberUpdateIsIgnored(t *testing.T) {
	repo := &telegramWebhookFakeRepo{}
	app := newTelegramWebhookApp(repo)

	rec := postWebhook(app, testWebhookSecret, `{"update_id":4,"message":{"text":"hi"}}`)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if len(repo.upserts) != 0 || len(repo.removals) != 0 {
		t.Fatal("a non-my_chat_member update must never touch the store")
	}
}

func TestHandleTelegramWebhook_MalformedBodyIsIgnoredNotErrored(t *testing.T) {
	rec := postWebhook(newTelegramWebhookApp(&telegramWebhookFakeRepo{}), testWebhookSecret, `not json`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (malformed body is not Telegram's fault to retry)", rec.Code)
	}
}

// TestHandleTelegramWebhook_StoreErrorIsA5xxNotA200: HandleTelegramWebhook's
// error branches are bare `c.Error(err); return`, which only becomes a 5xx
// because middleware.ErrorsMiddleware() is registered — postWebhook mirrors
// that. Telegram only retries a non-2xx response, so a 200 on a genuine
// store failure means the membership change is lost, not delayed.
func TestHandleTelegramWebhook_StoreErrorIsA5xxNotA200(t *testing.T) {
	repo := &telegramWebhookFakeRepo{upsertErr: errors.New("db is down")}
	app := newTelegramWebhookApp(repo)

	body := `{
		"update_id": 5,
		"my_chat_member": {
			"chat": {"id": -100555, "type": "supergroup", "title": "The League"},
			"new_chat_member": {"status": "member"}
		}
	}`
	rec := postWebhook(app, testWebhookSecret, body)

	if rec.Code < 500 {
		t.Fatalf("status = %d, want a 5xx so Telegram retries — a store failure must never look like success", rec.Code)
	}
}
