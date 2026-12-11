// Package dbmigrate applies the numbered SQL migrations under a ledger, so a
// deploy carries the schema change instead of a person carrying it over SSH.
//
// # Why a baseline exists
//
// The ledger (`schema_migrations`) is what makes a migration apply exactly once.
// Two of this project's databases predate it: the test box's ledger stops at
// 024 while 025 is demonstrably applied, and production has no ledger at all
// while carrying 020 through 025 in its schema. A runner that inferred the
// baseline from a filename rule would replay 026 on production, and
// 026_backfill_onboarded_at is `UPDATE users SET onboarded_at = created_at
// WHERE onboarded_at IS NULL` over 87 of 123 live rows. Measured 2026-09-11.
//
// So this package never guesses. An adopted database refuses to run anything
// until an operator records a baseline, which is Flyway's `baseline` and
// Liquibase's `changelogSync` by another name. A genuinely empty database
// baselines itself, because there is nothing to preserve and AutoMigrate builds
// the schema from the models.
//
// # Why a class is declared, and why it is not a gate
//
// Each migration declares `safe` or `destructive`, and anything undeclared is
// refused at load. The declaration is for the READER: a reviewer seeing
// `destructive` in a diff knows to look harder, and a deploy log that names it
// says what that deploy did to the data.
//
// It deliberately does NOT stop a deploy. An earlier draft halted on a
// destructive migration until an operator re-ran with a flag, and that was
// wrong three times over: the approval already happened when the migration was
// reviewed and merged, a halt asks the same question again at a worse moment
// with less context, and it rebuilt the manual step this package exists to
// remove. What keeps a file from running is the ledger and, for a database
// adopting one, Baseline — not a prompt at deploy time.
//
// "Hand-written" is not a risk class either. A schema-diff tool emits
// `DROP COLUMN` from a renamed struct field, and a hand-written additive
// backfill is safer than that.
package dbmigrate

import (
	"errors"
	"fmt"
	"io/fs"
	"path"
	"sort"
	"strings"

	"gorm.io/gorm"
)

// Class is a migration's declared blast radius.
type Class string

const (
	// ClassSafe is additive and idempotent, and it does not rewrite rows that
	// already exist.
	ClassSafe Class = "safe"
	// ClassDestructive is a drop, a rename, type narrowing, or any UPDATE over
	// existing rows. It applies like any other migration; the label is what a
	// reviewer reads in the diff and what the deploy log names when it runs.
	ClassDestructive Class = "destructive"
)

// classDirective is the header every migration carries, for example
// `-- lf:migration safe`.
const classDirective = "-- lf:migration "

// ErrNeedsBaseline is returned for a database that holds application tables and
// no ledger. Applying pending migrations there could replay a transform that
// somebody already ran by hand.
var ErrNeedsBaseline = errors.New("dbmigrate: this database has no ledger and is not empty")

// Migration is one numbered file.
type Migration struct {
	// Version is the file name without .sql, and it is the ledger's primary
	// key. The existing rows on the test box carry exactly this form, so it
	// cannot change without stranding them.
	Version string
	Class   Class
	SQL     string
}

// prefix is the leading digits a baseline compares against. Several versions
// share one (013 has five files), so a baseline takes all of them or none.
func (m Migration) prefix() string {
	if i := strings.IndexByte(m.Version, '_'); i > 0 {
		return m.Version[:i]
	}
	return m.Version
}

// Load reads every migration from fsys, sorted by version.
//
// A file with no class directive is an error here rather than at deploy time:
// the repository has to be internally consistent, and a test catches a new file
// the moment it is added.
func Load(fsys fs.FS) ([]Migration, error) {
	names, err := fs.Glob(fsys, "migrations/*.sql")
	if err != nil {
		return nil, err
	}
	sort.Strings(names)

	out := make([]Migration, 0, len(names))
	for _, name := range names {
		body, err := fs.ReadFile(fsys, name)
		if err != nil {
			return nil, fmt.Errorf("read %s: %w", name, err)
		}
		class, err := parseClass(string(body))
		if err != nil {
			return nil, fmt.Errorf("%s: %w", path.Base(name), err)
		}
		out = append(out, Migration{
			Version: strings.TrimSuffix(path.Base(name), ".sql"),
			Class:   class,
			SQL:     string(body),
		})
	}
	return out, nil
}

