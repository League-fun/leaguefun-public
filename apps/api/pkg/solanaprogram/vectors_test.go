package solanaprogram

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

type vectorInstruction struct {
	Program  string `json:"program"`
	Accounts []struct {
		Key      string `json:"key"`
		Signer   bool   `json:"signer"`
		Writable bool   `json:"writable"`
	} `json:"accounts"`
	DataHex string `json:"dataHex"`
}

// testdata/program-vectors.json is written by packages/solana's
// go-program-vectors test from the program's IDL.
type programVectors struct {
	Deployment   map[string]string            `json:"deployment"`
	Keys         map[string]string            `json:"keys"`
	Instructions map[string]vectorInstruction `json:"instructions"`
	Events       map[string]string            `json:"events"`
}

func loadProgramVectors(t *testing.T) (programVectors, Deployment) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "program-vectors.json"))
	if err != nil {
		t.Fatal(err)
	}
	var vectors programVectors
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatal(err)
	}
	key := func(value string) PublicKey { return solanatx.MustPublicKey(value) }
	d := Deployment{
		Program: key(vectors.Deployment["program"]), Config: key(vectors.Deployment["config"]),
		PaymentMint: key(vectors.Deployment["paymentMint"]), TokenProgram: key(vectors.Deployment["tokenProgram"]),
		TreasuryVault: key(vectors.Deployment["treasuryVault"]), FeeDestination: key(vectors.Deployment["feeDestination"]),
	}
	return vectors, d
}

func filledHash(value byte) [32]byte { return [32]byte(bytes.Repeat([]byte{value}, 32)) }

func TestInstructionsMatchTheIDL(t *testing.T) {
	vectors, d := loadProgramVectors(t)
	key := func(name string) PublicKey { return solanatx.MustPublicKey(vectors.Keys[name]) }
	league, wallet, referrer, authority := key("league"), key("wallet"), key("referrer"), key("authority")
	var uuid [16]byte
	copy(uuid[:], bytes.Repeat([]byte{7}, 16))
	if d.League(uuid) != league {
		t.Fatal("the League address differs from the IDL's")
	}
	built := map[string]solanatx.Instruction{
		"createLeague": d.CreateLeague(wallet, CreateArgs{
			UUID: uuid, EntryFee: 10_000_000, TreasurySeed: 250_000_000, SettlementEligibleAt: 2_000_001_000, ExpiresAt: 2_000_000_000,
		}),
		"joinLeague":        d.JoinLeague(wallet, league, JoinArgs{Amount: 10_000_000, Referrer: referrer, ReferralBPS: 1000, ExpiresAt: 2_000_000_000}),
		"sponsorLeague":     d.SponsorLeague(wallet, league, 25_000_000),
		"cancelLeague":      d.CancelLeague(authority, league),
		"publishSettlement": d.PublishSettlement(authority, league, true, filledHash(9), 90_000_000, filledHash(10)),
		"claimSettlement":   d.ClaimSettlement(league, wallet, 8195, 4_000_000, [][32]byte{filledHash(11), filledHash(12)}),
		"buyPro":            d.BuyPro(wallet, 9_990_000),
		"claimReferral":     d.ClaimReferral(referrer),
	}
	if len(built) != len(vectors.Instructions) {
		t.Fatalf("vectors hold %d instructions, the test builds %d", len(vectors.Instructions), len(built))
	}
	for name, instruction := range built {
		want := vectors.Instructions[name]
		if instruction.Program.String() != want.Program || hex.EncodeToString(instruction.Data) != want.DataHex {
			t.Fatalf("%s: program or data differs from the IDL", name)
		}
		if len(instruction.Accounts) != len(want.Accounts) {
			t.Fatalf("%s: %d accounts, the IDL has %d", name, len(instruction.Accounts), len(want.Accounts))
		}
		for i, account := range instruction.Accounts {
			expected := want.Accounts[i]
			if account.Key.String() != expected.Key || account.IsSigner != expected.Signer || account.IsWritable != expected.Writable {
				t.Fatalf("%s account %d = %s signer=%t writable=%t, want %+v", name, i, account.Key, account.IsSigner, account.IsWritable, expected)
			}
		}
	}
}

func TestEventsMatchTheIDL(t *testing.T) {
	vectors, d := loadProgramVectors(t)
	key := func(name string) PublicKey { return solanatx.MustPublicKey(vectors.Keys[name]) }
	league, wallet, referrer := key("league"), key("wallet"), key("referrer")
	decode := func(name string) Event {
		raw, err := hex.DecodeString(vectors.Events[name])
		if err != nil {
			t.Fatal(err)
		}
		event, ok, err := d.decodeEvent(raw)
		if err != nil || !ok {
			t.Fatalf("%s: ok %t, err %v", name, ok, err)
		}
		return event
	}
	if e := decode("leagueCreated"); e.Name != "LeagueCreated" || e.League != league || e.Account != wallet || e.EntryFee != 10_000_000 ||
		e.TreasurySeed != 250_000_000 || e.EligibleAt != 2_000_001_000 || e.UUID != [16]byte(bytes.Repeat([]byte{7}, 16)) {
		t.Fatalf("LeagueCreated = %+v", e)
	}
	if e := decode("leagueJoined"); e.League != league || e.Account != wallet || e.Amount != 10_000_000 || e.Refundable != 9_500_000 ||
		e.ProtocolFee != 500_000 || e.Referrer != referrer || e.ReferralAmount != 50_000 {
		t.Fatalf("LeagueJoined = %+v", e)
	}
	if e := decode("settlementPublished"); e.League != league || !e.Refund || e.Root != filledHash(9) || e.Total != 90_000_000 || e.ListHash != filledHash(10) {
		t.Fatalf("SettlementPublished = %+v", e)
	}
	if e := decode("settlementClaimed"); e.League != league || e.Index != 8195 || e.Account != wallet || e.Amount != 4_000_000 {
		t.Fatalf("SettlementClaimed = %+v", e)
	}
}
