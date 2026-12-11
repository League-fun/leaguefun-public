package handlers

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/walletmembership"
)

func baseCreatePending() models.PendingLeague {
	mode := models.SettlementModeMerkle
	return models.PendingLeague{
		ID: uuid.New(), EnrollmentEnd: time.Unix(1_900_000_000, 0), WinnerShareBps: 4000, PayoutAlphaBps: 7000, SettlementMode: &mode,
	}
}

// A pending row written before settlement_mode existed was signed as legacy, so
// its replay keeps the legacy create.
func TestIssueBaseCreateVoucher_APendingRowWithNoModeKeepsTheLegacyCreate(t *testing.T) {
	voucherRepo := &fakeMembershipVoucherRepo{}
	app := &App{store: &fakeMembershipStore{voucherRepo: voucherRepo, pendingLeagueRepo: &fakeMembershipPendingLeagueRepo{}}, VoucherService: newMembershipTestVoucherService(t)}
	pending := baseCreatePending()
	pending.SettlementMode = nil

	response, err := app.issueBaseCreateVoucher(context.Background(), "0x1111111111111111111111111111111111111111", pending)
	if err != nil {
		t.Fatal(err)
	}
	voucher, ok := response.Voucher.(*gateway.SignedVoucher)
	if !ok || response.Encoding != "" || response.Chain != "" || response.DeploymentID != nil {
		t.Fatalf("response = %+v, want a legacy voucher with no encoding", response)
	}
	legacy := "0x" + hex.EncodeToString(gateway.SelectorCreateLeague)
	if voucher.FunctionSelector != legacy || len(voucherRepo.created) != 1 || voucherRepo.created[0].Selector != legacy {
		t.Fatalf("selector = %s, rows = %+v, want createLeague", voucher.FunctionSelector, voucherRepo.created)
	}
	if app.baseCreateSelector(pending) != legacy {
		t.Fatalf("replay selector = %s, want createLeague", app.baseCreateSelector(pending))
	}
}

func TestIssueBaseCreateVoucher_SignsCreateLeagueV2(t *testing.T) {
	voucherRepo := &fakeMembershipVoucherRepo{}
	app := &App{
		store: &fakeMembershipStore{voucherRepo: voucherRepo, pendingLeagueRepo: &fakeMembershipPendingLeagueRepo{}}, VoucherService: newMembershipTestVoucherService(t),
	}
	pending := baseCreatePending()
	app.ConfigureChains(ChainConfig{Store: baseChainStore{}, BaseDeployment: testBaseDeployment})

	response, err := app.issueBaseCreateVoucher(context.Background(), "0x1111111111111111111111111111111111111111", pending)
	if err != nil {
		t.Fatal(err)
	}
	voucher, ok := response.Voucher.(*gateway.SignedVoucherV2)
	if !ok || response.Encoding != encodingEVM || response.Chain != "eip155:8453" ||
		*response.DeploymentID != testBaseDeployment || *response.LeagueID != pending.ID {
		t.Fatalf("response = %+v, want an evm VoucherV2", response)
	}
	v2 := "0x" + hex.EncodeToString(gateway.SelectorCreateLeagueV2)
	if voucher.FunctionSelector != v2 || voucher.SettlementEligibleAt != "1900000000" || voucher.InitialPrizepool != "0" {
		t.Fatalf("voucher = %+v", voucher)
	}
	if len(voucherRepo.created) != 1 || voucherRepo.created[0].Selector != v2 || voucherRepo.created[0].Digest != voucher.Digest {
		t.Fatalf("rows = %+v, want the V2 voucher recorded", voucherRepo.created)
	}
}

