package config

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func cadenceConfigYAML(block string) string {
	return schedulerGuardConfigYAML + block
}

func TestCadence_DefaultsWithoutTheBlock(t *testing.T) {
	_, tuning := LoadConfig("development", writeConfigFile(t, schedulerGuardConfigYAML))
	if tuning.Cadence != DefaultCadence() {
		t.Fatalf("cadence = %+v, want the defaults %+v", tuning.Cadence, DefaultCadence())
	}
	want := Cadence{
		Completion: 10 * time.Minute,
		RefundLoop: 30 * time.Second,
		SolanaLoop: 10 * time.Second,
		Offsite:    time.Minute,
		MaxBackoff: 5 * time.Minute,
	}
	if DefaultCadence() != want {
		t.Fatalf("production cadence changed: %+v", DefaultCadence())
	}
}

func TestCadence_OverridesOnlyTheNamedFields(t *testing.T) {
	appCfg, tuning := LoadConfig("development", writeConfigFile(t, cadenceConfigYAML(`
  scheduler_cadence:
    completion: 15s
    max_backoff: 10s
`)))
	want := DefaultCadence()
	want.Completion = 15 * time.Second
	want.MaxBackoff = 10 * time.Second
	if tuning.Cadence != want {
		t.Fatalf("cadence = %+v, want %+v", tuning.Cadence, want)
	}
	if !appCfg.SchedulerCadenceSet {
		t.Fatal("SchedulerCadenceSet is false with an override present")
	}
}

func TestCadence_RefusesANonPositiveValue(t *testing.T) {
	defer func() {
		if r := recover(); r == nil || !strings.Contains(fmt.Sprint(r), "dev.scheduler_cadence.offsite") {
			t.Fatalf("panic = %v, want one naming dev.scheduler_cadence.offsite", r)
		}
	}()
	LoadConfig("development", writeConfigFile(t, cadenceConfigYAML(`
  scheduler_cadence:
    offsite: 0s
`)))
}

// A production scheduler must run production's cadence.
func TestLoadScheduler_RefusesACadenceOverrideInProduction(t *testing.T) {
	for _, appEnv := range []string{"", "production", "development"} {
		t.Run(fmt.Sprintf("appenv=%q", appEnv), func(t *testing.T) {
			t.Setenv("APP_ENV", appEnv)
			t.Setenv("APP_CONFIG_PATH", writeConfigFile(t, cadenceConfigYAML(`
  scheduler_cadence:
    completion: 15s
`)))
			t.Setenv("SECRETS_CONFIG_PATH", writeSecretsFile(t, schedulerGuardSecretsYAML))
			t.Setenv("POSTGRES_HOST", "db")
			t.Setenv("POSTGRES_USER", "root")
			t.Setenv("GATEWAY_MOCK_NONCE", "")
			t.Setenv("GATEWAY_CONFIRMATION_BLOCKS", "")
			if appEnv == "development" {
				if cfg := LoadScheduler(); cfg.Tuning.Cadence.Completion != 15*time.Second {
					t.Fatalf("completion = %v, want 15s", cfg.Tuning.Cadence.Completion)
				}
				return
			}
			defer func() {
				if r := recover(); r == nil || !strings.Contains(fmt.Sprint(r), "SCHEDULER_CADENCE") {
					t.Fatalf("panic = %v, want one naming SCHEDULER_CADENCE", r)
				}
			}()
			LoadScheduler()
		})
	}
}

// The API reads no cadence, but the dev group's rule is per group, not per binary.
func TestLoadAPI_RefusesACadenceOverrideInProduction(t *testing.T) {
	t.Setenv("APP_ENV", "production")
	t.Setenv("APP_CONFIG_PATH", writeConfigFile(t, apiGuardConfigYAML(false)+`
  scheduler_cadence:
    completion: 15s
`))
	t.Setenv("SECRETS_CONFIG_PATH", writeSecretsFile(t, apiGuardSecretsYAML))
	t.Setenv("POSTGRES_HOST", "db")
	t.Setenv("POSTGRES_USER", "root")
	t.Setenv("GATEWAY_MOCK_NONCE", "")
	t.Setenv("GATEWAY_CONFIRMATION_BLOCKS", "")
	defer func() {
		if r := recover(); r == nil || !strings.Contains(fmt.Sprint(r), "SCHEDULER_CADENCE") {
			t.Fatalf("panic = %v, want one naming SCHEDULER_CADENCE", r)
		}
	}()
	LoadAPI()
}
