package main

// Tests for handlePrizeDistributed (prizedistributed.go): the gateway_address
// stamp on freshly written league_rewards rows.

import (
	"context"
	"encoding/json"
	"math/big"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/google/uuid"
)

// TestHandlePrizeDistributed_PersistsGatewayAddressLowercase pins the write
// half: every league_rewards row must carry the LOWERCASED address of the proxy
// that emitted its PrizeDistributed. Lowercase matters — the retired-lineage
// config is normalized to lowercase, so a checksummed value here would silently
// never match and the reconcile partition would classify every row as
// current-proxy (per-wallet alarm spam).
func TestHandlePrizeDistributed_PersistsGatewayAddressLowercase(t *testing.T) {
	fs := newFakeStore()
	leagueID := models.LeagueID(uuid.New())
	contractID := uint64(31)
	cid := contractID
	fs.leagues[leagueID] = models.League{ID: leagueID, Name: "Degen Summer - #1", ContractLeagueID: &cid}

	winner := common.HexToAddress("0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810")
	fs.participants[leagueID] = []models.LeagueParticipant{
		{LeagueID: leagueID, UserID: "did:privy:winner", WalletAddress: winner.Hex()},
	}
	fs.leaderboards[leagueID] = []models.LeagueLeaderboard{
		{LeagueID: leagueID, UserID: "did:privy:winner", WalletAddress: winner.Hex(), Rank: 1, TotalPoints: 10},
	}

	// Raw.Address is the CHECKSUMMED mixed-case form the go-ethereum decoder
	// produces; the handler must persist it lowercased.
	ev := &gateway.GatewayPrizeDistributed{
		LeagueId: new(big.Int).SetUint64(contractID),
		Players:  []common.Address{winner},
		Amounts:  []*big.Int{big.NewInt(65_196_600)},
		Raw: types.Log{
			Address:     testCurrentProxy,
			BlockNumber: 44900000,
			TxHash:      common.HexToHash("0x3333333333333333333333333333333333333333333333333333333333333333"),
		},
	}
	if err := handlePrizeDistributed(context.Background(), fs, ev); err != nil {
		t.Fatalf("handlePrizeDistributed: %v", err)
	}
	if len(fs.rewards) != 1 {
		t.Fatalf("expected 1 reward row, got %d", len(fs.rewards))
	}
	got := fs.rewards[0]
	if got.GatewayAddress == nil {
		t.Fatalf("gateway_address was NOT persisted (nil) — the reconcile cannot partition pre-swap rows without it")
	}
	want := strings.ToLower(testCurrentProxy.Hex())
	if *got.GatewayAddress != want {
		t.Errorf("gateway_address = %q, want %q (lowercase)", *got.GatewayAddress, want)
	}
}

// distributeLeague pays the board without bots. The reward record must price
// the same board, or a real player under a bot is stored with the bot's bps.
func TestHandlePrizeDistributed_PricesTheBoardWithoutBots(t *testing.T) {
	fs := newFakeStore()
	leagueID := models.LeagueID(uuid.New())
	cid := uint64(32)
	fs.leagues[leagueID] = models.League{ID: leagueID, Name: "Bots - #1", ContractLeagueID: &cid}

	bot := models.NewBotUserID()
	winner := common.HexToAddress("0xeD8407813bF0df00B4c7667c5Eec25DF11Fe8810")
	fs.participants[leagueID] = []models.LeagueParticipant{
		{LeagueID: leagueID, UserID: bot, WalletAddress: models.BotWalletAddress(bot)},
		{LeagueID: leagueID, UserID: "did:privy:winner", WalletAddress: winner.Hex()},
	}
	fs.leaderboards[leagueID] = []models.LeagueLeaderboard{
		{LeagueID: leagueID, UserID: bot, WalletAddress: models.BotWalletAddress(bot), Rank: 1, TotalPoints: 20},
		{LeagueID: leagueID, UserID: "did:privy:winner", WalletAddress: winner.Hex(), Rank: 2, TotalPoints: 10},
	}
	ev := &gateway.GatewayPrizeDistributed{
		LeagueId: new(big.Int).SetUint64(cid),
		Players:  []common.Address{winner},
		Amounts:  []*big.Int{big.NewInt(1_000_000)},
		Raw: types.Log{
			Address:     testCurrentProxy,
			BlockNumber: 44900001,
			TxHash:      common.HexToHash("0x4444444444444444444444444444444444444444444444444444444444444444"),
		},
	}
	if err := handlePrizeDistributed(context.Background(), fs, ev); err != nil {
		t.Fatalf("handlePrizeDistributed: %v", err)
	}
	if len(fs.rewards) != 1 || fs.rewards[0].AmountBps != 10000 {
		t.Fatalf("rewards = %+v, want one row at 10000 bps", fs.rewards)
	}
	// The notifications report the game board, bot included.
	ranks := map[models.UserID]notifications.LeagueCompletedPayload{}
	for _, n := range fs.notifications {
		var p notifications.LeagueCompletedPayload
		if err := json.Unmarshal([]byte(n.Payload), &p); err != nil {
			t.Fatal(err)
		}
		ranks[n.UserID] = p
	}
	if p, ok := ranks["did:privy:winner"]; !ok || p.FinalRank != 2 || p.TotalParticipants != 2 {
		t.Fatalf("real player notification = %+v (sent %v), want rank 2 of 2", p, ok)
	}
	if _, ok := ranks[bot]; !ok {
		t.Fatal("the bot got no league_completed notification")
	}
}
