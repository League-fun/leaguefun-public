package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// These tests run deploy/sentry/provision.sh against a fake Sentry. A cron
// monitor or an uptime check notifies somebody only when its detector is in a
// workflow, and no Sentry screen shows a detector that is in none. The fake
// records each write, so a test can read the workflow that the script sends.

const (
	sentryOrgPath  = "/api/0/organizations/leaguefun/"
	sentryPageSize = 5
)

var sentryProjectIDs = map[string]string{"league": "11", "docs": "12", "admin": "13", "backend": "14"}

type sentryWrite struct {
	Method string
	Path   string
	Body   map[string]any
}

type fakeSentry struct {
	mu        sync.Mutex
	monitors  map[string]bool
	detectors []map[string]any
	workflows []map[string]any
	uptime    []map[string]any
	writes    []sentryWrite
	nextID    int
}

// newFakeSentry mirrors the org on 2026-11-16: the workflows that Sentry
// migrated have bare names, and no cron or uptime detector has a workflow.
// Each uptime check has an environment, except the one that Sentry detected by
// itself. missingMonitor is the one MONITORS row that the org does not have.
func newFakeSentry(t *testing.T, missingMonitor string) *fakeSentry {
	t.Helper()
	f := &fakeSentry{monitors: map[string]bool{}, nextID: 1000}
	f.detectors = append(f.detectors, map[string]any{"id": "100", "type": "issue_stream", "projectId": nil})
	for _, slug := range []string{"league", "docs", "admin", "backend"} {
		id := sentryProjectIDs[slug]
		f.detectors = append(f.detectors,
			map[string]any{"id": "1" + id + "0", "type": "error", "projectId": id},
			map[string]any{"id": "1" + id + "1", "type": "issue_stream", "projectId": id})
	}
	for name, slug := range provisionedMonitors(t) {
		if slug != missingMonitor {
			f.addMonitor(name, slug)
		}
	}
	for _, u := range sentryUptimeChecks {
		f.addUptime(u.name, u.url, u.env)
	}
	for i, name := range []string{
		"Backend regression", "Backend error spike >50/h", "League error spike >100/h", "League regression",
		"New admin issue", "Docs error spike >25/h", "New backend issue",
	} {
		f.workflows = append(f.workflows, map[string]any{
			"id": strconv.Itoa(500 + i), "name": name, "environment": nil, "detectorIds": []any{"1141"},
		})
	}
	return f
}

func (f *fakeSentry) id() string {
	f.nextID++
	return strconv.Itoa(f.nextID)
}

func (f *fakeSentry) addMonitor(name, slug string) {
	f.monitors[slug] = true
	f.detectors = append(f.detectors, map[string]any{
		"id": f.id(), "type": "monitor_check_in_failure", "name": name, "projectId": "14",
		"dataSources": []any{map[string]any{"type": "cron_monitor", "queryObj": map[string]any{"slug": slug}}},
	})
}

// sentryUptimeChecks are the uptime checks of the org on 2026-12-01. The
// testnet hosts are the TEST_* repository variables.
var sentryUptimeChecks = []struct{ name, url, env string }{
	{"league.fun", "https://league.fun", "mainnet"},
	{"API /healthz", "https://api.league.fun/healthz", "mainnet"},
	{"admin.league.fun", "https://admin.league.fun", "mainnet"},
	{"docs.league.fun", "https://docs.league.fun", "mainnet"},
	{"Uptime Monitoring for https://league.fun", "https://league.fun", ""},
	{"league.fun (testnet)", "https://test.league.fun", "testnet"},
	{"API /healthz (testnet)", "https://test-api.league.fun/healthz", "testnet"},
	{"admin.league.fun (testnet)", "https://test-admin.league.fun", "testnet"},
	{"docs.league.fun (testnet)", "https://docs-test.league.fun", "testnet"},
}

