package errtrack

import (
	"fmt"
	"math/big"
)

// Chain ids this product runs on. Kept here rather than imported from
// pkg/config or pkg/gateway so that errtrack — which every binary initialises
// before almost anything else — keeps its dependency set to sentry-go and the
// standard library.
const (
	chainIDBase        = 8453  // Base mainnet
	chainIDBaseSepolia = 84532 // Base Sepolia
	chainIDAnvil       = 31337 // local Anvil
)

// EnvironmentForChain maps a chain id to the Sentry environment its events
// report under (owner, 2026-09-02).
//
// The rule is THE CHAIN THIS DEPLOYMENT TALKS TO, not APP_ENV. Those two can
// disagree — a staging deployment pointed at mainnet is a mainnet problem
// whatever its APP_ENV says, and that is precisely the deployment whose errors
// must not be filed under "staging" and ignored. Base Sepolia is testnet; Base
// is mainnet; Anvil is local.
//
// An unrecognised chain becomes "chain-<id>" rather than a guess. That is
// deliberately ugly: it shows up in the environment dropdown as obviously
// wrong, which is the behaviour you want when a deployment is pointed at a
// chain nobody has thought about. Silently calling it "mainnet" would be
// dangerous and silently calling it "testnet" would hide a real incident.
//
// A nil chain id — the config failed to parse one — becomes "unknown", the
// same honest, greppable non-answer Init already uses for an empty environment.
func EnvironmentForChain(chainID *big.Int) string {
	if chainID == nil {
		return "unknown"
	}
	switch chainID.Int64() {
	case chainIDBase:
		return "mainnet"
	case chainIDBaseSepolia:
		return "testnet"
	case chainIDAnvil:
		return "local"
	default:
		return fmt.Sprintf("chain-%s", chainID.String())
	}
}
