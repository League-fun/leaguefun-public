package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"math/big"

	"github.com/League-fun/leaguefun/apps/api/pkg/gateway"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
	"github.com/ethereum/go-ethereum/accounts/abi/bind"
)

const referralRepairBlockBatch = uint64(5000)

type referralRepairResult struct {
	BlockNumber uint64          `json:"block_number"`
	TxHash      string          `json:"tx_hash"`
	LogIndex    uint            `json:"log_index"`
	Status      string          `json:"status"`
	LeagueID    models.LeagueID `json:"league_id,omitempty"`
	RefereeID   models.UserID   `json:"referee_user_id,omitempty"`
	ReferrerID  models.UserID   `json:"referrer_user_id,omitempty"`
	Amount      int64           `json:"amount,omitempty"`
	GrossFee    int64           `json:"gross_fee,omitempty"`
	Error       string          `json:"error,omitempty"`
}

type referralRepairSummary struct {
	Apply      bool `json:"apply"`
	Scanned    int  `json:"scanned"`
	Correct    int  `json:"processed_correct"`
	Repairable int  `json:"repairable"`
	Repaired   int  `json:"repaired"`
	Unsafe     int  `json:"unsafe"`
	Failures   int  `json:"failures"`
}

func runReferralRemirror(args []string, s store.Store, client *gateway.Client, confirmationBlocks uint64, output, errorOutput io.Writer) int {
	flags := flag.NewFlagSet("remirror-referral-credits", flag.ContinueOnError)
	flags.SetOutput(errorOutput)
	from := flags.Uint64("from-block", 0, "First block to scan")
	to := flags.Uint64("to-block", 0, "Last block to scan")
	apply := flags.Bool("apply", false, "Apply repairable events; default is read-only")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if *from == 0 || *to == 0 || *to < *from {
		fmt.Fprintln(errorOutput, "usage: scheduler remirror-referral-credits --from-block <block> --to-block <block> [--apply]")
		return 2
	}

	ctx := context.Background()
	head, err := client.GetBlockNumber(ctx)
	if err != nil {
		fmt.Fprintf(errorOutput, "read chain head: %v\n", err)
		return 1
	}
	if head < confirmationBlocks || *to > head-confirmationBlocks {
		fmt.Fprintln(errorOutput, "--to-block exceeds the confirmed chain head")
		return 2
	}

	encoder := json.NewEncoder(output)
	summary := referralRepairSummary{Apply: *apply}
	for start := *from; start <= *to; {
		stop := min(start+referralRepairBlockBatch-1, *to)
		iterator, err := client.Gateway.FilterReferralAccrued(
			&bind.FilterOpts{Start: start, End: &stop, Context: ctx},
			nil,
			nil,
			nil,
		)
		if err != nil {
			fmt.Fprintf(errorOutput, "scan blocks %d-%d: %v\n", start, stop, err)
			return 1
		}
		for iterator.Next() {
			summary.Scanned++
			result, err := inspectReferralRepair(ctx, s, client, iterator.Event, *apply)
			switch result.Status {
			case "processed_correct":
				summary.Correct++
			case "unprocessed_repairable":
				summary.Repairable++
			case "repaired":
				summary.Repairable++
				summary.Repaired++
			case "processed_wrong", "unprocessed_existing":
				summary.Unsafe++
			}
			if err != nil {
				summary.Failures++
				result.Error = err.Error()
			}
			if encodeErr := encoder.Encode(result); encodeErr != nil {
				iterator.Close()
				fmt.Fprintf(errorOutput, "write repair result: %v\n", encodeErr)
				return 1
			}
		}
		iteratorErr := iterator.Error()
		iterator.Close()
		if iteratorErr != nil {
			fmt.Fprintf(errorOutput, "scan blocks %d-%d: %v\n", start, stop, iteratorErr)
			return 1
		}
		if stop == *to {
			break
		}
		start = stop + 1
	}
	if err := encoder.Encode(struct {
		Summary referralRepairSummary `json:"summary"`
	}{Summary: summary}); err != nil {
		fmt.Fprintf(errorOutput, "write repair summary: %v\n", err)
		return 1
	}
	if summary.Failures > 0 || summary.Unsafe > 0 {
		return 1
	}
	return 0
}

