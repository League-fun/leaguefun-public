package gateway

import (
	"context"
	"fmt"
	"math/big"

	"github.com/ethereum/go-ethereum/core/types"
)

// ReferralGrossFee reads the realized owner fee from the same transaction's application event.
func (c *Client) ReferralGrossFee(ctx context.Context, ev *GatewayReferralAccrued) (*big.Int, error) {
	receipt, err := c.EthClient.TransactionReceipt(ctx, ev.Raw.TxHash)
	if err != nil {
		return nil, fmt.Errorf("referral fee receipt: %w", err)
	}
	if receipt.Status != types.ReceiptStatusSuccessful || receipt.BlockHash != ev.Raw.BlockHash {
		return nil, fmt.Errorf("referral fee receipt is not canonical")
	}
	return c.referralGrossFeeFromLogs(ev, receipt.Logs)
}

func (c *Client) referralGrossFeeFromLogs(ev *GatewayReferralAccrued, logs []*types.Log) (*big.Int, error) {
	for _, log := range logs {
		if log.Address != ev.Raw.Address {
			continue
		}
		applied, err := c.Gateway.ParsePlayerApplied(*log)
		if err != nil || applied.LeagueId.Cmp(ev.LeagueId) != 0 || applied.Player != ev.Referee {
			continue
		}
		fee := new(big.Int).Sub(applied.Fee, applied.PrizePoolContribution)
		if fee.Sign() < 0 || fee.Cmp(ev.Amount) < 0 {
			return nil, fmt.Errorf("invalid referral gross fee")
		}
		return fee, nil
	}
	return nil, fmt.Errorf("referral application event missing from receipt")
}
