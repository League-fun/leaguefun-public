package main

import (
	"sync"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// baseReader keys the Base indexer's watermark. The Base reader serves every
// league that is not on a Solana deployment, including a league whose
// deployment ID predates registration.
const baseReader = "base"

// legacyJoinWindow is how long a legacy Base join voucher stays valid. Those
// vouchers are not capped at the enrollment end, so a join can land that much
// later. main sets it from the gateway configuration.
var legacyJoinWindow = 5 * time.Minute

// ingestion holds, per reader, the chain time through which a finished read
// pass has applied every event. It starts empty at boot, so no league
// completes before each of its readers has finished one pass.
var ingestion = struct {
	sync.Mutex
	through map[string]time.Time
}{through: map[string]time.Time{}}

func markIngested(reader string, through time.Time) {
	ingestion.Lock()
	defer ingestion.Unlock()
	if through.After(ingestion.through[reader]) {
		ingestion.through[reader] = through
	}
}

func ingestedThrough(reader string) time.Time {
	ingestion.Lock()
	defer ingestion.Unlock()
	return ingestion.through[reader]
}

// joinReader is the reader that applies a league's joins.
func joinReader(league models.League) string {
	if league.DeploymentID == "" || (baseDeploymentID != nil && league.DeploymentID == *baseDeploymentID) {
		return baseReader
	}
	return league.DeploymentID
}

// ingestionCovers reports whether the league's reader has applied every join.
// A Merkle or Solana join voucher expires at the enrollment end, so a pass
// through a later chain time has seen them all. The time must be strictly
// later, because consecutive Solana slots can share one timestamp.
func ingestionCovers(league models.League) bool {
	lastJoin := league.EnrollmentEnd
	if !settlesByMerkle(league) {
		lastJoin = lastJoin.Add(legacyJoinWindow)
	}
	return ingestedThrough(joinReader(league)).After(lastJoin)
}
