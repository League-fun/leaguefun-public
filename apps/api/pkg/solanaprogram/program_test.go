package solanaprogram

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"testing"

	"github.com/ethereum/go-ethereum/crypto"
)

func filled(value byte) [32]byte { return [32]byte(bytes.Repeat([]byte{value}, 32)) }

func vectorDeployment() Deployment {
	return Deployment{Domain: filled(0x10), Program: filled(0x20), Config: filled(0x30), PaymentMint: filled(0x50)}
}

// The program's authorization test pins the same two hashes.
func TestVoucherMessagesMatchTheProgram(t *testing.T) {
	d := vectorDeployment()
	var uuid [16]byte
	for i := range uuid {
		uuid[i] = byte(i)
	}
	create := d.CreateVoucherMessage(filled(0x40), CreateArgs{
		UUID: uuid, EntryFee: 10_000_000, TreasurySeed: 250_000_000, SettlementEligibleAt: 2_000_001_000, ExpiresAt: 2_000_000_000,
	})
	join := d.JoinVoucherMessage(filled(0x40), filled(0x60), JoinArgs{Amount: 10_000_000, ExpiresAt: 2_000_000_000})
	if len(create) != 276 || len(join) != 276 {
		t.Fatalf("message lengths %d and %d, want 276", len(create), len(join))
	}
	if got := hex.EncodeToString(crypto.Keccak256(create)); got != "05874a79a71b2380129e151298183ab20ff7dbac6f72e18319951458f0a958fe" {
		t.Fatalf("create message keccak = %s", got)
	}
	if got := hex.EncodeToString(crypto.Keccak256(join)); got != "e51d2319450e9ff56a55ae80cc3d79452725109c86ce5599050c8699c305e44e" {
		t.Fatalf("join message keccak = %s", got)
	}
}

func eventData(name string, fields ...[]byte) []byte {
	tag := discriminator("event", name)
	data := append(append([]byte(nil), eventInstructionTag[:]...), tag[:]...)
	for _, field := range fields {
		data = append(data, field...)
	}
	return data
}

func u64(value uint64) []byte { return binary.LittleEndian.AppendUint64(nil, value) }

func TestDecodeEventReadsTheBorshLayouts(t *testing.T) {
	d := vectorDeployment()
	league, wallet, referrer := filled(1), filled(2), filled(3)
	joined, ok, err := d.decodeEvent(eventData("LeagueJoined", d.Config[:], league[:], wallet[:], u64(10), u64(9), u64(1), referrer[:], u64(2)))
	if err != nil || !ok || joined.League != league || joined.Account != wallet || joined.Amount != 10 || joined.Refundable != 9 ||
		joined.Referrer != referrer || joined.ReferralAmount != 2 {
		t.Fatalf("LeagueJoined = %+v, %v, %v", joined, ok, err)
	}
	root, listHash := filled(4), filled(5)
	published, ok, err := d.decodeEvent(eventData("SettlementPublished", league[:], []byte{1}, root[:], u64(30), u64(3), listHash[:]))
	if err != nil || !ok || !published.Refund || published.Root != root || published.Total != 30 || published.ListHash != listHash {
		t.Fatalf("SettlementPublished = %+v, %v, %v", published, ok, err)
	}
	other := filled(9)
	if _, ok, err := d.decodeEvent(eventData("LeagueSponsored", other[:], league[:], wallet[:], u64(5))); ok || err != nil {
		t.Fatal("an event of another Config was accepted")
	}
	if _, _, err := d.decodeEvent(eventData("LeagueCancelled", d.Config[:], league[:])); err == nil {
		t.Fatal("a short event was accepted")
	}
	if _, ok, _ := d.decodeEvent(eventData("PauseChanged", d.Config[:], []byte{1}, wallet[:])); ok {
		t.Fatal("an event the server does not use was decoded")
	}
}

func TestDecodeLeagueReadsTheAccountLayout(t *testing.T) {
	tag := discriminator("account", "League")
	var uuid [16]byte
	uuid[0] = 7
	creator, root := filled(8), filled(9)
	data := append(tag[:], 1)
	data = append(data, bytes.Repeat([]byte{0}, 32)...)
	data = append(data, uuid[:]...)
	data = append(data, creator[:]...)
	data = append(data, bytes.Repeat([]byte{0}, 64)...)
	data = append(append(append(data, u64(5)...), u64(6)...), u64(7)...)
	data = append(data, LeagueCancelled, 1)
	data = append(append(append(append(data, u64(100)...), root[:]...), u64(90)...), u64(40)...)
	data = append(data, 255)
	if len(data) != 236 {
		t.Fatalf("test league is %d bytes, want the program's 236", len(data))
	}
	league, err := DecodeLeague(data)
	if err != nil || league.UUID != uuid || league.Creator != creator || league.SettlementEligibleAt != 7 ||
		league.State != LeagueCancelled || !league.Settled || league.Pool != 100 || league.Root != root || league.Paid != 40 {
		t.Fatalf("league = %+v, %v", league, err)
	}
}
