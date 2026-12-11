// Package chaindashboarddata defines the database input for chain reports.
package chaindashboarddata

import (
	"context"
	"math/big"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// Store supplies the database records used by one chain dashboard.
type Store interface {
	Snapshot(ctx context.Context, deploymentID string, now time.Time) (Snapshot, error)
}

// Snapshot is the database-backed part of one chain report.
type Snapshot struct {
	Jobs           []models.ScheduledJob
	OpenFailures   []models.ScheduledJobFire
	Sponsored      []SponsoredLeague
	OperationCount uint64
	OpenPrizePool  *big.Int
}

// SponsoredLeague is one league that requested a sponsorship.
type SponsoredLeague struct {
	ID                    string
	Name                  string
	NativeReference       []byte
	ContractLeagueID      *uint64
	SponsorRequestedCents uint
	SponsorAppliedCents   uint
	ParticipantCount      int64
	EnrollmentEnd         time.Time
	EndTime               time.Time
	CancelledAt           *time.Time
}

// IsOpen reports whether the league can still receive sponsorship.
func (league SponsoredLeague) IsOpen(now time.Time) bool {
	return league.CancelledAt == nil && now.Before(league.EnrollmentEnd)
}
