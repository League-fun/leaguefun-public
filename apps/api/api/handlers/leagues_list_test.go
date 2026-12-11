package handlers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

type fakeListStore struct {
	store.Store
	leagues *fakeListLeagueRepo
}

func (f *fakeListStore) League() store.LeagueRepo { return f.leagues }
func (f *fakeListStore) LeagueParticipant() store.LeagueParticipantRepo {
	return fakeListParticipantRepo{}
}

type fakeListLeagueRepo struct {
	store.LeagueRepo
	rows   []models.League
	filter store.LeagueFilter
}

func (r *fakeListLeagueRepo) List(_ context.Context, filter store.LeagueFilter, _ *models.User) ([]models.League, error) {
	r.filter = filter
	return r.rows, nil
}

type fakeListParticipantRepo struct{ store.LeagueParticipantRepo }

func (fakeListParticipantRepo) CountBulkByLeagues(_ context.Context, ids []models.LeagueID) ([]int, error) {
	return make([]int, len(ids)), nil
}

func getLeagues(t *testing.T, query string) (*httptest.ResponseRecorder, *fakeListLeagueRepo) {
	t.Helper()
	app, _ := coinsApp(t, http.StatusOK, `[
		{"id":"bitcoin","symbol":"btc","image":"https://x/btc.png","market_cap":2},
		{"id":"pons","symbol":"pons","image":"`+ponsLogo+`","market_cap":1}
	]`)
	repo := &fakeListLeagueRepo{rows: []models.League{
		{ID: uuid.New(), SupportedCoins: []models.CoinID{"bitcoin", "pons"}},
		{ID: uuid.New(), SupportedCoins: []models.CoinID{"pons"}},
	}}
	app.store = &fakeListStore{leagues: repo}

	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.GET("/leagues", app.HandleGetLeagues)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/leagues"+query, nil))
	return w, repo
}

// The bare request keeps the array shape: partners call it (docs/INTEGRATING.md)
// and so does any web bundle cached from before the coin map.
func TestGetLeaguesDefaultShapeIsUnchanged(t *testing.T) {
	w, repo := getLeagues(t, "")
	if w.Code != http.StatusOK {
		t.Fatalf("status %d", w.Code)
	}
	var got []apimodels.LeagueResponse
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("want a JSON array: %v", err)
	}
	if len(got) != 2 || got[0].SupportedCoins[1].Symbol != "pons" {
		t.Errorf("got %+v", got)
	}
	if repo.filter.EndedJoinedOnly {
		t.Error("EndedJoinedOnly must be off without ended=joined")
	}
}

func TestGetLeaguesCoinMapSendsEachCoinOnce(t *testing.T) {
	w, _ := getLeagues(t, "?coins=map")
	if w.Code != http.StatusOK {
		t.Fatalf("status %d", w.Code)
	}
	var got struct {
		Leagues []struct {
			ID             string   `json:"id"`
			SupportedCoins []string `json:"supported_coins"`
		} `json:"leagues"`
		Coins map[string]apimodels.CoinMetaEntry `json:"coins"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Leagues) != 2 || len(got.Leagues[0].SupportedCoins) != 2 || got.Leagues[1].SupportedCoins[0] != "pons" {
		t.Errorf("leagues = %+v, want ids in league order", got.Leagues)
	}
	if len(got.Coins) != 2 || got.Coins["pons"].Image != ponsLogo || got.Coins["bitcoin"].Symbol != "btc" {
		t.Errorf("coins = %+v", got.Coins)
	}
}

func TestGetLeaguesEndedJoinedSetsTheFilter(t *testing.T) {
	_, repo := getLeagues(t, "?ended=joined")
	if !repo.filter.EndedJoinedOnly {
		t.Error("ended=joined must set EndedJoinedOnly")
	}
}

func TestGetLeaguesRejectsUnknownParamValues(t *testing.T) {
	for _, q := range []string{"?ended=all", "?coins=inline"} {
		if w, _ := getLeagues(t, q); w.Code != http.StatusBadRequest {
			t.Errorf("%s: status %d, want 400", q, w.Code)
		}
	}
}
