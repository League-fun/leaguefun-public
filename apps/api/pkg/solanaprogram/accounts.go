package solanaprogram

import (
	"encoding/binary"
	"fmt"
)

// League states, numbered as the program's LeagueState.
const (
	LeagueOpen      uint8 = 0
	LeagueCompleted uint8 = 1
	LeagueCancelled uint8 = 2
)

type League struct {
	UUID                 [16]byte
	Creator              PublicKey
	EntryFee             uint64
	TreasurySeed         uint64
	SettlementEligibleAt uint64
	State                uint8
	Settled              bool
	Pool                 uint64
	Root                 [32]byte
	Total                uint64
	Paid                 uint64
}

type Config struct {
	Domain              [32]byte
	Admin               PublicKey
	Maintainer          PublicKey
	SettlementAuthority PublicKey
	VoucherSigner       PublicKey
	PaymentMint         PublicKey
	FeeRecipient        PublicKey
	Paused              bool
	ProPrice            uint64
}

type reader struct {
	data []byte
	err  error
}

func (r *reader) take(size int) []byte {
	if r.err != nil || len(r.data) < size {
		r.err = fmt.Errorf("account or event data is short")
		return make([]byte, size)
	}
	value := r.data[:size]
	r.data = r.data[size:]
	return value
}

func (r *reader) u8() uint8          { return r.take(1)[0] }
func (r *reader) u64() uint64        { return binary.LittleEndian.Uint64(r.take(8)) }
func (r *reader) key() PublicKey     { return PublicKey(r.take(32)) }
func (r *reader) hash() [32]byte     { return [32]byte(r.take(32)) }
func (r *reader) flag() bool         { return r.u8() == 1 }
func (r *reader) expect(tag [8]byte) { r.check([8]byte(r.take(8)) == tag, "discriminator") }
func (r *reader) check(ok bool, what string) {
	if !ok && r.err == nil {
		r.err = fmt.Errorf("unexpected %s", what)
	}
}

func DecodeLeague(data []byte) (League, error) {
	r := reader{data: data}
	r.expect(discriminator("account", "League"))
	r.check(r.u8() == 1, "League version")
	var league League
	r.take(32)
	league.UUID = [16]byte(r.take(16))
	league.Creator = r.key()
	r.take(64)
	league.EntryFee, league.TreasurySeed, league.SettlementEligibleAt = r.u64(), r.u64(), r.u64()
	league.State, league.Settled = r.u8(), r.flag()
	league.Pool, league.Root, league.Total, league.Paid = r.u64(), r.hash(), r.u64(), r.u64()
	return league, r.err
}

func DecodeConfig(data []byte) (Config, error) {
	r := reader{data: data}
	r.expect(discriminator("account", "Config"))
	r.check(r.u8() == 1, "Config version")
	var config Config
	r.take(64)
	config.Domain = r.hash()
	config.Admin, config.Maintainer, config.SettlementAuthority = r.key(), r.key(), r.key()
	config.VoucherSigner, config.PaymentMint, config.FeeRecipient = r.key(), r.key(), r.key()
	r.take(3)
	config.Paused = r.flag()
	r.u8()
	config.ProPrice = r.u64()
	return config, r.err
}

// DecodeReferralBalance reads a referrer's unclaimed referral share.
func DecodeReferralBalance(data []byte) (uint64, error) {
	r := reader{data: data}
	r.expect(discriminator("account", "ReferralBalance"))
	r.check(r.u8() == 1, "ReferralBalance version")
	r.take(64)
	return r.u64(), r.err
}
