package handlers

import (
	"bytes"
	"context"
	"encoding/hex"
	"fmt"
	"log/slog"
	"math/big"
	"net/http"
	"strconv"

	"github.com/ethereum/go-ethereum/common"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/merkletree"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/prizefile"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanaprogram"
	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

// HandleListSelfClaims lists every unclaimed leaf of a published prize or
// refund list that pays one of the caller's wallets, one card per deployment
// and wallet. A legacy Base prize is not listed: Gateway.claim() pays it.
func (app *App) HandleListSelfClaims(c *gin.Context) {
	user := c.MustGet("user").(models.User)
	ctx := c.Request.Context()
	response := apimodels.ClaimsResponse{Cards: []apimodels.ClaimCard{}}
	wallets, err := app.claimAccounts(ctx, user)
	if err != nil {
		c.Error(err)
		return
	}
	leaves, err := app.store.Settlement().UnclaimedLeaves(ctx, wallets.accounts)
	if err != nil {
		c.Error(err)
		return
	}
	leaves = wallets.owned(leaves)
	cards := map[string]*apimodels.ClaimCard{}
	var order []string
	for start := 0; start < len(leaves); {
		end := start
		for end < len(leaves) && leaves[end].LeagueID == leaves[start].LeagueID {
			end++
		}
		items, card, err := app.leagueClaims(ctx, leaves[start].LeagueID, leaves[start:end])
		start = end
		if err != nil {
			// One unreadable league must not hide what the others owe.
			slog.Error("list claims of a league", "league", leaves[start-1].LeagueID, "err", err)
			continue
		}
		for _, owed := range items {
			key := card.DeploymentID + "|" + owed.wallet
			if cards[key] == nil {
				entry := card
				entry.Wallet = owed.wallet
				cards[key] = &entry
				order = append(order, key)
			}
			cards[key].Items = append(cards[key].Items, owed.item)
		}
	}
	for _, key := range order {
		card := cards[key]
		total := new(big.Int)
		for _, item := range card.Items {
			amount, _ := new(big.Int).SetString(item.Amount, 10)
			total.Add(total, amount)
		}
		card.Total = total.String()
		response.Cards = append(response.Cards, *card)
	}
	c.JSON(http.StatusOK, response)
}

// claimWallets is what claimAccounts returns.
type claimWallets struct {
	// accounts is in the text form settlement_leaves stores.
	accounts []string
	// appliedOnly maps a wallet the caller holds only through past applications
	// to the leagues it applied to. The wallet may since belong to another
	// account, so it pays the caller only in those leagues.
	appliedOnly map[string]map[models.LeagueID]bool
}

// owned drops the leaves an applied-only wallet holds in other leagues.
func (w claimWallets) owned(leaves []models.SettlementLeaf) []models.SettlementLeaf {
	kept := leaves[:0:0]
	for _, leaf := range leaves {
		if leagues, scoped := w.appliedOnly[leaf.Account]; !scoped || leagues[leaf.LeagueID] {
			kept = append(kept, leaf)
		}
	}
	return kept
}

var claimFamilies = []chainidentity.Family{chainidentity.FamilyEVM, chainidentity.FamilySolana}

// claimAccounts is every wallet the caller joined a league with, the user's own
// and verified wallets, and the Solana wallets Privy lists. A verified or Privy
// wallet can hold a sponsorship refund without any join.
func (app *App) claimAccounts(ctx context.Context, user models.User) (claimWallets, error) {
	wallets := claimWallets{appliedOnly: map[string]map[models.LeagueID]bool{}}
	seen := map[string]bool{}
	add := func(value string) {
		for _, family := range claimFamilies {
			if w, ok := parseJoinWallet(family, value); ok && !seen[w.text] {
				seen[w.text] = true
				wallets.accounts = append(wallets.accounts, w.text)
			}
		}
	}
	if user.WalletAddress != nil {
		add(*user.WalletAddress)
	}
	if app.WalletMembership != nil {
		if set, _, err := app.WalletMembership.ResolveSet(ctx, user.PrivyUserID); err == nil {
			for _, wallet := range set {
				add(wallet)
			}
		}
	}
	cs := app.chainStore()
	if cs == nil {
		return wallets, nil
	}
	// The sync runs first, so a wallet Privy moved to another account leaves the stored set.
	listed, _ := app.privySolanaWallets(ctx, cs, user.PrivyUserID)
	verified, err := cs.VerifiedChainWallets(ctx, user.PrivyUserID, uint8(chainidentity.FamilySolana))
	if err != nil {
		return claimWallets{}, err
	}
	verified = append(verified, listed...)
	for _, wallet := range verified {
		if len(wallet) == 32 {
			add(solanatx.PublicKey(wallet).String())
		}
	}
	// Applications come last, so a wallet is applied-only when no current source named it.
	applications, err := cs.UserLeagueApplications(ctx, user.PrivyUserID)
	if err != nil {
		return claimWallets{}, err
	}
	for _, application := range applications {
		for _, family := range claimFamilies {
			w, ok := parseJoinWallet(family, application.WalletAddress)
			if !ok || (seen[w.text] && wallets.appliedOnly[w.text] == nil) {
				continue
			}
			if !seen[w.text] {
				seen[w.text] = true
				wallets.accounts = append(wallets.accounts, w.text)
				wallets.appliedOnly[w.text] = map[models.LeagueID]bool{}
			}
			wallets.appliedOnly[w.text][application.LeagueID] = true
		}
	}
	return wallets, nil
}

// walletItem is one item and the wallet its leaf pays.
type walletItem struct {
	wallet string
	item   apimodels.ClaimItem
}

// leagueClaims turns one league's unclaimed leaves into items, in leaf order.
// Each proof is built from the league's stored list and checked
// against its root, so the endpoint never serves a proof the chain rejects.
func (app *App) leagueClaims(ctx context.Context, leagueID models.LeagueID, owed []models.SettlementLeaf) ([]walletItem, apimodels.ClaimCard, error) {
	var card apimodels.ClaimCard
	league, err := app.store.League().GetByID(ctx, leagueID, nil)
	if err != nil {
		return nil, card, err
	}
	chain, known := app.deploymentOf(ctx, league.DeploymentID)
	if !known {
		return nil, card, fmt.Errorf("league %s names unknown deployment %s", league.ID, league.DeploymentID)
	}
	card = apimodels.ClaimCard{Chain: chain.key, ChainName: chain.name, DeploymentID: league.DeploymentID, Encoding: encodingEVM}
	if chain.family == chainidentity.FamilySolana {
		card.Encoding = encodingSolana
	}
	list, err := app.store.Settlement().GetList(ctx, league.ID)
	if err != nil || list == nil {
		return nil, card, err
	}
	all, err := app.store.Settlement().Leaves(ctx, league.ID)
	if err != nil {
		return nil, card, err
	}
	tree, err := settlementTree(chain.family, all)
	if err != nil {
		return nil, card, err
	}
	if root := tree.Root(); !bytes.Equal(root[:], list.Root) {
		return nil, card, fmt.Errorf("league %s: stored leaves do not rebuild the published root", league.ID)
	}
	kind := "prize"
	if list.Kind == models.SettlementKindRefund {
		kind = "refund"
	}
	fileURL := app.listFileURL(chain, league, kind)
	items := make([]walletItem, 0, len(owed))
	for _, leaf := range owed {
		proof, err := tree.Proof(leaf.LeafIndex)
		if err != nil {
			return nil, card, err
		}
		item := apimodels.ClaimItem{
			LeagueID: uuid.UUID(league.ID).String(), LeagueName: league.Name, Kind: kind, Index: leaf.LeafIndex,
			Amount: leaf.Amount, Proof: make([]string, len(proof)), FileURL: fileURL,
		}
		for i, sibling := range proof {
			item.Proof[i] = "0x" + hex.EncodeToString(sibling[:])
		}
		if err := app.claimTarget(&item, league, chain.family, leaf, proof); err != nil {
			return nil, card, err
		}
		items = append(items, walletItem{wallet: leaf.Account, item: item})
	}
	return items, card, nil
}

// claimTarget names what a client sends to pay one leaf: the Gateway's league
// ID on EVM chains, the claim_settlement instruction on Solana.
func (app *App) claimTarget(item *apimodels.ClaimItem, league models.League, family chainidentity.Family, leaf models.SettlementLeaf, proof []merkletree.Hash) error {
	if family != chainidentity.FamilySolana {
		if league.ContractLeagueID == nil {
			return fmt.Errorf("Base Merkle league %s has no contract ID", league.ID)
		}
		item.ContractLeagueID = strconv.FormatUint(*league.ContractLeagueID, 10)
		return nil
	}
	deployment, err := app.solanaDeploymentOf(league.DeploymentID)
	if err != nil {
		return err
	}
	account, err := solanatx.ParsePublicKey(leaf.Account)
	amount, parsed := new(big.Int).SetString(leaf.Amount, 10)
	if err != nil || !parsed || !amount.IsUint64() || len(league.NativeLeagueReference) != 32 {
		return fmt.Errorf("Solana leaf %d of league %s is corrupt", leaf.LeafIndex, league.ID)
	}
	siblings := make([][32]byte, len(proof))
	for i, sibling := range proof {
		siblings[i] = sibling
	}
	address := solanaprogram.PublicKey(league.NativeLeagueReference)
	claim := deployment.ClaimSettlement(address, account, leaf.LeafIndex, amount.Uint64(), siblings)
	body := solanaInstructionBody(claim)
	item.Instruction = &body
	item.ClaimPage = deployment.ClaimPage(address, leaf.LeafIndex).String()
	return nil
}

// settlementTree rebuilds a league's tree from its stored leaves.
func settlementTree(family chainidentity.Family, leaves []models.SettlementLeaf) (merkletree.Tree, error) {
	entries := make([]merkletree.Entry, len(leaves))
	for i, leaf := range leaves {
		if leaf.LeafIndex != uint64(i) {
			return merkletree.Tree{}, fmt.Errorf("stored leaf %d is out of order", i)
		}
		w, ok := parseJoinWallet(family, leaf.Account)
		amount, valid := new(big.Int).SetString(leaf.Amount, 10)
		if !ok || !valid {
			return merkletree.Tree{}, fmt.Errorf("stored leaf %d is corrupt", i)
		}
		entries[i] = merkletree.Entry{Account: merkletree.EVMAccount(common.BytesToAddress(w.bytes)), Amount: amount}
		if family == chainidentity.FamilySolana {
			entries[i].Account = [32]byte(w.bytes)
		}
	}
	return merkletree.Build(entries)
}

// listFileURL is the public address of the league's list file, at the key the
// scheduler writes it to; empty when the store has no public origin.
func (app *App) listFileURL(chain deploymentChain, league models.League, kind string) string {
	if app.chains == nil || app.chains.config.PrizeFilesURL == "" {
		return ""
	}
	header := prizefile.Header{Chain: chain.key, League: league.ID.String(), Kind: kind}
	switch {
	case chain.family == chainidentity.FamilySolana && len(league.NativeLeagueReference) == 32:
		header.Reference = solanatx.PublicKey(league.NativeLeagueReference).String()
	case chain.family != chainidentity.FamilySolana && league.ContractLeagueID != nil:
		header.Reference = strconv.FormatUint(*league.ContractLeagueID, 10)
	default:
		return ""
	}
	return app.chains.config.PrizeFilesURL + "/" + prizefile.Key(header)
}