// parseClass reads the directive from the LEADING comment block only.
//
// Scanning the whole file would let a directive quoted in a later comment, or
// inside an example, decide the class of the migration that quotes it.
func parseClass(body string) (Class, error) {
	var found Class
	for _, line := range strings.Split(body, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if !strings.HasPrefix(line, "--") {
			break // the first statement: the header block is over
		}
		if !strings.HasPrefix(line, classDirective) {
			continue
		}
		var c Class
		switch Class(strings.TrimSpace(strings.TrimPrefix(line, classDirective))) {
		case ClassSafe:
			c = ClassSafe
		case ClassDestructive:
			c = ClassDestructive
		default:
			return "", fmt.Errorf("unknown class in %q", line)
		}
		// Two headers would make the class depend on which one a reader notices
		// first. Refuse rather than pick.
		if found != "" {
			return "", fmt.Errorf("two class headers (%s then %s): a migration declares one", found, c)
		}
		found = c
	}
	if found != "" {
		return found, nil
	}
	return "", fmt.Errorf("no %q header: every migration declares what it does to the data", strings.TrimSpace(classDirective))
}

// EnsureLedger creates the ledger if it is absent. The column names match what
// apps/api/apply-migrations.sh created, so the rows already on the test box are
// read, not orphaned.
func EnsureLedger(db *gorm.DB) error {
	return db.Exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
		version    text PRIMARY KEY,
		applied_at timestamptz NOT NULL DEFAULT now()
	)`).Error
}

// Applied returns the versions the ledger already holds.
func Applied(db *gorm.DB) (map[string]bool, error) {
	var versions []string
	if err := db.Raw("SELECT version FROM schema_migrations").Scan(&versions).Error; err != nil {
		return nil, err
	}
	out := make(map[string]bool, len(versions))
	for _, v := range versions {
		out[v] = true
	}
	return out, nil
}

// Pending returns the migrations the ledger does not hold, in order.
func Pending(all []Migration, applied map[string]bool) []Migration {
	var out []Migration
	for _, m := range all {
		if !applied[m.Version] {
			out = append(out, m)
		}
	}
	return out
}

// isFresh reports whether this database holds no application tables.
//
// It asks about ANY ordinary table in `public` other than the ledger, not about
// `users` alone. EnsureLedger has already created schema_migrations by the time
// this runs, so that one is excluded; anything else means somebody has a schema
// here, and a schema nobody recorded must be baselined by a person.
//
// Naming one sentinel table was the earlier version and it failed open twice: it
// read pg_class across every schema, so a `users` table in any namespace counted,
// and a database holding other application tables but no public.users was
// treated as empty and baselined with no human in the loop. This is the only
// path that writes the ledger unattended, so it fails closed instead.
func isFresh(db *gorm.DB) (bool, error) {
	var n int64
	if err := db.Raw(`SELECT count(*) FROM pg_class c
		JOIN pg_namespace ns ON ns.oid = c.relnamespace
		WHERE ns.nspname = 'public' AND c.relkind = 'r' AND c.relname <> 'schema_migrations'`).
		Scan(&n).Error; err != nil {
		return false, err
	}
	return n == 0, nil
}

// validPrefixes lists what --baseline will accept, for an error message.
func validPrefixes(all []Migration) []string {
	seen := map[string]bool{}
	var out []string
	for _, m := range all {
		if p := m.prefix(); !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	return out
}

// Baseline records every migration at or below prefix as applied, without
// running any of it. It is how an existing database joins the ledger.
//
// The prefix must be three digits and must name a migration that exists.
// Comparison is lexicographic, so a typo used to fail open in the worst
// direction: "26" and "foo" both sort above every "0xx" prefix, which recorded
// the ENTIRE set as applied and ran none of it — the operator asks to adopt part
// of the history and silently adopts all of it.
func Baseline(db *gorm.DB, all []Migration, prefix string) ([]string, error) {
	if len(prefix) != 3 || strings.Trim(prefix, "0123456789") != "" {
		return nil, fmt.Errorf(
			"baseline %q: want a 3-digit migration prefix, for example 026", prefix)
	}
	known := false
	for _, m := range all {
		if m.prefix() == prefix {
			known = true
			break
		}
	}
	if !known {
		return nil, fmt.Errorf(
			"baseline %q: no migration has that prefix. Known prefixes: %s",
			prefix, strings.Join(validPrefixes(all), " "))
	}
	if err := EnsureLedger(db); err != nil {
		return nil, err
	}
	var recorded []string
	err := db.Transaction(func(tx *gorm.DB) error {
		for _, m := range all {
			if m.prefix() > prefix {
				continue
			}
			res := tx.Exec(
				"INSERT INTO schema_migrations (version) VALUES (?) ON CONFLICT DO NOTHING", m.Version)
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected == 1 {
				recorded = append(recorded, m.Version)
			}
		}
		return nil
	})
	return recorded, err
}

// Options tunes one Run.
type Options struct {
	// Logf reports each decision. nil discards.
	Logf func(format string, args ...any)
}

// Result says what one Run did.
type Result struct {
	Applied   []string
	Baselined []string
}

// Run brings the database up to date.
//
// Each migration applies inside its own transaction together with its ledger
// row, so a failure leaves neither the change nor the claim that it happened.
// Postgres gives transactional DDL, which is what makes that true for schema
// statements and not only for data.
//
// The cost of that guarantee: a statement Postgres refuses to run inside a
// transaction block cannot be used here. CREATE INDEX CONCURRENTLY and
// ALTER TYPE ... ADD VALUE are the two that come up. No shipped migration needs
// either. If one ever does it needs its own path, not a loosened transaction:
// the alternative is a half-applied file with no record of it.
//
// A whole file goes to the server in one Exec with no bind arguments, so the
// driver takes pgx's simple-protocol path and a multi-statement file arrives
// whole, the way psql used to send it. The tests that drive the real 025 and
// 027 pin that, because both are multi-statement.
func Run(db *gorm.DB, all []Migration, opts Options) (Result, error) {
	logf := opts.Logf
	if logf == nil {
		logf = func(string, ...any) {}
	}
	var result Result

	if err := EnsureLedger(db); err != nil {
		return result, fmt.Errorf("ledger: %w", err)
	}
	applied, err := Applied(db)
	if err != nil {
		return result, fmt.Errorf("read ledger: %w", err)
	}
	pending := Pending(all, applied)
	if len(pending) == 0 {
		logf("migrations: up to date (%d applied)", len(applied))
		return result, nil
	}

	if len(applied) == 0 {
		fresh, ferr := isFresh(db)
		if ferr != nil {
			return result, fmt.Errorf("detect fresh database: %w", ferr)
		}
		if !fresh {
			return result, fmt.Errorf(
				"%w: %d migrations are pending (%s … %s) and this schema already holds tables. "+
					"Somebody applied these by hand. Verify what is really applied, then record it with "+
					"`migrate --baseline <prefix>` — replaying a transform over live rows is the failure this refuses",
				ErrNeedsBaseline, len(pending), pending[0].Version, pending[len(pending)-1].Version)
		}
		// Nothing to preserve, and no numbered migration can run before the
		// tables exist. AutoMigrate builds the schema from the models instead.
		recorded, berr := Baseline(db, all, all[len(all)-1].prefix())
		if berr != nil {
			return result, fmt.Errorf("baseline a fresh database: %w", berr)
		}
		result.Baselined = recorded
		logf("migrations: fresh database — baselined %d migrations, applied none", len(recorded))
		return result, nil
	}

	// Name what this deploy is about to do to the data before it does it, so
	// the deploy log carries it. This is a report, not a gate: see the package
	// header on why a destructive migration does not stop a deploy.
	for _, m := range pending {
		if m.Class != ClassSafe {
			logf("migrations: %s is %s and will be applied", m.Version, m.Class)
		}
	}

	for _, m := range pending {
		logf("migrations: applying %s (%s)", m.Version, m.Class)
		if err := db.Transaction(func(tx *gorm.DB) error {
			if err := tx.Exec(m.SQL).Error; err != nil {
				return err
			}
			return tx.Exec("INSERT INTO schema_migrations (version) VALUES (?)", m.Version).Error
		}); err != nil {
			return result, fmt.Errorf("apply %s: %w", m.Version, err)
		}
		result.Applied = append(result.Applied, m.Version)
	}
	logf("migrations: applied %d", len(result.Applied))
	return result, nil
}
