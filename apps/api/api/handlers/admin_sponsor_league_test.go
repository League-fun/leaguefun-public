package handlers_test

// The rules that keep an admin sponsorship from spending gas to be told no, and
// the scale it sends the amount in.
//
// The chain call itself is not exercised here: it needs a Gateway, and the
// money path it drives is the e2e suite's job. What IS here is everything that
// decides whether a transaction is sent at all, because each of those is a way
// to lose money or to tell an operator a lie.

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/api/handlers"
	"github.com/League-fun/leaguefun/apps/api/api/middleware"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

type fakeSponsorLeagueRepo struct {
	store.LeagueRepo

	league  models.League
	missing bool
	added   []uint
}

func (r *fakeSponsorLeagueRepo) GetByID(context.Context, models.LeagueID, *models.User) (models.League, error) {
	if r.missing {
		return models.League{}, gorm.ErrRecordNotFound
	}
	return r.league, nil
}

func (r *fakeSponsorLeagueRepo) CreditSponsorship(
	_ context.Context, _ models.LeagueID, cents uint, _ time.Time,
) error {
	r.added = append(r.added, cents)
	return nil
}

type fakeSponsorStore struct {
	store.Store

	leagueRepo *fakeSponsorLeagueRepo
	auditRepo  *fakeScheduleAuditRepo
	bots       []models.BotEntry
}

type fakeSponsorBotRepo struct {
	store.BotRepo
	entries []models.BotEntry
}

func (r fakeSponsorBotRepo) Entries(context.Context, models.GameMode, uuid.UUID) ([]models.BotEntry, error) {
	return r.entries, nil
}

func (f *fakeSponsorStore) League() store.LeagueRepo         { return f.leagueRepo }
func (f *fakeSponsorStore) AdminAudit() store.AdminAuditRepo { return f.auditRepo }
func (f *fakeSponsorStore) IsErrNotFound(err error) bool     { return err == gorm.ErrRecordNotFound }
func (f *fakeSponsorStore) Bot() store.BotRepo               { return fakeSponsorBotRepo{entries: f.bots} }

func sponsorEngine(fs *fakeSponsorStore) *gin.Engine {
	gin.SetMode(gin.TestMode)
	app := handlers.New(fs, nil, nil, nil, nil, nil, nil, nil, 6, nil, "", "", 31337)
	mgr := middleware.New(nil, config.Privy{}, map[string]string{"testkey": "ops"}, nil)
	engine := gin.New()
	admin := engine.Group("/admin", mgr.RequireAdmin())
	admin.POST("/leagues/:league_id/sponsor", app.HandleAdminSponsorLeague)
	return engine
}

func liveLeague() models.League {
	chainID := uint64(7)
	return models.League{
		ID:               models.LeagueID(uuid.New()),
		Name:             "Degen Summer - #4",
		ContractLeagueID: &chainID,
		EndTime:          time.Now().Add(24 * time.Hour),
	}
}

func sponsorStoreWith(l models.League) *fakeSponsorStore {
	return &fakeSponsorStore{
		leagueRepo: &fakeSponsorLeagueRepo{league: l},
		auditRepo:  &fakeScheduleAuditRepo{},
	}
}

// A league that never reached the chain has no prizepool to add to, and
// sponsorLeague reverts LeagueDoesNotExist. Refuse before spending the gas.
func TestSponsor_ALeagueWithNoChainIDIsRefused(t *testing.T) {
	l := liveLeague()
	l.ContractLeagueID = nil
	fs := sponsorStoreWith(l)

	rec := send(sponsorEngine(fs), http.MethodPost,
		"/admin/leagues/"+uuid.UUID(l.ID).String()+"/sponsor",
		map[string]any{"amount_cents": 5000})

	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409; body %s", rec.Code, rec.Body.String())
	}
	if len(fs.leagueRepo.added) != 0 {
		t.Error("a refused sponsorship was recorded anyway")
	}
}

// A sponsored league pays money, and a bot must not stand between a real
// player and it (docs/DECISIONS.md, 2026-12-03, row 16).
func TestSponsor_ALeagueWithBotsIsRefused(t *testing.T) {
	l := liveLeague()
	fs := sponsorStoreWith(l)
	fs.bots = []models.BotEntry{{BotUserID: models.NewBotUserID()}}

	rec := send(sponsorEngine(fs), http.MethodPost,
		"/admin/leagues/"+uuid.UUID(l.ID).String()+"/sponsor",
		map[string]any{"amount_cents": 5000})

	if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "bot players") {
		t.Fatalf("status = %d, body %s, want 409 naming the bots", rec.Code, rec.Body.String())
	}
	if len(fs.leagueRepo.added) != 0 {
		t.Error("a refused sponsorship was recorded anyway")
	}
}

// The contract accepts a sponsorship only while the league is Active. An ended
// league reverts LeagueNotSponsorable, so the panel says so first.
func TestSponsor_AnEndedLeagueIsRefused(t *testing.T) {
	l := liveLeague()
	l.EndTime = time.Now().Add(-time.Minute)
	fs := sponsorStoreWith(l)

	rec := send(sponsorEngine(fs), http.MethodPost,
		"/admin/leagues/"+uuid.UUID(l.ID).String()+"/sponsor",
		map[string]any{"amount_cents": 5000})

	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409; body %s", rec.Code, rec.Body.String())
	}
}

// Zero is not a sponsorship, and the contract reverts InvalidSponsorAmount on
// it. A 400 names the field instead.
func TestSponsor_ZeroIsRefused(t *testing.T) {
	l := liveLeague()
	fs := sponsorStoreWith(l)

	rec := send(sponsorEngine(fs), http.MethodPost,
		"/admin/leagues/"+uuid.UUID(l.ID).String()+"/sponsor",
		map[string]any{"amount_cents": 0})

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400; body %s", rec.Code, rec.Body.String())
	}
}

// A server with no signer key cannot send anything. It must say so rather than
// 500, because it is a deployment state and not a fault.
func TestSponsor_NoSignerReportsUnavailable(t *testing.T) {
	l := liveLeague()
	fs := sponsorStoreWith(l)

	rec := send(sponsorEngine(fs), http.MethodPost,
		"/admin/leagues/"+uuid.UUID(l.ID).String()+"/sponsor",
		map[string]any{"amount_cents": 5000})

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503; body %s", rec.Code, rec.Body.String())
	}
	if len(fs.leagueRepo.added) != 0 {
		t.Error("nothing was sent, so nothing may be recorded")
	}
}

func TestSponsor_Unauthorized(t *testing.T) {
	fs := sponsorStoreWith(liveLeague())
	engine := sponsorEngine(fs)
	req, _ := http.NewRequest(http.MethodPost, "/admin/leagues/"+uuid.New().String()+"/sponsor", nil)
	rec := httptest.NewRecorder()
	engine.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", rec.Code)
	}
}
