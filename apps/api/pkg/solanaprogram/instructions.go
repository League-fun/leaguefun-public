package solanaprogram

import (
	"encoding/binary"

	"github.com/League-fun/leaguefun/apps/api/pkg/solanatx"
)

// The account orders below follow the program's Accounts structs. #[event_cpi]
// appends the event authority and the program to each of them.

type CreateArgs struct {
	UUID                 [16]byte
	EntryFee             uint64
	TreasurySeed         uint64
	SettlementEligibleAt uint64
	ExpiresAt            uint64
}

type JoinArgs struct {
	Amount      uint64
	Referrer    PublicKey
	ReferralBPS uint16
	ExpiresAt   uint64
}

type writer []byte

func (w *writer) u16(value uint16)   { *w = binary.LittleEndian.AppendUint16(*w, value) }
func (w *writer) u32(value uint32)   { *w = binary.LittleEndian.AppendUint32(*w, value) }
func (w *writer) u64(value uint64)   { *w = binary.LittleEndian.AppendUint64(*w, value) }
func (w *writer) bytes(value []byte) { *w = append(*w, value...) }

func data(name string) *writer {
	tag := discriminator("global", name)
	w := writer(tag[:])
	return &w
}

func readonly(key PublicKey) solanatx.AccountMeta { return solanatx.AccountMeta{Key: key} }
func writable(key PublicKey) solanatx.AccountMeta {
	return solanatx.AccountMeta{Key: key, IsWritable: true}
}
func signer(key PublicKey) solanatx.AccountMeta {
	return solanatx.AccountMeta{Key: key, IsSigner: true}
}

func (d Deployment) instruction(w *writer, accounts ...solanatx.AccountMeta) solanatx.Instruction {
	accounts = append(accounts, readonly(d.EventAuthority()), readonly(d.Program))
	return solanatx.Instruction{Program: d.Program, Accounts: accounts, Data: []byte(*w)}
}

// CreateLeague must follow the Ed25519 verification of its create voucher.
func (d Deployment) CreateLeague(creator PublicKey, args CreateArgs) solanatx.Instruction {
	league := d.League(args.UUID)
	w := data("create_league")
	w.bytes(args.UUID[:])
	w.u64(args.EntryFee)
	w.u64(args.TreasurySeed)
	w.u64(args.SettlementEligibleAt)
	w.bytes(make([]byte, 32)) // a create carries no referrer
	w.u16(0)
	w.u64(args.ExpiresAt)
	return d.instruction(w,
		readonly(d.Config), readonly(d.PaymentMint), writable(league), writable(d.TreasuryVault),
		writable(d.TokenAccount(league)), signer(creator), readonly(solanatx.InstructionsSysvar),
		readonly(solanatx.AssociatedTokenProgram), readonly(d.TokenProgram), readonly(solanatx.SystemProgram),
		writable(d.RentVault()),
	)
}

// JoinLeague must follow the Ed25519 verification of its join voucher. A join
// that pays a referral share names the referrer's balance account; the program
// reads its own ID as the absent optional account.
func (d Deployment) JoinLeague(wallet, league PublicKey, args JoinArgs) solanatx.Instruction {
	w := data("join_league")
	w.u64(args.Amount)
	w.bytes(args.Referrer[:])
	w.u16(args.ReferralBPS)
	w.u64(args.ExpiresAt)
	referral := readonly(d.Program)
	if args.Referrer != (PublicKey{}) && args.ReferralBPS > 0 {
		referral = writable(d.ReferralBalance(args.Referrer))
	}
	return d.instruction(w,
		readonly(d.Config), readonly(d.PaymentMint), writable(league), writable(d.TokenAccount(league)),
		writable(d.TokenAccount(wallet)), writable(d.FeeDestination), signer(wallet),
		readonly(solanatx.InstructionsSysvar), readonly(d.TokenProgram), writable(d.ReferralVault()),
		writable(d.RentVault()), readonly(solanatx.SystemProgram), referral,
	)
}

func (d Deployment) SponsorLeague(sponsor, league PublicKey, amount uint64) solanatx.Instruction {
	w := data("sponsor_league")
	w.u64(amount)
	return d.instruction(w,
		readonly(d.Config), readonly(d.PaymentMint), writable(league), writable(d.TokenAccount(league)),
		writable(d.TokenAccount(sponsor)), signer(sponsor), readonly(d.TokenProgram),
	)
}

func (d Deployment) CancelLeague(authority, league PublicKey) solanatx.Instruction {
	return d.instruction(data("cancel_league"), readonly(d.Config), writable(league), signer(authority))
}

func (d Deployment) PublishSettlement(authority, league PublicKey, refund bool, root [32]byte, total uint64, listHash [32]byte) solanatx.Instruction {
	w := data("publish_settlement")
	if refund {
		w.bytes([]byte{1})
	} else {
		w.bytes([]byte{0})
	}
	w.bytes(root[:])
	w.u64(total)
	w.bytes(listHash[:])
	return d.instruction(w,
		readonly(d.Config), readonly(d.PaymentMint), writable(league), writable(d.TokenAccount(league)),
		writable(d.TreasuryVault), signer(authority), readonly(d.TokenProgram),
	)
}

// ClaimSettlement pays one leaf to the account's token account. Anyone can
// submit it; the fee payer signs the transaction.
func (d Deployment) ClaimSettlement(league, account PublicKey, index, amount uint64, proof [][32]byte) solanatx.Instruction {
	w := data("claim_settlement")
	w.u64(index)
	w.u64(amount)
	w.u32(uint32(len(proof)))
	for _, sibling := range proof {
		w.bytes(sibling[:])
	}
	return d.instruction(w,
		readonly(d.Config), readonly(d.PaymentMint), writable(league), writable(d.TokenAccount(league)),
		writable(d.ClaimPage(league, index)), readonly(account), writable(d.TokenAccount(account)),
		readonly(d.TokenProgram), readonly(solanatx.SystemProgram), writable(d.RentVault()),
	)
}

func (d Deployment) BuyPro(buyer PublicKey, amount uint64) solanatx.Instruction {
	w := data("buy_pro")
	w.u64(amount)
	return d.instruction(w,
		readonly(d.Config), readonly(d.PaymentMint), writable(d.TokenAccount(buyer)), writable(d.FeeDestination),
		signer(buyer), readonly(d.TokenProgram),
	)
}

func (d Deployment) ClaimReferral(referrer PublicKey) solanatx.Instruction {
	return d.instruction(data("claim_referral"),
		readonly(d.Config), readonly(d.PaymentMint), writable(d.ReferralBalance(referrer)), writable(d.ReferralVault()),
		writable(d.TokenAccount(referrer)), readonly(referrer), readonly(d.TokenProgram),
	)
}
