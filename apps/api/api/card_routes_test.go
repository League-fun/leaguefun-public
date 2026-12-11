package main

import (
	"os"
	"strings"
	"testing"
)

// The handler tests build their own router, so only the real wiring proves the card purchase routes need a session.
func TestCardRoutesRequireAuthentication(t *testing.T) {
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	found := 0
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.Contains(line, `("/card/`) || strings.Contains(line, `"/card/config"`) {
			continue
		}
		found++
		if !strings.Contains(line, "mw.Authenticated()") {
			t.Errorf("card route without authentication: %s", strings.TrimSpace(line))
		}
	}
	if found == 0 {
		t.Fatal("no /card route found in main.go")
	}
}
