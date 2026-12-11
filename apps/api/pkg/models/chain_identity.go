package models

import (
	"time"

	"github.com/google/uuid"
)

type ChainDeployment struct {
	ID                   string    `gorm:"column:id;primaryKey;type:text;uniqueIndex:chain_deployments_identity_network_key,priority:1"`
	Family               uint8     `gorm:"column:family;type:smallint;not null;uniqueIndex:chain_deployments_identity_network_key,priority:2"`
	NetworkIdentity      []byte    `gorm:"column:network_identity;type:bytea;not null;uniqueIndex:chain_deployments_identity_network_key,priority:3"`
	ExecutionAddress     []byte    `gorm:"column:execution_address;type:bytea;not null"`
	ConfigurationAddress []byte    `gorm:"column:configuration_address;type:bytea"`
	RegistryKey          string    `gorm:"column:registry_key;type:text;not null;uniqueIndex:chain_deployments_registry_key_key"`
	ManifestPath         string    `gorm:"column:manifest_path;type:text;not null"`
	EvidenceKind         string    `gorm:"column:evidence_kind;type:text;not null"`
	EvidencePath         *string   `gorm:"column:evidence_path;type:text"`
	SupersedesID         *string   `gorm:"column:supersedes_id;type:text"`
	CreatedAt            time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
}

func (ChainDeployment) TableName() string {
	return "chain_deployments"
}

type UserChainWallet struct {
	ID                  uuid.UUID  `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
	UserID              UserID     `gorm:"column:user_id;not null;uniqueIndex:user_chain_wallets_user_family_address_key,priority:1"`
	Family              uint8      `gorm:"column:family;type:smallint;not null;uniqueIndex:user_chain_wallets_user_family_address_key,priority:2"`
	AddressBytes        []byte     `gorm:"column:address_bytes;type:bytea;not null;uniqueIndex:user_chain_wallets_user_family_address_key,priority:3"`
	Provenance          string     `gorm:"column:provenance;type:text;not null"`
	OwnershipVerifiedAt *time.Time `gorm:"column:ownership_verified_at"`
	FirstObservedAt     time.Time  `gorm:"column:first_observed_at;not null;default:CURRENT_TIMESTAMP"`
}

func (UserChainWallet) TableName() string {
	return "user_chain_wallets"
}

type DeploymentCursor struct {
	DeploymentID        string `gorm:"column:deployment_id;primaryKey;type:text"`
	LastProcessedHeight string `gorm:"column:last_processed_height;type:numeric(20,0);not null;default:0"`
	// ProcessedThrough is the chain time through which a finished read pass
	// applied every event; NULL until the first pass completes.
	ProcessedThrough *time.Time `gorm:"column:processed_through;type:timestamptz"`
	UpdatedAt        time.Time  `gorm:"column:updated_at;not null;default:CURRENT_TIMESTAMP"`
}

func (DeploymentCursor) TableName() string {
	return "deployment_cursors"
}
