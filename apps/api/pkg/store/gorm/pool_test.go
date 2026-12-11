package gormstore

import (
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"gorm.io/gorm"
)

// The address is not dialed: with no automatic ping the handle opens lazily.
const unreachableDSN = "host=127.0.0.1 port=1 user=root sslmode=disable"

func TestOpen_AppliesThePool(t *testing.T) {
	db, err := Open(unreachableDSN, config.Pool{MaxOpen: 7, MaxIdle: 2, MaxLifetime: time.Minute},
		&gorm.Config{DisableAutomaticPing: true})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()
	if got := sqlDB.Stats().MaxOpenConnections; got != 7 {
		t.Fatalf("MaxOpenConnections = %d, want 7", got)
	}
}