// testnetEnv is what provision-sentry.yml exports for the test environment.
var testnetEnv = []string{
	"LF_WEB_URL=https://test.league.fun", "LF_ADMIN_URL=https://test-admin.league.fun",
	"LF_DOCS_URL=https://docs-test.league.fun", "LF_API_URL=https://test-api.league.fun",
	"LF_ALERT_ENVIRONMENT=testnet", "LF_UPTIME_ENVIRONMENT=testnet",
}

func (f *fakeSentry) addUptime(name, url, env string) {
	id := f.id()
	var environment any
	if env != "" {
		environment = env
	}
	f.uptime = append(f.uptime, map[string]any{"id": id, "name": name, "url": url})
	f.detectors = append(f.detectors, map[string]any{
		"id": id, "type": "uptime_domain_failure", "name": name,
		"config":      map[string]any{"mode": 1, "environment": environment},
		"dataSources": []any{map[string]any{"type": "uptime_subscription", "queryObj": map[string]any{"url": url}}},
	})
}

// monitorDetectorIDs lists each detector that "Monitor failures (env)" must
// hold: every cron detector, and each uptime detector of env or of no
// environment.
func (f *fakeSentry) monitorDetectorIDs(env string) []int {
	f.mu.Lock()
	defer f.mu.Unlock()
	var ids []int
	for _, d := range f.detectors {
		switch d["type"] {
		case "monitor_check_in_failure":
		case "uptime_domain_failure":
			if e := d["config"].(map[string]any)["environment"]; e != nil && e != env {
				continue
			}
		default:
			continue
		}
		n, _ := strconv.Atoi(d["id"].(string))
		ids = append(ids, n)
	}
	sort.Ints(ids)
	return ids
}

func (f *fakeSentry) writesTo(method, path string) []sentryWrite {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []sentryWrite
	for _, w := range f.writes {
		if w.Method == method && w.Path == path {
			out = append(out, w)
		}
	}
	return out
}

// page serves 5 items a page, so the 8 workflows and the detectors need the
// Link header to be read whole.
func page(w http.ResponseWriter, r *http.Request, items []map[string]any) {
	offset, _ := strconv.Atoi(r.URL.Query().Get("cursor"))
	end := min(offset+sentryPageSize, len(items))
	if offset > end {
		offset = end
	}
	w.Header().Set("Link", fmt.Sprintf(
		`<http://%s%s?cursor=0>; rel="previous"; results="false"; cursor="0", <http://%s%s?cursor=%d>; rel="next"; results="%t"; cursor="%d"`,
		r.Host, r.URL.Path, r.Host, r.URL.Path, end, end < len(items), end))
	writeJSON(w, http.StatusOK, items[offset:end])
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (f *fakeSentry) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()

	var body map[string]any
	if r.Method != http.MethodGet {
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		f.writes = append(f.writes, sentryWrite{Method: r.Method, Path: r.URL.Path, Body: body})
	}

	path := r.URL.Path
	rest, inOrg := strings.CutPrefix(path, sentryOrgPath)
	switch {
	case path == sentryOrgPath && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"slug": "leaguefun", "teams": []any{map[string]any{"slug": "leaguefun"}}})
	case path == sentryOrgPath && r.Method == http.MethodPut:
		writeJSON(w, http.StatusOK, body)
	case strings.HasPrefix(path, "/api/0/projects/leaguefun/"):
		f.serveProject(w, r, strings.Split(strings.Trim(strings.TrimPrefix(path, "/api/0/projects/leaguefun/"), "/"), "/"), body)
	case inOrg && rest == "workflows/" && r.Method == http.MethodGet:
		page(w, r, f.workflows)
	case inOrg && rest == "workflows/" && r.Method == http.MethodPost:
		body["id"] = f.id()
		f.workflows = append(f.workflows, body)
		writeJSON(w, http.StatusCreated, body)
	case inOrg && strings.HasPrefix(rest, "workflows/"):
		f.serveWorkflow(w, r, strings.Trim(strings.TrimPrefix(rest, "workflows/"), "/"), body)
	case inOrg && rest == "detectors/" && r.Method == http.MethodGet:
		page(w, r, f.detectors)
	case inOrg && rest == "uptime/" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, f.uptime)
	case inOrg && rest == "monitors/" && r.Method == http.MethodPost:
		f.addMonitor(body["name"].(string), body["slug"].(string))
		writeJSON(w, http.StatusCreated, body)
	case inOrg && strings.HasPrefix(rest, "monitors/") && r.Method == http.MethodPut:
		writeJSON(w, http.StatusOK, body)
	case inOrg && strings.HasPrefix(rest, "monitors/") && r.Method == http.MethodGet:
		if !f.monitors[strings.Trim(strings.TrimPrefix(rest, "monitors/"), "/")] {
			http.NotFound(w, r)
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"config": map[string]any{
			"schedule": []any{1, "minute"}, "checkin_margin": 1, "max_runtime": 1,
		}})
	default:
		http.NotFound(w, r)
	}
}

