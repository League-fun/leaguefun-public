package config

import (
	"fmt"
	"strings"
)

// Settlement configures the Merkle settlement plumbing: the prize-file store,
// the first Base block that can hold a Merkle league, and each Solana
// deployment this box keeps. Every part is off while its keys are empty.
type Settlement struct {
	// PrizeFiles is where each published list is written. Base publishing is off
	// while it names no store.
	PrizeFiles PrizeFiles
	// BaseHistoryFromBlock is the first Base block that can hold a Merkle league.
	// A refund list reads the league's join and sponsorship logs from here.
	BaseHistoryFromBlock uint64
	Solana               []SolanaDeployment
	// SolanaRPCURL is secrets.yaml's solana_rpc_url, the one cluster endpoint every
	// configured Solana deployment is read from.
	SolanaRPCURL string
	// The Solana signing keys from secrets.yaml, unparsed. pkg/settlementboot
	// parses them and checks each against the deployment it serves.
	SolanaVoucherSignerKey       string
	SolanaSettlementAuthorityKey string
	// SolanaProblems lists malformed Solana entries that were dropped.
	// A malformed entry disables that deployment only; Base keeps booting.
	SolanaProblems []SolanaProblem
}

// PrizeFiles names one store: a local directory, or an R2 bucket.
type PrizeFiles struct {
	Directory  string
	R2Endpoint string
	R2Bucket   string
	// PublicURL is where anyone reads the files, with no credentials.
	PublicURL         string
	R2AccessKeyID     string
	R2SecretAccessKey string
}

// Configured reports whether a store is named.
func (p PrizeFiles) Configured() bool { return p.Directory != "" || p.R2Endpoint != "" }

type SolanaProblem struct {
	Key    string
	Reason string
}

// SolanaDeployment is one Config of the Solana program. Addresses are base58.
// VoucherSigner is the Config's current voucher signer; a set_roles change
// updates it here.
type SolanaDeployment struct {
	Key            string
	GenesisHash    string
	Program        string
	Config         string
	PaymentMint    string
	TokenProgram   string
	TreasuryVault  string
	FeeDestination string
	VoucherSigner  string
	ProtocolFeeBps uint16
	StartSlot      uint64
	// LookupTables are address lookup tables holding the deployment's shared
	// accounts. A join with a voucher does not fit one packet without one.
	LookupTables []string
	// RentVaultAlertLamports is the rent vault balance below which the
	// scheduler alerts.
	RentVaultAlertLamports uint64
}

type settlementConfigDoc struct {
	PrizeFiles           prizeFilesDoc         `yaml:"prize_files"`
	BaseHistoryFromBlock uint64                `yaml:"base_history_from_block"`
	Solana               []solanaDeploymentDoc `yaml:"solana"`
}

type prizeFilesDoc struct {
	Directory  string `yaml:"directory"`
	R2Endpoint string `yaml:"r2_endpoint"`
	R2Bucket   string `yaml:"r2_bucket"`
	PublicURL  string `yaml:"public_url"`
}

type solanaDeploymentDoc struct {
	Key                    string   `yaml:"key"`
	GenesisHash            string   `yaml:"genesis_hash"`
	Program                string   `yaml:"program"`
	Config                 string   `yaml:"config"`
	PaymentMint            string   `yaml:"payment_mint"`
	TokenProgram           string   `yaml:"token_program"`
	TreasuryVault          string   `yaml:"treasury_vault"`
	FeeDestination         string   `yaml:"fee_destination"`
	VoucherSigner          string   `yaml:"voucher_signer"`
	ProtocolFeeBps         uint16   `yaml:"protocol_fee_bps"`
	StartSlot              uint64   `yaml:"start_slot"`
	LookupTables           []string `yaml:"lookup_tables"`
	RentVaultAlertLamports uint64   `yaml:"rent_vault_alert_lamports"`
}

