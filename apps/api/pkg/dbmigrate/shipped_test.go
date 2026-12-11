package dbmigrate

import (
	"io/fs"
	"testing"

	dbfiles "github.com/League-fun/leaguefun/apps/api/db"
)

// The files this binary actually ships. Load is strict, so a migration added
// without a class header fails here rather than on a box mid-deploy.
func TestShippedMigrationsAllDeclareAClass(t *testing.T) {
	all, err := Load(dbfiles.Migrations)
	if err != nil {
		t.Fatalf("the embedded migrations do not load: %v", err)
	}
	if len(all) == 0 {
		t.Fatal("no migrations were embedded; go:embed in apps/api/db is not reaching them")
	}
	for _, m := range all {
		if m.Class != ClassSafe && m.Class != ClassDestructive {
			t.Errorf("%s has class %q", m.Version, m.Class)
		}
	}
	t.Logf("%d migrations embedded, %s … %s", len(all), all[0].Version, all[len(all)-1].Version)
}

// Everything below 020 predates the ledger and several of them reference
// columns that were since renamed or dropped, so a replay would fail or
// resurrect them. They are declared destructive because that is what they are,
// and because the class is what stops an unattended run reaching them if a
// baseline is ever set too low.
func TestShippedMigrationsBelow020AreAllDestructive(t *testing.T) {
	all, err := Load(dbfiles.Migrations)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	for _, m := range all {
		if m.prefix() < "020" && m.Class != ClassDestructive {
			t.Errorf("%s is %q; every pre-ledger migration must be destructive", m.Version, m.Class)
		}
	}
}

// shippedForTest exposes the embedded set to the integration tests, so they can
// drive a real migration rather than a fixture that resembles one.
func shippedForTest(t *testing.T) fs.FS {
	t.Helper()
	return dbfiles.Migrations
}
