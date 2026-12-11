package main

import (
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/schedule"
	"github.com/google/uuid"
)

// plannedMint is one league the broadcast loop is about to create: which job
// asked for it, at which scheduled fire, under which display number and wave.
//
// Every window comes from the fire's own scheduled time rather than from an
// offset applied to a shared wave anchor, so a league's calendar cannot drift
// with the tick that noticed it.
type plannedMint struct {
	job    models.ScheduledJob
	fire   schedule.PlannedFire
	index  int
	waveID uuid.UUID
	coins  []models.CoinID
}

func (m plannedMint) name() string {
	return schedule.LeagueName(m.job.DisplayName, m.index)
}

// entryCents returns the fee in payment-token minor units, which is the scale
// leagues.entry_fee is in and the scale the join voucher charges from.
//
// It is CENTS rather than whole tokens because the round trip through tokens
// truncated: a 199-cent fee became 1 token and went back as 100 cents, so the
// league opened charging half what it was configured to charge.
func (m plannedMint) entryCents() uint {
	return uint(m.job.EntryFeeCents)
}

// sponsorCents is the treasury seed in payment-token minor units, the scale
// leagues.sponsor_amount_usdt is stored in.
//
// CENTS rather than whole tokens, for the reason entryCents is: the round trip
// through tokens truncated. A 50-cent seed became 0 tokens — no seed at all,
// and sponsorRequested recorded the same 0, so the shortfall badge stayed quiet
// about money that was asked for and never arrived.
func (m plannedMint) sponsorCents() uint {
	if m.job.SponsorAmountCents <= 0 {
		return 0
	}
	return uint(m.job.SponsorAmountCents)
}

// sponsorRequested is what the schedule ASKED for, in cents, whatever the
// treasury could cover. createOneTier records this beside the amount it
// applied, so a shortfall stops being invisible (issue #160).
func (m plannedMint) sponsorRequested() uint {
	return m.sponsorCents()
}

// ladder is the prize shape this league pays on, copied at mint so an edit to
// the schedule cannot re-shape a prize somebody already entered for.
func (m plannedMint) ladder() (winnerShareBps, payoutAlphaBps int) {
	return m.job.WinnerShareBps, m.job.PayoutAlphaBps
}

// roundDuration is how often this league plays a round, copied at mint for the
// same reason the ladder is: nextRoundForLeague walks rounds from start_time,
// so a cadence edited mid-league would move matches already played.
func (m plannedMint) roundDuration() int64 {
	return m.job.RoundDurationNs
}

func (m plannedMint) superSubs() bool {
	return m.job.SuperSubs
}

// jobID and fireAt are the structural identity of this mint, and the pair the
// unique index on scheduled_job_fires refuses a replay on.
func (m plannedMint) jobID() *uuid.UUID {
	id := m.job.ID
	return &id
}

func (m plannedMint) fireAt() *time.Time {
	at := m.fire.FireAt
	return &at
}
