package main

import (
	"context"
	"math/big"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/signerhealth"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
)

// leagueChain is the on-chain surface the scheduled-league broadcast loop
// depends on, behind an interface so its voucher-nonce sequencing and
// broadcast/rollback control flow are unit-testable without a live node.
type leagueChain interface {
	// GetNonce returns the signer's current contract voucher nonce. Read once
	// per batch; the loop drives the sequence locally from there.
	GetNonce(from common.Address) (*big.Int, error)
	// CreateLeague broadcasts the createLeague transaction. A non-nil error means
	// the node rejected it before it entered the mempool (nonce/gas/RPC), so the
	// tx was never broadcast and the caller may safely roll back the pending +
	// voucher rows.
	CreateLeague(auth *bind.TransactOpts, voucher gateway.IGatewayVoucher) (*types.Transaction, error)
	// CreateLeagueV2 broadcasts createLeagueV2, with the same error contract.
	CreateLeagueV2(auth *bind.TransactOpts, voucher gateway.IGatewayVoucherV2) (*types.Transaction, error)
	// WaitMined blocks until tx is mined and returns its receipt. An error here
	// does NOT imply the tx won't mine later, so the caller must not roll back.
	WaitMined(ctx context.Context, tx *types.Transaction) (*types.Receipt, error)
	// ParseLeagueCreated decodes a LeagueCreated event from a receipt log, or
	// returns an error if the log is not a LeagueCreated event.
	ParseLeagueCreated(log types.Log) (*gateway.GatewayLeagueCreated, error)
	// AllocablePrizepool returns the contract's excess payment-token balance that
	// may be routed into new leagues' initialPrizepool seeds: balance −
	// totalClaimable − referralPool − activePrizepool. Read once per batch and
	// tallied down locally as each sponsored tier consumes it. Only called when a
	// non-zero sponsor seed is configured.
	AllocablePrizepool() (*big.Int, error)
	// Reader names the signer's balance and the gas price in a refused send.
	signerhealth.Reader
}

// gatewayChain is the production leagueChain backed by the live gateway client.
// Every method is a thin delegation; all testable logic lives in the caller.
type gatewayChain struct{ c *gateway.Client }

func newGatewayChain(c *gateway.Client) *gatewayChain { return &gatewayChain{c: c} }

func (g *gatewayChain) GetNonce(from common.Address) (*big.Int, error) {
	return g.c.Gateway.GetNonce(nil, from)
}

func (g *gatewayChain) CreateLeague(auth *bind.TransactOpts, voucher gateway.IGatewayVoucher) (*types.Transaction, error) {
	return g.c.Gateway.CreateLeague(auth, voucher)
}

func (g *gatewayChain) CreateLeagueV2(auth *bind.TransactOpts, voucher gateway.IGatewayVoucherV2) (*types.Transaction, error) {
	return g.c.Gateway.CreateLeagueV2(auth, voucher)
}

func (g *gatewayChain) WaitMined(ctx context.Context, tx *types.Transaction) (*types.Receipt, error) {
	return bind.WaitMined(ctx, g.c.EthClient, tx)
}

func (g *gatewayChain) ParseLeagueCreated(log types.Log) (*gateway.GatewayLeagueCreated, error) {
	return g.c.Gateway.ParseLeagueCreated(log)
}

func (g *gatewayChain) AllocablePrizepool() (*big.Int, error) {
	return g.c.Gateway.AllocablePrizepool(nil)
}

func (g *gatewayChain) BalanceAt(ctx context.Context, account common.Address, block *big.Int) (*big.Int, error) {
	return g.c.EthClient.BalanceAt(ctx, account, block)
}

func (g *gatewayChain) SuggestGasPrice(ctx context.Context) (*big.Int, error) {
	return g.c.EthClient.SuggestGasPrice(ctx)
}
