package gormstore

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// A new account is named by its username, not by the linked X handle
// (docs/DECISIONS.md, 2026-12-04, row 2). On this path the value comes from
// the default in models.User's gorm tag, which gorm binds whenever the field
// is zero, or from create's own field. Nothing else pins either: the schema
// snapshot records no column defaults.
func TestCreateNamesANewAccountByItsUsername(t *testing.T) {
	db, err := gorm.Open(postgres.New(postgres.Config{DSN: "host=unused"}),
		&gorm.Config{DryRun: true, DisableAutomaticPing: true, SkipDefaultTransaction: true})
	if err != nil {
		t.Fatalf("gorm.Open: %v", err)
	}
	var sql string
	var vars []any
	if err := db.Callback().Create().After("gorm:create").Register("capture", func(tx *gorm.DB) {
		sql = tx.Statement.SQL.String()
		vars = tx.Statement.Vars
	}); err != nil {
		t.Fatalf("register callback: %v", err)
	}

	repo := &gormUserRepo{db: db}
	// DryRun runs no statement, so RowsAffected stays 0 and create reads that
	// as the ON CONFLICT DO NOTHING path.
	if _, err := repo.Create(context.Background(), "did:privy:u1", "satoshi", nil); !errors.Is(err, store.ErrUserAlreadyRegistered) {
		t.Fatalf("Create: %v, want %v", err, store.ErrUserAlreadyRegistered)
	}

	// The captured statement is the only evidence below. An empty capture reads
	// the same as a column the INSERT omits, so a create that leaves gorm's
	// Create behind would pass every check that follows.
	if !strings.Contains(sql, `INSERT INTO "users"`) {
		t.Fatalf("captured statement is not the users INSERT: %q", sql)
	}

	// An INSERT that omits the column leaves it to the column default, which
	// migration 061 sets to TRUE. False is what must never reach the wire.
	if bound, ok := insertedValue(sql, vars, "prefers_username"); ok {
		if b, isBool := bound.(bool); !isBool || !b {
			t.Errorf("INSERT binds prefers_username = %#v, want true: %s", bound, sql)
		}
	}

	field, ok := reflect.TypeOf(models.User{}).FieldByName("PrefersUsername")
	if !ok {
		t.Fatal("models.User has no PrefersUsername field")
	}
	if tag := field.Tag.Get("gorm"); !strings.Contains(tag, "default:true") {
		t.Errorf("PrefersUsername gorm tag = %q, want default:true", tag)
	}
}

// insertedValue reports the value bound to one column of a single-row INSERT.
// The column list and the bind variables share an order.
func insertedValue(sql string, vars []any, column string) (any, bool) {
	open := strings.Index(sql, "(")
	end := strings.Index(sql, ")")
	if open < 0 || end < open {
		return nil, false
	}
	for i, col := range strings.Split(sql[open+1:end], ",") {
		if strings.Trim(strings.TrimSpace(col), `"`) != column {
			continue
		}
		if i >= len(vars) {
			return nil, false
		}
		return vars[i], true
	}
	return nil, false
}
