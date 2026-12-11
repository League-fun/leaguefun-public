package models

import (
	"reflect"
	"strings"
	"testing"
	"time"
)

// gormColumns extracts the set of DB column names declared via `gorm:"column:..."`
// tags on a struct type.
func gormColumns(t reflect.Type) map[string]struct{} {
	cols := map[string]struct{}{}
	for i := 0; i < t.NumField(); i++ {
		for _, part := range strings.Split(t.Field(i).Tag.Get("gorm"), ";") {
			if name, ok := strings.CutPrefix(part, "column:"); ok {
				cols[name] = struct{}{}
			}
		}
	}
	return cols
}

// TestLeaguePendingLeagueColumnParity locks the twin-table invariant that
// PendingLeague.ToLeague relies on: every column shared by the two structs must
// exist on BOTH. A column added to one (or to ToLeague) but forgotten on the
// other fails here, instead of silently dropping data on the pending →
// confirmed promotion.
//
// Genuinely-asymmetric columns are listed explicitly, so adding one is a
// deliberate one-line edit to this test rather than an accident.
func TestLeaguePendingLeagueColumnParity(t *testing.T) {
	leagueCols := gormColumns(reflect.TypeOf(League{}))
	pendingCols := gormColumns(reflect.TypeOf(PendingLeague{}))

	// Columns that intentionally live on only one of the two tables.
	leagueOnly := map[string]struct{}{
		"contract_league_id": {}, // assigned by the Gateway at confirmation
		"prize_pool":         {}, // maintained by the scheduler post-confirmation
		"announced_at":       {}, // set by announcePublishedLeague, which can run well after confirmation
		"cancelled_at":       {}, // set from the chain's LeagueCancelled event
	}
	pendingOnly := map[string]struct{}{
		"created_at": {}, // ordering of pending rows; dropped on confirmation
		// A confirmed league never replays its create voucher.
		"creator_wallet": {},
		// Only the pending-league cleanup reads it; a confirmed league is never swept.
		"voucher_signed_at": {},
	}

	for col := range leagueCols {
		if _, ok := leagueOnly[col]; ok {
			continue
		}
		if _, ok := pendingCols[col]; !ok {
			t.Errorf("League column %q is missing from PendingLeague — add it there and to ToLeague, or mark it League-only in this test", col)
		}
	}
	for col := range pendingCols {
		if _, ok := pendingOnly[col]; ok {
			continue
		}
		if _, ok := leagueCols[col]; !ok {
			t.Errorf("PendingLeague column %q is missing from League — add it there, or mark it PendingLeague-only in this test", col)
		}
	}
}

// ToLeague is the single place the pending-to-confirmed mapping lives, so a
// column missing here is dropped silently at confirmation. Every new column
// gets an assertion, including Hidden: a league hidden while pending must not
// reappear the moment it confirms.
// ToLeague is the single place the pending → confirmed mapping lives, and a
// column missing there is dropped SILENTLY at confirmation: the league confirms
// with a zero value and nothing logs it.
//
// The column-parity test above proves a column exists on both structs. It
// cannot prove ToLeague copies it, and the hand-written version of this test
// listed three fields — so the three columns added after it was written
// (winner_share_bps, payout_alpha_bps, round_duration_ns) were unguarded.
//
// This fills EVERY field of a PendingLeague with a non-zero value and asserts
// every shared field arrives. A new column is covered the day it is added.
func TestToLeague_CarriesEveryColumnItShares(t *testing.T) {
	var pending PendingLeague
	fillNonZero(t, reflect.ValueOf(&pending).Elem())

	got := pending.ToLeague(new(uint64(42)), nil)
	leagueVal := reflect.ValueOf(got)
	leagueType := reflect.TypeOf(got)

	// The four columns that legitimately live on one side only, with the same
	// reasons the parity test above gives.
	skip := map[string]struct{}{
		"ContractLeagueID": {}, // assigned by the Gateway at confirmation
		"PrizePool":        {}, // maintained by the scheduler afterwards
		"AnnouncedAt":      {}, // set when the league is announced, later
		"CreatedAt":        {}, // pending-only ordering
	}

	pendingType := reflect.TypeOf(pending)
	for i := range pendingType.NumField() {
		field := pendingType.Field(i)
		if !field.IsExported() {
			continue
		}
		if _, ok := skip[field.Name]; ok {
			continue
		}
		target, ok := leagueType.FieldByName(field.Name)
		if !ok {
			continue // League does not carry it; the parity test owns that
		}
		if leagueVal.FieldByIndex(target.Index).IsZero() {
			t.Errorf("ToLeague dropped %s: a pending league confirms without it",
				field.Name)
		}
	}
}

func TestPendingLeagueToLeagueCopiesTheFixedPrizeSplit(t *testing.T) {
	pending := PendingLeague{FixedPrizeSplitBps: []int{5000, 3000, 2000}}
	got := pending.ToLeague(nil, nil)
	if !reflect.DeepEqual([]int(got.FixedPrizeSplitBps), []int{5000, 3000, 2000}) {
		t.Fatalf("fixed split = %v, want 5000/3000/2000", got.FixedPrizeSplitBps)
	}
	pending.FixedPrizeSplitBps[0] = 1
	if got.FixedPrizeSplitBps[0] != 5000 {
		t.Fatal("confirmed split aliases the pending row")
	}
}

