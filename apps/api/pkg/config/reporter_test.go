package config

import (
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"gopkg.in/yaml.v3"
)

func TestReporterConfigDefaults(t *testing.T) {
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
	t.Setenv("POSTGRES_DB", "root")
	t.Setenv("GATEWAY_WS_RPC_URL", "")

	cfg := LoadReporter()
	wantLaunch := time.Date(2026, time.October, 1, 0, 0, 0, 0, time.UTC)
	if !cfg.LaunchDate.Equal(wantLaunch) {
		t.Errorf("LaunchDate = %s, want %s", cfg.LaunchDate, wantLaunch)
	}
	if cfg.Interval != time.Hour {
		t.Errorf("Interval = %s, want 1h", cfg.Interval)
	}
	if cfg.RequestPollInterval != time.Minute {
		t.Errorf("RequestPollInterval = %s, want 1m", cfg.RequestPollInterval)
	}
	if cfg.BaseLogRange != 432_000 {
		t.Errorf("BaseLogRange = %d, want 432000, one day of Base blocks", cfg.BaseLogRange)
	}
	if cfg.CloudflareAccountID != "" || cfg.CloudflareSiteTag != "" || cfg.CloudflareHost != "" || cfg.CloudflareToken != "" {
		t.Errorf("Cloudflare defaults are not empty: %+v", cfg)
	}
	if cfg.BaseRPCURL != "https://base.example/rpc" {
		t.Errorf("BaseRPCURL = %q", cfg.BaseRPCURL)
	}
}

func TestReporterConfigLoadsCloudflareHost(t *testing.T) {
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
reporter:
  cloudflare_host: " league.fun "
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
	t.Setenv("POSTGRES_DB", "root")
	t.Setenv("GATEWAY_WS_RPC_URL", "")

	if got := LoadReporter().CloudflareHost; got != "league.fun" {
		t.Errorf("CloudflareHost = %q, want league.fun", got)
	}
}

func TestReporterConfigLoadsBaseLogRange(t *testing.T) {
	load := func(t *testing.T, value string) *Reporter {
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
reporter:
  base_log_range: `+value+`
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
		t.Setenv("POSTGRES_DB", "root")
		t.Setenv("GATEWAY_WS_RPC_URL", "")
		return LoadReporter()
	}
	if got := load(t, "50000").BaseLogRange; got != 50_000 {
		t.Errorf("BaseLogRange = %d, want 50000", got)
	}
	if got := load(t, "0").BaseLogRange; got != 432_000 {
		t.Errorf("BaseLogRange = %d, want the default for 0", got)
	}
	defer func() {
		if recover() == nil {
			t.Error("a negative reporter.base_log_range did not stop the load")
		}
	}()
	load(t, "-1")
}

func TestReporterConfigCannotHoldNonReporterSecrets(t *testing.T) {
	forbiddenTypes := map[reflect.Type]bool{
		reflect.TypeOf(Gateway{}): true, reflect.TypeOf(Settlement{}): true,
		reflect.TypeOf(PrizeFiles{}): true, reflect.TypeOf(SecretsConfig{}): true,
	}
	allowed := map[string]bool{
		"PrivyAppSecret": true, "GatewayRPCURL": true, "SolanaRPCURL": true, "CloudflareAnalyticsToken": true,
	}
	deniedNames := make(map[string]bool)
	secretsType := reflect.TypeOf(SecretsConfig{})
	for i := range secretsType.NumField() {
		name := secretsType.Field(i).Name
		if !allowed[name] {
			deniedNames[name] = true
		}
	}
	var walk func(reflect.Type, string)
	walk = func(typ reflect.Type, path string) {
		for typ.Kind() == reflect.Pointer || typ.Kind() == reflect.Slice || typ.Kind() == reflect.Array {
			typ = typ.Elem()
		}
		if forbiddenTypes[typ] {
			t.Errorf("Reporter contains forbidden type %s at %s", typ, path)
			return
		}
		if typ.Kind() != reflect.Struct || typ.PkgPath() == "time" || typ.PkgPath() == "math/big" {
			return
		}
		for i := range typ.NumField() {
			field := typ.Field(i)
			fieldPath := strings.TrimPrefix(path+"."+field.Name, ".")
			if deniedNames[field.Name] {
				t.Errorf("Reporter contains forbidden secret field %s", fieldPath)
			}
			walk(field.Type, fieldPath)
		}
	}
	walk(reflect.TypeOf(Reporter{}), "Reporter")
}

func TestExtractReporterSecretsWritesOnlyAllowedKeys(t *testing.T) {
	source := filepath.Join(t.TempDir(), "secrets.yaml")
	destination := filepath.Join(t.TempDir(), "nested", "secrets.yaml")
	var sourceText strings.Builder
	typ := reflect.TypeOf(secretsDoc{})
	for i := range typ.NumField() {
		field := typ.Field(i)
		sourceText.WriteString(field.Tag.Get("yaml") + ": value-" + field.Name + "\n")
	}
	writeReporterFixture(t, source, sourceText.String())
	if err := ExtractReporterSecrets(source, destination); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(destination)
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]string
	if err := yaml.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	want := map[string]string{
		"privy_app_secret": "value-PrivyAppSecret", "gateway_rpc_url": "value-GatewayRPCURL",
		"solana_rpc_url": "value-SolanaRPCURL", "cloudflare_analytics_token": "value-CloudflareAnalyticsToken",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("reporter secrets = %#v, want %#v", got, want)
	}
	info, err := os.Stat(destination)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %o, want 600", info.Mode().Perm())
	}
}

func TestDeployReporterUsesNarrowSecretsVolume(t *testing.T) {
	root := filepath.Join("..", "..", "..", "..")
	for _, environment := range []string{"test", "prod"} {
		raw, err := os.ReadFile(filepath.Join(root, "deploy", environment, "compose.yaml"))
		if err != nil {
			t.Fatal(err)
		}
		var doc struct {
			Services map[string]struct {
				NetworkMode string   `yaml:"network_mode"`
				Secrets     []string `yaml:"secrets"`
				Volumes     []string `yaml:"volumes"`
			} `yaml:"services"`
		}
		if err := yaml.Unmarshal(raw, &doc); err != nil {
			t.Fatal(err)
		}
		reporter := doc.Services["reporter"]
		if slices.Contains(reporter.Secrets, "app_secrets") {
			t.Errorf("%s reporter mounts app_secrets", environment)
		}
		if !slices.Contains(reporter.Volumes, "reporter_secrets:/run/reporter-secrets:ro") {
			t.Errorf("%s reporter volumes = %v", environment, reporter.Volumes)
		}
		if doc.Services["reporter-secrets"].NetworkMode != "none" {
			t.Errorf("%s reporter-secrets network mode is not none", environment)
		}
	}
}

func writeReporterFixture(t *testing.T, path, contents string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}
}
