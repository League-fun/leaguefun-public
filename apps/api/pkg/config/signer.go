package config

import (
	"fmt"

	"github.com/League-fun/leaguefun/apps/api/pkg/signerhealth"
)

// Default signer runway thresholds, in operations. A wave mints a few leagues
// an hour, so 10 operations is a few hours of runway.
const (
	DefaultSignerRunwayWarn     = 50
	DefaultSignerRunwayCritical = 10
)

// signerConfigDoc is the signer: group of config.yaml.
type signerConfigDoc struct {
	RunwayWarnOperations     uint64 `yaml:"runway_warn_operations"`
	RunwayCriticalOperations uint64 `yaml:"runway_critical_operations"`
}

// loadSignerRunway fills a zero threshold with its default and refuses a
// critical threshold at or above the warning one, which would skip the warning.
func loadSignerRunway(path string, doc signerConfigDoc) signerhealth.Thresholds {
	t := signerhealth.Thresholds{Warn: doc.RunwayWarnOperations, Critical: doc.RunwayCriticalOperations}
	if t.Warn == 0 {
		t.Warn = DefaultSignerRunwayWarn
	}
	criticalSource := "set"
	if t.Critical == 0 {
		t.Critical = DefaultSignerRunwayCritical
		criticalSource = "the default, because it is unset"
	}
	if t.Critical >= t.Warn {
		panic(fmt.Sprintf("config %q: signer.runway_critical_operations (%d, %s) must be below signer.runway_warn_operations (%d)", path, t.Critical, criticalSource, t.Warn))
	}
	return t
}
