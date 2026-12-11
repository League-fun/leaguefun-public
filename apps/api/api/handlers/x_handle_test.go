package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// The X handle, end to end through the handler layer (issue #61 A3/B3).
//
// Two things are being pinned, and they fail in opposite directions:
//
//  1. WRITE — POST /users/self must distinguish "omitted" (leave alone) from
//     "null" (unlink) from "a value" (validate, normalize, store). It is the
//     same three-state shape `status` has, and the null case is the one worth
//     testing: without it a player who disconnects X on Privy keeps being
//     named by an account they no longer control.
//  2. READ — the global leaderboard row must carry username, pfp_index and
//     x_handle FROM THE RANKED ROW. Without them the client would have to fan
//     out per row, and a regression here is invisible in Go — it only shows
//     up as DIDs on screen.
//
// Assertions run over decoded JSON, not the Go structs, because the wire shape
// is what packages/core hand-mirrors.

/* ------------------------------ validation -------------------------------- */

func TestValidateXHandle(t *testing.T) {
	valid := []string{"satoshi", "@satoshi", " satoshi ", "a", "_", "A1_b2",
		"123456789012345"} // exactly 15, X's own cap
	for _, in := range valid {
		if err := ValidateXHandle(in); err != nil {
			t.Errorf("ValidateXHandle(%q) = %v, want nil", in, err)
		}
	}

	invalid := map[string]string{
		"":                 "empty",
		"@":                "sigil only, nothing left after normalizing",
		"   ":              "whitespace only",
		"1234567890123456": "16 chars, one over X's cap",
		"has space":        "space",
		"evil.com/x":       "a path — this ends up rendered as a name",
		"sat@oshi":         "embedded sigil",
		"emoji😀":           "non-ASCII",
		"<script>":         "markup",
	}
	for in, why := range invalid {
		if err := ValidateXHandle(in); err == nil {
			t.Errorf("ValidateXHandle(%q) = nil, want an error (%s)", in, why)
		}
	}
}

func TestNormalizeXHandleStripsExactlyOneSigil(t *testing.T) {
	// One canonical stored form is what lets every display layer prepend "@"
	// unconditionally. Stripping more than one would silently accept "@@x" as
	// "x"; stripping none would store "@x" and render "@@x".
	if got := NormalizeXHandle("@satoshi"); got != "satoshi" {
		t.Errorf("NormalizeXHandle(@satoshi) = %q, want satoshi", got)
	}
	if got := NormalizeXHandle("  @satoshi  "); got != "satoshi" {
		t.Errorf("NormalizeXHandle with padding = %q, want satoshi", got)
	}
	if got := NormalizeXHandle("@@satoshi"); got != "@satoshi" {
		t.Errorf("NormalizeXHandle(@@satoshi) = %q, want @satoshi (then rejected by ValidateXHandle)", got)
	}
	if err := ValidateXHandle("@@satoshi"); err == nil {
		t.Error("ValidateXHandle(@@satoshi) = nil, want an error")
	}
}

/* ---------------------------------- read ---------------------------------- */

type xLeaderboardRepo struct {
	store.UserRepo
	rows []store.GlobalLeaderboardRow
}

func (r *xLeaderboardRepo) ListRankedGlobal(context.Context, int, int) ([]store.GlobalLeaderboardRow, error) {
	return r.rows, nil
}

func (r *xLeaderboardRepo) CountRankedGlobal(context.Context) (int64, error) {
	return int64(len(r.rows)), nil
}

type xLeaderboardStore struct {
	store.Store
	users *xLeaderboardRepo
}

func (s *xLeaderboardStore) User() store.UserRepo { return s.users }

