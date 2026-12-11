package chainidentity

import (
	"encoding/hex"
	"encoding/json"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/settlement"
)

type identityFixtureFile struct {
	Protocol    string                      `json:"protocol"`
	Deployments []identityFixtureDeployment `json:"deployments"`
	Base58Cases []identityFixtureBase58     `json:"base58_cases"`
}

type identityFixtureDeployment struct {
	Name                      string `json:"name"`
	Family                    string `json:"family"`
	ChainID                   string `json:"chain_id"`
	GenesisHash               string `json:"genesis_hash"`
	NetworkIdentity           string `json:"network_identity"`
	ExecutionAddress          string `json:"execution_address"`
	ExecutionAddressBytes     string `json:"execution_address_bytes"`
	ConfigurationAddress      string `json:"configuration_address"`
	ConfigurationAddressBytes string `json:"configuration_address_bytes"`
	Domain                    string `json:"domain"`
	DeploymentID              string `json:"deployment_id"`
}

type identityFixtureBase58 struct {
	Name                  string `json:"name"`
	Text                  string `json:"text"`
	Bytes                 string `json:"bytes"`
	ValidNativeIdentifier bool   `json:"valid_native_identifier"`
}

func TestDeploymentIdentitySharedVectors(t *testing.T) {
	vectors := loadIdentityFixtures(t)
	if vectors.Protocol != "league.fun/deployment-identity/v1" {
		t.Fatalf("protocol = %s", vectors.Protocol)
	}
	for _, vector := range vectors.Deployments {
		t.Run(vector.Name, func(t *testing.T) {
			var identity DeploymentIdentity
			switch vector.Family {
			case "evm":
				chainID, ok := new(big.Int).SetString(vector.ChainID, 10)
				if !ok {
					t.Fatal("invalid chain ID fixture")
				}
				network, err := EVMNetworkIdentity(chainID)
				if err != nil {
					t.Fatal(err)
				}
				execution, err := ParseAddress(FamilyEVM, vector.ExecutionAddress)
				if err != nil {
					t.Fatal(err)
				}
				identity = fixtureIdentityFromParts(t, FamilyEVM, network, execution, nil)
			case "solana":
				network, err := SolanaNetworkIdentity(vector.GenesisHash)
				if err != nil {
					t.Fatal(err)
				}
				execution, err := ParseAddress(FamilySolana, vector.ExecutionAddress)
				if err != nil {
					t.Fatal(err)
				}
				configuration, err := ParseAddress(FamilySolana, vector.ConfigurationAddress)
				if err != nil {
					t.Fatal(err)
				}
				identity = fixtureIdentityFromParts(t, FamilySolana, network, execution, &configuration)
				if got := hex32(execution.Bytes32()); got != vector.ExecutionAddressBytes {
					t.Fatalf("execution bytes = %s, want %s", got, vector.ExecutionAddressBytes)
				}
				if got := hex32(configuration.Bytes32()); got != vector.ConfigurationAddressBytes {
					t.Fatalf("configuration bytes = %s, want %s", got, vector.ConfigurationAddressBytes)
				}
			default:
				t.Fatalf("unknown fixture family %q", vector.Family)
			}
			if got := hex32(identity.NetworkIdentity); got != vector.NetworkIdentity {
				t.Fatalf("network identity = %s, want %s", got, vector.NetworkIdentity)
			}
			if got := identity.Domain.String(); got != vector.Domain {
				t.Fatalf("domain = %s, want %s", got, vector.Domain)
			}
			if string(identity.ID) != vector.DeploymentID {
				t.Fatalf("deployment ID = %s, want %s", identity.ID, vector.DeploymentID)
			}
		})
	}
}

func TestBase58SharedVectors(t *testing.T) {
	for _, vector := range loadIdentityFixtures(t).Base58Cases {
		t.Run(vector.Name, func(t *testing.T) {
			decoded, err := decodeBase58(vector.Text)
			if err != nil {
				t.Fatal(err)
			}
			if got := "0x" + hex.EncodeToString(decoded); got != vector.Bytes {
				t.Fatalf("decoded bytes = %s, want %s", got, vector.Bytes)
			}
			if got := encodeBase58(decoded); got != vector.Text {
				t.Fatalf("encoded text = %s, want %s", got, vector.Text)
			}
			_, parseErr := ParseAddress(FamilySolana, vector.Text)
			if (parseErr == nil) != vector.ValidNativeIdentifier {
				t.Fatalf("ParseAddress error = %v, valid = %t", parseErr, vector.ValidNativeIdentifier)
			}
		})
	}
}

func fixtureIdentityFromParts(t *testing.T, family Family, network [32]byte, execution Address, configuration *Address) DeploymentIdentity {
	t.Helper()
	deployment := settlement.Deployment{
		Family:           family,
		NetworkIdentity:  network,
		ExecutionAddress: nativeBytes(execution),
	}
	if configuration != nil {
		deployment.ConfigurationAddress = nativeBytes(*configuration)
	}
	domain, err := settlement.DeploymentDomain(deployment)
	if err != nil {
		t.Fatal(err)
	}
	id, err := DeploymentIDFromDomain(domain)
	if err != nil {
		t.Fatal(err)
	}
	return DeploymentIdentity{
		ID:                   id,
		Family:               family,
		NetworkIdentity:      network,
		ExecutionAddress:     execution,
		ConfigurationAddress: configuration,
		Domain:               domain,
	}
}

func loadIdentityFixtures(t *testing.T) identityFixtureFile {
	t.Helper()
	contents, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "fixtures", "deployment-identity-v1", "vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var vectors identityFixtureFile
	decoder := json.NewDecoder(strings.NewReader(string(contents)))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&vectors); err != nil {
		t.Fatal(err)
	}
	return vectors
}

func hex32(value [32]byte) string {
	return "0x" + hex.EncodeToString(value[:])
}
