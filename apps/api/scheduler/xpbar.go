package main

import (
	"context"
	"fmt"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// xpBarBudget bounds one sweep, so a stuck user-row lock cannot hold the
// ticker past its next run.
const xpBarBudget = 4 * time.Minute

// runXPBar pays the paid-league bar on its own ticker, apart from league
// finalization, so a bar award can never delay a prize publish. Each run pays
// every milestone that is due, so a failed run is caught up by the next one.
// The error fails the run's monitor check-in.
func runXPBar(ctx context.Context, s store.Store, now time.Time) error {
	ctx, cancel := context.WithTimeout(ctx, xpBarBudget)
	defer cancel()
	sent, err := s.XP().AwardBarMilestones(ctx, now.Add(-models.BarLookback))
	if err != nil {
		err = fmt.Errorf("paid-league bar sweep (retried next tick): %w", err)
		logErrorf("ERROR: %v\n", err)
		return err
	}
	for _, n := range sent {
		notifications.Deliver(Pusher, n)
	}
	return nil
}
