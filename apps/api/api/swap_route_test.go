package main

import (
	"os"
	"strings"
	"testing"
)

// Each scored swap rewrites the whole swap history, so the route needs the per-user limiter.
func TestSwapRouteIsRateLimitedPerUser(t *testing.T) {
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.Contains(line, `"/leagues/:league_id/teams/me/swap"`) {
			continue
		}
		if !strings.Contains(line, "mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), app.HandleSwapTeam") {
			t.Fatalf("swap route without the per-user limiter after auth: %s", strings.TrimSpace(line))
		}
		return
	}
	t.Fatal("no swap route found in main.go")
}