func inspectReferralRepair(ctx context.Context, s store.Store, client *gateway.Client, ev *gateway.GatewayReferralAccrued, apply bool) (referralRepairResult, error) {
	result := baseReferralRepairResult(ev)
	fee, err := client.ReferralGrossFee(ctx, ev)
	if err != nil {
		result.Status = "inspection_error"
		return result, err
	}
	return inspectReferralRepairWithFee(ctx, s, ev, fee, apply)
}

func inspectReferralRepairWithFee(ctx context.Context, s store.Store, ev *gateway.GatewayReferralAccrued, grossFee *big.Int, apply bool) (referralRepairResult, error) {
	result, expected, err := classifyReferralRepair(ctx, s, ev, grossFee)
	if err != nil || !apply || result.Status != "unprocessed_repairable" {
		return result, err
	}
	if err := handleReferralAccrued(ctx, s, ev, grossFee); err != nil {
		result.Status = "repair_failed"
		return result, err
	}
	after, _, err := classifyReferralRepair(ctx, s, ev, grossFee)
	if err != nil {
		after.Status = "repair_failed"
		return after, err
	}
	if after.Status != "processed_correct" {
		after.Status = "repair_failed"
		return after, fmt.Errorf("post-repair verification failed")
	}
	after.Status = "repaired"
	after.LeagueID = expected.LeagueID
	return after, nil
}

func classifyReferralRepair(ctx context.Context, s store.Store, ev *gateway.GatewayReferralAccrued, grossFee *big.Int) (referralRepairResult, models.ReferralCredit, error) {
	result := baseReferralRepairResult(ev)
	if !ev.LeagueId.IsUint64() || !ev.Amount.IsInt64() || grossFee == nil || !grossFee.IsInt64() || grossFee.Sign() < 0 {
		result.Status = "inspection_error"
		return result, models.ReferralCredit{}, fmt.Errorf("event values exceed mirror capacity")
	}
	league, err := s.League().GetByContractID(ctx, ev.LeagueId.Uint64(), nil)
	if err != nil {
		result.Status = "unresolved"
		return result, models.ReferralCredit{}, fmt.Errorf("resolve league: %w", err)
	}
	referrer, referee, err := resolveReferralAccruedUsers(ctx, s, league.ID, wallet.Normalize(ev.Referee.Hex()))
	if err != nil {
		result.Status = "unresolved"
		return result, models.ReferralCredit{}, err
	}
	fee := grossFee.Int64()
	expected := models.ReferralCredit{
		LeagueID:       league.ID,
		RefereeUserID:  referee.PrivyUserID,
		ReferrerUserID: referrer.PrivyUserID,
		AmountUSDT:     ev.Amount.Int64(),
		GrossFee:       &fee,
		SplitBps:       0,
	}
	result.LeagueID = league.ID
	result.RefereeID = referee.PrivyUserID
	result.ReferrerID = referrer.PrivyUserID
	result.Amount = expected.AmountUSDT
	result.GrossFee = fee

	processed, err := s.ContractEvent().IsProcessed(ctx, ev.Raw.TxHash.Hex(), int(ev.Raw.Index))
	if err != nil {
		result.Status = "inspection_error"
		return result, expected, err
	}
	credit, creditErr := s.Referral().GetCredit(ctx, league.ID, referee.PrivyUserID)
	missing := creditErr != nil && s.IsErrNotFound(creditErr)
	if creditErr != nil && !missing {
		result.Status = "inspection_error"
		return result, expected, creditErr
	}
	matches := !missing && referralCreditMatches(credit, expected)
	switch {
	case processed && matches:
		result.Status = "processed_correct"
	case processed:
		result.Status = "processed_wrong"
	case missing:
		result.Status = "unprocessed_repairable"
	default:
		result.Status = "unprocessed_existing"
	}
	return result, expected, nil
}

func baseReferralRepairResult(ev *gateway.GatewayReferralAccrued) referralRepairResult {
	return referralRepairResult{
		BlockNumber: ev.Raw.BlockNumber,
		TxHash:      ev.Raw.TxHash.Hex(),
		LogIndex:    ev.Raw.Index,
	}
}

func referralCreditMatches(actual, expected models.ReferralCredit) bool {
	return actual.LeagueID == expected.LeagueID &&
		actual.RefereeUserID == expected.RefereeUserID &&
		actual.ReferrerUserID == expected.ReferrerUserID &&
		actual.AmountUSDT == expected.AmountUSDT &&
		actual.SplitBps == expected.SplitBps &&
		actual.GrossFee != nil && expected.GrossFee != nil &&
		*actual.GrossFee == *expected.GrossFee
}