func (f *fakeSentry) serveProject(w http.ResponseWriter, r *http.Request, parts []string, body map[string]any) {
	id, known := sentryProjectIDs[parts[0]]
	switch {
	case !known:
		http.NotFound(w, r)
	case len(parts) == 1 && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"id": id, "slug": parts[0]})
	case len(parts) == 1 && r.Method == http.MethodPut:
		writeJSON(w, http.StatusOK, body)
	case len(parts) == 2 && parts[1] == "keys" && r.Method == http.MethodGet:
		writeJSON(w, http.StatusOK, []any{map[string]any{"dsn": map[string]any{"public": "https://key@ingest.invalid/" + id}}})
	case len(parts) == 2 && parts[1] == "uptime" && r.Method == http.MethodPost:
		env, _ := body["environment"].(string)
		f.addUptime(body["name"].(string), body["url"].(string), env)
		writeJSON(w, http.StatusCreated, body)
	default:
		http.NotFound(w, r)
	}
}

func (f *fakeSentry) serveWorkflow(w http.ResponseWriter, r *http.Request, id string, body map[string]any) {
	for i, wf := range f.workflows {
		if wf["id"] != id {
			continue
		}
		if r.Method == http.MethodPut {
			body["id"] = id
			f.workflows[i] = body
			wf = body
		}
		writeJSON(w, http.StatusOK, wf)
		return
	}
	http.NotFound(w, r)
}

// provisionedMonitors reads name to slug from the MONITORS table.
func provisionedMonitors(t *testing.T) map[string]string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "deploy", "sentry", "provision.sh"))
	if err != nil {
		t.Fatalf("reading provision.sh: %v", err)
	}
	out := map[string]string{}
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Split(line, "|")
		if len(fields) == 6 && strings.HasPrefix(fields[1], "scheduler-") {
			out[fields[0]] = fields[1]
		}
	}
	if len(out) == 0 {
		t.Fatal("parsed no rows out of the MONITORS table")
	}
	return out
}

// runProvision runs a copy of the script, because a real run writes dsn.env
// next to the script.
func runProvision(t *testing.T, f *fakeSentry, env []string, args ...string) (string, int) {
	t.Helper()
	for _, tool := range []string{"bash", "curl", "python3"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Fatalf("provision.sh needs %s: %v", tool, err)
		}
	}
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "deploy", "sentry", "provision.sh"))
	if err != nil {
		t.Fatalf("reading provision.sh: %v", err)
	}
	dir := t.TempDir()
	script := filepath.Join(dir, "provision.sh")
	if err := os.WriteFile(script, raw, 0o700); err != nil {
		t.Fatalf("copying provision.sh: %v", err)
	}
	srv := httptest.NewServer(f)
	defer srv.Close()

	cmd := exec.Command("bash", append([]string{script}, args...)...)
	cmd.Env = append([]string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + dir,
		"SENTRY_URL=" + srv.URL,
		"SENTRY_AUTH_TOKEN=test-token",
	}, env...)
	out, err := cmd.CombinedOutput()
	code := 0
	if err != nil {
		exit, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("running provision.sh: %v", err)
		}
		code = exit.ExitCode()
	}
	return string(out), code
}

