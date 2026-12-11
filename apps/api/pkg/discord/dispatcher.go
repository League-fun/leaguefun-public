package discord

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

type Sender interface {
	PostMessage(ctx context.Context, channelID string, msg Message) (string, error)
}

type postJob struct {
	leagueID models.LeagueID
	kind     string
	round    int
	channel  string
	message  Message
}

type Dispatcher struct {
	sender Sender
	posts  store.DiscordPostRepo
	log    *slog.Logger
	jobs   chan postJob
	wg     sync.WaitGroup

	mu        sync.Mutex
	closed    bool
	closeOnce sync.Once
}

const (
	discordQueueSize   = 16
	discordSendTimeout = 10 * time.Second
)

func NewDispatcher(sender Sender, posts store.DiscordPostRepo, log *slog.Logger) *Dispatcher {
	if sender == nil || posts == nil {
		return nil
	}
	if log == nil {
		log = slog.Default()
	}
	d := &Dispatcher{sender: sender, posts: posts, log: log, jobs: make(chan postJob, discordQueueSize)}
	d.wg.Add(1)
	go d.worker()
	return d
}

func (d *Dispatcher) Post(leagueID models.LeagueID, kind string, round int, channelID string, msg Message) {
	if d == nil || channelID == "" {
		return
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return
	}
	job := postJob{leagueID: leagueID, kind: kind, round: round, channel: channelID, message: msg}
	select {
	case d.jobs <- job:
	default:
		d.log.Warn("discord queue full, dropping post", "league_id", leagueID, "kind", kind, "round", round)
	}
}

func (d *Dispatcher) Close() {
	if d == nil {
		return
	}
	d.closeOnce.Do(func() {
		d.mu.Lock()
		d.closed = true
		close(d.jobs)
		d.mu.Unlock()
		d.wg.Wait()
	})
}

func (d *Dispatcher) worker() {
	defer d.wg.Done()
	for job := range d.jobs {
		d.run(job)
	}
}

func (d *Dispatcher) run(job postJob) {
	ctx, cancel := context.WithTimeout(context.Background(), discordSendTimeout)
	defer cancel()
	fresh, err := d.posts.Claim(ctx, job.leagueID, job.kind, job.round)
	if err != nil {
		d.log.Warn("discord post claim failed", "league_id", job.leagueID, "kind", job.kind, "round", job.round, "err", err)
		return
	}
	if !fresh {
		return
	}
	if job.message.Skip {
		return
	}
	messageID, err := d.sender.PostMessage(ctx, job.channel, job.message)
	if err != nil {
		if errors.Is(err, ErrForbidden) {
			d.log.Error("discord post forbidden", "league_id", job.leagueID, "channel_id", job.channel, "kind", job.kind, "round", job.round)
			return
		}
		if errors.Is(err, ErrGone) {
			d.log.Warn("discord channel gone", "league_id", job.leagueID, "kind", job.kind, "round", job.round)
			return
		}
		d.log.Warn("discord post failed", "league_id", job.leagueID, "kind", job.kind, "round", job.round, "err", err)
		return
	}
	if err := d.posts.SetMessageID(ctx, job.leagueID, job.kind, job.round, messageID); err != nil {
		d.log.Warn("discord message id save failed", "league_id", job.leagueID, "kind", job.kind, "round", job.round, "err", err)
	}
}
