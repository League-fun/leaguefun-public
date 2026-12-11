package main

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/discord"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
)

func TestCardMessageGoldenFreeLeague(t *testing.T) {
	id := models.LeagueID(uuid.MustParse("11111111-1111-1111-1111-111111111111"))
	league := models.League{
		ID: id, Name: "Community Cup", PrizePool: "25000000", EntryFee: 0,
		EnrollmentEnd:      time.Date(2026, 10, 30, 18, 0, 0, 0, time.UTC),
		FixedPrizeSplitBps: pgarray.IntArray{5000, 3000, 2000},
	}
	got := cardMessage(league, "https://league.fun/")

	if got.Embed.Title != "Community Cup" || got.Button.Label != "Join the league" {
		t.Fatalf("message = %+v", got)
	}
	if got.Button.URL != "https://league.fun/leagues/"+id.String() {
		t.Fatalf("button URL = %q", got.Button.URL)
	}
	if !strings.Contains(got.Embed.Description, "Free entry") ||
		!strings.Contains(got.Embed.Description, "25 USDC prize pool") ||
		!strings.Contains(got.Embed.Description, "3 paid places · 50% / 30% / 20%") ||
		!strings.Contains(got.Embed.Description, "Enrollment ends <t:1793383200:F>") {
		t.Fatalf("description = %q", got.Embed.Description)
	}
	if got.Embed.Image.URL != "https://league.fun/og/league/"+id.String()+"/card.png" {
		t.Fatalf("image URL = %q", got.Embed.Image.URL)
	}
}

func TestCardMessageGoldenOnePlaceSplit(t *testing.T) {
	league := models.League{ID: models.LeagueID(uuid.New()), Name: "Winner Takes All", EntryFee: 500, FixedPrizeSplitBps: pgarray.IntArray{10000}}
	got := cardMessage(league, "https://league.fun")
	if !strings.Contains(got.Embed.Description, "5 USDC entry fee") || !strings.Contains(got.Embed.Description, "1 paid place · 100%") {
		t.Fatalf("description = %q", got.Embed.Description)
	}
}

func TestCardMessageLongSplitStatesEndsAndCount(t *testing.T) {
	split := pgarray.IntArray{2000, 1200}
	for len(split) < 11 {
		split = append(split, 700)
	}
	split = append(split, 600)
	league := models.League{ID: models.LeagueID(uuid.New()), Name: "Wide Field", FixedPrizeSplitBps: split}
	got := cardMessage(league, "https://league.fun")
	if !strings.Contains(got.Embed.Description, "12 paid places · 1st 20%, 2nd 12%, down to 6% for 12th") {
		t.Fatalf("description = %q", got.Embed.Description)
	}

	hundred := make(pgarray.IntArray, 100)
	for i := range hundred {
		hundred[i] = 100
	}
	league.FixedPrizeSplitBps = hundred
	got = cardMessage(league, "https://league.fun")
	if !strings.Contains(got.Embed.Description, "100 paid places · 1st 1%, 2nd 1%, down to 1% for 100th") {
		t.Fatalf("description = %q", got.Embed.Description)
	}
}

func TestResultMessageListsTopTenAndCountsTheRest(t *testing.T) {
	league := models.League{ID: models.LeagueID(uuid.New()), Name: "Big Field"}
	winners := make([]prizeRow, 150)
	for i := range winners {
		winners[i] = prizeRow{DisplayName: strings.Repeat("x", 32) + strconv.Itoa(i), Rank: i + 1, AmountAtomic: "1000000"}
	}
	got := resultMessage(league, winners, "https://league.fun")

	lines := strings.Split(got.Embed.Description, "\n")
	if len(lines) != 11 {
		t.Fatalf("got %d lines, want 10 places and a count line: %q", len(lines), got.Embed.Description)
	}
	if !strings.HasPrefix(lines[9], "10. ") || lines[10] != "140 more winners share the rest of the pool." {
		t.Fatalf("description = %q", got.Embed.Description)
	}
	if n := len([]rune(got.Embed.Description)); n > 4096 {
		t.Fatalf("description is %d characters; Discord rejects an embed description over 4096", n)
	}
}

func TestRoundMessageGoldenTiesAndFewerThanFivePlayers(t *testing.T) {
	league := models.League{ID: models.LeagueID(uuid.New()), Name: "Tight Race"}
	got := roundMessage(league, 2, 6, []leaderRow{
		{DisplayName: "Cara", Points: 4},
		{DisplayName: "Alice", Points: 7},
		{DisplayName: "Bob", Points: 7},
	}, "https://league.fun")

	if got.Embed.Title != "Round 2 of 6" || got.Button.Label != "View league" {
		t.Fatalf("message = %+v", got)
	}
	want := "1. Alice — 7 points\n1. Bob — 7 points\n3. Cara — 4 points"
	if got.Embed.Description != want {
		t.Fatalf("description = %q, want %q", got.Embed.Description, want)
	}
}

