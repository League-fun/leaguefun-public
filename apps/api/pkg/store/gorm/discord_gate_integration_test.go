package gormstore_test

import (
	"context"
	"os"
	"reflect"
	"testing"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/pgarray"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

func discordGateStore(t *testing.T) (store.Store, *gorm.DB) {
	t.Helper()
	dsn := os.Getenv("TEST_LEAGUE_DSN")
	if dsn == "" {
		t.Skip("set TEST_LEAGUE_DSN to run Discord gate store tests")
	}
	s, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatal(err)
	}
	db := s.(interface{ Gorm() *gorm.DB }).Gorm()
	closeStoreTestDB(t, db)
	return s, db
}

func closeStoreTestDB(t *testing.T, db *gorm.DB) {
	t.Helper()
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
}

func discordGateLeague(t *testing.T, db *gorm.DB) models.League {
	t.Helper()
	now := time.Now().UTC()
	mode := models.SettlementModeMerkle
	league := models.League{
		ID: uuid.New(), Name: "discord-gate-" + uuid.NewString()[:8], LeagueType: "scheduled",
		EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour), StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour),
		SupportedCoins: pgarray.StringArray{"bitcoin"}, DeploymentID: reviewedLocalDeployment, SettlementMode: &mode,
	}
	if err := db.Create(&league).Error; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Delete(&models.League{}, "id = ?", league.ID) })
	return league
}

func TestDiscordGateColumnsRoundTrip(t *testing.T) {
	_, db := discordGateStore(t)
	guildID, guildName := "12345678901234567", "League server"
	channelID, inviteURL := "22345678901234567", "https://discord.gg/league"
	league := discordGateLeague(t, db)
	updates := map[string]any{
		"discord_guild_id": guildID, "discord_guild_name": guildName,
		"discord_role_ids":   pgarray.StringArray{"32345678901234567", "42345678901234567"},
		"discord_role_names": pgarray.StringArray{"Player", "Member"},
		"discord_channel_id": channelID, "discord_invite_url": inviteURL, "unlisted": true,
	}
	if err := db.Model(&models.League{}).Where("id = ?", league.ID).Updates(updates).Error; err != nil {
		t.Fatal(err)
	}
	var got models.League
	if err := db.First(&got, "id = ?", league.ID).Error; err != nil {
		t.Fatal(err)
	}
	if got.DiscordGuildID == nil || *got.DiscordGuildID != guildID || got.DiscordGuildName == nil || *got.DiscordGuildName != guildName {
		t.Fatalf("guild = (%v, %v), want (%s, %s)", got.DiscordGuildID, got.DiscordGuildName, guildID, guildName)
	}
	if !reflect.DeepEqual([]string(got.DiscordRoleIDs), []string{"32345678901234567", "42345678901234567"}) || !reflect.DeepEqual([]string(got.DiscordRoleNames), []string{"Player", "Member"}) {
		t.Fatalf("roles = (%v, %v)", got.DiscordRoleIDs, got.DiscordRoleNames)
	}
	if got.DiscordChannelID == nil || *got.DiscordChannelID != channelID || got.DiscordInviteURL == nil || *got.DiscordInviteURL != inviteURL || !got.Unlisted {
		t.Fatalf("channel, invite, unlisted = (%v, %v, %v)", got.DiscordChannelID, got.DiscordInviteURL, got.Unlisted)
	}
}

func TestDiscordGateCheckRejectsRoleWithoutGuild(t *testing.T) {
	_, db := discordGateStore(t)
	league := discordGateLeague(t, db)
	err := db.Model(&models.League{}).Where("id = ?", league.ID).
		Update("discord_role_ids", pgarray.StringArray{"32345678901234567"}).Error
	if err == nil {
		t.Fatal("role without guild was accepted")
	}
}

func TestDiscordGateCheckRejectsMalformedSnowflake(t *testing.T) {
	_, db := discordGateStore(t)
	league := discordGateLeague(t, db)
	if err := db.Model(&models.League{}).Where("id = ?", league.ID).Update("discord_guild_id", "not-a-snowflake").Error; err == nil {
		t.Fatal("malformed guild ID was accepted")
	}
}

func TestDiscordUserUniquePerLeague(t *testing.T) {
	s, db := discordGateStore(t)
	league := discordGateLeague(t, db)
	users := []models.UserID{
		models.UserID("did:privy:discord-" + uuid.NewString()[:12]),
		models.UserID("did:privy:discord-" + uuid.NewString()[:12]),
		models.UserID("did:privy:discord-" + uuid.NewString()[:12]),
		models.UserID("did:privy:discord-" + uuid.NewString()[:12]),
	}
	for i, id := range users {
		if err := db.Create(&models.User{PrivyUserID: id, Username: "discord-" + uuid.NewString()[:8]}).Error; err != nil {
			t.Fatal(err)
		}
		defer db.Delete(&models.User{}, "privy_user_id = ?", users[i])
	}
	discordID := "52345678901234567"
	participant := func(user models.UserID, id *string) models.PendingLeagueParticipant {
		return models.PendingLeagueParticipant{
			LeagueID: league.ID, UserID: user, Captain: "bitcoin", Players: pgarray.StringArray{"ethereum", "solana", "xrp", "cardano"},
			WalletAddress: "0x0000000000000000000000000000000000000001", DiscordUserID: id,
		}
	}
	if err := s.PendingLeagueParticipant().Create(context.Background(), participant(users[0], &discordID)); err != nil {
		t.Fatal(err)
	}
	if err := s.PendingLeagueParticipant().Create(context.Background(), participant(users[1], &discordID)); err == nil {
		t.Fatal("duplicate Discord user was accepted")
	}
	if err := s.PendingLeagueParticipant().Create(context.Background(), participant(users[2], nil)); err != nil {
		t.Fatal(err)
	}
	if err := s.PendingLeagueParticipant().Create(context.Background(), participant(users[3], nil)); err != nil {
		t.Fatal(err)
	}
	exists, err := s.LeagueParticipant().ExistsDiscordUser(context.Background(), league.ID, users[3], discordID)
	if err != nil || !exists {
		t.Fatalf("ExistsDiscordUser = %v, %v", exists, err)
	}
}

