package config

import (
	"fmt"
	"reflect"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/errtrack"
)

// The guard for a quiet failure mode: someone adds a field to SecretsConfig,
// wires it into the service, and forgets registerSecretsForRedaction — and
// from that day every Sentry event may carry the new secret in clear text.
// Nothing else in the repo would notice.
//
// The test does not parse the function; it exercises it. Every string field
// gets a unique plausible-length sentinel via reflection, the REAL
// registration function runs, and every sentinel must then be scrubbed from a
// sample string. A forgotten field fails by name. A non-string field fails
// loudly too, because the registration function (and this guard) would need
// deliberate extension to cover it.
func TestEverySecretsConfigFieldIsRegisteredForRedaction(t *testing.T) {
	var s SecretsConfig
	v := reflect.ValueOf(&s).Elem()
	ty := v.Type()

	sentinels := make(map[string]string, v.NumField())
	for i := 0; i < v.NumField(); i++ {
		f := ty.Field(i)
		if f.Type.Kind() != reflect.String {
			t.Fatalf("SecretsConfig.%s is %s — registerSecretsForRedaction and this guard only handle string fields; extend both deliberately", f.Name, f.Type)
		}
		// Long enough that errtrack's "implausibly short" filter keeps it.
		sentinel := fmt.Sprintf("guard-%s-4f9c2d81a6e35b07c9d24f81a6e35b07", f.Name)
		v.Field(i).SetString(sentinel)
		sentinels[f.Name] = sentinel
	}

	registerSecretsForRedaction(s)

	for field, sentinel := range sentinels {
		scrubbed := errtrack.ScrubString("privy verify failed for " + sentinel + " (context)")
		if strings.Contains(scrubbed, sentinel) {
			t.Errorf("SecretsConfig.%s is NOT registered for redaction — a secret field was added without updating registerSecretsForRedaction", field)
		}
	}
}
