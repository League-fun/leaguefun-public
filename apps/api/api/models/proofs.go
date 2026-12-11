package models

// SolanaProPurchaseResponse is POST /pro/purchase/init for a Solana deployment:
// the buy_pro instruction the buyer signs.
type SolanaProPurchaseResponse struct {
	Encoding     string                   `json:"encoding"`
	Chain        string                   `json:"chain"`
	DeploymentID string                   `json:"deployment_id"`
	Amount       string                   `json:"amount"`
	Instruction  SolanaAccountInstruction `json:"instruction"`
}

// SolanaAccountInstruction is one instruction with ordered accounts. Keys are
// base58 and Data is base64.
type SolanaAccountInstruction struct {
	Program  string              `json:"program"`
	Accounts []SolanaAccountMeta `json:"accounts"`
	Data     string              `json:"data"`
}

type SolanaAccountMeta struct {
	Pubkey     string `json:"pubkey"`
	IsSigner   bool   `json:"is_signer"`
	IsWritable bool   `json:"is_writable"`
}

// SolanaTransactionRequest is an unsigned transaction for one wallet to sign.
// The wallet compiles it as a v0 message against LookupTables.
type SolanaTransactionRequest struct {
	Encoding     string                     `json:"encoding"`
	Chain        string                     `json:"chain"`
	DeploymentID string                     `json:"deployment_id"`
	From         string                     `json:"from"`
	Instructions []SolanaAccountInstruction `json:"instructions"`
	LookupTables []string                   `json:"lookup_tables"`
}

// SolanaWithdrawRequest is POST /users/self/solana/withdraw: move Amount, atomic
// USDC, from the caller's Solana wallet From to the wallet To.
type SolanaWithdrawRequest struct {
	DeploymentID string `json:"deployment_id" binding:"required"`
	From         string `json:"from" binding:"required"`
	To           string `json:"to" binding:"required"`
	Amount       string `json:"amount" binding:"required"`
}

// SolanaSponsorResponse is POST /admin/leagues/:league_id/sponsor for a Solana
// league: the sponsor_league transaction the sponsor's wallet signs.
type SolanaSponsorResponse struct {
	LeagueID     string `json:"league_id"`
	AmountCents  uint   `json:"amount_cents"`
	Amount       string `json:"amount"`
	Encoding     string `json:"encoding"`
	Chain        string `json:"chain"`
	DeploymentID string `json:"deployment_id"`
	// SettlementEligibleAt is the Unix time after which the program refuses the
	// sponsorship.
	SettlementEligibleAt int64                    `json:"settlement_eligible_at"`
	Transaction          SolanaTransactionRequest `json:"transaction"`
}

// ChainResponse is one chain of GET /chains. The EVM fields are empty on a
// Solana chain and the Solana fields on an EVM chain.
type ChainResponse struct {
	Key             string    `json:"key"`
	Name            string    `json:"name"`
	Encoding        string    `json:"encoding"`
	DeploymentID    string    `json:"deployment_id"`
	ExplorerTx      string    `json:"explorer_tx"`
	ExplorerAddress string    `json:"explorer_address"`
	PaymentToken    string    `json:"payment_token"`
	TokenDecimals   uint8     `json:"token_decimals"`
	ChainID         int64     `json:"chain_id,omitempty"`
	Gateway         string    `json:"gateway,omitempty"`
	Program         string    `json:"program,omitempty"`
	LookupTables    *[]string `json:"lookup_tables,omitempty"`
}

// ClaimsResponse is GET /users/self/claims: one card per deployment and wallet
// that is owed a Merkle prize or refund.
type ClaimsResponse struct {
	Cards []ClaimCard `json:"cards"`
}

// ClaimCard is everything one wallet is owed on one chain. Total is the atomic
// sum of the items.
type ClaimCard struct {
	Chain        string      `json:"chain"`
	ChainName    string      `json:"chain_name"`
	DeploymentID string      `json:"deployment_id"`
	Encoding     string      `json:"encoding"`
	Wallet       string      `json:"wallet"`
	Total        string      `json:"total"`
	Items        []ClaimItem `json:"items"`
}

// ClaimItem is one unclaimed leaf of a published prize or refund list. Proof
// is 0x hex, leaf to root. An EVM item names the Gateway's league ID for
// claimSettlement; a Solana item carries the claim instruction.
type ClaimItem struct {
	LeagueID         string                    `json:"league_id"`
	LeagueName       string                    `json:"league_name"`
	Kind             string                    `json:"kind"`
	Index            uint64                    `json:"index"`
	Amount           string                    `json:"amount"`
	Proof            []string                  `json:"proof"`
	ContractLeagueID string                    `json:"contract_league_id,omitempty"`
	Instruction      *SolanaAccountInstruction `json:"instruction,omitempty"`
	// ClaimPage is the base58 claim page account that records a Solana leaf as
	// claimed, so a client can read whether the leaf is still unclaimed.
	ClaimPage string `json:"claim_page,omitempty"`
	// FileURL is the public list file the proof is built from, so a player can
	// rebuild it without this API.
	FileURL string `json:"file_url,omitempty"`
}

// ReferralChainBalance is a referrer's unclaimed referral balance on one Solana
// deployment. Instruction is the claim_referral the wallet signs, present only
// when Claimable is positive.
type ReferralChainBalance struct {
	Chain        string                    `json:"chain"`
	ChainName    string                    `json:"chain_name"`
	DeploymentID string                    `json:"deployment_id"`
	Encoding     string                    `json:"encoding"`
	Wallet       string                    `json:"wallet"`
	Claimable    string                    `json:"claimable"`
	Instruction  *SolanaAccountInstruction `json:"instruction,omitempty"`
}