func TestDiscordUserCanJoinDifferentLeaguesInPendingAndMainTables(t *testing.T) {
	s, db := discordGateStore(t)
	first := discordGateLeague(t, db)
	second := discordGateLeague(t, db)
	discordID := "62345678901234567"
	users := []models.UserID{
		models.UserID("did:privy:discord-cross-" + uuid.NewString()[:12]),
		models.UserID("did:privy:discord-cross-" + uuid.NewString()[:12]),
	}
	for _, id := range users {
		if err := db.Create(&models.User{PrivyUserID: id, Username: "discord-" + uuid.NewString()[:8]}).Error; err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { db.Delete(&models.User{}, "privy_user_id = ?", id) })
	}
	pending := models.PendingLeagueParticipant{
		LeagueID: first.ID, UserID: users[0], Captain: "bitcoin",
		Players:       pgarray.StringArray{"ethereum", "solana", "xrp", "cardano"},
		WalletAddress: "0x0000000000000000000000000000000000000001", DiscordUserID: &discordID,
	}
	if err := s.PendingLeagueParticipant().Create(context.Background(), pending); err != nil {
		t.Fatalf("pending join in first league: %v", err)
	}
	main := models.LeagueParticipant{
		LeagueID: second.ID, UserID: users[1], Captain: "bitcoin",
		Players:       pgarray.StringArray{"ethereum", "solana", "xrp", "cardano"},
		WalletAddress: "0x0000000000000000000000000000000000000002", DiscordUserID: &discordID,
		ShortCoins: pgarray.StringArray{},
	}
	if err := s.LeagueParticipant().Create(context.Background(), main); err != nil {
		t.Fatalf("main join in second league: %v", err)
	}
}

func TestDiscordPostClaimIsOnce(t *testing.T) {
	s, db := discordGateStore(t)
	league := discordGateLeague(t, db)
	claimed, err := s.DiscordPost().Claim(context.Background(), league.ID, "card", 0)
	if err != nil || !claimed {
		t.Fatalf("first claim = %v, %v", claimed, err)
	}
	claimed, err = s.DiscordPost().Claim(context.Background(), league.ID, "card", 0)
	if err != nil || claimed {
		t.Fatalf("second claim = %v, %v", claimed, err)
	}
	if err := s.DiscordPost().SetMessageID(context.Background(), league.ID, "card", 0, "message-1"); err != nil {
		t.Fatal(err)
	}
	var post models.DiscordPost
	if err := db.First(&post, "league_id = ? AND kind = ? AND round = ?", league.ID, "card", 0).Error; err != nil {
		t.Fatal(err)
	}
	if post.MessageID == nil || *post.MessageID != "message-1" {
		t.Fatalf("message ID = %v", post.MessageID)
	}
}

func TestUnlistedDefaultsFalse(t *testing.T) {
	_, db := discordGateStore(t)
	league := discordGateLeague(t, db)
	var got models.League
	if err := db.First(&got, "id = ?", league.ID).Error; err != nil {
		t.Fatal(err)
	}
	if got.Unlisted {
		t.Fatal("unlisted defaults true")
	}
}

func TestScheduleDiscordRoleArraysStayNonNullWhenUngatedOrCleared(t *testing.T) {
	s, db := discordGateStore(t)
	anchor := time.Now().UTC()
	interval := int64(24 * time.Hour)
	newJob := func(name string) *models.ScheduledJob {
		return &models.ScheduledJob{
			DisplayName: name + "-" + uuid.NewString()[:8], DeploymentID: reviewedLocalDeployment,
			Kind: models.KindInterval, AnchorAt: &anchor, IntervalNs: &interval,
			WaveKey: name, WaveWindowNs: interval, EnrollmentDurationNs: int64(time.Hour),
			LeagueDurationNs: int64(2 * time.Hour), RoundDurationNs: int64(time.Hour),
		}
	}
	for _, tc := range []struct {
		name  string
		setup func(*models.ScheduledJob)
	}{
		{name: "ungated"},
		{name: "clear gated", setup: func(job *models.ScheduledJob) {
			guildID := "12345678901234567"
			job.DiscordGuildID = &guildID
			job.DiscordRoleIDs = pgarray.StringArray{"22345678901234567"}
			job.DiscordRoleNames = pgarray.StringArray{"Member"}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			job := newJob(tc.name)
			if tc.setup != nil {
				tc.setup(job)
			}
			if err := s.ScheduledJob().UpsertByName(context.Background(), job); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { db.Delete(&models.ScheduledJob{}, "id = ?", job.ID) })
			job.DiscordGuildID = nil
			job.DiscordRoleIDs = nil
			job.DiscordRoleNames = nil
			if err := s.ScheduledJob().Update(context.Background(), job); err != nil {
				t.Fatalf("update cleared gate: %v", err)
			}
			var idsNull, namesNull bool
			if err := db.Raw(`SELECT discord_role_ids IS NULL, discord_role_names IS NULL FROM scheduled_jobs WHERE id = ?`, job.ID).Row().Scan(&idsNull, &namesNull); err != nil {
				t.Fatal(err)
			}
			if idsNull || namesNull {
				t.Fatalf("role arrays are NULL: ids=%v names=%v", idsNull, namesNull)
			}
		})
	}
}