func TestResultMessageGoldenFormatsAtomicUSDC(t *testing.T) {
	league := models.League{ID: models.LeagueID(uuid.New()), Name: "Final Table"}
	got := resultMessage(league, []prizeRow{
		{DisplayName: "Alice", Rank: 1, AmountAtomic: "12500000"},
		{DisplayName: "Bob", Rank: 2, AmountAtomic: "250000"},
	}, "https://league.fun")

	if got.Embed.Title != "Final Table results" || got.Button.Label != "View results" {
		t.Fatalf("message = %+v", got)
	}
	if got.Embed.Description != "1. Alice — 12.50 USDC\n2. Bob — 0.25 USDC" {
		t.Fatalf("description = %q", got.Embed.Description)
	}
}

func TestCancelledMessageGolden(t *testing.T) {
	league := models.League{ID: models.LeagueID(uuid.New()), Name: "Cancelled Cup"}
	got := cancelledMessage(league, "https://league.fun")
	if got.Embed.Description != "This league was cancelled. Entries are refunded minus the 5% platform fee." {
		t.Fatalf("description = %q", got.Embed.Description)
	}
}

func TestDiscordEmbedColorMatchesBrandToken(t *testing.T) {
	source, err := os.ReadFile("../../../packages/tokens/src/tokens.ts")
	if err != nil {
		t.Fatal(err)
	}
	match := regexp.MustCompile(`brand:\s*"#([0-9a-fA-F]{6})"`).FindSubmatch(source)
	if len(match) != 2 {
		t.Fatal("brand color token not found")
	}
	want, err := strconv.ParseInt(string(match[1]), 16, 32)
	if err != nil {
		t.Fatal(err)
	}
	if discordEmbedColor != int(want) {
		t.Fatalf("discordEmbedColor = %#x, want token %#x", discordEmbedColor, want)
	}
}

type schedulerDiscordPosts struct {
	mu   sync.Mutex
	seen map[string]bool
}

func (r *schedulerDiscordPosts) Claim(_ context.Context, leagueID models.LeagueID, kind string, round int) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	key := fmt.Sprintf("%s:%s:%d", leagueID, kind, round)
	if r.seen[key] {
		return false, nil
	}
	r.seen[key] = true
	return true, nil
}

func (r *schedulerDiscordPosts) SetMessageID(context.Context, models.LeagueID, string, int, string) error {
	return nil
}

type schedulerDiscordSender struct {
	mu       sync.Mutex
	messages []discord.Message
}

func (s *schedulerDiscordSender) PostMessage(_ context.Context, _ string, msg discord.Message) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.messages = append(s.messages, msg)
	return fmt.Sprintf("message-%d", len(s.messages)), nil
}

func captureDiscordPosts(t *testing.T) (*schedulerDiscordSender, func() []discord.Message) {
	t.Helper()
	oldBot, oldURL := DiscordBot, TelegramWebAppURL
	sender := &schedulerDiscordSender{}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	DiscordBot = discord.NewDispatcher(sender, &schedulerDiscordPosts{seen: map[string]bool{}}, log)
	TelegramWebAppURL = "https://league.fun"
	return sender, func() []discord.Message {
		DiscordBot.Close()
		DiscordBot, TelegramWebAppURL = oldBot, oldURL
		sender.mu.Lock()
		defer sender.mu.Unlock()
		return append([]discord.Message(nil), sender.messages...)
	}
}

func TestDiscordCardTriggerPostsOnce(t *testing.T) {
	_, finish := captureDiscordPosts(t)
	fs := newFakeStore()
	id := models.LeagueID(uuid.New())
	guild, channel := "123456789012345678", "223456789012345678"
	fs.leagues[id] = models.League{ID: id, Name: "Community Cup", DiscordGuildID: &guild, DiscordChannelID: &channel}

	postDiscordCard(fs.leagues[id])
	postDiscordCard(fs.leagues[id])

	if got := finish(); len(got) != 1 || got[0].Button.Label != "Join the league" {
		t.Fatalf("messages = %+v, want one card", got)
	}
}

