package push

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// The lock screen and the notification panel say one sentence about a round.
//
// A player reads both minutes apart, so two wordings of one result read as two
// results. The cases live in packages/core/src/notifications.matchCopy.json,
// and notifications.matchCopy.test.ts renders the same file through
// describeNotification — change the copy on one side and the other side's test
// fails. That file's own "note" says what the fixture proves and does not:
// it is a shared test list, not a shared implementation — matchMessage
// (push.go) and describeMatchResult (notifications.ts) stay two hand-written
// functions.
//
// The model is constants_conformance_test.go: a mirror asserted only against
// its own literals proves that it equals itself.

type matchCopyCase struct {
	Name string                  `json:"name"`
	Type models.NotificationType `json:"type"`
	// Payload stays RAW rather than a typed notifications.MatchResultPayload:
	// a typed field round-trips through render()'s own json.Marshal/Unmarshal
	// with EVERY field present (Go's zero value for an omitted key, marshaled
	// straight back out), which would silently re-add a "score" key this
	// fixture is specifically testing the ABSENCE of. Raw bytes reach
	// d.render() exactly as the file wrote them, the same as a stored
	// notification row reaches it in production.
	Payload        json.RawMessage `json:"payload"`
	Title          string          `json:"title"`
	Body           string          `json:"body"`
	URL            string          `json:"url"`
	MustNotContain []string        `json:"must_not_contain"`
}

type matchCopyFixture struct {
	RequiredCaseNames []string        `json:"requiredCaseNames"`
	Cases             []matchCopyCase `json:"cases"`
}

func loadMatchCopyFixture(t *testing.T) matchCopyFixture {
	t.Helper()
	path := filepath.Join(repoRoot(t), "packages", "core", "src", "notifications.matchCopy.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v — if the fixture moved, follow it rather than deleting this test", path, err)
	}
	var file matchCopyFixture
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatalf("parse %s: %v", path, err)
	}
	if len(file.RequiredCaseNames) == 0 {
		t.Fatalf("%s: requiredCaseNames is empty — a count-only guard passes even when a branch loses its case", path)
	}
	return file
}

// repoRoot's own copy in every conformance-test package (this one,
// money.conformance.test.ts's TypeScript version, pkg/gateway's) is the
// established shape here, not duplication to collapse: a Go test helper
// cannot be imported across packages without an internal package one layer
// removed from the thing being tested, and TypeScript's two copies were
// genuinely collapsible (same package, same module system) — see
// repoRootForTests.ts.
func repoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "pnpm-workspace.yaml")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("no pnpm-workspace.yaml in any parent")
		}
		dir = parent
	}
}

// A count guard ("at least N cases") passes silently the day someone adds an
// unrelated 10th case and a real branch — a missing league id, say — stays
// uncovered forever. Naming every required case fails loudly instead.
func TestMatchCopyFixtureCoversEveryRequiredCase(t *testing.T) {
	fixture := loadMatchCopyFixture(t)
	names := make(map[string]bool, len(fixture.Cases))
	for _, c := range fixture.Cases {
		if names[c.Name] {
			t.Errorf("case %q appears twice", c.Name)
		}
		names[c.Name] = true
	}
	for _, required := range fixture.RequiredCaseNames {
		if !names[required] {
			t.Errorf("missing required case: %q", required)
		}
	}
}

func TestMatchCopyMatchesTheNotificationPanel(t *testing.T) {
	d := &Dispatcher{tokenDecimals: 6}
	for _, c := range loadMatchCopyFixture(t).Cases {
		t.Run(c.Name, func(t *testing.T) {
			msg, ok := d.render(c.Type, c.Payload)
			if !ok {
				t.Fatal("render returned no message")
			}
			if msg.Title != c.Title {
				t.Errorf("title = %q, want %q", msg.Title, c.Title)
			}
			if msg.Body != c.Body {
				t.Errorf("body = %q, want %q", msg.Body, c.Body)
			}
			// Tapping a match result opens the match history on both surfaces,
			// not the top of the league page.
			if msg.URL != c.URL {
				t.Errorf("url = %q, want %q", msg.URL, c.URL)
			}
			for _, unwanted := range c.MustNotContain {
				if strings.Contains(strings.ToLower(msg.Body), unwanted) {
					t.Errorf("body %q must not contain %q", msg.Body, unwanted)
				}
			}
		})
	}
}
