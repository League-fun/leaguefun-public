package gormstore

import (
	"context"
	"strings"
	"testing"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

// A false PushEnabled must reach the INSERT. GORM otherwise omits a zero value
// that has a column default, and the default is true.
func TestSetPreference_InsertCarriesFalse(t *testing.T) {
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

	repo := &gormPushRepo{db: db}
	if err := repo.SetPreference(context.Background(), "did:privy:u1", models.NotifLeagueCompleted, false); err != nil {
		t.Fatalf("SetPreference: %v", err)
	}
	if !strings.Contains(sql, `"push_enabled"`) {
		t.Fatalf("INSERT omits push_enabled: %s", sql)
	}
	found := false
	for _, v := range vars {
		if b, ok := v.(bool); ok && !b {
			found = true
		}
	}
	if !found {
		t.Fatalf("INSERT does not bind false: %s %v", sql, vars)
	}
}
