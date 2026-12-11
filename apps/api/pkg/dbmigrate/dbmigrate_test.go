package dbmigrate

import (
	"strings"
	"testing"
	"testing/fstest"
)

func fsWith(files map[string]string) fstest.MapFS {
	out := fstest.MapFS{}
	for name, body := range files {
		out["migrations/"+name] = &fstest.MapFile{Data: []byte(body)}
	}
	return out
}

func TestLoad_SortsByVersionAndReadsTheClass(t *testing.T) {
	all, err := Load(fsWith(map[string]string{
		"002_b.sql": "-- lf:migration destructive\nDROP TABLE b;",
		"001_a.sql": "-- a comment first\n-- lf:migration safe\nCREATE TABLE a();",
	}))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if len(all) != 2 || all[0].Version != "001_a" || all[1].Version != "002_b" {
		t.Fatalf("Load = %+v, want 001_a then 002_b", all)
	}
	if all[0].Class != ClassSafe || all[1].Class != ClassDestructive {
		t.Errorf("classes = %q, %q", all[0].Class, all[1].Class)
	}
}

// Fail closed: an author who forgets the header gets a build-time error, not a
// deploy that guesses.
func TestLoad_RefusesAFileWithNoClass(t *testing.T) {
	_, err := Load(fsWith(map[string]string{"001_a.sql": "CREATE TABLE a();"}))
	if err == nil {
		t.Fatal("Load accepted a migration with no class header")
	}
	if !strings.Contains(err.Error(), "001_a.sql") {
		t.Errorf("the error does not name the file: %v", err)
	}
}

func TestLoad_RefusesAnUnknownClass(t *testing.T) {
	_, err := Load(fsWith(map[string]string{"001_a.sql": "-- lf:migration probably-fine\n"}))
	if err == nil {
		t.Fatal("Load accepted an unknown class")
	}
}

func TestPending_IsWhatTheLedgerDoesNotHold(t *testing.T) {
	all := []Migration{{Version: "001_a"}, {Version: "002_b"}, {Version: "003_c"}}
	got := Pending(all, map[string]bool{"001_a": true, "003_c": true})
	if len(got) != 1 || got[0].Version != "002_b" {
		t.Fatalf("Pending = %+v, want only 002_b", got)
	}
}

// Several versions share a prefix — 013 has five files — so a baseline takes
// the whole prefix or none of it.
func TestPrefix_GroupsTheFilesThatShareOne(t *testing.T) {
	for _, c := range []struct{ version, want string }{
		{"013_add_notifications", "013"},
		{"013_super_subs", "013"},
		{"028_scheduler_jobs", "028"},
		{"noprefix", "noprefix"},
	} {
		if got := (Migration{Version: c.version}).prefix(); got != c.want {
			t.Errorf("prefix(%q) = %q, want %q", c.version, got, c.want)
		}
	}
}

// The header block decides the class. A directive quoted further down — in a
// later comment, or in an example — must not override it, or a destructive file
// could be read as safe because it documents what safe looks like.
func TestLoad_OnlyTheLeadingCommentBlockSetsTheClass(t *testing.T) {
	all, err := Load(fsWith(map[string]string{
		"001_a.sql": "-- lf:migration destructive\nDROP TABLE a;\n-- lf:migration safe\n",
	}))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if all[0].Class != ClassDestructive {
		t.Errorf("class = %q; a directive below the first statement won", all[0].Class)
	}
}

// And a file whose only directive sits after a statement has no header at all.
func TestLoad_ADirectiveBelowTheFirstStatementIsNotAHeader(t *testing.T) {
	_, err := Load(fsWith(map[string]string{
		"001_a.sql": "DROP TABLE a;\n-- lf:migration safe\n",
	}))
	if err == nil {
		t.Fatal("Load accepted a directive that sits below the first statement")
	}
}

// A typo in --baseline fails open in the worst direction if the form is not
// checked: comparison is lexicographic, so "26" and "foo" both sort above every
// "0xx" prefix, which records the ENTIRE history as applied and runs none of it.
// No database is needed to prove the refusal, so this runs under `pnpm check`.
func TestBaseline_RefusesAPrefixThatIsNotThreeDigits(t *testing.T) {
	all, err := Load(fsWith(map[string]string{
		"001_a.sql": "-- lf:migration safe\n",
		"027_b.sql": "-- lf:migration safe\n",
	}))
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	for _, bad := range []string{"26", "foo", "0027", "", "02x", "999"} {
		if _, err := Baseline(nil, all, bad); err == nil {
			t.Errorf("Baseline(%q) was accepted", bad)
		}
	}
}

// Two headers would make the class depend on which one a reader notices first.
func TestLoad_RefusesTwoClassHeaders(t *testing.T) {
	_, err := Load(fsWith(map[string]string{
		"001_a.sql": "-- lf:migration safe\n-- lf:migration destructive\n",
	}))
	if err == nil {
		t.Fatal("Load accepted a migration declaring two classes")
	}
	if !strings.Contains(err.Error(), "two class headers") {
		t.Errorf("unexpected error: %v", err)
	}
}
