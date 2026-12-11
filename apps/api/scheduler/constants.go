package main

import (
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/telegram"
)

// MatchmakingInterval is the round cadence for a league that carries no
// `round_duration_ns` of its own: every custom league, and every league older
// than that column. A scheduled league gets its cadence from its schedule and
// never reads this (scheduler/matchmaker.go roundInterval).
//
// It comes from each server's own config/config.yaml through
// ApplySchedulerTuning, which main() calls before routines() starts. Consumers
// read it at tick time, never at package-init time, so the override reaches
// every call site. The value here is the fallback used when main() has not
// run, which is every `go test`.
var MatchmakingInterval = 12 * time.Hour

// CoinsCount is not environment-tunable.
const CoinsCount = 200

// schedulerDrainBudget bounds the graceful-shutdown drain: once the loop-control
// context is cancelled, every in-flight guarded runner gets this long to finish
// (an on-chain distributeLeague's Distribute plus WaitMined is the worst case),
// and the same budget bounds the wait for the blockchain-sync goroutine. It sits
// under the scheduler's compose stop_grace_period of 60s so teardown completes
// before Docker escalates to SIGKILL. Not environment-tunable.
const schedulerDrainBudget = 50 * time.Second

// EntryFees is the full set of supported entry-fee tiers, in payment-token units
// on the 2-decimal cents scale. Reference only; the active leagues live in
// ScheduledLeagueDefs.
var EntryFees = [3]uint{10, 20, 50}

// TokenDecimals is the payment token's decimal count, used to scale a league's
// whole-token SponsorAmount into the atomic-unit seed bound into
// voucher.initialPrizepool. Defaults to 6 (USDT) when main() has not run.
var TokenDecimals uint8 = 6

// Pusher is the Web Push fan-out, set once at boot by main() and read by every
// notification emit site in this package.
//
// A package-level var rather than a threaded parameter: the scheduler is a flat
// set of functions driven by tickers and chain-event handlers, and a value fixed
// for the process lifetime does not earn a place in eleven call signatures on
// its way to three call sites.
//
// nil is a valid, complete state: push unconfigured. notifications.deliver skips
// a nil Pusher, so no call site needs a guard.
var Pusher notifications.Pusher

// TelegramBot is the group-announcement fan-out, set once at boot by main() and
// read by announcePublishedLeague, the only emit site, because league_published
// is the only notification this bot repeats into a chat. Same package-level-var
// reasoning as Pusher, and nil is likewise dormant.
var TelegramBot *telegram.Dispatcher

var DiscordBot *discord.Dispatcher

// TelegramWebAppURL is config.yaml's telegram.web_app_url, this deployment's
// public web origin, used only to build the join link inside an announcement.
// Empty skips the send, after MarkAnnounced has claimed the league.
var TelegramWebAppURL = ""

// ApplySchedulerTuning overwrites the tuning vars above from a loaded
// config.SchedulerTuning. main() calls it once, right after
// config.LoadScheduler() and before routines() starts, so the override is visible
// before any tick can fire. It is not called from init(): main() never runs under
// `go test`, so unit tests keep exercising the fallback defaults without a config
// file or APP_ENV on disk.
func ApplySchedulerTuning(t config.SchedulerTuning) {
	MatchmakingInterval = t.MatchmakingInterval
	TokenDecimals = t.TokenDecimals
	cadence = t.Cadence
}

// cadence is how often the payout paths run: the completion ticker and the
// settlement loops.
var cadence = config.DefaultCadence()
