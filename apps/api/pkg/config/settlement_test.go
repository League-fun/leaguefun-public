package config

import (
	"testing"
)

func TestLoadConfig_SettlementGroup(t *testing.T) {
	path := writeConfigFile(t, validConfigYAML+`
settlement:
  base_history_from_block: 48495195
  solana:
    - key: devnet
      genesis_hash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"
      program: "program"
      config: "config"
      payment_mint: "mint"
      token_program: "token"
      treasury_vault: "treasury"
      fee_destination: "fees"
      voucher_signer: "signer"
      protocol_fee_bps: 500
      start_slot: 12
`)
	appCfg, _ := LoadConfig("production", path)
	settlement := loadSettlement(appCfg.settlement, SecretsConfig{SolanaRPCURL: "https://solana.example/rpc"})
	if settlement.BaseHistoryFromBlock != 48495195 || len(settlement.Solana) != 1 {
		t.Fatalf("settlement = %+v", settlement)
	}
	solana := settlement.Solana[0]
	if solana.Key != "devnet" || solana.StartSlot != 12 || solana.ProtocolFeeBps != 500 || solana.VoucherSigner != "signer" {
		t.Fatalf("Solana deployment = %+v", solana)
	}
}

func TestLoadSettlement_OffWhenUnconfigured(t *testing.T) {
	settlement := loadSettlement(settlementConfigDoc{}, SecretsConfig{})
	if settlement.PrizeFiles.Configured() || len(settlement.Solana) != 0 {
		t.Fatalf("empty settlement = %+v", settlement)
	}
}

func TestLoadSettlement_RequiresSolanaRPCForAConfiguredDeployment(t *testing.T) {
	defer func() {
		if recovered := recover(); recovered == nil {
			t.Fatal("a Solana deployment without solana_rpc_url was accepted")
		}
	}()
	loadSettlement(settlementConfigDoc{Solana: []solanaDeploymentDoc{{Key: "devnet"}}}, SecretsConfig{})
}

// A malformed Solana deployment is dropped without stopping Base.
func TestLoadSettlement_DropsBadSolanaEntriesWithoutPanicking(t *testing.T) {
	good := solanaDeploymentDoc{Key: "devnet"}
	for name, test := range map[string]struct {
		doc      settlementConfigDoc
		secret   string
		kept     int
		problems []string
	}{
		"duplicate key": {settlementConfigDoc{Solana: []solanaDeploymentDoc{good, good}}, "https://rpc", 1, []string{"devnet"}},
		"empty key":     {settlementConfigDoc{Solana: []solanaDeploymentDoc{{}, good}}, "https://rpc", 1, []string{"settlement.solana[0]"}},
		"all good":      {settlementConfigDoc{Solana: []solanaDeploymentDoc{good}}, "https://rpc", 1, nil},
	} {
		t.Run(name, func(t *testing.T) {
			settlement := loadSettlement(test.doc, SecretsConfig{SolanaRPCURL: test.secret})
			if len(settlement.Solana) != test.kept || len(settlement.SolanaProblems) != len(test.problems) {
				t.Fatalf("kept %d, problems %+v", len(settlement.Solana), settlement.SolanaProblems)
			}
			for i, key := range test.problems {
				if settlement.SolanaProblems[i].Key != key || settlement.SolanaProblems[i].Reason == "" {
					t.Fatalf("problem %d = %+v, want key %s", i, settlement.SolanaProblems[i], key)
				}
			}
		})
	}
}

func TestLoadSettlement_CarriesTheSolanaSigningKeys(t *testing.T) {
	settlement := loadSettlement(settlementConfigDoc{}, SecretsConfig{
		SolanaVoucherSignerKey: " voucher ", SolanaSettlementAuthorityKey: "authority",
	})
	if settlement.SolanaVoucherSignerKey != "voucher" || settlement.SolanaSettlementAuthorityKey != "authority" {
		t.Fatalf("settlement = %+v", settlement)
	}
}

func TestPrizeFilesNameOneCompleteStore(t *testing.T) {
	if files := loadSettlement(settlementConfigDoc{PrizeFiles: prizeFilesDoc{Directory: " /data/prizes "}}, SecretsConfig{}).PrizeFiles; files.Directory != "/data/prizes" || !files.Configured() {
		t.Fatalf("directory store = %+v", files)
	}
	secrets := SecretsConfig{R2AccessKeyID: "id", R2SecretAccessKey: "secret"}
	r2 := prizeFilesDoc{R2Endpoint: "https://account.r2.cloudflarestorage.com", R2Bucket: "prizes", PublicURL: "https://settlements.example/"}
	if files := loadSettlement(settlementConfigDoc{PrizeFiles: r2}, secrets).PrizeFiles; files.R2AccessKeyID != "id" || !files.Configured() || files.PublicURL != "https://settlements.example" {
		t.Fatalf("R2 store = %+v", files)
	}
	for name, doc := range map[string]struct {
		files   prizeFilesDoc
		secrets SecretsConfig
	}{
		"both stores":   {prizeFilesDoc{Directory: "/data", R2Endpoint: r2.R2Endpoint, R2Bucket: r2.R2Bucket}, secrets},
		"no R2 secrets": {r2, SecretsConfig{}},
		"no R2 bucket":  {prizeFilesDoc{R2Endpoint: r2.R2Endpoint}, secrets},
		"no public URL": {prizeFilesDoc{R2Endpoint: r2.R2Endpoint, R2Bucket: r2.R2Bucket}, secrets},
	} {
		t.Run(name, func(t *testing.T) {
			defer func() {
				if recover() == nil {
					t.Fatal("the store was accepted")
				}
			}()
			loadSettlement(settlementConfigDoc{PrizeFiles: doc.files}, doc.secrets)
		})
	}
}

func TestLoadSettlement_RentVaultAlertDefaultsToOneSOL(t *testing.T) {
	doc := settlementConfigDoc{Solana: []solanaDeploymentDoc{{Key: "default"}, {Key: "set", RentVaultAlertLamports: 5}}}
	solana := loadSettlement(doc, SecretsConfig{SolanaRPCURL: "https://rpc"}).Solana
	if len(solana) != 2 || solana[0].RentVaultAlertLamports != DefaultRentVaultAlertLamports || solana[1].RentVaultAlertLamports != 5 {
		t.Fatalf("solana = %+v", solana)
	}
}
