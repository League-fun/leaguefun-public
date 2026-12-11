package main

import (
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/quests"
)

// TestPostMigrateStatementsAreOnePerLine asserts the shape postMigrate depends
// on: it splits the file on newlines and sends each line as one statement.
//
// A wrapped statement is the silent failure. It reads correctly to a human, and
// the deploy then sends a fragment, which errors — or, for a fragment that
// happens to parse on its own, succeeds while building something other than
// what the file says.
func TestPostMigrateStatementsAreOnePerLine(t *testing.T) {
	for i, line := range strings.Split(postMigrateSQL, "\n") {
		stmt := strings.TrimSpace(line)
		if stmt == "" || strings.HasPrefix(stmt, "--") {
			continue
		}
		// A trailing semicolon is what tells a whole statement from the first
		// line of a wrapped one. Inner semicolons are not counted: a DO block
		// carries several inside its body and is still one statement.
		if !strings.HasSuffix(stmt, ";") {
			t.Errorf("post_migrate.sql line %d is not one complete statement (no trailing ;): %q", i+1, stmt)
		}
	}
}

// TestPostMigrateDeletesReferralPoolHeartbeat proves that a deploy removes the
// v1 referral_pool heartbeat and keeps the heartbeats that live tickers write.
func TestPostMigrateDeletesReferralPoolHeartbeat(t *testing.T) {
	database := migrationTestDatabase(t)
	migrateFreshDatabase(t, database)
	if err := database.Exec(`INSERT INTO scheduler_heartbeat (ticker_name, last_run_at) VALUES ('referral_pool', '2026-07-21 10:35:57+00'), ('league', now())`).Error; err != nil {
		t.Fatal(err)
	}
	if err := postMigrate(database); err != nil {
		t.Fatal(err)
	}
	var names []string
	if err := database.Raw(`SELECT ticker_name FROM scheduler_heartbeat ORDER BY ticker_name`).Scan(&names).Error; err != nil {
		t.Fatal(err)
	}
	if len(names) != 1 || names[0] != "league" {
		t.Fatalf("heartbeats after post-migrate = %v, want [league]", names)
	}
}

// TestPostMigrateDropsFreeLeaguesFromTheFollowQuest proves that a database
// seeded with the free-league sentence loses it (docs/DECISIONS.md,
// 2026-11-23), and that a description an operator edited keeps the edit. A
// new seed writes the new text, so only this test reaches the UPDATE.
func TestPostMigrateDropsFreeLeaguesFromTheFollowQuest(t *testing.T) {
	database := migrationTestDatabase(t)
	migrateFreshDatabase(t, database)
	const (
		oldDesc = "Follow @Leaguedotfun on X. Free leagues need this follow and 100 XP."
		newDesc = "Follow @Leaguedotfun on X."
		edited  = "An operator wrote this."
	)
	for _, c := range []struct {
		name, seed, want string
		audited          bool
	}{
		{"seeded text moves", oldDesc, newDesc, false},
		{"an operator's edit stays", edited, edited, true},
		{"an operator who typed the old sentence back keeps it", oldDesc, oldDesc, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			if err := database.Exec(`DELETE FROM admin_audit_log WHERE action = 'quest_update'`).Error; err != nil {
				t.Fatal(err)
			}
			if c.audited {
				if err := database.Exec(`INSERT INTO admin_audit_log (admin_name, action, detail) VALUES ('ops', 'quest_update', 'quest=x_follow description="x"')`).Error; err != nil {
					t.Fatal(err)
				}
			}
			if err := database.Exec(`UPDATE quests SET description = ? WHERE id = 'x_follow'`, c.seed).Error; err != nil {
				t.Fatal(err)
			}
			if err := postMigrate(database); err != nil {
				t.Fatal(err)
			}
			var got string
			if err := database.Raw(`SELECT description FROM quests WHERE id = 'x_follow'`).Scan(&got).Error; err != nil {
				t.Fatal(err)
			}
			if got != c.want {
				t.Errorf("description = %q, want %q", got, c.want)
			}
		})
	}
}

