package main

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/signerhealth"
	"github.com/ethereum/go-ethereum/common"
)

// signerHealthInterval is short against the incident it answers: the signer
// went from a full wave to none in one hour (issue #244).
const signerHealthInterval = 5 * time.Minute

// alertFunc is errtrack.CaptureMessageWithFingerprint, a seam for tests.
type alertFunc func(ctx context.Context, msg string, fingerprint []string, tags map[string]string)

// checkSignerHealth logs the signer's runway on every pass and alerts while it
// is below a threshold. It logs at Info: the Error forwarder would add a second
// Sentry event, grouped on text that changes every pass.
//
// It returns an error only when it cannot read the runway. A low runway is not
// a failed run, because the alert below already reports it.
func checkSignerHealth(ctx context.Context, r signerhealth.Reader, signer common.Address, t signerhealth.Thresholds, alert alertFunc) error {
	report, err := signerhealth.Read(ctx, r, signer, t)
	if err != nil {
		logErrorf("ERROR: signer health: %v\n", err)
		return fmt.Errorf("signer health: %w", err)
	}
	msg := fmt.Sprintf("signer %s holds %s wei at gas price %s wei and covers %s more operations (%s)",
		signer.Hex(), report.Balance, report.GasPrice, runwayText(report.Min), runwaysText(report.Runways))
	if report.Level == signerhealth.OK {
		logf("signer health: %s\n", msg)
		return nil
	}
	msg = fmt.Sprintf("%s: %s; fund the signer, or league creation and payouts stop (warn below %d, critical below %d)",
		strings.ToUpper(string(report.Level)), msg, t.Warn, t.Critical)
	logf("%s\n", msg)
	// One Sentry issue per level, whatever the figures; provision.sh pages on the tags.
	alert(ctx, msg, []string{"signer-health", string(report.Level)},
		map[string]string{"logger": "signer-health", "signer_level": string(report.Level)})
	return nil
}

func runwayText(count uint64) string {
	if count == signerhealth.Unbounded {
		return "unbounded"
	}
	return strconv.FormatUint(count, 10)
}

func runwaysText(runways []signerhealth.Runway) string {
	parts := make([]string, 0, len(runways))
	for _, r := range runways {
		parts = append(parts, r.Operation.Name+" "+runwayText(r.Count))
	}
	return strings.Join(parts, ", ")
}