func detectorIDs(t *testing.T, body map[string]any) []int {
	t.Helper()
	list, ok := body["detectorIds"].([]any)
	if !ok {
		t.Fatalf("no detectorIds in %v", body)
	}
	var ids []int
	for _, v := range list {
		n, ok := v.(float64)
		if !ok {
			t.Fatalf("detector id %v is not a number", v)
		}
		ids = append(ids, int(n))
	}
	sort.Ints(ids)
	return ids
}

func workflowNamed(t *testing.T, writes []sentryWrite, name string) map[string]any {
	t.Helper()
	for _, w := range writes {
		if w.Body["name"] == name {
			return w.Body
		}
	}
	t.Fatalf("no workflow %q in the writes: %v", name, writes)
	return nil
}

func actionTypes(body map[string]any) []string {
	var types []string
	for _, filter := range body["actionFilters"].([]any) {
		for _, action := range filter.(map[string]any)["actions"].([]any) {
			types = append(types, action.(map[string]any)["type"].(string))
		}
	}
	return types
}

func conditionTypes(group map[string]any) []string {
	var types []string
	for _, c := range group["conditions"].([]any) {
		types = append(types, c.(map[string]any)["type"].(string))
	}
	return types
}

func TestProvisionAttachesEveryMonitorDetector(t *testing.T) {
	t.Parallel()
	f := newFakeSentry(t, "scheduler-signer-health")
	out, code := runProvision(t, f, []string{
		"LF_SENTRY_DISCORD_INTEGRATION_ID=4242", "LF_SENTRY_DISCORD_CHANNEL_ID=777",
	})
	if code != 0 {
		t.Fatalf("exit %d:\n%s", code, out)
	}

	created := f.writesTo(http.MethodPost, sentryOrgPath+"workflows/")
	var names []string
	for _, w := range created {
		names = append(names, w.Body["name"].(string))
	}
	sort.Strings(names)
	// The 7 migrated workflows have bare names. A second copy of one doubles
	// each notification.
	want := []string{"Fee recipient blacklisted (mainnet)", "Monitor failures (mainnet)", "Signer runway critical (mainnet)", "Signer runway low (mainnet)"}
	if !reflect.DeepEqual(names, want) {
		t.Fatalf("created workflows %v, want %v\n%s", names, want, out)
	}

	monitors := workflowNamed(t, created, "Monitor failures (mainnet)")
	// The signer-health monitor did not exist before this run. Its detector is
	// in the list only when the step runs after the monitor steps.
	if got, all := detectorIDs(t, monitors), f.monitorDetectorIDs("mainnet"); !reflect.DeepEqual(got, all) {
		t.Errorf("Monitor failures holds detectors %v, want every cron and mainnet uptime detector %v", got, all)
	}
	if len(f.monitorDetectorIDs("mainnet")) != len(provisionedMonitors(t))+5 {
		t.Errorf("the fake has %d cron and mainnet uptime detectors, want one per monitor and 5 uptime checks", len(f.monitorDetectorIDs("mainnet")))
	}
	triggers := monitors["triggers"].(map[string]any)
	if got := conditionTypes(triggers); !reflect.DeepEqual(got, []string{"first_seen_event", "regression_event"}) {
		t.Errorf("Monitor failures triggers on %v", got)
	}
	// With "all", a workflow that has two triggers never runs.
	if triggers["logicType"] != "any-short" {
		t.Errorf("Monitor failures trigger logic is %v, want any-short", triggers["logicType"])
	}
	if monitors["environment"] != "mainnet" {
		t.Errorf("Monitor failures environment is %v", monitors["environment"])
	}
	if got := actionTypes(monitors); !reflect.DeepEqual(got, []string{"email", "discord"}) {
		t.Errorf("Monitor failures actions are %v, want email and discord", got)
	}

	signer := workflowNamed(t, created, "Signer runway critical (mainnet)")
	if got := detectorIDs(t, signer); !reflect.DeepEqual(got, []int{1141}) {
		t.Errorf("the signer workflow holds detectors %v, want the backend issue_stream detector 1141", got)
	}
	filter := signer["actionFilters"].([]any)[0].(map[string]any)["conditions"].([]any)[0].(map[string]any)
	wantFilter := map[string]any{"key": "signer_level", "match": "eq", "value": "critical"}
	if filter["type"] != "tagged_event" || !reflect.DeepEqual(filter["comparison"], wantFilter) {
		t.Errorf("the signer workflow filters on %v", filter)
	}

	// The scheduler sets the tag from Go constants, so a rename on either side
	// leaves the workflow matching nothing.
	fee := workflowNamed(t, created, "Fee recipient blacklisted (mainnet)")
	filter = fee["actionFilters"].([]any)[0].(map[string]any)["conditions"].([]any)[0].(map[string]any)
	wantFilter = map[string]any{"key": feeRecipientTag, "match": "eq", "value": feeRecipientBlacklisted}
	if filter["type"] != "tagged_event" || !reflect.DeepEqual(filter["comparison"], wantFilter) {
		t.Errorf("the fee recipient workflow filters on %v, want %v", filter, wantFilter)
	}
	if got := detectorIDs(t, fee); !reflect.DeepEqual(got, []int{1141}) {
		t.Errorf("the fee recipient workflow holds detectors %v, want the backend issue_stream detector 1141", got)
	}

	f.mu.Lock()
	defer f.mu.Unlock()
	for _, w := range f.writes {
		if w.Method == http.MethodDelete || (w.Method == http.MethodPut && strings.Contains(w.Path, "/workflows/")) {
			t.Errorf("unexpected %s %s", w.Method, w.Path)
		}
	}
}

