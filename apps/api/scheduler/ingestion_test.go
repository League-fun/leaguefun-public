package main

import (
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func resetIngestion(t *testing.T) {
	t.Helper()
	ingestion.Lock()
	ingestion.through = map[string]time.Time{}
	ingestion.Unlock()
	t.Cleanup(func() {
		ingestion.Lock()
		ingestion.through = map[string]time.Time{}
		ingestion.Unlock()
	})
}

func merkleLeagueEnding(end time.Time, deployment string) models.League {
	merkle := models.SettlementModeMerkle
	return models.League{EnrollmentEnd: end, DeploymentID: deployment, SettlementMode: &merkle}
}

func TestIngestionCoversOnlyAPassStrictlyAfterEnrollmentEnd(t *testing.T) {
	resetIngestion(t)
	end := time.Unix(1_800_000_000, 0)
	league := merkleLeagueEnding(end, "")
	if ingestionCovers(league) {
		t.Fatal("an empty registry covers a league")
	}
	markIngested(baseReader, end.Add(-time.Second))
	if ingestionCovers(league) {
		t.Fatal("a pass before the enrollment end covers the league")
	}
	markIngested(baseReader, end)
	if ingestionCovers(league) {
		t.Fatal("a pass at the enrollment end covers the league; a later slot can share its timestamp")
	}
	markIngested(baseReader, end.Add(time.Second))
	if !ingestionCovers(league) {
		t.Fatal("a pass after the enrollment end does not cover the league")
	}
}

func TestIngestionWatermarkNeverMovesBack(t *testing.T) {
	resetIngestion(t)
	now := time.Unix(1_800_000_000, 0)
	markIngested(baseReader, now)
	markIngested(baseReader, now.Add(-time.Hour))
	if !ingestedThrough(baseReader).Equal(now) {
		t.Fatalf("watermark moved back to %v", ingestedThrough(baseReader))
	}
}

func TestIngestionReadsTheLeaguesOwnReader(t *testing.T) {
	resetIngestion(t)
	previous, previousChains := baseDeploymentID, solanaChains
	t.Cleanup(func() { baseDeploymentID, solanaChains = previous, previousChains })
	base := "base-deployment"
	baseDeploymentID = &base
	solanaChains = map[string]*solanaChain{"solana-deployment": {}}

	end := time.Unix(1_800_000_000, 0)
	markIngested(baseReader, end.Add(time.Hour))
	if !ingestionCovers(merkleLeagueEnding(end, base)) {
		t.Fatal("a Base league does not read the Base watermark")
	}
	if !ingestionCovers(merkleLeagueEnding(end, "")) {
		t.Fatal("a league with no deployment ID does not read the Base watermark")
	}
	solana := models.League{EnrollmentEnd: end, DeploymentID: "solana-deployment"}
	if ingestionCovers(solana) {
		t.Fatal("a Solana league reads the Base watermark")
	}
	markIngested("solana-deployment", end.Add(time.Second))
	if !ingestionCovers(solana) {
		t.Fatal("a Solana league does not read its own deployment's watermark")
	}
	if ingestionCovers(models.League{EnrollmentEnd: end, DeploymentID: "unknown"}) {
		t.Fatal("a league on a deployment with no reader completes")
	}
}

func TestLegacyLeagueWaitsForItsLastJoinVoucher(t *testing.T) {
	resetIngestion(t)
	end := time.Unix(1_800_000_000, 0)
	legacy := models.League{EnrollmentEnd: end}
	markIngested(baseReader, end.Add(legacyJoinWindow))
	if ingestionCovers(legacy) {
		t.Fatal("a legacy league completes while a join voucher can still land")
	}
	markIngested(baseReader, end.Add(legacyJoinWindow+time.Second))
	if !ingestionCovers(legacy) {
		t.Fatal("a legacy league does not complete after its last voucher expires")
	}
}
