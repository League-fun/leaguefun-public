package chainidentity

import (
	"fmt"

	"github.com/League-fun/leaguefun/apps/api/pkg/settlement"
)

type StoredDeployment struct {
	ID                   DeploymentID
	Family               Family
	NetworkIdentity      [32]byte
	ExecutionAddress     []byte
	ConfigurationAddress []byte
}

func ValidateStoredDeployment(stored StoredDeployment) (DeploymentIdentity, error) {
	if _, err := ParseDeploymentID(string(stored.ID)); err != nil {
		return DeploymentIdentity{}, err
	}
	identity, err := newDeploymentIdentity(
		stored.Family,
		stored.NetworkIdentity,
		stored.ExecutionAddress,
		stored.ConfigurationAddress,
	)
	if err != nil {
		return DeploymentIdentity{}, err
	}
	if identity.ID != stored.ID {
		return DeploymentIdentity{}, fmt.Errorf("deployment ID %s does not match canonical domain %s", stored.ID, identity.ID)
	}
	return identity, nil
}

func newDeploymentIdentity(family Family, network [32]byte, executionNative, configurationNative []byte) (DeploymentIdentity, error) {
	execution, err := ParseNativeAddress(family, executionNative)
	if err != nil {
		return DeploymentIdentity{}, fmt.Errorf("execution address: %w", err)
	}
	var configuration *Address
	if len(configurationNative) != 0 {
		parsed, parseErr := ParseNativeAddress(family, configurationNative)
		if parseErr != nil {
			return DeploymentIdentity{}, fmt.Errorf("configuration address: %w", parseErr)
		}
		configuration = &parsed
	}
	deployment := settlement.Deployment{
		Family:               family,
		NetworkIdentity:      network,
		ExecutionAddress:     nativeBytes(execution),
		ConfigurationAddress: append([]byte(nil), configurationNative...),
	}
	domain, err := settlement.DeploymentDomain(deployment)
	if err != nil {
		return DeploymentIdentity{}, err
	}
	id, err := DeploymentIDFromDomain(domain)
	if err != nil {
		return DeploymentIdentity{}, err
	}
	return DeploymentIdentity{
		ID:                   id,
		Family:               family,
		NetworkIdentity:      network,
		ExecutionAddress:     execution,
		ConfigurationAddress: configuration,
		Domain:               domain,
	}, nil
}

type DeploymentIdentity struct {
	ID                   DeploymentID
	Family               Family
	NetworkIdentity      [32]byte
	ExecutionAddress     Address
	ConfigurationAddress *Address
	Domain               settlement.Hash
}

func nativeBytes(address Address) []byte {
	value := address.Bytes32()
	if address.Family() == FamilyEVM {
		return append([]byte(nil), value[12:]...)
	}
	return append([]byte(nil), value[:]...)
}