// loadSettlement validates the shape of the settlement group. A bad prize-file
// store panics. A bad Solana entry is dropped into
// SolanaProblems; address encodings are parsed where the deployment is built.
func loadSettlement(doc settlementConfigDoc, secrets SecretsConfig) Settlement {
	result := Settlement{
		PrizeFiles:           loadPrizeFiles(doc.PrizeFiles, secrets),
		BaseHistoryFromBlock: doc.BaseHistoryFromBlock, SolanaRPCURL: strings.TrimSpace(secrets.SolanaRPCURL),
		SolanaVoucherSignerKey:       strings.TrimSpace(secrets.SolanaVoucherSignerKey),
		SolanaSettlementAuthorityKey: strings.TrimSpace(secrets.SolanaSettlementAuthorityKey),
	}
	if len(doc.Solana) > 0 && result.SolanaRPCURL == "" {
		panic("config: settlement.solana needs secrets.yaml solana_rpc_url")
	}
	keys := make(map[string]bool, len(doc.Solana))
	for i, entry := range doc.Solana {
		deployment := SolanaDeployment{
			Key: strings.TrimSpace(entry.Key), GenesisHash: strings.TrimSpace(entry.GenesisHash),
			Program: strings.TrimSpace(entry.Program), Config: strings.TrimSpace(entry.Config),
			PaymentMint: strings.TrimSpace(entry.PaymentMint), TokenProgram: strings.TrimSpace(entry.TokenProgram),
			TreasuryVault: strings.TrimSpace(entry.TreasuryVault), FeeDestination: strings.TrimSpace(entry.FeeDestination),
			VoucherSigner: strings.TrimSpace(entry.VoucherSigner), ProtocolFeeBps: entry.ProtocolFeeBps, StartSlot: entry.StartSlot,
			RentVaultAlertLamports: entry.RentVaultAlertLamports,
		}
		for _, table := range entry.LookupTables {
			deployment.LookupTables = append(deployment.LookupTables, strings.TrimSpace(table))
		}
		if deployment.Key == "" || keys[deployment.Key] {
			name := deployment.Key
			if name == "" {
				name = fmt.Sprintf("settlement.solana[%d]", i)
			}
			result.SolanaProblems = append(result.SolanaProblems, SolanaProblem{Key: name, Reason: "the key is empty or duplicated"})
			continue
		}
		keys[deployment.Key] = true
		if deployment.RentVaultAlertLamports == 0 {
			deployment.RentVaultAlertLamports = DefaultRentVaultAlertLamports
		}
		result.Solana = append(result.Solana, deployment)
	}
	return result
}

func loadPrizeFiles(doc prizeFilesDoc, secrets SecretsConfig) PrizeFiles {
	files := PrizeFiles{
		Directory: strings.TrimSpace(doc.Directory), R2Endpoint: strings.TrimSpace(doc.R2Endpoint),
		R2Bucket: strings.TrimSpace(doc.R2Bucket), R2AccessKeyID: strings.TrimSpace(secrets.R2AccessKeyID),
		R2SecretAccessKey: strings.TrimSpace(secrets.R2SecretAccessKey),
		PublicURL:         strings.TrimRight(strings.TrimSpace(doc.PublicURL), "/"),
	}
	r2 := files.R2Endpoint != "" || files.R2Bucket != ""
	switch {
	case files.Directory != "" && r2:
		panic("config: settlement.prize_files names both a directory and R2; name one")
	case r2 && (files.R2Endpoint == "" || files.R2Bucket == "" || files.R2AccessKeyID == "" || files.R2SecretAccessKey == ""):
		panic("config: settlement.prize_files R2 needs r2_endpoint, r2_bucket, and secrets.yaml r2_access_key_id and r2_secret_access_key")
	case r2 && !strings.HasPrefix(files.PublicURL, "https://"):
		// The protocol promises the files to anyone (docs/DECISIONS.md 2026-09-23 #18).
		panic("config: settlement.prize_files R2 needs public_url, the https origin that serves the bucket")
	}
	return files
}

// DefaultRentVaultAlertLamports is the threshold of a deployment that names none: 1 SOL.
const DefaultRentVaultAlertLamports = 1_000_000_000
