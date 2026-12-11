package chainidentity

import (
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"strings"
)

var registryKeyPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)

// EvidenceIntended is the evidence_kind of a deployment this box configures.
const EvidenceIntended = "intended"

// ErrRegistrationConflict means a stored deployment row disagrees with this box's
// configuration. Boot stops: a league must never be attributed to a deployment
// whose identity the database records differently.
var ErrRegistrationConflict = errors.New("configured deployment conflicts with the stored deployment")

// Registration is a deployment this box is configured to operate. Boot upserts it
// into chain_deployments; an existing row keeps its own registry metadata.
type Registration struct {
	Identity     DeploymentIdentity
	RegistryKey  string
	ManifestPath string
}

// ConfiguredManifestPath marks a row that boot registered from config.yaml rather
// than from a reviewed deployment manifest.
const ConfiguredManifestPath = "config/config.yaml"

// EVMRegistration derives the Base deployment from contract.gateway_chain_id and
// contract.gateway_contract_address.
func EVMRegistration(chainID *big.Int, proxy []byte) (Registration, error) {
	network, err := EVMNetworkIdentity(chainID)
	if err != nil {
		return Registration{}, err
	}
	identity, err := newDeploymentIdentity(FamilyEVM, network, proxy, nil)
	if err != nil {
		return Registration{}, err
	}
	return Registration{
		Identity:     identity,
		RegistryKey:  fmt.Sprintf("evm-%s-%x", chainID.String(), proxy),
		ManifestPath: ConfiguredManifestPath,
	}, nil
}

// SolanaRegistration derives a Solana deployment from its cluster genesis hash,
// program, and Config account, all base58.
func SolanaRegistration(key, genesisHash, program, config string) (Registration, error) {
	if !registryKeyPattern.MatchString(key) {
		return Registration{}, fmt.Errorf("Solana deployment key %q is invalid", key)
	}
	network, err := SolanaNetworkIdentity(genesisHash)
	if err != nil {
		return Registration{}, err
	}
	programAddress, err := ParseAddress(FamilySolana, program)
	if err != nil {
		return Registration{}, fmt.Errorf("program: %w", err)
	}
	configAddress, err := ParseAddress(FamilySolana, config)
	if err != nil {
		return Registration{}, fmt.Errorf("config: %w", err)
	}
	identity, err := newDeploymentIdentity(FamilySolana, network, nativeBytes(programAddress), nativeBytes(configAddress))
	if err != nil {
		return Registration{}, err
	}
	return Registration{Identity: identity, RegistryKey: strings.ToLower(key), ManifestPath: ConfiguredManifestPath}, nil
}

// NativeExecution and NativeConfiguration are the column values of the identity.
func (r Registration) NativeExecution() []byte { return nativeBytes(r.Identity.ExecutionAddress) }

func (r Registration) NativeConfiguration() []byte {
	if r.Identity.ConfigurationAddress == nil {
		return nil
	}
	return nativeBytes(*r.Identity.ConfigurationAddress)
}

// MatchesStored reports whether a stored row carries this registration's identity.
func (r Registration) MatchesStored(stored StoredDeployment) error {
	identity, err := ValidateStoredDeployment(stored)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrRegistrationConflict, err)
	}
	same := identity.ID == r.Identity.ID && identity.Family == r.Identity.Family &&
		identity.NetworkIdentity == r.Identity.NetworkIdentity && identity.Domain == r.Identity.Domain &&
		identity.ExecutionAddress == r.Identity.ExecutionAddress &&
		(identity.ConfigurationAddress == nil) == (r.Identity.ConfigurationAddress == nil) &&
		(identity.ConfigurationAddress == nil || *identity.ConfigurationAddress == *r.Identity.ConfigurationAddress)
	if !same {
		return fmt.Errorf("%w: %s", ErrRegistrationConflict, r.Identity.ID)
	}
	return nil
}
