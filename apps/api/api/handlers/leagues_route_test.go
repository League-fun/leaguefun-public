package handlers

import (
	"net/http"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

func baseRouteJoin(t *testing.T, mode *uint8) (int, string) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	contractID := uint64(7)
	now := time.Now()
	league := models.League{
		ID: uuid.New(), Name: "Base League", EnrollmentStart: now.Add(-time.Hour), EnrollmentEnd: now.Add(time.Hour),
		StartTime: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour), EntryFee: 500, SupportedCoins: membershipSupportedCoins,
		ContractLeagueID: &contractID, DeploymentID: testBaseDeployment, NativeLeagueReference: models.EVMLeagueReference(contractID),
		SettlementMode: mode,
	}
	app := &App{store: &fakeMembershipStore{
		leagueRepo:             &fakeMembershipLeagueRepo{league: league},
		leagueParticipantRepo:  &fakeMembershipLeagueParticipantRepo{},
		pendingParticipantRepo: &fakeMembershipPendingParticipantRepo{},
	}}
	app.ConfigureChains(ChainConfig{Store: baseChainStore{}, BaseDeployment: testBaseDeployment})
	user := models.User{PrivyUserID: "did:privy:base-router"}
	engine := gin.New()
	engine.POST("/leagues/:league_id/join", func(c *gin.Context) { c.Set("user", user); c.Next() }, app.HandleJoinLeague)
	rec := doJoinLeague(engine, league.ID, joinRequestBody(t, "0x1111111111111111111111111111111111111111", membershipCaptain, membershipPlayers))
	body := decodeErrorBody(t, rec)
	message, _ := body["error"].(string)
	return rec.Code, message
}

// A Base league routes by the mode stored at create. A row with no mode must
// not fall back to a legacy voucher: the join waits with a retryable 409.
func TestHandleJoinLeague_ABaseLeagueRoutesByItsStoredMode(t *testing.T) {
	merkle, legacy := models.SettlementModeMerkle, models.SettlementModeLegacy
	// VoucherService is nil here, and each path answers that with its own message.
	if status, message := baseRouteJoin(t, &legacy); status != http.StatusServiceUnavailable || message != "Voucher signing service is not available" {
		t.Fatalf("legacy: status %d %q", status, message)
	}
	if status, message := baseRouteJoin(t, nil); status != http.StatusConflict || message != errSettlementModeUnknown.Error() {
		t.Fatalf("unknown mode: status %d %q", status, message)
	}
	if status, message := baseRouteJoin(t, &merkle); status != http.StatusServiceUnavailable || message != errBaseMerkleVoucherUnavailable {
		t.Fatalf("merkle: status %d %q took another route", status, message)
	}
}
