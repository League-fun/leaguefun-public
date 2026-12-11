package gormstore

import (
	"context"
	"errors"
	"fmt"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// GetChainDeployment reads one immutable deployment identity.
// It is deliberately separate from store.Store until a live consumer exists.
func (s *gormStore) GetChainDeployment(ctx context.Context, id chainidentity.DeploymentID) (chainidentity.StoredDeployment, error) {
	var row models.ChainDeployment
	if err := s.db.WithContext(ctx).Where("id = ?", string(id)).Take(&row).Error; err != nil {
		return chainidentity.StoredDeployment{}, fmt.Errorf("read chain deployment %s: %w", id, err)
	}
	if len(row.NetworkIdentity) != 32 {
		return chainidentity.StoredDeployment{}, fmt.Errorf("chain deployment %s has network identity length %d", id, len(row.NetworkIdentity))
	}
	var network [32]byte
	copy(network[:], row.NetworkIdentity)
	return chainidentity.StoredDeployment{
		ID:                   chainidentity.DeploymentID(row.ID),
		Family:               chainidentity.Family(row.Family),
		NetworkIdentity:      network,
		ExecutionAddress:     append([]byte(nil), row.ExecutionAddress...),
		ConfigurationAddress: append([]byte(nil), row.ConfigurationAddress...),
	}, nil
}

// RegisterChainDeployment inserts a configured deployment when no row names it, and
// otherwise requires the stored identity to equal the configured one. It never
// updates a row, so a reviewed row keeps its registry metadata and lineage.
func (s *gormStore) RegisterChainDeployment(ctx context.Context, registration chainidentity.Registration) error {
	id := registration.Identity.ID
	network := registration.Identity.NetworkIdentity
	row := models.ChainDeployment{
		ID: string(id), Family: uint8(registration.Identity.Family), NetworkIdentity: network[:],
		ExecutionAddress: registration.NativeExecution(), ConfigurationAddress: registration.NativeConfiguration(),
		RegistryKey: registration.RegistryKey, ManifestPath: registration.ManifestPath,
		EvidenceKind: string(chainidentity.EvidenceIntended),
	}
	if err := s.db.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&row).Error; err != nil {
		return fmt.Errorf("register chain deployment %s: %w", id, err)
	}
	stored, err := s.GetChainDeployment(ctx, id)
	if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		return err
	}
	if err != nil {
		return fmt.Errorf("%w: %s is absent after registration, so its registry key %q names another deployment",
			chainidentity.ErrRegistrationConflict, id, registration.RegistryKey)
	}
	return registration.MatchesStored(stored)
}