// TestPostMigratePausesTheFreeLeagueQuestOnce proves that a database seeded
// with the free-league quest turned on gets it paused (docs/DECISIONS.md,
// 2026-11-23), that a second run leaves an operator who turned it on again
// alone, and that a description an operator edited keeps the quest as it is.
func TestPostMigratePausesTheFreeLeagueQuestOnce(t *testing.T) {
	database := migrationTestDatabase(t)
	migrateFreshDatabase(t, database)
	const (
		oldDesc = "Finish a free public league."
		newDesc = "Finish a free public league. Paused on 2026-11-23: free leagues are being retired."
		edited  = "An operator wrote this."
	)
	type row struct {
		Enabled     bool
		Description string
	}
	read := func(t *testing.T) row {
		t.Helper()
		var got row
		if err := database.Raw(`SELECT enabled, description FROM quests WHERE id = 'first_free_league'`).Scan(&got).Error; err != nil {
			t.Fatal(err)
		}
		return got
	}
	if got := read(t); got != (row{false, newDesc}) {
		t.Fatalf("a fresh seed = %+v, want the quest paused", got)
	}
	// An admin edit writes a quest_update audit row (HandleAdminUpdateQuest).
	for _, c := range []struct {
		name   string
		seed   row
		edited bool
		want   row
	}{
		{"the seeded row is paused", row{true, oldDesc}, false, row{false, newDesc}},
		{"an operator who turned it on again stays on", row{true, newDesc}, true, row{true, newDesc}},
		{"an operator's description keeps the quest on", row{true, edited}, true, row{true, edited}},
		{"an operator who typed the seeded text back stays on", row{true, oldDesc}, true, row{true, oldDesc}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if err := database.Exec(`DELETE FROM admin_audit_log WHERE action = 'quest_update'`).Error; err != nil {
				t.Fatal(err)
			}
			if c.edited {
				if err := database.Exec(`INSERT INTO admin_audit_log (admin_name, action, detail) VALUES ('ops', 'quest_update', 'quest=first_free_league enabled=true')`).Error; err != nil {
					t.Fatal(err)
				}
			}
			if err := database.Exec(`UPDATE quests SET enabled = ?, description = ? WHERE id = 'first_free_league'`, c.seed.Enabled, c.seed.Description).Error; err != nil {
				t.Fatal(err)
			}
			if err := postMigrate(database); err != nil {
				t.Fatal(err)
			}
			if got := read(t); got != c.want {
				t.Errorf("quest = %+v, want %+v", got, c.want)
			}
		})
	}
}

// TestPostMigrateMovesSamuelsQuest proves that a database seeded with the
// @samdotfi text moves to @2140samuel (docs/DECISIONS.md, 2026-11-23), and
// that a column an operator edited keeps the edit. A new seed writes the new
// text, so only this test reaches the UPDATEs.
func TestPostMigrateMovesSamuelsQuest(t *testing.T) {
	database := migrationTestDatabase(t)
	migrateFreshDatabase(t, database)
	const (
		oldTitle = "Follow samdotfi on X"
		oldDesc  = "Follow @samdotfi, a League.fun founder, on X."
		oldURL   = "https://x.com/samdotfi"
		newTitle = "Follow Samuel on X"
		newDesc  = "Follow @2140samuel, a League.fun founder, on X."
		edited   = "An operator wrote this."
	)
	newURL := "https://x.com/" + quests.Specs["follow_samdotfi"].Target
	for _, c := range []struct {
		name       string
		seed, want [3]string
	}{
		{"seeded text moves", [3]string{oldTitle, oldDesc, oldURL}, [3]string{newTitle, newDesc, newURL}},
		{"an operator's edit stays", [3]string{edited, edited, oldURL}, [3]string{edited, edited, newURL}},
	} {
		t.Run(c.name, func(t *testing.T) {
			if err := database.Exec(`UPDATE quests SET title = ?, description = ?, url = ? WHERE id = 'follow_samdotfi'`, c.seed[0], c.seed[1], c.seed[2]).Error; err != nil {
				t.Fatal(err)
			}
			if err := postMigrate(database); err != nil {
				t.Fatal(err)
			}
			var got struct{ Title, Description, URL string }
			if err := database.Raw(`SELECT title, description, url FROM quests WHERE id = 'follow_samdotfi'`).Scan(&got).Error; err != nil {
				t.Fatal(err)
			}
			if g := [3]string{got.Title, got.Description, got.URL}; g != c.want {
				t.Errorf("quest = %q, want %q", g, c.want)
			}
		})
	}
}
