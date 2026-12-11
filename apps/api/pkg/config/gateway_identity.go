package config

import (
	"errors"
	"fmt"
	"io/fs"
	"math/big"
	"os"
	"strings"

	"gopkg.in/yaml.v3"
)

// GatewayIdentity is the contract group's chain ID and Gateway proxy address:
// the two values that derive this box's Base deployment ID.
type GatewayIdentity struct {
	ChainID *big.Int
	Address string
}

// LoadGatewayIdentity reads only the Gateway identity from config.yaml, so
// cmd/migrate can name the Base deployment without the secrets the services
// need. found is false when the file does not exist.
func LoadGatewayIdentity() (identity GatewayIdentity, found bool, err error) {
	path := configPath()
	raw, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return GatewayIdentity{}, false, nil
	}
	if err != nil {
		return GatewayIdentity{}, false, fmt.Errorf("config %q: %w", path, err)
	}
	var doc struct {
		Contract contractConfigDoc `yaml:"contract"`
	}
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		return GatewayIdentity{}, false, fmt.Errorf("config %q: %w", path, err)
	}
	chainID, ok := new(big.Int).SetString(strings.TrimSpace(doc.Contract.ChainID), 0)
	if !ok || chainID.Sign() <= 0 {
		return GatewayIdentity{}, false, fmt.Errorf("config %q: invalid gateway_chain_id %q", path, doc.Contract.ChainID)
	}
	return GatewayIdentity{ChainID: chainID, Address: strings.TrimSpace(doc.Contract.GatewayContractAddress)}, true, nil
}
