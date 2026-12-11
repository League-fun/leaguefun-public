package main

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/xfollow"
)

type rhSchedStore struct {
	store.Store
	xp *rhSchedXP
}

func (s rhSchedStore) XP() store.XPRepo { return s.xp }

type rhSchedXP struct {
	store.XPRepo
	offered []models.RepostPost
	mark    int64
	markErr error
	sweep   store.InviteSweepResult
	err     error
}

func (r *rhSchedXP) OfferRepostPost(_ context.Context, p models.RepostPost) (bool, error) {
	r.offered = append(r.offered, p)
	return true, r.err
}

func (r *rhSchedXP) RepostPollMark(context.Context) (int64, error) {
	return r.mark, r.markErr
}

func (r *rhSchedXP) AwardInviteXP(context.Context, store.InviteSweep) (store.InviteSweepResult, error) {
	return r.sweep, r.err
}

// fakePosts answers each search like the vendor: the posts above since,
// newest first.
type fakePosts struct {
	all   []xfollow.Post
	err   error
	since []int64
}

func (f *fakePosts) PostsSince(_ context.Context, _ string, since int64) ([]xfollow.Post, error) {
	f.since = append(f.since, since)
	if f.err != nil {
		return nil, f.err
	}
	var out []xfollow.Post
	for _, p := range f.all {
		if p.ID > since {
			out = append(out, p)
		}
	}
	return out, nil
}

// racyPosts answers the first search with first and every later one with
// then, as when a post lands between two searches.
type racyPosts struct {
	first, then []xfollow.Post
	n           int
}

func (r *racyPosts) PostsSince(context.Context, string, int64) ([]xfollow.Post, error) {
	r.n++
	if r.n == 1 {
		return r.first, nil
	}
	return r.then, nil
}

func posts(ids ...int64) []xfollow.Post {
	out := make([]xfollow.Post, len(ids))
	for i, id := range ids {
		out[i] = xfollow.Post{ID: id}
	}
	return out
}

func TestRepostPoll(t *testing.T) {
	const mark = int64(1891234567890123400)
	const newer = int64(1891234567890123456)
	for _, tc := range []struct {
		name      string
		mark      int64
		all       []xfollow.Post
		err       error
		wantSince []int64
		offer     int64
		wantErr   bool
	}{
		// The search starts one below the mark, so the marked post comes
		// back with the new one.
		{"new post", mark, posts(newer, mark, mark-50), nil, []int64{mark - 1}, newer, false},
		{"no mark reads the newest page", 0, posts(7), nil, []int64{0}, 7, false},
		// With no mark, an empty newest page is a blind search too.
		{"no mark, search finds no post", 0, nil, nil, []int64{0}, 0, true},
		{"only the marked post", mark, posts(mark, mark-50), nil, []int64{mark - 1}, 0, false},
		// The marked post is deleted: one read of the newest page finds the
		// search working, and offers nothing older.
		{"marked post deleted", mark, posts(mark - 50), nil, []int64{mark - 1, 0}, 0, false},
		{"marked post deleted, newer post", mark, posts(newer, mark-50), nil, []int64{mark - 1}, newer, false},
		// The search finds nothing at all: the poll is blind, so the run
		// fails and the cron monitor pages.
		{"search finds no post", mark, nil, nil, []int64{mark - 1, 0}, 0, true},
		{"vendor error", mark, nil, errors.New("402 credits"), []int64{mark - 1}, 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			xp := &rhSchedXP{mark: tc.mark}
			src := &fakePosts{all: tc.all, err: tc.err}
			err := newRepostPoller(src, repostPollInterval).poll(context.Background(), rhSchedStore{xp: xp})
			if (err != nil) != tc.wantErr {
				t.Fatalf("err = %v", err)
			}
			if !slices.Equal(src.since, tc.wantSince) {
				t.Fatalf("since = %v, want %v", src.since, tc.wantSince)
			}
			if tc.offer == 0 {
				if len(xp.offered) != 0 {
					t.Fatalf("offered = %+v, want none", xp.offered)
				}
				return
			}
			if len(xp.offered) != 1 || xp.offered[0].TweetID != tc.offer ||
				xp.offered[0].URL != xfollow.StatusURL(xfollow.Handle, tc.offer) {
				t.Fatalf("offered = %+v, want %d", xp.offered, tc.offer)
			}
		})
	}

	// The since_id search misses the marked post, and the plain search
	// returns it: the since_id search is broken. The run fails instead of
	// reading a full page on every poll.
	xp := &rhSchedXP{mark: mark}
	racy := &racyPosts{first: nil, then: posts(mark, mark-50)}
	if err := newRepostPoller(racy, repostPollInterval).poll(context.Background(), rhSchedStore{xp: xp}); err == nil {
		t.Fatal("a broken since_id search passed")
	}

	// A mark the store cannot read stops the run before the paid call.
	xp = &rhSchedXP{markErr: errors.New("db down")}
	src := &fakePosts{}
	if err := newRepostPoller(src, repostPollInterval).poll(context.Background(), rhSchedStore{xp: xp}); err == nil || len(src.since) != 0 {
		t.Fatalf("mark error: err %v, searches %v", err, src.since)
	}
}

