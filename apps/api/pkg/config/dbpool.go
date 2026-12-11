package config

import (
	"database/sql"
	"fmt"
	"strings"
	"time"
)

// Pool bounds the Postgres connections one process holds.
//
// database/sql has no limit by default. With no limit, concurrent requests on
// the API can take every Postgres connection slot, and Postgres then refuses
// the scheduler, the migration and the backup.
type Pool struct {
	MaxOpen     int
	MaxIdle     int
	MaxLifetime time.Duration
}

// Apply sets the limits on db.
func (p Pool) Apply(db *sql.DB) {
	db.SetMaxOpenConns(p.MaxOpen)
	db.SetMaxIdleConns(p.MaxIdle)
	db.SetConnMaxLifetime(p.MaxLifetime)
}

// defaultPoolLifetime recycles a connection, so one backend does not keep its
// memory for the life of the process on a 4 GB box.
const defaultPoolLifetime = 30 * time.Minute

// The defaults fit together under Postgres's default max_connections of 100.
// Every service connects as the superuser, so Postgres reserves no slot. The
// sum of the three services and one operator command leaves room for the
// migration, the backup, the LISTEN connections and psql.
// TestDeployPoolsFitPostgresMaxConnections checks the sum against each deploy
// compose file.

// DefaultAPIPool is the API's pool. A public price read uses three connections
// at the same time, so 30 serves ten of them and the others wait.
func DefaultAPIPool() Pool {
	return Pool{MaxOpen: 30, MaxIdle: 10, MaxLifetime: defaultPoolLifetime}
}

// DefaultSchedulerPool is the scheduler's pool. Its tickers and chain loops
// run at the same time, and a short pool would delay a payout.
func DefaultSchedulerPool() Pool {
	return Pool{MaxOpen: 25, MaxIdle: 5, MaxLifetime: defaultPoolLifetime}
}

// DefaultReporterPool is the reporter's pool. It runs one report at a time.
func DefaultReporterPool() Pool {
	return Pool{MaxOpen: 4, MaxIdle: 2, MaxLifetime: defaultPoolLifetime}
}

// DefaultToolPool is the pool of an operator command (cmd/*), which runs
// beside the live services.
func DefaultToolPool() Pool {
	return Pool{MaxOpen: 10, MaxIdle: 2, MaxLifetime: defaultPoolLifetime}
}

// poolDoc is one service's entry under database.pool in config.yaml. An absent
// or zero field keeps the default.
type poolDoc struct {
	MaxOpen     int    `yaml:"max_open"`
	MaxIdle     int    `yaml:"max_idle"`
	MaxLifetime string `yaml:"max_lifetime"`
}

type databaseConfigDoc struct {
	Pool struct {
		API       poolDoc `yaml:"api"`
		Scheduler poolDoc `yaml:"scheduler"`
		Reporter  poolDoc `yaml:"reporter"`
	} `yaml:"pool"`
}

// servicePools holds the resolved pool of each service. Each binary reads the
// same config.yaml, so each one validates all three.
type servicePools struct {
	api, scheduler, reporter Pool
}

func resolvePools(doc databaseConfigDoc) (servicePools, error) {
	api, err := resolvePool("api", doc.Pool.API, DefaultAPIPool())
	if err != nil {
		return servicePools{}, err
	}
	scheduler, err := resolvePool("scheduler", doc.Pool.Scheduler, DefaultSchedulerPool())
	if err != nil {
		return servicePools{}, err
	}
	reporter, err := resolvePool("reporter", doc.Pool.Reporter, DefaultReporterPool())
	if err != nil {
		return servicePools{}, err
	}
	return servicePools{api: api, scheduler: scheduler, reporter: reporter}, nil
}

// resolvePool refuses a negative value. database/sql reads a MaxOpen of 0 or
// less as "no limit", which is the state this type exists to prevent.
func resolvePool(service string, doc poolDoc, def Pool) (Pool, error) {
	key := "database.pool." + service
	pool := def
	if doc.MaxOpen < 0 || doc.MaxIdle < 0 {
		return Pool{}, fmt.Errorf("%s: max_open and max_idle must not be negative", key)
	}
	if doc.MaxOpen > 0 {
		pool.MaxOpen = doc.MaxOpen
	}
	if doc.MaxIdle > 0 {
		pool.MaxIdle = doc.MaxIdle
	}
	if pool.MaxIdle > pool.MaxOpen {
		pool.MaxIdle = pool.MaxOpen
	}
	if raw := strings.TrimSpace(doc.MaxLifetime); raw != "" {
		lifetime, err := time.ParseDuration(raw)
		if err != nil || lifetime <= 0 {
			return Pool{}, fmt.Errorf("%s.max_lifetime must be a positive duration, got %q", key, raw)
		}
		pool.MaxLifetime = lifetime
	}
	return pool, nil
}