// A replay while the stored voucher is valid returns that voucher: its settlement
// fields rebuild from the pending row, so it hashes to the stored digest.
func TestHandleCreateLeague_ReplayReturnsTheSameCreateLeagueV2(t *testing.T) {
	user := models.User{PrivyUserID: "did:privy:create-v2-replay"}
	wallet := "0x555555555555555555555555555555555555555e"
	pending := baseCreatePending()
	pending.Name, pending.CreatorUserID = "Merkle League", &user.PrivyUserID
	pending.EnrollmentEnd = time.Now().Add(time.Hour).Truncate(time.Second)
	issuer := &App{store: &fakeMembershipStore{voucherRepo: &fakeMembershipVoucherRepo{}, pendingLeagueRepo: &fakeMembershipPendingLeagueRepo{}}, VoucherService: newMembershipTestVoucherService(t)}
	first, err := issuer.issueBaseCreateVoucher(context.Background(), wallet, pending)
	if err != nil {
		t.Fatal(err)
	}
	row := issuer.store.(*fakeMembershipStore).voucherRepo.created[0]
	voucherRepo := &fakeMembershipVoucherRepo{unconsumedByWalletAndLeague: row}
	fs := &fakeMembershipStore{
		userRepo: &fakeMembershipUserRepo{}, leagueRepo: &fakeMembershipLeagueRepo{},
		pendingLeagueRepo: &fakeMembershipPendingLeagueRepo{byName: pending}, voucherRepo: voucherRepo,
	}
	app := &App{store: fs, VoucherService: newMembershipTestVoucherService(t),
		WalletMembership: &spyOwnershipChecker{owned: false, src: walletmembership.SourcePrivy}}
	gin.SetMode(gin.TestMode)
	engine := gin.New()
	engine.POST("/leagues", func(c *gin.Context) { c.Set("user", user); c.Next() }, app.HandleCreateLeague)

	rec := doCreateLeague(engine, createRequestBody(t, pending.Name, wallet))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, body %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Voucher  gateway.SignedVoucherV2 `json:"voucher"`
		Encoding string                  `json:"encoding"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body.Encoding != encodingEVM || body.Voucher != *first.Voucher.(*gateway.SignedVoucherV2) || len(voucherRepo.created) != 0 {
		t.Fatalf("replay = %+v, first = %+v, rows = %d", body.Voucher, first.Voucher, len(voucherRepo.created))
	}
}

const testBaseDeployment = "evm-base-deployment"

// baseChainStore registers one Base mainnet deployment.
type baseChainStore struct{ ChainStore }

func (baseChainStore) ChainDeployments(context.Context) (map[string]models.ChainDeployment, error) {
	network, err := chainidentity.EVMNetworkIdentity(big.NewInt(8453))
	if err != nil {
		return nil, err
	}
	return map[string]models.ChainDeployment{testBaseDeployment: {ID: testBaseDeployment, Family: 1, NetworkIdentity: network[:]}}, nil
}

// A custom Base league names its deployment from create, so its row is keyed
// to a chain before the chain assigns its ID.
func TestBindCreateDeployment_ABaseLeagueNamesItsDeployment(t *testing.T) {
	app := &App{}
	app.ConfigureChains(ChainConfig{Store: baseChainStore{}, BaseDeployment: testBaseDeployment})
	var pending models.PendingLeague
	if err := app.bindCreateDeployment(&pending, nil); err != nil {
		t.Fatal(err)
	}
	if pending.DeploymentID == nil || *pending.DeploymentID != testBaseDeployment || pending.NativeLeagueReference != nil {
		t.Fatalf("pending = %v %x, want the Base deployment and no reference yet", pending.DeploymentID, pending.NativeLeagueReference)
	}
}

// A new Base league is a Merkle league when the Gateway and the store can
// settle it, and the stored mode decides its create.
func TestBindCreateDeployment_RecordsTheMerkleMode(t *testing.T) {
	app := &App{}
	app.ConfigureChains(ChainConfig{Store: baseChainStore{}, BaseDeployment: testBaseDeployment, BaseMerkle: true, BaseMerklePublishing: true})
	var pending models.PendingLeague
	if err := app.bindCreateDeployment(&pending, nil); err != nil {
		t.Fatal(err)
	}
	if pending.SettlementMode == nil || *pending.SettlementMode != models.SettlementModeMerkle || !createsMerkle(pending) {
		t.Fatalf("mode = %v, want Merkle", pending.SettlementMode)
	}
	if createsMerkle(models.PendingLeague{}) {
		t.Fatal("a pending row with no mode was created as Merkle")
	}
}

// A Merkle-capable Gateway must not accept a create while its scheduler lacks
// a publisher. Falling back to legacy would hide the broken release wiring.
func TestHandleCreateLeague_RefusesBaseWhenMerklePublishingIsUnavailable(t *testing.T) {
	user := models.User{PrivyUserID: "did:privy:merkle-publisher-off"}
	fs := &fakeMembershipStore{
		leagueRepo:        &fakeMembershipLeagueRepo{existsByName: true},
		pendingLeagueRepo: &fakeMembershipPendingLeagueRepo{panicOnCreate: true},
	}
	app := &App{store: fs, VoucherService: newMembershipTestVoucherService(t)}
	app.ConfigureChains(ChainConfig{
		Store: baseChainStore{}, BaseDeployment: testBaseDeployment,
		BaseMerkle: true, BaseMerklePublishing: false,
	})
	gine := gin.New()
	gine.POST("/leagues", func(c *gin.Context) { c.Set("user", user); c.Next() }, app.HandleCreateLeague)

	rec := doCreateLeague(gine, createRequestBody(t, "Unavailable Merkle League", "0x555555555555555555555555555555555555555e"))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, body %s, want 503", rec.Code, rec.Body.String())
	}
	if fs.pendingLeagueRepo.createCalled {
		t.Fatal("the unavailable Merkle create wrote a pending row")
	}
}

// Only a dev stack may still create a legacy Base league, and only on request.
func TestDevLegacySettlementNeedsTheDevAPI(t *testing.T) {
	request := apimodels.CreateLeagueRequest{DevLegacySettlement: true}
	for _, dev := range []bool{false, true} {
		app := &App{DevAPI: dev}
		pending := baseCreatePending()
		app.applyDevLegacySettlement(&pending, request, nil)
		if createsMerkle(pending) == dev {
			t.Fatalf("dev API %v: Merkle = %v", dev, createsMerkle(pending))
		}
		pending = baseCreatePending()
		app.applyDevLegacySettlement(&pending, apimodels.CreateLeagueRequest{}, nil)
		if !createsMerkle(pending) {
			t.Fatalf("dev API %v: a plain create was not Merkle", dev)
		}
	}
}

func TestHandleCreateLeagueRefusesAFixedSplitOnEveryLegacyBasePath(t *testing.T) {
	for _, tc := range []struct {
		name      string
		merkle    bool
		dev       bool
		devLegacy bool
	}{
		{"legacy Base", false, false, false},
		{"dev legacy settlement", true, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			user := models.User{PrivyUserID: "did:privy:fixed-legacy"}
			fs := &fakeMembershipStore{
				userRepo: &fakeMembershipUserRepo{}, leagueRepo: &fakeMembershipLeagueRepo{},
				pendingLeagueRepo: &fakeMembershipPendingLeagueRepo{byNameErr: errMembershipNotFound, panicOnCreate: true},
				voucherRepo:       &fakeMembershipVoucherRepo{},
			}
			app, _ := coinsApp(t, http.StatusOK, `[{"id":"bitcoin","symbol":"btc","image":"","current_price":1,"market_cap":1}]`)
			app.store = fs
			app.VoucherService = newMembershipTestVoucherService(t)
			app.WalletMembership = &spyOwnershipChecker{owned: true, src: walletmembership.SourcePrivy}
			app.TokenDecimals = 6
			app.DevAPI = tc.dev
			app.ConfigureChains(ChainConfig{
				Store: baseChainStore{}, BaseDeployment: testBaseDeployment,
				BaseMerkle: tc.merkle, BaseMerklePublishing: tc.merkle,
			})
			gin.SetMode(gin.TestMode)
			engine := gin.New()
			engine.POST("/leagues", func(c *gin.Context) { c.Set("user", user); c.Next() }, app.HandleCreateLeague)

			now, fee := time.Now(), uint(100)
			request := apimodels.CreateLeagueRequest{
				Name: "Fixed Legacy", EntryCode: "ABCD12",
				EnrollmentStart: now, EnrollmentEnd: now.Add(time.Hour), EndTime: now.Add(2 * time.Hour),
				EntryFee: &fee, Mode: "auto", WalletAddress: "0x444444444444444444444444444444444444444d",
				FixedPrizeSplitBps: []int{5000, 3000, 2000}, DevLegacySettlement: tc.devLegacy,
			}
			body, err := json.Marshal(request)
			if err != nil {
				t.Fatal(err)
			}
			rec := doCreateLeague(engine, body)
			if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "requires Merkle settlement") {
				t.Fatalf("status = %d, body %s", rec.Code, rec.Body.String())
			}
			if fs.pendingLeagueRepo.createCalled {
				t.Fatal("a legacy fixed-split pending league was created")
			}
		})
	}
}

// A Merkle join backfills the canonical wallet as the legacy join does: the
// referral claim mirror resolves a referrer by it.
func TestBaseMerkleJoinBackfillsTheCanonicalWallet(t *testing.T) {
	gin.SetMode(gin.TestMode)
	users := &fakeMembershipUserRepo{}
	contractID := uint64(7)
	league := models.League{ID: models.LeagueID(uuid.New()), EntryFee: 500, ContractLeagueID: &contractID}
	app := &App{store: &fakeMembershipStore{userRepo: users, pendingParticipantRepo: &fakeMembershipPendingParticipantRepo{}}, VoucherService: newMembershipTestVoucherService(t), TokenDecimals: 6}
	chain := &fakeChainStore{application: &models.LeagueApplication{ID: uuid.New()}}
	app.ConfigureChains(ChainConfig{Store: chain, BaseDeployment: testBaseDeployment})
	w, _ := parseJoinWallet(chainidentity.FamilyEVM, "0x555555555555555555555555555555555555555e")
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodPost, "/", nil)
	route := chainRoute{family: chainidentity.FamilyEVM, deployment: testBaseDeployment}
	app.respondBaseMerkleJoin(c, models.User{PrivyUserID: "did:privy:merkle-joiner"}, league, route, w, *chain.application, time.Now().Add(time.Hour))
	if rec.Code != http.StatusOK || users.setWalletIfNullCalls != 1 {
		t.Fatalf("join = %d %s, wallet backfills = %d", rec.Code, rec.Body.String(), users.setWalletIfNullCalls)
	}
}

// A box with no Base voucher signer answers a Base join before it claims an
// application.
func TestBaseChainJoinWithoutAVoucherSignerIsUnavailable(t *testing.T) {
	gin.SetMode(gin.TestMode)
	chain := &fakeChainStore{}
	app := &App{store: &fakeMembershipStore{}}
	app.ConfigureChains(ChainConfig{Store: chain, BaseDeployment: testBaseDeployment})
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Request = httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{}`))
	route := chainRoute{family: chainidentity.FamilyEVM, deployment: testBaseDeployment}
	app.handleChainJoin(c, models.User{PrivyUserID: "did:privy:merkle-joiner"}, models.League{ID: models.LeagueID(uuid.New())}, route)
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), errBaseMerkleVoucherUnavailable) || chain.application != nil {
		t.Fatalf("join = %d %s, application %v", rec.Code, rec.Body.String(), chain.application)
	}
}

// On a Gateway without Merkle settlement, a new Base league is legacy.
func TestBindCreateDeployment_IsLegacyWithoutBaseMerkle(t *testing.T) {
	app := &App{}
	app.ConfigureChains(ChainConfig{Store: baseChainStore{}, BaseDeployment: testBaseDeployment})
	var pending models.PendingLeague
	if err := app.bindCreateDeployment(&pending, nil); err != nil {
		t.Fatal(err)
	}
	if pending.SettlementMode == nil || *pending.SettlementMode != models.SettlementModeLegacy || createsMerkle(pending) {
		t.Fatalf("mode = %v, want legacy", pending.SettlementMode)
	}
}
