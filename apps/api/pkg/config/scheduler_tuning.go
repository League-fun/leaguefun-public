package config

import (
	"fmt"
	"time"
)

// SchedulerTuning holds the scheduler values that differ per environment.
//
// It is down to two. Everything else a scheduled league needs is a column on
// `scheduled_jobs`, which the operator owns through /admin/schedules: the
// calendar, the enrollment and league windows, the round cadence, the entry
// fee, the sponsor seed, the prize ladder and the coin pool.
//
// LoadConfig populates it from config/config.yaml alongside AppConfig, in one
// read and one unmarshal; it is a separate type for readability at call sites.
type SchedulerTuning struct {
	// MatchmakingInterval is the round cadence for a league that carries no
	// `round_duration_ns` of its own: a custom league, or one older than that
	// column. A scheduled league reads its schedule's cadence instead.
	MatchmakingInterval time.Duration
	// TokenDecimals is the payment token's decimal count, used to convert a
	// schedule's sponsor amount into the atomic-unit seed bound into
	// voucher.initialPrizepool. It mirrors AppConfig.TokenDecimals (default 6)
	// so the create loop scales the seed without a second config view.
	TokenDecimals uint8
	// Cadence is how often the payout paths run.
	Cadence Cadence
}

// Cadence is how often the scheduler pays out. The defaults are production's.
// dev.scheduler_cadence shortens them so the local stack's suites do not wait
// on a ten-minute tick.
type Cadence struct {
	// Completion: ended leagues get their leaderboard, then their payout or
	// Base prize list.
	Completion time.Duration
	// RefundLoop: cancelled Base Merkle leagues publish their refund list.
	RefundLoop time.Duration
	// SolanaLoop: each Solana deployment reads events and settles.
	SolanaLoop time.Duration
	// Offsite: published lists are copied to the prize-file store.
	Offsite time.Duration
	// MaxBackoff caps the retry delay of a failing settlement loop.
	MaxBackoff time.Duration
}

// DefaultCadence is production's cadence.
func DefaultCadence() Cadence {
	return Cadence{
		Completion: 10 * time.Minute,
		RefundLoop: 30 * time.Second,
		SolanaLoop: 10 * time.Second,
		Offsite:    time.Minute,
		MaxBackoff: 5 * time.Minute,
	}
}

// cadenceDoc is dev.scheduler_cadence. An empty field keeps the default.
type cadenceDoc struct {
	Completion string `yaml:"completion"`
	RefundLoop string `yaml:"refund_loop"`
	SolanaLoop string `yaml:"solana_loop"`
	Offsite    string `yaml:"offsite"`
	MaxBackoff string `yaml:"max_backoff"`
}

// parseCadence applies dev.scheduler_cadence over the defaults, and reports
// whether any field was set.
func parseCadence(path string, doc cadenceDoc) (Cadence, bool) {
	cadence := DefaultCadence()
	set := false
	for _, field := range []struct {
		name   string
		value  string
		target *time.Duration
	}{
		{"completion", doc.Completion, &cadence.Completion},
		{"refund_loop", doc.RefundLoop, &cadence.RefundLoop},
		{"solana_loop", doc.SolanaLoop, &cadence.SolanaLoop},
		{"offsite", doc.Offsite, &cadence.Offsite},
		{"max_backoff", doc.MaxBackoff, &cadence.MaxBackoff},
	} {
		if field.value == "" {
			continue
		}
		*field.target = mustParseTuningDuration(path, "dev.scheduler_cadence."+field.name, field.value)
		set = true
	}
	return cadence, set
}

// mustParseTuningDuration parses a tuning duration such as "4h", panicking on
// an unparseable or non-positive value rather than defaulting at boot.
func mustParseTuningDuration(path, field, value string) time.Duration {
	d, err := time.ParseDuration(value)
	if err != nil {
		panic(fmt.Sprintf("config %q: invalid %s %q: %v", path, field, value, err))
	}
	if d <= 0 {
		panic(fmt.Sprintf("config %q: %s must be positive, got %q", path, field, value))
	}
	return d
}
