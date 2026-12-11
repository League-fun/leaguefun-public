package solanaprogram

import "encoding/binary"

// The voucher message the program verifies (packages/solana/spec/authorization.md).
// Integers are big-endian here, unlike the Borsh instruction data.
var authorizationTag = [32]byte([]byte("league.fun/authorization/v4\x00\x00\x00\x00\x00"))

const (
	authorizationVersion = 4
	createOperation      = 1
	joinOperation        = 2
)

func (d Deployment) voucherPrefix(operation uint8, wallet PublicKey, expiresAt uint64, referrer PublicKey, referralBPS uint16) []byte {
	message := make([]byte, 0, 276)
	message = append(message, authorizationTag[:]...)
	message = append(message, authorizationVersion, operation)
	message = append(message, d.Domain[:]...)
	message = append(message, d.Program[:]...)
	message = append(message, d.Config[:]...)
	message = append(message, wallet[:]...)
	message = append(message, d.PaymentMint[:]...)
	message = binary.BigEndian.AppendUint64(message, expiresAt)
	message = append(message, referrer[:]...)
	return binary.BigEndian.AppendUint16(message, referralBPS)
}

func (d Deployment) CreateVoucherMessage(creator PublicKey, args CreateArgs) []byte {
	message := d.voucherPrefix(createOperation, creator, args.ExpiresAt, PublicKey{}, 0)
	message = append(message, args.UUID[:]...)
	message = binary.BigEndian.AppendUint64(message, args.EntryFee)
	message = binary.BigEndian.AppendUint64(message, args.TreasurySeed)
	return binary.BigEndian.AppendUint64(message, args.SettlementEligibleAt)
}

func (d Deployment) JoinVoucherMessage(wallet, league PublicKey, args JoinArgs) []byte {
	message := d.voucherPrefix(joinOperation, wallet, args.ExpiresAt, args.Referrer, args.ReferralBPS)
	message = append(message, league[:]...)
	return binary.BigEndian.AppendUint64(message, args.Amount)
}