// After the marked post is deleted, the poll checks for the newest surviving
// post instead. It reads the newest page once, then pays the 15-credit
// minimum again. A later blind search still fails the run.
func TestRepostPollAnchorsOnASurvivingPost(t *testing.T) {
	const mark, older = int64(900), int64(800)
	xp := &rhSchedXP{mark: mark}
	src := &fakePosts{all: posts(older, 700)}
	p := newRepostPoller(src, repostPollInterval)
	s := rhSchedStore{xp: xp}
	for range 2 {
		if err := p.poll(context.Background(), s); err != nil {
			t.Fatal(err)
		}
	}
	if want := []int64{mark - 1, 0, older - 1}; !slices.Equal(src.since, want) {
		t.Fatalf("since = %v, want %v", src.since, want)
	}
	src.all = nil
	if err := p.poll(context.Background(), s); err == nil {
		t.Fatal("a blind search after a deleted post passed")
	}
	// A new post lands between the two searches and its write fails: the
	// anchor stays, so the next blind search still fails the run.
	src.all = posts(older, 700)
	if err := p.poll(context.Background(), s); err != nil {
		t.Fatal(err)
	}
	racy := &racyPosts{first: nil, then: posts(1000)}
	p.src, xp.err = racy, errors.New("db down")
	if err := p.poll(context.Background(), s); err == nil {
		t.Fatal("a failed write passed")
	}
	if p.anchor != older {
		t.Fatalf("anchor = %d after a failed write, want %d", p.anchor, older)
	}
	p.src, xp.err, xp.offered = src, nil, nil
	src.all = nil
	if err := p.poll(context.Background(), s); err == nil {
		t.Fatal("a blind search after a failed write passed")
	}
	// A new mark resets the anchor.
	src.all, src.since, xp.mark = posts(950, older), nil, 950
	if err := p.poll(context.Background(), s); err != nil || !slices.Equal(src.since, []int64{949}) {
		t.Fatalf("err %v, since %v", err, src.since)
	}
}

// An hourly box searches on every fourth tick. A failed search is retried on
// the next tick, so one blip fails one check-in and the monitor (threshold 2)
// does not page; a lasting failure fails every check-in.
func TestRepostPollerSearchesOncePerInterval(t *testing.T) {
	xp := &rhSchedXP{mark: 5}
	src := &fakePosts{all: posts(5)}
	p := newRepostPoller(src, time.Hour)
	at := time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC)
	p.now = func() time.Time { return at }
	s := rhSchedStore{xp: xp}
	tick := func() error {
		err := p.run(context.Background(), s)
		at = at.Add(repostPollInterval)
		return err
	}

	for i := range 4 {
		if err := tick(); err != nil {
			t.Fatalf("tick %d: %v", i, err)
		}
	}
	if len(src.since) != 1 {
		t.Fatalf("searches = %d in the first hour, want 1", len(src.since))
	}

	// The fifth tick fires a second early and still searches. It fails.
	at = at.Add(-time.Second)
	src.err = errors.New("503")
	if err := tick(); err == nil || len(src.since) != 2 {
		t.Fatalf("second search: err %v, searches %d", err, len(src.since))
	}
	// The next tick retries; a lasting failure fails it too.
	if err := tick(); err == nil || len(src.since) != 3 {
		t.Fatalf("retry: err %v, searches %d", err, len(src.since))
	}
	// A good retry restarts the hour.
	src.err = nil
	if err := tick(); err != nil || len(src.since) != 4 {
		t.Fatalf("good retry: err %v, searches %d", err, len(src.since))
	}
	if err := tick(); err != nil || len(src.since) != 4 {
		t.Fatalf("tick after a good search: err %v, searches %d", err, len(src.since))
	}

	// A box on the tick's own interval searches on every tick.
	every := newRepostPoller(src, repostPollInterval)
	every.now = p.now
	for range 3 {
		_ = every.run(context.Background(), s)
		at = at.Add(repostPollInterval)
	}
	if len(src.since) != 7 {
		t.Fatalf("searches = %d, want 7", len(src.since))
	}
}

// The sweep pushes what it committed, also when a later step failed.
func TestRunInviteXPPushesCommittedRows(t *testing.T) {
	xp := &rhSchedXP{
		sweep: store.InviteSweepResult{Sent: []models.Notification{{UserID: "did:privy:inviter", Type: models.NotifXPAwarded}}},
		err:   errors.New("lock timeout"),
	}
	p := withPusher(t)
	if err := runInviteXP(context.Background(), rhSchedStore{xp: xp}, nil, time.Now()); err == nil {
		t.Fatal("want the sweep error")
	}
	if len(p.sent) != 1 || p.sent[0] != "did:privy:inviter" {
		t.Fatalf("pushed = %v", p.sent)
	}
}
