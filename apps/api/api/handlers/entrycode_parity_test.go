package handlers

import (
	"os"
	"regexp"
	"testing"
)

// TestEntryCodeRegexSchemaParity asserts the Go entryCodeRegex and BOTH SQL CHECK
// constraints (leagues + pending_leagues) enforce the identical entry-code
// pattern. The format lives in the Go validator and two SQL CHECKs; this pins
// them so a format change can't validate in one layer and silently reject in
// another.
func TestEntryCodeRegexSchemaParity(t *testing.T) {
	goPattern := entryCodeRegex.String()

	// The entry_code CHECK constraints live in the migrate post-hook, so parity
	// is pinned against that file.
	schema, err := os.ReadFile("../../cmd/migrate/post_migrate.sql")
	if err != nil {
		t.Fatalf("read post_migrate.sql: %v", err)
	}

	// Capture the pattern from every `entry_code ~ '<pattern>'` CHECK clause.
	re := regexp.MustCompile(`entry_code ~ '([^']*)'`)
	matches := re.FindAllStringSubmatch(string(schema), -1)
	if len(matches) < 2 {
		t.Fatalf("expected >= 2 entry_code CHECK patterns in post_migrate.sql (leagues + pending_leagues), found %d", len(matches))
	}
	for _, m := range matches {
		if m[1] != goPattern {
			t.Errorf("post_migrate.sql entry_code CHECK pattern %q != Go entryCodeRegex %q — keep both layers in sync", m[1], goPattern)
		}
	}
}