func TestDiscordRoundTriggerPostsOnce(t *testing.T) {
	_, finish := captureDiscordPosts(t)
	guild, channel := "123456789012345678", "223456789012345678"
	league := models.League{ID: models.LeagueID(uuid.New()), Name: "Community Cup", DiscordGuildID: &guild, DiscordChannelID: &channel, StartTime: time.Now().Add(-2 * time.Hour), EndTime: time.Now().Add(2 * time.Hour)}
	fs := &resolveFakeStore{
		usernames:   map[models.UserID]string{"bob": "Bob"},
		totalPoints: map[models.UserID]float32{"alice": 3, "bob": 0},
	}
	results := []matchResult{{userID: "alice", opponentID: "bob", score: 2, opponentScore: 1}}

	emitMatchResults(context.Background(), fs, league, 1, results)
	emitMatchResults(context.Background(), fs, league, 1, results)

	if got := finish(); len(got) != 1 || got[0].Button.Label != "View league" {
		t.Fatalf("messages = %+v, want one round post", got)
	} else if !strings.Contains(got[0].Embed.Description, "Player") || strings.Contains(got[0].Embed.Description, "alice") {
		t.Fatalf("description = %q, want anonymous fallback", got[0].Embed.Description)
	}
}

func TestDiscordResultTriggerPostsOnce(t *testing.T) {
	_, finish := captureDiscordPosts(t)
	fs := newFakeStore()
	id := models.LeagueID(uuid.New())
	guild, channel := "123456789012345678", "223456789012345678"
	league := models.League{ID: id, Name: "Community Cup", DiscordGuildID: &guild, DiscordChannelID: &channel}
	fs.leaderboards[id] = []models.LeagueLeaderboard{{LeagueID: id, UserID: "alice", Rank: 1, WalletAddress: "0xabc"}}
	fs.settlementLeaves = map[models.LeagueID][]models.SettlementLeaf{id: {{LeagueID: id, Account: "0xabc", Amount: "1000000"}}}

	emitMerkleLeagueCompleted(context.Background(), fs, league)
	emitMerkleLeagueCompleted(context.Background(), fs, league)

	if got := finish(); len(got) != 1 || got[0].Button.Label != "View results" {
		t.Fatalf("messages = %+v, want one result post", got)
	} else if !strings.Contains(got[0].Embed.Description, "Player") || strings.Contains(got[0].Embed.Description, "alice") {
		t.Fatalf("description = %q, want anonymous fallback", got[0].Embed.Description)
	}
}

func TestDiscordCancelledTriggersPostOnce(t *testing.T) {
	_, finish := captureDiscordPosts(t)
	fs, id := storeWithChainLeague(t, 91)
	league := fs.leagues[id]
	guild, channel := "123456789012345678", "223456789012345678"
	league.DiscordGuildID, league.DiscordChannelID = &guild, &channel
	fs.leagues[id] = league
	ev := &gateway.GatewayLeagueCancelled{LeagueId: big.NewInt(91), Raw: settlementLog(21)}

	if err := handleLeagueCancelled(context.Background(), fs, ev); err != nil {
		t.Fatal(err)
	}
	if err := handleLeagueCancelled(context.Background(), fs, ev); err != nil {
		t.Fatal(err)
	}

	if got := finish(); len(got) != 1 || got[0].Embed.Description != "This league was cancelled. Entries are refunded minus the 5% platform fee." {
		t.Fatalf("messages = %+v, want one cancellation post", got)
	}
}

func TestDiscordRefundPublicationTriggersPostOnce(t *testing.T) {
	_, finish := captureDiscordPosts(t)
	fs, id := storeWithChainLeague(t, 92)
	league := fs.leagues[id]
	guild, channel := "123456789012345678", "223456789012345678"
	league.DiscordGuildID, league.DiscordChannelID = &guild, &channel
	fs.leagues[id] = league
	root := [32]byte{9}
	listHash := [32]byte{7}
	if err := fs.Settlement().SaveList(context.Background(), models.SettlementList{
		LeagueID: id, Kind: models.SettlementKindRefund, Root: root[:], Total: "1000000", ListHash: listHash[:],
	}, nil); err != nil {
		t.Fatal(err)
	}
	marker := models.ContractEvent{TxHash: "0xrefund", LogIndex: 1, EventName: "SettlementPublished"}

	if err := recordPublished(context.Background(), fs, league, root, true, "1000000", listHash, marker); err != nil {
		t.Fatal(err)
	}
	if err := recordPublished(context.Background(), fs, league, root, true, "1000000", listHash, marker); err != nil {
		t.Fatal(err)
	}

	if got := finish(); len(got) != 1 || got[0].Embed.Description != "This league was cancelled. Entries are refunded minus the 5% platform fee." {
		t.Fatalf("messages = %+v, want one refund cancellation post", got)
	}
}

func TestDiscordUngatedLeagueWithoutChannelPostsNothing(t *testing.T) {
	_, finish := captureDiscordPosts(t)
	fs := newFakeStore()
	id := models.LeagueID(uuid.New())
	fs.leagues[id] = models.League{ID: id, Name: "Public Cup"}

	announcePublishedLeague(context.Background(), fs, id)

	if got := finish(); len(got) != 0 {
		t.Fatalf("messages = %+v, want none", got)
	}
}

var _ store.DiscordPostRepo = (*schedulerDiscordPosts)(nil)