func TestProvisionAddsMissingDetectorsAndRemovesNone(t *testing.T) {
	t.Parallel()
	f := newFakeSentry(t, "")
	seeded := `{
		"id": "900", "name": "Monitor failures (mainnet)", "environment": "mainnet", "enabled": true, "owner": null,
		"config": {"frequency": 30}, "detectorIds": ["1001", "999"],
		"triggers": {"id": "1", "logicType": "any-short", "conditions": [
			{"id": "2", "type": "first_seen_event", "comparison": true, "conditionResult": true}]},
		"actionFilters": [{"id": "3", "logicType": "all", "conditions": [], "actions": [
			{"id": "4", "type": "slack", "integrationId": "5", "data": {}, "config": {"targetType": "specific"}}]}]
	}`
	var workflow, before map[string]any
	if err := json.Unmarshal([]byte(seeded), &workflow); err != nil {
		t.Fatal(err)
	}
	_ = json.Unmarshal([]byte(seeded), &before)
	f.workflows = append(f.workflows, workflow)

	out, code := runProvision(t, f, nil)
	if code != 0 {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	for _, w := range f.writesTo(http.MethodPost, sentryOrgPath+"workflows/") {
		if strings.HasPrefix(w.Body["name"].(string), "Monitor failures") {
			t.Errorf("created a second %q", w.Body["name"])
		}
		if got := actionTypes(w.Body); !reflect.DeepEqual(got, []string{"email"}) {
			t.Errorf("%q has actions %v with no Discord ids set, want email only", w.Body["name"], got)
		}
	}
	puts := f.writesTo(http.MethodPut, sentryOrgPath+"workflows/900/")
	if len(puts) != 1 {
		t.Fatalf("%d PUTs to the workflow, want 1\n%s", len(puts), out)
	}
	// 999 is a detector that a person attached in the dashboard.
	want := append(f.monitorDetectorIDs("mainnet"), 999)
	sort.Ints(want)
	if got := detectorIDs(t, puts[0].Body); !reflect.DeepEqual(got, want) {
		t.Errorf("after the PUT the workflow holds %v, want %v", got, want)
	}
	for _, key := range []string{"name", "environment", "config", "triggers", "actionFilters"} {
		if !reflect.DeepEqual(puts[0].Body[key], before[key]) {
			t.Errorf("the PUT changed %s: %v, was %v", key, puts[0].Body[key], before[key])
		}
	}

	// A second run finds nothing to add.
	f.writes = nil
	if out, code := runProvision(t, f, nil); code != 0 || len(f.writes) != 0 {
		t.Errorf("second run: exit %d, writes %v\n%s", code, f.writes, out)
	}
}

// A testnet uptime detector in the mainnet workflow never notifies, because
// the workflow filters on mainnet. The run of 2026-12-01 put 4 of them there
// (docs/DECISIONS.md, 2026-12-01).
func TestProvisionCreatesTheTestnetMonitorWorkflowWithTestnetUptimeDetectors(t *testing.T) {
	t.Parallel()
	f := newFakeSentry(t, "")
	out, code := runProvision(t, f, testnetEnv)
	if code != 0 {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	name := "Monitor failures (testnet)"
	got := detectorIDs(t, workflowNamed(t, f.writesTo(http.MethodPost, sentryOrgPath+"workflows/"), name))
	if want := f.monitorDetectorIDs("testnet"); !reflect.DeepEqual(got, want) {
		t.Errorf("%s holds detectors %v, want %v\n%s", name, got, want, out)
	}
	if len(got) != len(provisionedMonitors(t))+5 {
		t.Errorf("%s holds %d detectors, want every cron detector and 5 uptime detectors", name, len(got))
	}
}

// A testnet host whose uptime detector says mainnet goes to no workflow that
// notifies. The run must fail rather than report the check as covered.
func TestProvisionFailsWhenAnUptimeCheckHasADetectorOfAnotherEnvironment(t *testing.T) {
	t.Parallel()
	f := newFakeSentry(t, "")
	for _, d := range f.detectors {
		if d["name"] == "league.fun (testnet)" {
			d["config"] = map[string]any{"environment": "mainnet"}
		}
	}
	out, code := runProvision(t, f, testnetEnv)
	if code == 0 {
		t.Fatalf("the run passed with a testnet uptime check in no testnet workflow\n%s", out)
	}
	if !strings.Contains(out, "league.fun (testnet) — its uptime detector is not of the environment testnet") {
		t.Errorf("the output does not name the uptime check\n%s", out)
	}
}

// seedMonitorWorkflow adds the workflow as the run of 2026-12-01 left it: it
// holds every cron and uptime detector of each environment, and 999, which a
// person attached in the dashboard.
func seedMonitorWorkflow(t *testing.T, f *fakeSentry, name string, env any) map[string]any {
	t.Helper()
	ids := []any{"999"}
	for _, d := range f.detectors {
		if d["type"] == "monitor_check_in_failure" || d["type"] == "uptime_domain_failure" {
			ids = append(ids, d["id"])
		}
	}
	workflow := map[string]any{
		"id": "900", "name": name, "environment": env, "enabled": true, "owner": nil,
		"config": map[string]any{"frequency": 30}, "detectorIds": ids,
		"triggers": map[string]any{"logicType": "any-short", "conditions": []any{
			map[string]any{"type": "first_seen_event", "comparison": true, "conditionResult": true}}},
		"actionFilters": []any{map[string]any{"logicType": "all", "conditions": []any{}, "actions": []any{
			map[string]any{"type": "discord", "integrationId": "506126", "data": map[string]any{"tags": "environment"},
				"config": map[string]any{"targetType": "specific", "targetIdentifier": "1545057922969632860"}}}}},
	}
	f.workflows = append(f.workflows, workflow)
	raw, _ := json.Marshal(workflow)
	var before map[string]any
	_ = json.Unmarshal(raw, &before)
	return before
}

func TestProvisionReconcileRemovesTheOtherEnvironmentsUptimeDetectors(t *testing.T) {
	t.Parallel()
	for _, env := range []string{"mainnet", "testnet"} {
		t.Run(env, func(t *testing.T) {
			t.Parallel()
			f := newFakeSentry(t, "")
			name := "Monitor failures (" + env + ")"
			before := seedMonitorWorkflow(t, f, name, env)
			var vars []string
			if env == "testnet" {
				vars = testnetEnv
			}
			path := sentryOrgPath + "workflows/900/"

			// Without --reconcile the run reports the detectors and keeps them.
			out, code := runProvision(t, f, vars)
			if code != 0 {
				t.Fatalf("exit %d:\n%s", code, out)
			}
			if puts := f.writesTo(http.MethodPut, path); len(puts) != 0 {
				t.Errorf("a run without --reconcile changed the workflow: %v", puts)
			}
			if !strings.Contains(out, "of another environment") || !strings.Contains(out, "--reconcile to remove them") {
				t.Errorf("the run does not report the detectors of another environment\n%s", out)
			}

			f.writes = nil
			out, code = runProvision(t, f, vars, "--reconcile")
			if code != 0 {
				t.Fatalf("--reconcile: exit %d:\n%s", code, out)
			}
			puts := f.writesTo(http.MethodPut, path)
			if len(puts) != 1 {
				t.Fatalf("%d PUTs to the workflow, want 1\n%s", len(puts), out)
			}
			want := append(f.monitorDetectorIDs(env), 999)
			sort.Ints(want)
			if got := detectorIDs(t, puts[0].Body); !reflect.DeepEqual(got, want) {
				t.Errorf("after --reconcile %s holds %v, want %v", name, got, want)
			}
			for _, key := range []string{"name", "environment", "config", "triggers", "actionFilters"} {
				if !reflect.DeepEqual(puts[0].Body[key], before[key]) {
					t.Errorf("the PUT changed %s: %v, was %v", key, puts[0].Body[key], before[key])
				}
			}

			// A second --reconcile finds nothing to change.
			f.writes = nil
			out, _ = runProvision(t, f, vars, "--reconcile")
			if puts := f.writesTo(http.MethodPut, path); len(puts) != 0 {
				t.Errorf("a second --reconcile changed the workflow again: %v\n%s", puts, out)
			}
		})
	}
}

// One cron monitor serves every environment, so its detector stays in each
// workflow even when its config names an environment.
func TestProvisionReconcileKeepsACronDetectorWithAnEnvironment(t *testing.T) {
	t.Parallel()
	f := newFakeSentry(t, "")
	for _, d := range f.detectors {
		if d["type"] == "monitor_check_in_failure" {
			d["config"] = map[string]any{"environment": "testnet"}
		}
	}
	seedMonitorWorkflow(t, f, "Monitor failures (mainnet)", "mainnet")
	out, code := runProvision(t, f, nil, "--reconcile")
	if code != 0 {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	puts := f.writesTo(http.MethodPut, sentryOrgPath+"workflows/900/")
	if len(puts) != 1 {
		t.Fatalf("%d PUTs to the workflow, want 1\n%s", len(puts), out)
	}
	got := map[int]bool{}
	for _, id := range detectorIDs(t, puts[0].Body) {
		got[id] = true
	}
	for _, d := range f.detectors {
		id, _ := strconv.Atoi(d["id"].(string))
		if d["type"] == "monitor_check_in_failure" && !got[id] {
			t.Errorf("--reconcile removed the cron detector %d", id)
		}
	}
}

// The uptime checks of a run whose two environments differ go to no workflow.
func TestProvisionRefusesDifferentUptimeAndAlertEnvironments(t *testing.T) {
	t.Parallel()
	f := newFakeSentry(t, "")
	out, code := runProvision(t, f, []string{"LF_UPTIME_ENVIRONMENT=testnet"})
	if code != 2 || len(f.writes) != 0 {
		t.Errorf("exit %d with writes %v, want exit 2 and no write\n%s", code, f.writes, out)
	}
}

// A workflow with the bare name has no environment and runs for all of them,
// so each detector stays in it.
func TestProvisionReconcileKeepsEveryDetectorOfAWorkflowWithNoEnvironment(t *testing.T) {
	t.Parallel()
	f := newFakeSentry(t, "")
	seedMonitorWorkflow(t, f, "Monitor failures", nil)
	out, code := runProvision(t, f, nil, "--reconcile")
	if code != 0 {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	if puts := f.writesTo(http.MethodPut, sentryOrgPath+"workflows/900/"); len(puts) != 0 {
		t.Errorf("--reconcile changed a workflow with no environment: %v\n%s", puts, out)
	}
}

func TestProvisionDryRunWritesNothing(t *testing.T) {
	t.Parallel()
	f := newFakeSentry(t, "scheduler-signer-health")
	out, code := runProvision(t, f, nil, "--dry-run")
	if code != 0 {
		t.Fatalf("exit %d:\n%s", code, out)
	}
	if len(f.writes) != 0 {
		t.Errorf("a dry run sent %v", f.writes)
	}
	for _, want := range []string{
		"would POST " + strings.TrimPrefix(sentryOrgPath, "/api/0") + "workflows/",
		`"name": "Monitor failures (mainnet)"`,
		`"name": "Signer runway low (mainnet)"`,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("the dry run does not print %q\n%s", want, out)
		}
	}
}

// A detector type that Sentry renames leaves the monitors with no alert. The
// run must fail, because the workflow still looks complete.
func TestProvisionFailsWhenAMonitorHasNoKnownDetector(t *testing.T) {
	t.Parallel()
	f := newFakeSentry(t, "")
	for _, d := range f.detectors {
		if d["type"] == "monitor_check_in_failure" {
			d["type"] = "cron_check_in_failure"
		}
	}
	out, code := runProvision(t, f, nil)
	if code == 0 {
		t.Fatalf("the run passed with no cron detector of a known type\n%s", out)
	}
	for _, want := range []string{"scheduler-reconcile — no monitor_check_in_failure detector", "cron_check_in_failure"} {
		if !strings.Contains(out, want) {
			t.Errorf("the output does not name %q\n%s", want, out)
		}
	}
}

func TestProvisionRefusesOneDiscordID(t *testing.T) {
	f := newFakeSentry(t, "")
	out, code := runProvision(t, f, []string{"LF_SENTRY_DISCORD_CHANNEL_ID=777"})
	if code != 2 || len(f.writes) != 0 {
		t.Errorf("exit %d with writes %v, want exit 2 and no write\n%s", code, f.writes, out)
	}
}

// The Discord ids reach the script only through the workflow, and the README
// is where an operator learns the variable names.
func TestProvisionWorkflowPassesTheDiscordIDs(t *testing.T) {
	root := filepath.Join("..", "..", "..")
	script, err := os.ReadFile(filepath.Join(root, "deploy", "sentry", "provision.sh"))
	if err != nil {
		t.Fatal(err)
	}
	workflow, err := os.ReadFile(filepath.Join(root, ".github", "workflows", "provision-sentry.yml"))
	if err != nil {
		t.Fatal(err)
	}
	readme, err := os.ReadFile(filepath.Join(root, "deploy", "sentry", "README.md"))
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"SENTRY_DISCORD_INTEGRATION_ID", "SENTRY_DISCORD_CHANNEL_ID"} {
		if !strings.Contains(string(script), "${LF_"+name+":-}") {
			t.Errorf("provision.sh does not read LF_%s", name)
		}
		if !strings.Contains(string(workflow), "LF_"+name+": ${{ vars."+name+" }}") {
			t.Errorf("provision-sentry.yml does not pass the repository variable %s as LF_%s", name, name)
		}
		if !strings.Contains(string(readme), "`"+name+"`") || !strings.Contains(string(readme), "`LF_"+name+"`") {
			t.Errorf("deploy/sentry/README.md does not name %s and LF_%s", name, name)
		}
	}
}