func TestPendingLeagueToLeagueCopiesDiscordGate(t *testing.T) {
	guildID, guildName := "12345678901234567", "League server"
	channelID, inviteURL := "22345678901234567", "https://discord.gg/league"
	pending := PendingLeague{
		DiscordGuildID: guildIDPtr(guildID), DiscordGuildName: guildIDPtr(guildName),
		DiscordRoleIDs: []string{"32345678901234567"}, DiscordRoleNames: []string{"Member"},
		DiscordChannelID: guildIDPtr(channelID), DiscordInviteURL: guildIDPtr(inviteURL), Unlisted: true,
	}
	got := pending.ToLeague(nil, nil)
	if got.DiscordGuildID == nil || *got.DiscordGuildID != guildID || got.DiscordGuildName == nil || *got.DiscordGuildName != guildName || !got.Unlisted {
		t.Fatalf("confirmed gate = %+v", got)
	}
	if !reflect.DeepEqual([]string(got.DiscordRoleIDs), []string{"32345678901234567"}) || !reflect.DeepEqual([]string(got.DiscordRoleNames), []string{"Member"}) {
		t.Fatalf("confirmed roles = %v/%v", got.DiscordRoleIDs, got.DiscordRoleNames)
	}
	pending.DiscordRoleIDs[0] = "42345678901234567"
	if got.DiscordRoleIDs[0] != "32345678901234567" {
		t.Fatal("confirmed roles alias the pending row")
	}
}

func guildIDPtr(value string) *string { return &value }

// fillNonZero sets every exported field to a value distinguishable from the
// zero one, whatever its type. A field left at zero would make the assertion
// above pass for a column ToLeague never copied.
func fillNonZero(t *testing.T, v reflect.Value) {
	t.Helper()
	for i := range v.NumField() {
		f := v.Field(i)
		if !f.CanSet() {
			continue
		}
		switch f.Kind() {
		case reflect.String:
			f.SetString("x")
		case reflect.Bool:
			f.SetBool(true)
		case reflect.Int, reflect.Int16, reflect.Int32, reflect.Int64:
			f.SetInt(7)
		case reflect.Uint, reflect.Uint16, reflect.Uint32, reflect.Uint64:
			f.SetUint(7)
		case reflect.Float32, reflect.Float64:
			f.SetFloat(7)
		case reflect.Slice:
			f.Set(reflect.MakeSlice(f.Type(), 1, 1))
			fillElem(t, f.Index(0))
		case reflect.Array:
			// uuid.UUID is [16]byte; any non-zero byte is enough.
			if f.Len() > 0 && f.Index(0).Kind() == reflect.Uint8 {
				f.Index(0).SetUint(9)
			}
		case reflect.Pointer:
			f.Set(reflect.New(f.Type().Elem()))
			fillElem(t, f.Elem())
		case reflect.Struct:
			if f.Type() == reflect.TypeOf(time.Time{}) {
				f.Set(reflect.ValueOf(time.Date(2026, 9, 11, 2, 0, 0, 0, time.UTC)))
				continue
			}
			fillNonZero(t, f)
		}
	}
}

// fillElem gives one value of any kind a non-zero setting.
func fillElem(t *testing.T, v reflect.Value) {
	t.Helper()
	switch v.Kind() {
	case reflect.String:
		v.SetString("x")
	case reflect.Bool:
		v.SetBool(true)
	case reflect.Int, reflect.Int16, reflect.Int32, reflect.Int64:
		v.SetInt(7)
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		v.SetUint(7)
	case reflect.Array:
		if v.Len() > 0 && v.Index(0).Kind() == reflect.Uint8 {
			v.Index(0).SetUint(9)
		}
	case reflect.Struct:
		if v.Type() == reflect.TypeOf(time.Time{}) {
			v.Set(reflect.ValueOf(time.Date(2026, 9, 11, 2, 0, 0, 0, time.UTC)))
			return
		}
		fillNonZero(t, v)
	}
}

func TestToLeagueAttributesAnUnassignedLeagueToTheConfirmingDeployment(t *testing.T) {
	deployment := "lfd1_" + strings.Repeat("ab", 32)
	got := PendingLeague{}.ToLeague(new(uint64(0x0102)), &deployment)
	if got.DeploymentID != deployment || len(got.NativeLeagueReference) != 32 ||
		got.NativeLeagueReference[30] != 0x01 || got.NativeLeagueReference[31] != 0x02 || *got.ContractLeagueID != 0x0102 {
		t.Fatalf("league identity = %v %x", got.DeploymentID, got.NativeLeagueReference)
	}
	other := "lfd1_" + strings.Repeat("cd", 32)
	kept := PendingLeague{DeploymentID: &other, NativeLeagueReference: []byte{9}}.ToLeague(new(uint64(7)), &deployment)
	if kept.DeploymentID != other || len(kept.NativeLeagueReference) != 1 {
		t.Fatal("a pending league's own deployment was replaced")
	}
	if legacy := (PendingLeague{}).ToLeague(new(uint64(7)), nil); legacy.DeploymentID != "" || legacy.NativeLeagueReference != nil {
		t.Fatal("a league confirmed without a deployment gained one")
	}
}

func TestToLeagueKeepsASolanaLeagueWithoutAContractID(t *testing.T) {
	deployment := "lfd1_" + strings.Repeat("ef", 32)
	address := []byte(strings.Repeat("s", 32))
	got := PendingLeague{DeploymentID: &deployment, NativeLeagueReference: address}.ToLeague(nil, nil)
	if got.ContractLeagueID != nil || got.DeploymentID != deployment || string(got.NativeLeagueReference) != string(address) {
		t.Fatalf("Solana league = %v %v %x", got.ContractLeagueID, got.DeploymentID, got.NativeLeagueReference)
	}
}
