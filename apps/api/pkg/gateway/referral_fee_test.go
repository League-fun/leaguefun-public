package gateway

import (
	"math/big"
	"testing"

	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/core/types"
)

func TestReferralGrossFeeFromLogs(t *testing.T) {
	address := common.HexToAddress("0x1234")
	player := common.HexToAddress("0x5678")
	bound, err := NewGateway(address, nil)
	if err != nil {
		t.Fatal(err)
	}
	client := &Client{Gateway: bound, Address: address}
	abi, err := GatewayMetaData.GetAbi()
	if err != nil {
		t.Fatal(err)
	}
	event := abi.Events["PlayerApplied"]
	accrued := &GatewayReferralAccrued{LeagueId: big.NewInt(7), Referee: player, Amount: big.NewInt(30), Raw: types.Log{Address: address}}
	for _, tc := range []struct {
		name                   string
		received, contribution int64
		foreign                bool
		wantErr                bool
	}{
		{"exact fee with unknown split", 1000, 900, false, false},
		{"prize exceeds payment", 1000, 1100, false, true},
		{"referral exceeds fee", 1000, 990, false, true},
		{"foreign emitter", 1000, 900, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			data, err := event.Inputs.NonIndexed().Pack(big.NewInt(tc.received), big.NewInt(tc.contribution))
			if err != nil {
				t.Fatal(err)
			}
			emitter := address
			if tc.foreign {
				emitter = common.HexToAddress("0x9999")
			}
			log := &types.Log{Address: emitter, Topics: []common.Hash{event.ID, common.BigToHash(big.NewInt(7)), common.BytesToHash(player.Bytes())}, Data: data}
			fee, err := client.referralGrossFeeFromLogs(accrued, []*types.Log{log})
			if tc.wantErr {
				if err == nil {
					t.Fatal("expected error")
				}
				return
			}
			if err != nil || fee.Int64() != 100 {
				t.Fatalf("fee=%v err=%v", fee, err)
			}
		})
	}
}
