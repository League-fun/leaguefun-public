package handlers

import (
	"context"
	"fmt"
	"math/big"
	"testing"
	"time"

	"github.com/google/uuid"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/merkletree"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

func TestParseJoinWalletKeepsBase58AndLowersHex(t *testing.T) {
	const solana = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY"
	w, ok := parseJoinWallet(chainidentity.FamilySolana, solana)
	if !ok || w.text != solana || len(w.bytes) != 32 {
		t.Fatalf("Solana wallet = %+v, %v", w, ok)
	}
	if _, ok := parseJoinWallet(chainidentity.FamilySolana, "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"); ok {
		t.Fatal("an EVM address passed as a Solana wallet")
	}
	w, ok = parseJoinWallet(chainidentity.FamilyEVM, "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed")
	if !ok || w.text != "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed" || len(w.bytes) != 20 {
		t.Fatalf("EVM wallet = %+v, %v", w, ok)
	}
}

// The stored leaves must rebuild the tree the chain verifies against.
func TestSettlementTreeProvesEveryStoredLeaf(t *testing.T) {
	cases := map[chainidentity.Family][]string{
		chainidentity.FamilyEVM:    {"0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed", "0x70997970c51812dc3a010c7d01b50e0d17dc79c8", "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed"},
		chainidentity.FamilySolana: {"4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY", "3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut"},
	}
	for family, accounts := range cases {
		leaves := make([]models.SettlementLeaf, len(accounts))
		for i, account := range accounts {
			leaves[i] = models.SettlementLeaf{LeafIndex: uint64(i), Account: account, Amount: "1000"}
		}
		tree, err := settlementTree(family, leaves)
		if err != nil {
			t.Fatal(err)
		}
		for i, leaf := range leaves {
			w, _ := parseJoinWallet(family, leaf.Account)
			account := merkletree.EVMAccount([20]byte(w.bytes[len(w.bytes)-20:]))
			if family == chainidentity.FamilySolana {
				account = [32]byte(w.bytes)
			}
			hash, _ := merkletree.Leaf(uint64(i), account, bigAmount(t, leaf.Amount))
			proof, _ := tree.Proof(uint64(i))
			if !merkletree.Verify(proof, tree.Root(), hash) {
				t.Fatalf("family %d leaf %d does not verify", family, i)
			}
		}
	}
	if _, err := settlementTree(chainidentity.FamilyEVM, []models.SettlementLeaf{{LeafIndex: 1, Account: cases[chainidentity.FamilyEVM][0], Amount: "1"}}); err == nil {
		t.Fatal("a gap in the leaf indexes was accepted")
	}
}

func bigAmount(t *testing.T, value string) *big.Int {
	t.Helper()
	amount, ok := new(big.Int).SetString(value, 10)
	if !ok {
		t.Fatalf("bad amount %q", value)
	}
	return amount
}

// A Solana item carries the claim_settlement the program verifies; an EVM item
// names the Gateway's league ID.
func TestClaimTargetNamesWhatEachChainPays(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	app := &App{}
	app.ConfigureChains(ChainConfig{SolanaDeployments: map[string]solanaprogram.Deployment{string(h.deployment.ID): h.deployment}})
	leaf := models.SettlementLeaf{LeafIndex: 3, Account: solanaJoinWallet, Amount: "4000000"}
	proof := []merkletree.Hash{merkletree.Hash{1}, merkletree.Hash{2}}
	var item apimodels.ClaimItem
	if err := app.claimTarget(&item, h.league, chainidentity.FamilySolana, leaf, proof); err != nil {
		t.Fatal(err)
	}
	want := h.deployment.ClaimSettlement(solanaprogram.PublicKey(h.league.NativeLeagueReference), solanatx.MustPublicKey(solanaJoinWallet),
		3, 4_000_000, [][32]byte{{1}, {2}})
	if item.Instruction == nil || string(mustJSON(t, *item.Instruction)) != string(mustJSON(t, solanaInstructionBody(want))) {
		t.Fatalf("Solana claim = %+v", item.Instruction)
	}
	if page := h.deployment.ClaimPage(solanaprogram.PublicKey(h.league.NativeLeagueReference), 3); item.ClaimPage != page.String() {
		t.Fatalf("claim page = %q, want %s", item.ClaimPage, page)
	}
	contract := uint64(9)
	base := models.League{ContractLeagueID: &contract}
	item = apimodels.ClaimItem{}
	if err := app.claimTarget(&item, base, chainidentity.FamilyEVM, leaf, proof); err != nil || item.ContractLeagueID != "9" || item.Instruction != nil || item.ClaimPage != "" {
		t.Fatalf("EVM claim = %+v, %v", item, err)
	}
}

// A sponsor's refund pays a wallet the user verified but never joined with.
func TestClaimAccountsIncludeVerifiedWallets(t *testing.T) {
	sponsor, _ := parseJoinWallet(chainidentity.FamilySolana, solanaJoinWallet)
	app := &App{WalletMembership: &spyOwnershipChecker{set: []string{"0xABCDEF0123456789ABCDEF0123456789ABCDEF01"}}}
	app.ConfigureChains(ChainConfig{Store: &fakeChainStore{wallet: sponsor.bytes}})
	wallets, err := app.claimAccounts(context.Background(), models.User{PrivyUserID: "did:privy:sponsor"})
	if err != nil {
		t.Fatal(err)
	}
	accounts := wallets.accounts
	want := []string{"0xabcdef0123456789abcdef0123456789abcdef01", solanaJoinWallet}
	if fmt.Sprint(accounts) != fmt.Sprint(want) {
		t.Fatalf("accounts = %v, want %v", accounts, want)
	}
}

// A Privy-only Solana wallet, never joined with and not yet recorded, still
// finds its sponsor refund, and the lookup syncs it into the store.
func TestClaimAccountsIncludePrivySolanaWallets(t *testing.T) {
	w, _ := parseJoinWallet(chainidentity.FamilySolana, solanaJoinWallet)
	chain := &fakeChainStore{wallet: []byte("another wallet")}
	app := &App{PrivyWallet: privySolanaLister{wallets: []string{solanaJoinWallet}}}
	app.ConfigureChains(ChainConfig{Store: chain})
	wallets, err := app.claimAccounts(context.Background(), models.User{PrivyUserID: "did:privy:sponsor"})
	if err != nil {
		t.Fatal(err)
	}
	accounts := wallets.accounts
	if fmt.Sprint(accounts) != fmt.Sprint([]string{solanaJoinWallet}) {
		t.Fatalf("accounts = %v, want the Privy wallet", accounts)
	}
	if len(chain.synced) != 1 || len(chain.synced[0]) != 1 || string(chain.synced[0][0]) != string(w.bytes) {
		t.Fatalf("synced %v, want the Privy wallet", chain.synced)
	}
}

// appliedChainStore adds the caller's past applications to fakeChainStore.
type appliedChainStore struct {
	*fakeChainStore
	applications []models.LeagueApplication
}

func (s appliedChainStore) UserLeagueApplications(context.Context, models.UserID) ([]models.LeagueApplication, error) {
	return s.applications, nil
}

// A wallet the caller used only in a past application may now be someone
// else's, so it finds settlements only in the league it applied to.
func TestClaimAccountsScopeAppliedOnlyWalletsToTheirLeague(t *testing.T) {
	const current = "0x00000000000000000000000000000000000000aa"
	const former = "0x00000000000000000000000000000000000000bb"
	applied, joinedWithCurrent, unrelated := models.LeagueID(uuid.New()), models.LeagueID(uuid.New()), models.LeagueID(uuid.New())
	app := &App{}
	app.ConfigureChains(ChainConfig{Store: appliedChainStore{
		fakeChainStore: &fakeChainStore{},
		applications: []models.LeagueApplication{
			{LeagueID: applied, WalletAddress: former},
			{LeagueID: joinedWithCurrent, WalletAddress: current},
		},
	}})
	wallet := current
	wallets, err := app.claimAccounts(context.Background(), models.User{PrivyUserID: "did:privy:player", WalletAddress: &wallet})
	if err != nil {
		t.Fatal(err)
	}
	if fmt.Sprint(wallets.accounts) != fmt.Sprint([]string{current, former}) {
		t.Fatalf("accounts = %v, want the current and the former wallet", wallets.accounts)
	}
	leaves := []models.SettlementLeaf{
		{LeagueID: applied, Account: former},
		{LeagueID: unrelated, Account: former},
		{LeagueID: unrelated, Account: current},
	}
	got := wallets.owned(leaves)
	want := []models.SettlementLeaf{leaves[0], leaves[2]}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("owned = %+v, want %+v", got, want)
	}
}

