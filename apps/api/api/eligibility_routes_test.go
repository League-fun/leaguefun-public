package main

import (
	"os"
	"strings"
	"testing"
)

func TestEligibilityRouteUsesJoinRateLimits(t *testing.T) {
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.Contains(line, `router.GET("/leagues/:league_id/eligibility"`) {
			continue
		}
		if !strings.Contains(line, "rl.PerIP()") || !strings.Contains(line, "mw.Authenticated()") || !strings.Contains(line, "rl.PerUser(middleware.ClassSensitive)") {
			t.Fatalf("eligibility route lacks join rate limits: %s", strings.TrimSpace(line))
		}
		return
	}
	t.Fatal("eligibility route not found")
}
