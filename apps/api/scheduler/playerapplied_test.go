package main

import (
	"context"
	"log/slog"
	"math/big"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/google/uuid"
	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5/pgconn"
)

func TestHandlePlayerApplied_AmbiguousPendingWalletSkips(t *testing.T) {
	for _, tc := range []struct {
		name              string
		duplicateContract bool
	}{
		{name: "single league"},
		{name: "duplicate contract id", duplicateContract: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fs := newFakeStore()
			contractID := uint64(901)
			leagueID := uuid.New()
			fs.leagues[leagueID] = models.League{ID: leagueID, ContractLeagueID: &contractID}
			if tc.duplicateContract {
				otherLeagueID := uuid.New()
				fs.leagues[otherLeagueID] = models.League{ID: otherLeagueID, ContractLeagueID: &contractID}
			}

			player := common.HexToAddress("0x00000000000000000000000000000000000000A1")
			fs.pendingParticipants[leagueID] = []models.PendingLeagueParticipant{
				{LeagueID: leagueID, UserID: "did:privy:first", WalletAddress: player.Hex()},
				{LeagueID: leagueID, UserID: "did:privy:second", WalletAddress: player.Hex()},
			}
			ev := &gateway.GatewayPlayerApplied{
				LeagueId:              new(big.Int).SetUint64(contractID),
				Player:                player,
				PrizePoolContribution: big.NewInt(950_000),
				Raw: types.Log{
					TxHash: common.HexToHash("0x271"),
					Index:  3,
				},
			}

			if err := handlePlayerApplied(context.Background(), fs, ev); err != nil {
				t.Fatalf("handlePlayerApplied: %v", err)
			}
			if got := len(fs.participants[leagueID]); got != 0 {
				t.Fatalf("confirmed participants = %d, want 0", got)
			}
			if got := len(fs.pendingParticipants[leagueID]); got != 2 {
				t.Fatalf("pending participants = %d, want 2", got)
			}
			if got := len(fs.prizeCredits); got != 0 {
				t.Fatalf("prize-pool credits = %d, want 0", got)
			}
			if got := len(fs.processed); got != 0 {
				t.Fatalf("processed markers = %d, want 0", got)
			}
		})
	}
}

// A paid join that seats nobody must reach the error tracker, which takes slog
// errors only. The event stays unmarked, so a later delivery can still seat it.
func TestHandlePlayerApplied_PaidJoinWithNoSeatLogsAnError(t *testing.T) {
	player := common.HexToAddress("0x00000000000000000000000000000000000000A3")
	for name, pending := range map[string][]string{
		"no pending team":       nil,
		"several pending teams": {"did:privy:first", "did:privy:second"},
	} {
		t.Run(name, func(t *testing.T) {
			fs := newFakeStore()
			contractID := uint64(903)
			leagueID := uuid.New()
			fs.leagues[leagueID] = models.League{ID: leagueID, ContractLeagueID: &contractID}
			for _, user := range pending {
				fs.pendingParticipants[leagueID] = append(fs.pendingParticipants[leagueID],
					models.PendingLeagueParticipant{LeagueID: leagueID, UserID: models.UserID(user), WalletAddress: player.Hex()})
			}
			records := &errorRecords{}
			previous := slog.Default()
			slog.SetDefault(slog.New(records))
			t.Cleanup(func() { slog.SetDefault(previous) })

			ev := &gateway.GatewayPlayerApplied{
				LeagueId: new(big.Int).SetUint64(contractID), Player: player, PrizePoolContribution: big.NewInt(950_000),
				Raw: types.Log{TxHash: common.HexToHash("0x273"), Index: 5},
			}
			if err := handlePlayerApplied(context.Background(), fs, ev); err != nil {
				t.Fatalf("handlePlayerApplied: %v", err)
			}
			if records.count != 1 {
				t.Fatalf("errors logged = %d, want 1", records.count)
			}
			if got := len(fs.processed); got != 0 {
				t.Fatalf("processed markers = %d, want 0", got)
			}
		})
	}
}

func TestConfirmParticipationCopiesDiscordUserID(t *testing.T) {
	fs := newFakeStore()
	leagueID := models.LeagueID(uuid.New())
	discordID := "175928847299117063"
	pending := models.PendingLeagueParticipant{
		LeagueID: leagueID, UserID: "did:privy:discord", Captain: "btc",
		Players: []string{"eth", "sol", "ada", "xrp"}, WalletAddress: "0x00000000000000000000000000000000000000A1",
		DiscordUserID: &discordID,
	}
	fs.pendingParticipants[leagueID] = []models.PendingLeagueParticipant{pending}
	if err := confirmParticipation(context.Background(), fs, pending, pending.WalletAddress, "0"); err != nil {
		t.Fatal(err)
	}
	rows := fs.participants[leagueID]
	if len(rows) != 1 || rows[0].DiscordUserID == nil || *rows[0].DiscordUserID != discordID {
		t.Fatalf("participants = %#v", rows)
	}
}

