package telegram

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// dispatcherFakeStore exposes only Telegram() — embedding the nil store.Store
// interface (rather than stubbing every method) makes any other call panic
// with a plain nil-pointer dereference, which is fine: nothing this
// dispatcher touches should ever reach one.
type dispatcherFakeStore struct {
	store.Store
	repo *dispatcherFakeTelegramRepo
}

func (f *dispatcherFakeStore) Telegram() store.TelegramRepo { return f.repo }

type dispatcherFakeTelegramRepo struct {
	store.TelegramRepo
	mu      sync.Mutex
	chats   []models.TelegramChat
	removed []int64
}

func (r *dispatcherFakeTelegramRepo) ListActiveChats(context.Context) ([]models.TelegramChat, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]models.TelegramChat, len(r.chats))
	copy(out, r.chats)
	return out, nil
}

func (r *dispatcherFakeTelegramRepo) RemoveChat(_ context.Context, chatID int64, _ time.Time) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.removed = append(r.removed, chatID)
	return nil
}

func (r *dispatcherFakeTelegramRepo) removedIDs() []int64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := make([]int64, len(r.removed))
	copy(out, r.removed)
	return out
}

// recordingSender captures every SendMessage call and answers per-chat-id
// from a scripted map, defaulting to success.
type recordingSender struct {
	mu    sync.Mutex
	calls []int64
	fail  map[int64]error
}

func (s *recordingSender) SendMessage(_ context.Context, chatID int64, _, _ string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.calls = append(s.calls, chatID)
	if err, ok := s.fail[chatID]; ok {
		return err
	}
	return nil
}

func (s *recordingSender) callCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.calls)
}

// waitForCalls polls callCount briefly — Announce hands work to a background
// worker goroutine, so a test must wait for it rather than asserting
// immediately after the call.
func waitForCalls(t *testing.T, sender *recordingSender, want int) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if sender.callCount() >= want {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %d send(s), got %d", want, sender.callCount())
}

func newTestDispatcher(store *dispatcherFakeStore, sender Sender) *Dispatcher {
	d := &Dispatcher{
		store:       store,
		sender:      sender,
		log:         slog.Default(),
		sendTimeout: time.Second,
		jobs:        make(chan announcement, defaultQueue),
	}
	d.wg.Add(1)
	go d.worker()
	return d
}

func TestDispatcher_AnnounceSendsToEveryActiveChat(t *testing.T) {
	repo := &dispatcherFakeTelegramRepo{chats: []models.TelegramChat{
		{ChatID: 1, Type: "group"},
		{ChatID: 2, Type: "supergroup"},
		{ChatID: 3, Type: "group"},
	}}
	sender := &recordingSender{}
	d := newTestDispatcher(&dispatcherFakeStore{repo: repo}, sender)
	defer d.Close()

	d.Announce("a new league is joinable", "")
	waitForCalls(t, sender, 3)

	got := map[int64]bool{}
	sender.mu.Lock()
	for _, id := range sender.calls {
		got[id] = true
	}
	sender.mu.Unlock()
	for _, want := range []int64{1, 2, 3} {
		if !got[want] {
			t.Errorf("chat %d never received the announcement", want)
		}
	}
}

func TestDispatcher_PrunesChatsTheBotCanNoLongerReach(t *testing.T) {
	repo := &dispatcherFakeTelegramRepo{chats: []models.TelegramChat{
		{ChatID: 1}, {ChatID: 2},
	}}
	sender := &recordingSender{fail: map[int64]error{2: ErrChatGone}}
	d := newTestDispatcher(&dispatcherFakeStore{repo: repo}, sender)
	defer d.Close()

	d.Announce("hello", "")
	waitForCalls(t, sender, 2)

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && len(repo.removedIDs()) == 0 {
		time.Sleep(5 * time.Millisecond)
	}
	removed := repo.removedIDs()
	if len(removed) != 1 || removed[0] != 2 {
		t.Fatalf("removed = %v, want exactly [2]", removed)
	}
}

func TestDispatcher_NonGoneFailureIsNotPruned(t *testing.T) {
	repo := &dispatcherFakeTelegramRepo{chats: []models.TelegramChat{{ChatID: 1}}}
	sender := &recordingSender{fail: map[int64]error{1: errors.New("timeout")}}
	d := newTestDispatcher(&dispatcherFakeStore{repo: repo}, sender)
	defer d.Close()

	d.Announce("hello", "")
	waitForCalls(t, sender, 1)
	time.Sleep(20 * time.Millisecond) // let a wrongful prune have a chance to land

	if removed := repo.removedIDs(); len(removed) != 0 {
		t.Fatalf("removed = %v, a transient failure must not prune the chat", removed)
	}
}

func TestDispatcher_NilDispatcherIsSafe(t *testing.T) {
	var d *Dispatcher
	d.Announce("should not panic", "")
	d.Close()
}

// TestDispatcher_AnnounceAfterCloseDoesNotPanic pins the guard against sending
// on a closed jobs channel: scheduler/main.go defers Close(), and routines()
// explicitly ABANDONS a guarded runner that overruns its shutdown drain
// budget — a goroutine still inside announcePublishedLeague at that point
// would reach Announce after Close() already ran. A plain
// `select { case d.jobs <- text: default: }` does NOT protect that: sending
// on a closed channel panics unconditionally, select or not.
func TestDispatcher_AnnounceAfterCloseDoesNotPanic(t *testing.T) {
	repo := &dispatcherFakeTelegramRepo{}
	sender := &recordingSender{}
	d := newTestDispatcher(&dispatcherFakeStore{repo: repo}, sender)
	d.Close()

	d.Announce("should not panic on a closed channel", "")

	if got := sender.callCount(); got != 0 {
		t.Fatalf("callCount = %d, want 0 (Announce after Close must be a no-op, not delivered)", got)
	}
}

func TestDispatcher_EmptyAudienceIsANoOp(t *testing.T) {
	repo := &dispatcherFakeTelegramRepo{}
	sender := &recordingSender{}
	d := newTestDispatcher(&dispatcherFakeStore{repo: repo}, sender)
	defer d.Close()

	d.Announce("nobody to tell", "")
	time.Sleep(20 * time.Millisecond)

	if sender.callCount() != 0 {
		t.Fatalf("callCount = %d, want 0 (no active chats)", sender.callCount())
	}
}

func TestFromConfig_DormantWithoutABotToken(t *testing.T) {
	if got := FromConfig(config.Telegram{}, nil, nil); got != nil {
		t.Fatalf("FromConfig with no bot token = %v, want nil", got)
	}
}

func TestFromConfig_BuildsADispatcherWhenEnabled(t *testing.T) {
	d := FromConfig(config.Telegram{BotToken: "some-token"}, &dispatcherFakeStore{repo: &dispatcherFakeTelegramRepo{}}, nil)
	if d == nil {
		t.Fatal("FromConfig with a bot token returned nil")
	}
	d.Close()
}

// TestFromConfig_DormantWithoutAStore pins that a nil Store is refused at
// construction, the way push.New's identical nil check does, rather than
// nil-panicking later inside a goroutine on the first job.
func TestFromConfig_DormantWithoutAStore(t *testing.T) {
	if got := FromConfig(config.Telegram{BotToken: "some-token"}, nil, nil); got != nil {
		t.Fatalf("FromConfig with a nil store = %v, want nil", got)
	}
}
