package config

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"

	"gopkg.in/yaml.v3"
)

func TestLoadConfig_DatabasePoolDefaults(t *testing.T) {
	appCfg, _ := LoadConfig("production", writeConfigFile(t, validConfigYAML))

	want := servicePools{api: DefaultAPIPool(), scheduler: DefaultSchedulerPool(), reporter: DefaultReporterPool()}
	if appCfg.dbPools != want {
		t.Fatalf("pools = %+v, want %+v", appCfg.dbPools, want)
	}
	for name, pool := range map[string]Pool{
		"api": want.api, "scheduler": want.scheduler, "reporter": want.reporter, "tool": DefaultToolPool(),
	} {
		if pool.MaxOpen <= 0 || pool.MaxIdle <= 0 || pool.MaxIdle > pool.MaxOpen || pool.MaxLifetime <= 0 {
			t.Errorf("%s default %+v is not a bounded pool", name, pool)
		}
	}
}

func TestLoadConfig_DatabasePoolOverrides(t *testing.T) {
	appCfg, _ := LoadConfig("production", writeConfigFile(t, validConfigYAML+`
database:
  pool:
    api:
      max_open: 12
      max_idle: 3
      max_lifetime: 5m
    scheduler:
      max_open: 2
`))

	if want := (Pool{MaxOpen: 12, MaxIdle: 3, MaxLifetime: 5 * time.Minute}); appCfg.dbPools.api != want {
		t.Errorf("api pool = %+v, want %+v", appCfg.dbPools.api, want)
	}
	// The default idle count is above the new limit, so it comes down with it.
	if want := (Pool{MaxOpen: 2, MaxIdle: 2, MaxLifetime: defaultPoolLifetime}); appCfg.dbPools.scheduler != want {
		t.Errorf("scheduler pool = %+v, want %+v", appCfg.dbPools.scheduler, want)
	}
	if appCfg.dbPools.reporter != DefaultReporterPool() {
		t.Errorf("reporter pool = %+v, want the default", appCfg.dbPools.reporter)
	}
}

// A value that database/sql reads as "no limit" must stop the boot.
func TestLoadConfig_DatabasePoolRefusesAnUnboundedValue(t *testing.T) {
	for name, block := range map[string]string{
		"negative max_open":  "scheduler:\n      max_open: -1",
		"negative max_idle":  "api:\n      max_idle: -1",
		"zero lifetime":      "reporter:\n      max_lifetime: 0s",
		"malformed lifetime": "api:\n      max_lifetime: soon",
	} {
		t.Run(name, func(t *testing.T) {
			path := writeConfigFile(t, validConfigYAML+"\ndatabase:\n  pool:\n    "+block+"\n")
			defer func() {
				if recover() == nil {
					t.Fatal("LoadConfig did not panic")
				}
			}()
			LoadConfig("production", path)
		})
	}
}

// The reporter loader must hand the reporter's pool to the binary.
func TestLoadReporter_CarriesTheReporterPool(t *testing.T) {
	dir := t.TempDir()
	configPath := filepath.Join(dir, "config.yaml")
	secretsPath := filepath.Join(dir, "secrets.yaml")
	writeReporterFixture(t, configPath, `
contract:
  gateway_contract_address: "0x0000000000000000000000000000000000000001"
  gateway_chain_id: "8453"
leagues:
  matchmaking_interval: 12h
privy:
  app_id: "reporter-app"
database:
  pool:
    reporter:
      max_open: 3
`)
	writeReporterFixture(t, secretsPath, `
gateway_rpc_url: "https://base.example/rpc"
privy_app_secret: "reporter-secret"
`)
	t.Setenv("APP_ENV", "development")
	t.Setenv("APP_CONFIG_PATH", configPath)
	t.Setenv("REPORTER_SECRETS_PATH", secretsPath)
	t.Setenv("POSTGRES_HOST", "db")
	t.Setenv("POSTGRES_USER", "root")

	if got, want := LoadReporter().Database.Pool, (Pool{MaxOpen: 3, MaxIdle: 2, MaxLifetime: defaultPoolLifetime}); got != want {
		t.Errorf("reporter pool = %+v, want %+v", got, want)
	}
}

// stubConnector opens connections that do nothing, so the pool's accounting
// runs with no database.
type stubConnector struct{}

func (stubConnector) Connect(context.Context) (driver.Conn, error) { return stubConn{}, nil }
func (stubConnector) Driver() driver.Driver                        { return nil }

