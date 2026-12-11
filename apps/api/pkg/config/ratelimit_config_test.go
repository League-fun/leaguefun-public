package config

import (
	"reflect"
	"testing"
)

// TestRateLimit_WithDefaults_FillsZeros documents that a fully zero/absent
// rate_limit block yields the built-in defaults, mirroring the
// TokenDecimals defaulting in LoadAPI.
func TestRateLimit_WithDefaults_FillsZeros(t *testing.T) {
	got := RateLimit{}.withDefaults()
	want := RateLimit{
		PerIPRPM:              defaultPerIPRPM,
		PerIPBurst:            defaultPerIPBurst,
		SensitivePerUserRPM:   defaultSensitivePerUserRPM,
		SensitivePerUserBurst: defaultSensitivePerUserBurst,
		ByCodePerUserRPM:      defaultByCodePerUserRPM,
		ByCodePerUserBurst:    defaultByCodePerUserBurst,
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("withDefaults on zero value = %+v, want %+v", got, want)
	}
	// Guard the concrete numbers the ops docs / config.example.yaml advertise.
	if want.PerIPRPM != 120 || want.PerIPBurst != 60 ||
		want.SensitivePerUserRPM != 30 || want.SensitivePerUserBurst != 10 ||
		want.ByCodePerUserRPM != 10 || want.ByCodePerUserBurst != 5 {
		t.Fatalf("default rate-limit constants drifted from the documented values: %+v", want)
	}
}

// TestRateLimit_WithDefaults_PreservesExplicit documents that positive values
// pass through untouched, the -1 "disabled" sentinel survives defaulting (so
// the middleware can turn a limiter off for local E2E), and TrustedProxies is
// carried through verbatim.
func TestRateLimit_WithDefaults_PreservesExplicit(t *testing.T) {
	in := RateLimit{
		TrustedProxies:        []string{"10.0.0.0/8", "192.168.0.0/16"},
		PerIPRPM:              500, // positive → kept
		PerIPBurst:            0,   // absent → defaulted
		SensitivePerUserRPM:   -1,  // disabled → kept as -1
		SensitivePerUserBurst: 7,   // positive → kept
		ByCodePerUserRPM:      -1,  // disabled → kept as -1
		ByCodePerUserBurst:    0,   // absent → defaulted
	}
	got := in.withDefaults()

	if got.PerIPRPM != 500 {
		t.Errorf("PerIPRPM = %d, want 500 (explicit preserved)", got.PerIPRPM)
	}
	if got.PerIPBurst != defaultPerIPBurst {
		t.Errorf("PerIPBurst = %d, want default %d (absent → default)", got.PerIPBurst, defaultPerIPBurst)
	}
	if got.SensitivePerUserRPM != -1 {
		t.Errorf("SensitivePerUserRPM = %d, want -1 (disabled sentinel preserved)", got.SensitivePerUserRPM)
	}
	if got.SensitivePerUserBurst != 7 {
		t.Errorf("SensitivePerUserBurst = %d, want 7 (explicit preserved)", got.SensitivePerUserBurst)
	}
	if got.ByCodePerUserRPM != -1 {
		t.Errorf("ByCodePerUserRPM = %d, want -1 (disabled sentinel preserved)", got.ByCodePerUserRPM)
	}
	if got.ByCodePerUserBurst != defaultByCodePerUserBurst {
		t.Errorf("ByCodePerUserBurst = %d, want default %d (absent → default)", got.ByCodePerUserBurst, defaultByCodePerUserBurst)
	}
	if !reflect.DeepEqual(got.TrustedProxies, in.TrustedProxies) {
		t.Errorf("TrustedProxies = %v, want %v (passed through untouched)", got.TrustedProxies, in.TrustedProxies)
	}
}

// TestLoadConfig_ParsesRateLimitBlock documents that the rate_limit: YAML block
// unmarshals into AppConfig.RateLimit as RAW (un-defaulted) values — LoadAPI
// applies withDefaults later. An explicit -1 survives the parse.
func TestLoadConfig_ParsesRateLimitBlock(t *testing.T) {
	path := writeConfigFile(t, `
contract:
  gateway_contract_address: "0xMainnetContract"
privy:
  app_id: "mainnet-app-id"
  client_id: "mainnet-client-id"
leagues:
  matchmaking_interval: 12h
rate_limit:
  trusted_proxies: ["10.0.0.0/8", "192.168.0.0/16"]
  per_ip_rpm: 200
  per_ip_burst: 80
  sensitive_per_user_rpm: -1
  bycode_per_user_rpm: 7
`)

	appCfg, _ := LoadConfig("production", path)
	rl := appCfg.RateLimit

	if rl.PerIPRPM != 200 || rl.PerIPBurst != 80 {
		t.Errorf("per_ip parse = %d/%d, want 200/80", rl.PerIPRPM, rl.PerIPBurst)
	}
	if rl.SensitivePerUserRPM != -1 {
		t.Errorf("sensitive_per_user_rpm parse = %d, want -1 (raw, un-defaulted)", rl.SensitivePerUserRPM)
	}
	if rl.ByCodePerUserRPM != 7 {
		t.Errorf("bycode_per_user_rpm parse = %d, want 7", rl.ByCodePerUserRPM)
	}
	// Absent sub-keys must stay 0 at parse time (defaults come later in LoadAPI).
	if rl.SensitivePerUserBurst != 0 || rl.ByCodePerUserBurst != 0 {
		t.Errorf("absent burst keys should parse as 0, got %d/%d", rl.SensitivePerUserBurst, rl.ByCodePerUserBurst)
	}
	if len(rl.TrustedProxies) != 2 || rl.TrustedProxies[0] != "10.0.0.0/8" || rl.TrustedProxies[1] != "192.168.0.0/16" {
		t.Errorf("trusted_proxies parse = %v, want [10.0.0.0/8 192.168.0.0/16]", rl.TrustedProxies)
	}
}