// A claim names its list's public file at the key the scheduler writes it to.
func TestListFileURLNamesTheScheduledKey(t *testing.T) {
	h := newSolanaHarness(t, time.Now().Add(time.Hour))
	app := &App{}
	app.ConfigureChains(ChainConfig{PrizeFilesURL: "https://settlements.example"})
	solana := deploymentChain{family: chainidentity.FamilySolana, key: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"}
	reference := solanaprogram.PublicKey(h.league.NativeLeagueReference).String()
	if got, want := app.listFileURL(solana, h.league, "refund"),
		"https://settlements.example/settlements/solana-EtWTRABZaYq6iMfeYKouRu166VU2xqa1/"+reference+"/"+h.league.ID.String()+"/refund.json"; got != want {
		t.Fatalf("Solana file = %s, want %s", got, want)
	}
	contract := uint64(9)
	base := models.League{ID: h.league.ID, ContractLeagueID: &contract}
	evm := deploymentChain{family: chainidentity.FamilyEVM, key: "eip155:84532"}
	if got, want := app.listFileURL(evm, base, "prize"),
		"https://settlements.example/settlements/eip155-84532/9/"+h.league.ID.String()+"/prize.json"; got != want {
		t.Fatalf("Base file = %s, want %s", got, want)
	}
	app.ConfigureChains(ChainConfig{})
	if got := app.listFileURL(evm, base, "prize"); got != "" {
		t.Fatalf("a store with no public origin named %s", got)
	}
}
