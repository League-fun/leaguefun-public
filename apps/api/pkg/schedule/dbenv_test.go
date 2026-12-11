package schedule

import (
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"gorm.io/gorm"
)

// scheduleEnv is a migrated scratch database and a store over it.
func scheduleEnv(t *testing.T) (*gorm.DB, store.Store) {
	t.Helper()
	db, dsn := migrationDB(t)
	runMigration(t, db)
	s, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	return db, s
}
