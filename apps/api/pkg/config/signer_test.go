package config

import (
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/signerhealth"
)

func TestLoadConfig_SignerRunway(t *testing.T) {
	appCfg, _ := LoadConfig("production", writeConfigFile(t, validConfigYAML))
	if want := (signerhealth.Thresholds{Warn: DefaultSignerRunwayWarn, Critical: DefaultSignerRunwayCritical}); appCfg.SignerRunway != want {
		t.Fatalf("default runway = %+v, want %+v", appCfg.SignerRunway, want)
	}

	appCfg, _ = LoadConfig("production", writeConfigFile(t, validConfigYAML+`
signer:
  runway_warn_operations: 200
  runway_critical_operations: 40
`))
	if want := (signerhealth.Thresholds{Warn: 200, Critical: 40}); appCfg.SignerRunway != want {
		t.Fatalf("configured runway = %+v, want %+v", appCfg.SignerRunway, want)
	}
}

func TestLoadConfig_SignerRunwayRefusesCriticalAtOrAboveWarn(t *testing.T) {
	path := writeConfigFile(t, validConfigYAML+`
signer:
  runway_warn_operations: 20
  runway_critical_operations: 20
`)
	defer func() {
		if recover() == nil {
			t.Fatal("a critical threshold equal to the warning one did not panic")
		}
	}()
	LoadConfig("production", path)
}
