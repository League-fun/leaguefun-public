package schedule

import (
	"context"
	"fmt"

	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// legacySeasonToken is the season suffix some rows carry and some do not. It is
// read at seed time and at migration time, and never again: the engine keys on
// (job_id, fire_at). See docs/DECISIONS.md, 2026-09-09, on supporting these
// names as data and never as identity.
const legacySeasonToken = " '26"

// LeagueName renders a scheduled league's name: "Degen Summer - #7".
//
// One function, because two would drift and the number is parsed back out
// of the string by a trailing-digit regex in both Go and SQL. The number is
// not zero-padded and has to stay at the end.
func LeagueName(displayName string, index int) string {
	return fmt.Sprintf("%s - #%d", displayName, index)
}

// SeedNextIndex returns the "#N" a job mints next.
//
// It reads the maximum across BOTH name prefixes. Reading one returns 0 for a
// league that was renamed, which mints "#1" beside an existing "#92" with no
// UNIQUE violation, because the full strings differ. That is issue #217.
func SeedNextIndex(ctx context.Context, s store.Store, displayName string) (int, error) {
	max := 0
	for _, prefix := range []string{
		displayName + " - #",
		displayName + legacySeasonToken + " - #",
	} {
		n, err := s.League().GetMaxScheduledIndex(ctx, prefix)
		if err != nil {
			return 0, fmt.Errorf("seed %q: %w", displayName, err)
		}
		if n > max {
			max = n
		}
	}
	return max + 1, nil
}
