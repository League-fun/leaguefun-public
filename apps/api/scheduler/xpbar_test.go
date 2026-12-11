package main

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

type recordingPusher struct {
	mu   sync.Mutex
	sent []models.UserID
}

func (p *recordingPusher) Deliver(t models.NotificationType, recipients []models.UserID, _ []byte) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if t == models.NotifXPAwarded {
		p.sent = append(p.sent, recipients...)
	}
}

func withPusher(t *testing.T) *recordingPusher {
	t.Helper()
	prev := Pusher
	p := &recordingPusher{}
	Pusher = p
	t.Cleanup(func() { Pusher = prev })
	return p
}

// The sweep pushes each notification row the award committed.
func TestRunXPBarPushesEachCommittedNotification(t *testing.T) {
	s := newFakeStore()
	s.barSent = []models.Notification{{UserID: "did:privy:a", Type: models.NotifXPAwarded, Payload: `{"source":"bar","xp":50,"leagues":5}`}}
	p := withPusher(t)
	if err := runXPBar(context.Background(), s, time.Now()); err != nil {
		t.Fatal(err)
	}
	if len(p.sent) != 1 || p.sent[0] != "did:privy:a" {
		t.Errorf("pushed = %v, want did:privy:a", p.sent)
	}
}

// A failed sweep pushes nothing and returns; the next tick retries it.
func TestRunXPBarSurvivesARepoError(t *testing.T) {
	s := newFakeStore()
	s.barErr = errors.New("database is down")
	p := withPusher(t)
	if err := runXPBar(context.Background(), s, time.Now()); err == nil {
		t.Error("runXPBar returned nil, want the repo error")
	}
	if len(p.sent) != 0 {
		t.Errorf("pushed = %v, want nothing", p.sent)
	}
}
