package main

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestMonitorSlug(t *testing.T) {
	cases := map[string]string{
		"reconcile":         "scheduler-reconcile",
		"snapshot_cleanup":  "scheduler-snapshot-cleanup",
		"streak_reminder":   "scheduler-streak-reminder",
		"wallet_resolution": "scheduler-wallet-resolution",
		"league":            "scheduler-league",
	}
	for name, want := range cases {
		if got := monitorSlug(name); got != want {
			t.Errorf("monitorSlug(%q) = %q, want %q", name, got, want)
		}
	}
}

// TestMonitorSlugsMatchProvisioning is the drift guard between this package and
// deploy/sentry/provision.sh.
//
// A cron monitor only means anything if BOTH halves agree on the slug, and the
// two halves live in different languages in different directories. The two ways
// that silently breaks:
//
//   - a new tracked() job with no monitor — it checks in to a slug Sentry has
//     never heard of, which Sentry accepts by implicitly creating an unmonitored
//     monitor, so the job looks covered and is not;
//   - a monitor with no job — nothing ever checks in, so it reports a missed
//     check-in forever and trains everyone to ignore the alerts.
//
// Both are easy to ship, which is why this is a test rather than a comment
// asking people to remember.
func TestMonitorSlugsMatchProvisioning(t *testing.T) {
	script := filepath.Join("..", "..", "..", "deploy", "sentry", "provision.sh")
	raw, err := os.ReadFile(script)
	if err != nil {
		t.Skipf("provisioning script not readable from here (%v) — skipping drift check", err)
	}

	// The MONITORS table is a "|"-delimited heredoc-ish block; the slug is the
	// second field of each line and is the only thing this test needs.
	provisioned := map[string]bool{}
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Split(line, "|")
		if len(fields) < 6 {
			continue
		}
		slug := strings.TrimSpace(fields[1])
		if strings.HasPrefix(slug, "scheduler-") {
			provisioned[slug] = true
		}
	}
	if len(provisioned) == 0 {
		t.Fatal("parsed no scheduler-* slugs out of provision.sh — the MONITORS table format changed and this test needs updating")
	}

	// Every tracked() and trackedErr() call site in this package, plus the league
	// tick, which surfaces its own error and so calls MonitorRunErr directly.
	emitted := map[string]bool{"scheduler-league": true}
	trackedRe := regexp.MustCompile(`tracked(?:Err)?\(s, "([a-z_]+)"`)
	// A settlement loop names its job after its Loop literal.
	loopRe := regexp.MustCompile(`settlementboot\.Loop\{[^}]*\}, "([a-z_]+)"`)
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("reading package dir: %v", err)
	}
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".go") || strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}
		src, err := os.ReadFile(e.Name())
		if err != nil {
			t.Fatalf("reading %s: %v", e.Name(), err)
		}
		for _, m := range trackedRe.FindAllStringSubmatch(string(src), -1) {
			emitted[monitorSlug(m[1])] = true
		}
		for _, m := range loopRe.FindAllStringSubmatch(string(src), -1) {
			emitted[monitorSlug(m[1])] = true
		}
	}

	var missingMonitor, orphanMonitor []string
	for slug := range emitted {
		if !provisioned[slug] {
			missingMonitor = append(missingMonitor, slug)
		}
	}
	for slug := range provisioned {
		if !emitted[slug] {
			orphanMonitor = append(orphanMonitor, slug)
		}
	}
	sort.Strings(missingMonitor)
	sort.Strings(orphanMonitor)

	if len(missingMonitor) > 0 {
		t.Errorf("scheduler jobs with no monitor in deploy/sentry/provision.sh: %v\n"+
			"these check in to a slug nothing watches, so the job LOOKS covered and is not.\n"+
			"add a row to the MONITORS table.", missingMonitor)
	}
	if len(orphanMonitor) > 0 {
		t.Errorf("monitors in deploy/sentry/provision.sh with no scheduler job: %v\n"+
			"nothing ever checks in, so these alert forever and train everyone to ignore alerts.\n"+
			"remove the row, or wire the job.", orphanMonitor)
	}
}

// provisionRows maps each monitor slug in provision.sh to its row's fields.
func provisionRows(t *testing.T) map[string][]string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "deploy", "sentry", "provision.sh"))
	if err != nil {
		t.Fatalf("reading provision.sh: %v", err)
	}
	rows := map[string][]string{}
	for _, line := range strings.Split(string(raw), "\n") {
		if fields := strings.Split(line, "|"); len(fields) >= 6 {
			rows[strings.TrimSpace(fields[1])] = fields
		}
	}
	return rows
}

// checkInterval fails the test when the row's check-in interval is not tick.
func checkInterval(t *testing.T, slug string, fields []string, tick time.Duration) {
	t.Helper()
	units := map[string]time.Duration{"minute": time.Minute, "hour": time.Hour}
	n, err := strconv.Atoi(strings.TrimSpace(fields[2]))
	unit, known := units[strings.TrimSpace(fields[3])]
	if err != nil || !known {
		t.Fatalf("cannot read the %s interval from %q", slug, strings.Join(fields, "|"))
	}
	if got := time.Duration(n) * unit; got != tick {
		t.Errorf("%s monitor expects a check-in every %s, the ticker runs every %s", slug, got, tick)
	}
}

// The monitor's interval is the ticker's. A monitor on a longer interval alerts
// late; on a shorter one it pages on a healthy job.
func TestMintMonitorsMatchTheirTickers(t *testing.T) {
	rows := provisionRows(t)
	for slug, tick := range map[string]time.Duration{
		"scheduler-league":   leagueTickInterval,
		"scheduler-one-shot": oneShotTickInterval,
	} {
		fields, ok := rows[slug]
		if !ok {
			t.Errorf("no %s row in provision.sh", slug)
			continue
		}
		checkInterval(t, slug, fields, tick)
		// A run includes the wait for the other tick's mint batch, so these two
		// rows need the settlement loops' margin and max runtime, not 2|1.
		margin, merr := strconv.Atoi(strings.TrimSpace(fields[4]))
		runtime, rerr := strconv.Atoi(strings.TrimSpace(fields[5]))
		if merr != nil || rerr != nil || margin < 7 || runtime < 5 {
			t.Errorf("%s monitor has margin %q and max runtime %q, want at least 7 and 5", slug, fields[4], fields[5])
		}
	}
}

// The Reward Hub sweeps check in on their own tickers. The repost poll runs at
// one rate on every box, because one monitor serves every environment.
func TestRewardHubMonitorsMatchTheirTickers(t *testing.T) {
	rows := provisionRows(t)
	for slug, tick := range map[string]time.Duration{
		"scheduler-repost-poll": repostPollInterval,
		"scheduler-invite-xp":   inviteXPInterval,
	} {
		fields, ok := rows[slug]
		if !ok {
			t.Errorf("no %s row in provision.sh", slug)
			continue
		}
		checkInterval(t, slug, fields, tick)
	}
}
