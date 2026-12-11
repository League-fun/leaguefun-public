package discord

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/google/uuid"
)

type memoryPostRepo struct {
	mu      sync.Mutex
	claimed map[string]bool
	ids     map[string]string
}

func newMemoryPostRepo() *memoryPostRepo {
	return &memoryPostRepo{claimed: map[string]bool{}, ids: map[string]string{}}
}

func postKey(leagueID models.LeagueID, kind string, round int) string {
	return leagueID.String() + ":" + kind + ":" + string(rune(round))
}

func (r *memoryPostRepo) Claim(_ context.Context, leagueID models.LeagueID, kind string, round int) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	key := postKey(leagueID, kind, round)
	if r.claimed[key] {
		return false, nil
	}
	r.claimed[key] = true
	return true, nil
}

func (r *memoryPostRepo) SetMessageID(_ context.Context, leagueID models.LeagueID, kind string, round int, messageID string) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.ids[postKey(leagueID, kind, round)] = messageID
	return nil
}

type recordingSender struct {
	mu       sync.Mutex
	messages []Message
	failNext error
}

func (s *recordingSender) PostMessage(_ context.Context, _ string, msg Message) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failNext != nil {
		err := s.failNext
		s.failNext = nil
		return "", err
	}
	s.messages = append(s.messages, msg)
	return "message-id", nil
}

func quietLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func TestDispatcherSecondPostForSameKeySendsNothing(t *testing.T) {
	repo := newMemoryPostRepo()
	sender := &recordingSender{}
	d := NewDispatcher(sender, repo, quietLogger())
	id := models.LeagueID(uuid.New())
	d.Post(id, "card", 0, "channel", Message{Content: "first"})
	d.Post(id, "card", 0, "channel", Message{Content: "second"})
	d.Close()

	if len(sender.messages) != 1 || sender.messages[0].Content != "first" {
		t.Fatalf("messages = %+v, want only the first post", sender.messages)
	}
}

func TestDispatcherRestartAfterClaimDoesNotSend(t *testing.T) {
	repo := newMemoryPostRepo()
	id := models.LeagueID(uuid.New())
	if fresh, err := repo.Claim(context.Background(), id, "result", 0); err != nil || !fresh {
		t.Fatalf("preclaim = %v, %v", fresh, err)
	}
	sender := &recordingSender{}
	d := NewDispatcher(sender, repo, quietLogger())
	d.Post(id, "result", 0, "channel", Message{Content: "after restart"})
	d.Close()

	if len(sender.messages) != 0 {
		t.Fatalf("messages = %+v, want none after a persisted claim", sender.messages)
	}
}

func TestDispatcherGoneDoesNotStopLaterPosts(t *testing.T) {
	repo := newMemoryPostRepo()
	sender := &recordingSender{failNext: ErrGone}
	d := NewDispatcher(sender, repo, quietLogger())
	d.Post(models.LeagueID(uuid.New()), "card", 0, "gone", Message{Content: "gone"})
	d.Post(models.LeagueID(uuid.New()), "card", 0, "live", Message{Content: "live"})
	d.Close()

	if len(sender.messages) != 1 || sender.messages[0].Content != "live" {
		t.Fatalf("messages = %+v, want the later post", sender.messages)
	}
	if !errors.Is(sender.failNext, nil) {
		t.Fatal("the injected ErrGone was not consumed")
	}
}

func TestDispatcherForbiddenLogsErrorWithLeagueAndChannel(t *testing.T) {
	repo := newMemoryPostRepo()
	sender := &recordingSender{failNext: ErrForbidden}
	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	d := NewDispatcher(sender, repo, logger)
	id := models.LeagueID(uuid.New())
	d.Post(id, "card", 0, "blocked-channel", Message{Content: "blocked"})
	d.Close()
	line := logs.String()
	if !strings.Contains(line, "level=ERROR") || !strings.Contains(line, "league_id="+id.String()) || !strings.Contains(line, "channel_id=blocked-channel") {
		t.Fatalf("log = %q", line)
	}
}

func TestDispatcherSkippedPostKeepsClaim(t *testing.T) {
	repo := newMemoryPostRepo()
	sender := &recordingSender{}
	id := models.LeagueID(uuid.New())
	d := NewDispatcher(sender, repo, quietLogger())
	d.Post(id, "card", 0, "channel", Message{Skip: true})
	d.Close()

	restarted := NewDispatcher(sender, repo, quietLogger())
	restarted.Post(id, "card", 0, "channel", Message{Content: "late"})
	restarted.Close()
	if len(sender.messages) != 0 {
		t.Fatalf("messages = %+v, want the skipped post's claim to survive", sender.messages)
	}
}