func TestConfirmParticipationDoesNotTreatAnotherDiscordUserAsReplay(t *testing.T) {
	fs := newFakeStore()
	leagueID := models.LeagueID(uuid.New())
	discordID := "175928847299117063"
	pending := models.PendingLeagueParticipant{
		LeagueID: leagueID, UserID: "did:privy:second", Captain: "btc",
		Players: []string{"eth", "sol", "ada", "xrp"}, WalletAddress: "0x00000000000000000000000000000000000000A2",
		DiscordUserID: &discordID,
	}
	fs.participants[leagueID] = []models.LeagueParticipant{{
		LeagueID: leagueID, UserID: "did:privy:first", DiscordUserID: &discordID,
	}}
	fs.participantCreateErr = &pgconn.PgError{
		Code: pgerrcode.UniqueViolation, ConstraintName: "idx_league_participants_discord_user",
	}

	err := confirmParticipation(context.Background(), fs, pending, pending.WalletAddress, "0")
	if !store.IsUniqueViolation(err) {
		t.Fatalf("confirmParticipation error = %v, want the unique violation", err)
	}
}

// Two leagues share a contract id (unreachable while
// leagues_contract_league_id_key holds, kept as the defensive branch it is).
// The wallet is ambiguous in one candidate and has one clean pending row in
// the other. The event is skipped whichever candidate the list yields first:
// the payer could be any of the three pending users, so no row is promoted
// and the clean pending row is left for the operator.
func TestHandlePlayerApplied_AmbiguousCandidateSkipsWhateverTheOrder(t *testing.T) {
	for _, tc := range []struct {
		name      string
		ambiguous uuid.UUID
		clean     uuid.UUID
	}{
		{name: "ambiguous candidate listed first", ambiguous: uuid.MustParse("00000000-0000-0000-0000-00000000000a"), clean: uuid.MustParse("00000000-0000-0000-0000-00000000000b")},
		{name: "clean candidate listed first", ambiguous: uuid.MustParse("00000000-0000-0000-0000-00000000000b"), clean: uuid.MustParse("00000000-0000-0000-0000-00000000000a")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fs := newFakeStore()
			contractID := uint64(902)
			fs.leagues[tc.ambiguous] = models.League{ID: tc.ambiguous, ContractLeagueID: &contractID}
			fs.leagues[tc.clean] = models.League{ID: tc.clean, ContractLeagueID: &contractID}

			player := common.HexToAddress("0x00000000000000000000000000000000000000A2")
			fs.pendingParticipants[tc.ambiguous] = []models.PendingLeagueParticipant{
				{LeagueID: tc.ambiguous, UserID: "did:privy:first", WalletAddress: player.Hex()},
				{LeagueID: tc.ambiguous, UserID: "did:privy:second", WalletAddress: player.Hex()},
			}
			fs.pendingParticipants[tc.clean] = []models.PendingLeagueParticipant{
				{LeagueID: tc.clean, UserID: "did:privy:third", WalletAddress: player.Hex()},
			}
			ev := &gateway.GatewayPlayerApplied{
				LeagueId:              new(big.Int).SetUint64(contractID),
				Player:                player,
				PrizePoolContribution: big.NewInt(950_000),
				Raw: types.Log{
					TxHash: common.HexToHash("0x272"),
					Index:  4,
				},
			}

			if err := handlePlayerApplied(context.Background(), fs, ev); err != nil {
				t.Fatalf("handlePlayerApplied: %v", err)
			}
			for _, id := range []uuid.UUID{tc.ambiguous, tc.clean} {
				if got := len(fs.participants[id]); got != 0 {
					t.Fatalf("league %s: confirmed participants = %d, want 0", id, got)
				}
			}
			if got := len(fs.pendingParticipants[tc.clean]); got != 1 {
				t.Fatalf("clean pending participants = %d, want 1 (untouched)", got)
			}
			if got := len(fs.pendingParticipants[tc.ambiguous]); got != 2 {
				t.Fatalf("ambiguous pending participants = %d, want 2 (untouched)", got)
			}
			if got := len(fs.processed); got != 0 {
				t.Fatalf("processed markers = %d, want 0", got)
			}
		})
	}
}