type stubConn struct{}

func (stubConn) Prepare(string) (driver.Stmt, error) { return nil, driver.ErrSkip }
func (stubConn) Close() error                        { return nil }
func (stubConn) Begin() (driver.Tx, error)           { return nil, driver.ErrSkip }

func TestPool_ApplyBoundsTheHandle(t *testing.T) {
	db := sql.OpenDB(stubConnector{})
	defer db.Close()
	Pool{MaxOpen: 3, MaxIdle: 2, MaxLifetime: time.Hour}.Apply(db)

	if got := db.Stats().MaxOpenConnections; got != 3 {
		t.Fatalf("MaxOpenConnections = %d, want 3", got)
	}

	ctx := context.Background()
	var conns []*sql.Conn
	for range 3 {
		c, err := db.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		conns = append(conns, c)
	}
	// The pool is full, so a fourth caller waits and does not open a connection.
	waitCtx, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
	defer cancel()
	if c, err := db.Conn(waitCtx); err == nil {
		_ = c.Close()
		t.Fatal("a fourth connection opened past MaxOpen")
	}
	for _, c := range conns {
		_ = c.Close()
	}
	if got := db.Stats().Idle; got != 2 {
		t.Fatalf("idle connections = %d, want 2 (MaxIdle)", got)
	}
}

func TestPool_ApplySetsTheLifetime(t *testing.T) {
	db := sql.OpenDB(stubConnector{})
	defer db.Close()
	Pool{MaxOpen: 1, MaxIdle: 1, MaxLifetime: time.Millisecond}.Apply(db)

	ctx := context.Background()
	for range 2 {
		c, err := db.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		_ = c.Close()
		time.Sleep(20 * time.Millisecond)
	}
	if got := db.Stats().MaxLifetimeClosed; got == 0 {
		t.Fatal("no connection was closed for its age")
	}
}

// postgresDefaultMaxConnections is the value of the postgres image when the
// compose file sets no max_connections.
const postgresDefaultMaxConnections = 100

// connectionReserve is kept for the migration, the backup, the LISTEN
// connections and an operator's psql.
const connectionReserve = 15

var maxConnectionsFlag = regexp.MustCompile(`max_connections=(\d+)`)

// The pools and Postgres's limit live in different files. This test fails when
// a new default, a config.yaml override or a compose max_connections makes the
// services ask for more slots than Postgres has.
func TestDeployPoolsFitPostgresMaxConnections(t *testing.T) {
	root := filepath.Join("..", "..", "..", "..")
	for _, environment := range []string{"prod", "test"} {
		t.Run(environment, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(root, "deploy", environment, "compose.yaml"))
			if err != nil {
				t.Fatal(err)
			}
			var compose struct {
				Services map[string]struct {
					Command any `yaml:"command"`
				} `yaml:"services"`
			}
			if err := yaml.Unmarshal(raw, &compose); err != nil {
				t.Fatal(err)
			}
			db, ok := compose.Services["db"]
			if !ok {
				t.Fatal("no db service")
			}
			maxConnections := postgresDefaultMaxConnections
			command, err := yaml.Marshal(db.Command)
			if err != nil {
				t.Fatal(err)
			}
			if m := maxConnectionsFlag.FindStringSubmatch(string(command)); m != nil {
				maxConnections, _ = strconv.Atoi(m[1])
			} else if strings.Contains(string(command), "max_connections") {
				t.Fatalf("cannot read max_connections from the db command: %s", command)
			}

			raw, err = os.ReadFile(filepath.Join(root, "deploy", environment, "config.yaml"))
			if err != nil {
				t.Fatal(err)
			}
			var doc configFileDoc
			if err := yaml.Unmarshal(raw, &doc); err != nil {
				t.Fatal(err)
			}
			pools, err := resolvePools(doc.Database)
			if err != nil {
				t.Fatal(err)
			}

			need := pools.api.MaxOpen + pools.scheduler.MaxOpen + pools.reporter.MaxOpen +
				DefaultToolPool().MaxOpen + connectionReserve
			if need > maxConnections {
				t.Fatalf("api %d + scheduler %d + reporter %d + one command %d + reserve %d = %d, over max_connections %d",
					pools.api.MaxOpen, pools.scheduler.MaxOpen, pools.reporter.MaxOpen,
					DefaultToolPool().MaxOpen, connectionReserve, need, maxConnections)
			}
		})
	}
}