func TestGlobalLeaderboardCarriesIdentity(t *testing.T) {
	gin.SetMode(gin.TestMode)

	handle := "satoshi"
	app := &App{store: &xLeaderboardStore{users: &xLeaderboardRepo{rows: []store.GlobalLeaderboardRow{
		// pfp_index is deliberately NOT 0: a test that passed on 0 would pass
		// against a field that is never assigned.
		{PrivyUserID: "did:privy:one", Username: "boring_name", PfpIndex: 7, XHandle: &handle, XP: 100, Total: 2},
		{PrivyUserID: "did:privy:two", Username: "hal_finney", PfpIndex: 3, XHandle: nil, XP: 50, Total: 2},
	}}}}

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodGet, "/leaderboard", nil)
	app.HandleGetGlobalLeaderboard(c)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}

	var body apimodels.GlobalLeaderboardResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(body.Entries) != 2 {
		t.Fatalf("entries = %d, want 2", len(body.Entries))
	}
	if body.Total != 2 {
		t.Errorf("total = %d, want 2", body.Total)
	}

	first := body.Entries[0]
	if first.Username != "boring_name" || first.PfpIndex != 7 {
		t.Errorf("row 1 identity = %q/%d, want boring_name/7", first.Username, first.PfpIndex)
	}
	if first.XHandle == nil || *first.XHandle != "satoshi" {
		t.Errorf("row 1 x_handle = %v, want satoshi", first.XHandle)
	}

	second := body.Entries[1]
	if second.Username != "hal_finney" || second.PfpIndex != 3 {
		t.Errorf("row 2 identity = %q/%d, want hal_finney/3", second.Username, second.PfpIndex)
	}
	if second.XHandle != nil {
		t.Errorf("row 2 x_handle = %v, want null", *second.XHandle)
	}

	// The fields must be EMITTED even when null (emit null, never omit),
	// because the client's type says `string | null`, not optional.
	var raw struct {
		Entries []map[string]json.RawMessage `json:"entries"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
		t.Fatalf("decode raw: %v", err)
	}
	for i, key := range []string{"username", "pfp_index", "x_handle"} {
		if _, present := raw.Entries[1][key]; !present {
			t.Errorf("entry[1] is missing %q (index %d) — it must be emitted as null, not omitted", key, i)
		}
	}
}

/* --------------------- POST /users/self, sans x_handle --------------------- */

// updateSpyRepo records the partial-update map the handler builds, which is the
// only way to tell "field ignored" from "field written".
type updateSpyRepo struct {
	store.UserRepo
	row     models.User
	updates map[string]any
}

func (r *updateSpyRepo) UpdateProfile(_ context.Context, _ models.UserID, fields map[string]any) (models.User, error) {
	r.updates = fields
	return r.row, nil
}
func (r *updateSpyRepo) GetGlobalRank(context.Context, float64, models.UserID) (int64, error) {
	return 1, nil
}
func (r *updateSpyRepo) TotalVolume(context.Context, models.UserID) (uint64, error) { return 0, nil }

type updateSpyStore struct {
	store.Store
	users *updateSpyRepo
}

func (s *updateSpyStore) User() store.UserRepo { return s.users }

/* ------------------------- the verified write path ------------------------ */

// POST /users/self/x/sync — the whole reason this endpoint exists.
//
// A body-supplied `x_handle` would let any authenticated caller name
// themselves @satoshi on a public leaderboard, and the column is deliberately
// not unique (a unique index would let a squatter lock out the real owner),
// so nothing downstream would catch it. These tests pin that the value can
// only come from Privy, and that each of Privy's three answers writes
// something different.

type xSyncRepo struct {
	store.UserRepo
	row     models.User
	written []*string
}

func (r *xSyncRepo) SetXHandle(_ context.Context, _ models.UserID, handle *string) error {
	r.written = append(r.written, handle)
	if handle == nil {
		r.row.XHandle = nil
	} else {
		v := *handle
		r.row.XHandle = &v
	}
	return nil
}

func (r *xSyncRepo) GetByPrivyID(context.Context, models.UserID) (models.User, error) {
	return r.row, nil
}
func (r *xSyncRepo) GetGlobalRank(context.Context, float64, models.UserID) (int64, error) {
	return 1, nil
}
func (r *xSyncRepo) TotalVolume(context.Context, models.UserID) (uint64, error) { return 0, nil }

type xSyncStore struct {
	store.Store
	users *xSyncRepo
}

func (s *xSyncStore) User() store.UserRepo { return s.users }

// stubResolver answers GetXHandle however a test needs; every other
// WalletResolver method is unused here.
type stubResolver struct {
	privy.WalletResolver
	handle string
	err    error
}

func (s stubResolver) GetXHandle(context.Context, models.UserID) (string, error) {
	return s.handle, s.err
}

func syncX(t *testing.T, resolver privy.WalletResolver, stored *string) (*httptest.ResponseRecorder, *xSyncRepo) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	repo := &xSyncRepo{row: models.User{PrivyUserID: "did:privy:me", Username: "player", XHandle: stored}}
	app := &App{store: &xSyncStore{users: repo}, PrivyWallet: resolver}

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Set("user_id", models.UserID("did:privy:me"))
	c.Request = httptest.NewRequest(http.MethodPost, "/users/self/x/sync", nil)
	app.HandleSyncXHandle(c)
	return rec, repo
}

func strPtr(v string) *string { return &v }

func TestSyncXHandleStoresWhatPrivySays(t *testing.T) {
	rec, repo := syncX(t, stubResolver{handle: "@satoshi"}, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body.String())
	}
	if len(repo.written) != 1 || repo.written[0] == nil {
		t.Fatalf("writes = %#v, want one non-nil", repo.written)
	}
	// Normalized on the way in, so the column holds one canonical form.
	if *repo.written[0] != "satoshi" {
		t.Fatalf("stored %q, want satoshi", *repo.written[0])
	}
}

func TestSyncXHandleClearsWhenNothingIsLinked(t *testing.T) {
	// Unlinking has to propagate, or the leaderboard goes on naming a player
	// by an account they disconnected.
	_, repo := syncX(t, stubResolver{err: privy.ErrNoXAccount}, strPtr("satoshi"))
	if len(repo.written) != 1 || repo.written[0] != nil {
		t.Fatalf("writes = %#v, want one nil (unlink)", repo.written)
	}
}

func TestSyncXHandleLeavesAGoodHandleAloneWhenPrivyOmitsTheName(t *testing.T) {
	// Privy types `username` as `string | null`, so "linked but unnamed" is
	// reachable. Wiping a good handle because one snapshot omitted the name is
	// worse than a stale one.
	_, repo := syncX(t, stubResolver{handle: ""}, strPtr("satoshi"))
	if len(repo.written) != 0 {
		t.Fatalf("writes = %#v, want none", repo.written)
	}
}

func TestSyncXHandleRefusesRatherThanLyingWhenPrivyIsUnreachable(t *testing.T) {
	// 200 here would let a client believe an unlink took effect.
	rec, repo := syncX(t, stubResolver{err: errors.New("boom")}, strPtr("satoshi"))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", rec.Code)
	}
	if len(repo.written) != 0 {
		t.Fatalf("writes = %#v, want none", repo.written)
	}
}

func TestSyncXHandleRejectsAnImplausibleHandleFromPrivy(t *testing.T) {
	rec, repo := syncX(t, stubResolver{handle: "evil.com/x"}, nil)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", rec.Code)
	}
	if len(repo.written) != 0 {
		t.Fatalf("writes = %#v, want none", repo.written)
	}
}

func TestSyncXHandleIsUnavailableWithoutPrivy(t *testing.T) {
	rec, repo := syncX(t, nil, nil)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", rec.Code)
	}
	if len(repo.written) != 0 {
		t.Fatalf("writes = %#v, want none", repo.written)
	}
}

func TestUpdateSelfNoLongerAcceptsAnXHandle(t *testing.T) {
	// The regression that matters: a body-supplied handle must be IGNORED, not
	// stored. `updateSelfPayload` has no such field, so gin's decoder drops it
	// — this test is what stops someone adding it back for convenience.
	gin.SetMode(gin.TestMode)
	repo := &updateSpyRepo{row: models.User{PrivyUserID: "did:privy:me", Username: "player"}}
	app := &App{store: &updateSpyStore{users: repo}}

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Set("user_id", models.UserID("did:privy:me"))
	c.Request = httptest.NewRequest(http.MethodPost, "/users/self",
		strings.NewReader(`{"username":"newname","x_handle":"satoshi"}`))
	c.Request.Header.Set("Content-Type", "application/json")
	app.HandleUpdateSelf(c)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if _, present := repo.updates["x_handle"]; present {
		t.Fatalf("POST /users/self wrote x_handle (%v) — it must only come from Privy", repo.updates)
	}
}
