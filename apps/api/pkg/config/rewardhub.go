package config

import (
	"fmt"
	"strings"
	"time"
)

// invitesConfigDoc is config.yaml's invites: group.
type invitesConfigDoc struct {
	// SharedFunders lists funding sources that many players share, such as an
	// exchange hot wallet. A shared funder voids no invite reward
	// (docs/DECISIONS.md, 2026-11-21).
	SharedFunders []string `yaml:"shared_funders"`
}

// RepostPollTick is the scheduler's repost poll ticker. Each box ticks at this
// rate, because one Sentry cron monitor serves every environment
// (docs/DECISIONS.md, 2026-11-21).
const RepostPollTick = 15 * time.Minute

// repostConfigDoc is config.yaml's repost: group.
type repostConfigDoc struct {
	// PollInterval is how often the scheduler searches X for a new League.fun
	// post, as a Go duration. It is a whole number of RepostPollTick; empty
	// means one tick (docs/DECISIONS.md, 2026-12-02).
	PollInterval string `yaml:"poll_interval"`
}

// loadRepostPollInterval panics on a value the ticker cannot keep: one
// shorter than the tick, or one that is not a whole number of ticks.
func loadRepostPollInterval(path string, doc repostConfigDoc) time.Duration {
	raw := strings.TrimSpace(doc.PollInterval)
	if raw == "" {
		return RepostPollTick
	}
	d, err := time.ParseDuration(raw)
	if err != nil || d < RepostPollTick || d%RepostPollTick != 0 {
		panic(fmt.Sprintf("config %q: repost.poll_interval %q must be a whole number of %s, at least %s",
			path, raw, RepostPollTick, RepostPollTick))
	}
	return d
}
