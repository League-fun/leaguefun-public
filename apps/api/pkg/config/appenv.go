package config

import "fmt"

// Mode is a service's resolved runtime mode, derived from APP_ENV by
// ResolveMode. It is the single fail-closed gate for every dev and mock
// affordance.
type Mode string

const (
	// ModeProduction is the strict, fail-closed default. Any APP_ENV outside
	// the dev allowlist resolves here, so a real-money deployment refuses to
	// boot with dev or mock flags set.
	ModeProduction Mode = "production"
	// ModeDevelopment enables the dev and mock affordances (DEV_API,
	// TEST_VERIFICATION_KEY, GATEWAY_MOCK_NONCE, COINGECKO_BASE_URL).
	ModeDevelopment Mode = "development"
)

// devAppEnvAllowlist is the exact set of APP_ENV values that enable dev mode.
// Membership is an exact string match, with no ToLower or TrimSpace: a typo
// such as "Dev" or " development" must fail closed to production rather than
// unlock the dev and mock affordances on a real-money service.
var devAppEnvAllowlist = map[string]struct{}{
	"development": {},
	"dev":         {},
	"local":       {},
	"test":        {},
}

// ResolveMode maps a raw APP_ENV string to a runtime Mode, fail-closed. It
// returns ModeDevelopment only for an exact match in the dev allowlist
// {"development","dev","local","test"}. Every other value — empty, "prod",
// "PROD", "Production", "staging", or anything with surrounding whitespace —
// resolves to ModeProduction.
func ResolveMode(appEnv string) Mode {
	if _, ok := devAppEnvAllowlist[appEnv]; ok {
		return ModeDevelopment
	}
	return ModeProduction
}

// forbiddenDevMockFlags returns the names of the dev and mock flags that are
// set, so a caller in ModeProduction can refuse to boot and name what is wrong.
// The returned order is stable, for deterministic panic messages and tests.
// Only testVerificationKey is API-only, because the scheduler never verifies
// JWTs and passes ""; both callers read every other parameter off the same
// parsed config.yaml, so both guards see them identically.
//
// coinGeckoBaseURL redirects every price and coin-validation call to an
// arbitrary host. Unset it is inert; set on a real-money deploy it feeds the
// snapshot pipeline attacker-chosen prices, which is the whole scoring and
// prize surface. Both services check it: the API validates coins through it and
// the scheduler snapshots prices through it.
//
// scheduledLeaguesImmediateStart skips the midnight-alignment cold start for
// the first scheduled-league wave. Only the scheduler acts on it, but both
// services guard it, because either can boot against a config.yaml carrying it.
func forbiddenDevMockFlags(devAPI bool, testVerificationKey, mockNonce, coinGeckoBaseURL string) []string {
	var forbidden []string
	if devAPI {
		forbidden = append(forbidden, "DEV_API")
	}
	if testVerificationKey != "" {
		forbidden = append(forbidden, "TEST_VERIFICATION_KEY")
	}
	if mockNonce != "" {
		forbidden = append(forbidden, "GATEWAY_MOCK_NONCE")
	}
	if coinGeckoBaseURL != "" {
		forbidden = append(forbidden, "COINGECKO_BASE_URL")
	}
	return forbidden
}

// devAppEnvAllowlistString renders the dev allowlist for panic and log
// messages in a stable order, so an operator who hit the fail-closed guard sees
// which APP_ENV values enable dev mode.
func devAppEnvAllowlistString() string {
	return `{"development","dev","local","test"}`
}

// confirmationBlocksSafeInProduction reports whether the reorg confirmation
// depth (GATEWAY_CONFIRMATION_BLOCKS) is acceptable for the given mode. Depth 0
// disables the gate, so money events commit to the DB immediately and a shallow
// reorg can leave a confirmed write referencing an event that no longer exists
// on chain. Only an instant-finality dev or test chain tolerates that, so 0 is
// unsafe in ModeProduction and any non-zero depth is safe in either mode. It is
// a separate numeric check because forbiddenDevMockFlags reports bool and
// string flags.
func confirmationBlocksSafeInProduction(mode Mode, n uint64) bool {
	if mode != ModeProduction {
		return true
	}
	return n != 0
}

// confirmationBlocksPanicMessage builds the panic message LoadAPI and
// LoadScheduler share when ModeProduction resolves but
// GATEWAY_CONFIRMATION_BLOCKS is 0. It echoes the raw APP_ENV so an unset value
// or an ops typo is visible.
func confirmationBlocksPanicMessage(appEnv string) string {
	return fmt.Sprintf(
		"runtime mode resolved to production (APP_ENV=%q) but GATEWAY_CONFIRMATION_BLOCKS=0 — refusing to start. "+
			"0 disables the F-3 reorg confirmation gate, which is only for instant-finality dev/test chains: on a "+
			"real-money chain a shallow reorg could then leave a confirmed DB write referencing an event that no "+
			"longer exists on chain. Set GATEWAY_CONFIRMATION_BLOCKS to a safe reorg depth (default 5), or set "+
			"APP_ENV to an exact dev value %s to run in development mode.",
		appEnv, devAppEnvAllowlistString(),
	)
}

// forbiddenDevMockPanicMessage builds the panic message LoadAPI and
// LoadScheduler share when ModeProduction resolves but dev or mock flags are
// set. It echoes the raw APP_ENV so an unset value or a typo like "prod" is
// visible.
func forbiddenDevMockPanicMessage(appEnv string, forbidden []string) string {
	return fmt.Sprintf(
		"runtime mode resolved to production (APP_ENV=%q) but dev/mock flags are set: %v — refusing to start. "+
			"Either clear these flags for production, or set APP_ENV to an exact dev value %s to run in development mode.",
		appEnv, forbidden, devAppEnvAllowlistString(),
	)
}
