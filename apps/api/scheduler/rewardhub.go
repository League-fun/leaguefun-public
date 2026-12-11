package main

import (
	"context"
	"fmt"
	"slices"
	"strconv"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/xfollow"
)

// The Reward Hub invite and repost sweeps (docs/DECISIONS.md, 2026-11-21).

// repostPollInterval is the repost poll's ticker. Both boxes tick at this
// rate, because a Sentry cron monitor has one schedule for every environment.
// TestRewardHubMonitorsMatchTheirTickers pins the monitor row. A box searches
// only every repost.poll_interval (repostPoller).
const repostPollInterval = config.RepostPollTick

// inviteXPInterval is the invite sweep's ticker.
const inviteXPInterval = 5 * time.Minute

// rewardHubBudget bounds one run, so a stuck lock or a slow vendor cannot
// hold the ticker past its next run.
const rewardHubBudget = 4 * time.Minute

// postSource finds new League.fun posts (xfollow.TwitterAPIIO).
type postSource interface {
	PostsSince(ctx context.Context, handle string, sinceID int64) ([]xfollow.Post, error)
}

// repostPoller runs the paid search once every interval, on a ticker that
// fires every repostPollInterval (docs/DECISIONS.md, 2026-12-02). A tick
// between two good searches checks in ok. A failed search is retried on the
// next tick, as on a box that searches every tick: one blip fails one
// check-in, and the monitor's threshold of two still pages on a lasting
// failure.
type repostPoller struct {
	src      postSource
	interval time.Duration
	now      func() time.Time
	last     time.Time
	failed   bool
	// anchor is the post the search must return, so an empty search cannot
	// pass for "no new post". It is the mark, or, after the marked post was
	// deleted, the newest surviving post at or below the mark. anchorMark is
	// the mark it was taken for; a new mark resets it. It lives in memory, so
	// a restart re-reads the newest page once.
	anchor     int64
	anchorMark int64
}

func newRepostPoller(src postSource, interval time.Duration) *repostPoller {
	return &repostPoller{src: src, interval: interval, now: time.Now}
}

// run is not safe for concurrent use; guardedRunner runs one at a time.
func (p *repostPoller) run(ctx context.Context, s store.Store) error {
	now := p.now()
	// Half a tick of slack, because a ticker fires a little early or late.
	if !p.failed && !p.last.IsZero() && now.Sub(p.last) < p.interval-repostPollInterval/2 {
		return nil
	}
	p.last = now
	err := p.poll(ctx, s)
	p.failed = err != nil
	if err != nil {
		logErrorf("ERROR: %v\n", err)
	}
	return err
}

// poll offers the newest League.fun post to the repost quest. A vendor error,
// an empty page or an older post changes nothing, so the current post stays
// claimable. An error fails the run's monitor check-in.
//
// It searches from one below the anchor, so the anchor comes back with any
// newer post. The vendor bills a minimum of 15 credits per call, so the
// anchor costs nothing extra.
func (p *repostPoller) poll(ctx context.Context, s store.Store) error {
	ctx, cancel := context.WithTimeout(ctx, rewardHubBudget)
	defer cancel()
	mark, err := s.XP().RepostPollMark(ctx)
	if err != nil {
		return fmt.Errorf("repost poll: read mark: %w", err)
	}
	if p.anchorMark != mark {
		p.anchor, p.anchorMark = mark, mark
	}
	since := p.anchor
	if since > 0 {
		since--
	}
	posts, err := p.src.PostsSince(ctx, xfollow.Handle, since)
	if err != nil {
		return fmt.Errorf("repost poll (retried next tick): %w", err)
	}
	// With no anchor, the search has no since_id. The account has posts, so
	// an empty page means the search is blind.
	if p.anchor == 0 && len(posts) == 0 {
		return errBlindSearch
	}
	// A post above the mark shows the search works, and moves the mark.
	newPost := len(posts) > 0 && posts[0].ID > mark
	if p.anchor > 0 && !newPost && !slices.ContainsFunc(posts, func(x xfollow.Post) bool { return x.ID == p.anchor }) {
		if posts, err = p.reanchor(ctx, mark); err != nil {
			return err
		}
	}
	if len(posts) == 0 || posts[0].ID <= mark {
		return nil
	}
	post := posts[0]
	added, err := s.XP().OfferRepostPost(ctx, models.RepostPost{
		TweetID: post.ID, URL: xfollow.StatusURL(xfollow.Handle, post.ID),
	})
	if err != nil {
		return fmt.Errorf("repost poll: record post %d: %w", post.ID, err)
	}
	if added {
		logf("Repost quest: new post %s\n", strconv.FormatInt(post.ID, 10))
	}
	return nil
}

// errBlindSearch fails the run, so the cron monitor pages while the poll
// cannot see new posts: the search is broken, or the account is hidden from
// it.
var errBlindSearch = fmt.Errorf("repost poll: the search returns no %s post; the poll cannot see new posts", xfollow.Handle)

// reanchor runs when the search did not return the anchor. It reads the
// newest page, at most 20 posts. An empty page, or a page that holds the
// anchor, fails the run. Otherwise the anchor was deleted, and the newest
// surviving post at or below the mark becomes the anchor.
func (p *repostPoller) reanchor(ctx context.Context, mark int64) ([]xfollow.Post, error) {
	posts, err := p.src.PostsSince(ctx, xfollow.Handle, 0)
	if err != nil {
		return nil, fmt.Errorf("repost poll (retried next tick): %w", err)
	}
	if len(posts) == 0 {
		return nil, errBlindSearch
	}
	// The page holds the anchor that the since_id search missed: that search
	// is broken. The run fails, so the cron monitor pages. Until the search
	// recovers, each tick retries and also bills this page.
	if slices.ContainsFunc(posts, func(x xfollow.Post) bool { return x.ID == p.anchor }) {
		return nil, fmt.Errorf("repost poll: the since_id search missed post %d, which the plain search returns", p.anchor)
	}
	// With no post at or below the mark, every post on the page is new, and
	// recording the newest moves the mark and resets the anchor. The old
	// anchor stays until then: an anchor of 0 would skip this check, and a
	// failed write keeps the mark.
	for _, x := range posts {
		if x.ID <= mark {
			logf("Repost poll: post %d is gone; the search now checks for post %d\n", p.anchor, x.ID)
			p.anchor = x.ID
			break
		}
	}
	return posts, nil
}

// runInviteXP pays the invite rewards that are due. It reports invites that
// stay pending past store.InvitePendingAlert in one message with a fixed
// fingerprint, so a stalled KPI reporter makes one Sentry issue, not one per
// invite.
func runInviteXP(ctx context.Context, s store.Store, sharedFunders map[string]bool, now time.Time) error {
	ctx, cancel := context.WithTimeout(ctx, rewardHubBudget)
	defer cancel()
	res, err := s.XP().AwardInviteXP(ctx, store.InviteSweep{Now: now, SharedFunders: sharedFunders})
	for _, n := range res.Sent {
		notifications.Deliver(Pusher, n)
	}
	if err != nil {
		err = fmt.Errorf("invite XP sweep (retried next tick): %w", err)
		logErrorf("ERROR: %v\n", err)
		return err
	}
	if res.StalePending > 0 {
		dailyWarnings.Warn(ctx,
			fmt.Sprintf("invite XP: %d invites pending for more than %s; the KPI reporter has not covered them", res.StalePending, store.InvitePendingAlert),
			[]string{"invite_xp_pending"}, nil)
	}
	return nil
}
