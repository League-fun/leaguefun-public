package main

import (
	"math/big"
	"strings"
	"testing"

	"github.com/ethereum/go-ethereum/common"

	"github.com/League-fun/leaguefun/apps/api/pkg/chainidentity"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

const retiredMainnetProxy = "0x0443Dc971f0c5d2E36687Bd17F9E546C9E64E97a"

func (f legacyFixture) reward(league models.LeagueID) {
	f.t.Helper()
	if err := f.database.Exec(`INSERT INTO league_rewards (league_id, user_id, wallet_address, amount_bps, amount_usdt, claimed)
		VALUES (?, ?, '0x1111111111111111111111111111111111111111', 10000, '14307000', false)`, league, string(legacyUser)).Error; err != nil {
		f.t.Fatal(err)
	}
}

func (f legacyFixture) rewardGateway(league models.LeagueID) *string {
	f.t.Helper()
	var reward models.LeagueReward
	if err := f.database.First(&reward, "league_id = ?", league).Error; err != nil {
		f.t.Fatal(err)
	}
	return reward.GatewayAddress
}

// Production's three unclaimed pre-cutover rewards were read as stranded on the
// retired proxy (Sentry BACKEND-10), while the live Gateway owed them. A reward
// takes its league's Gateway; one on an older deployment stays NULL.
func TestLegacyRewardsTakeTheirLeaguesGateway(t *testing.T) {
	f := newLegacyFixture(t)
	base, err := chainidentity.EVMRegistration(big.NewInt(8453), common.HexToAddress(mainnetProxy).Bytes())
	if err != nil {
		t.Fatal(err)
	}
	older, err := chainidentity.EVMRegistration(big.NewInt(8453), common.HexToAddress(retiredMainnetProxy).Bytes())
	if err != nil {
		t.Fatal(err)
	}
	current := f.league(new(uint64(602)))
	f.reward(current)
	f.register(older)
	onOlder := f.league(new(uint64(7)))
	if err := f.database.Exec("UPDATE leagues SET deployment_id = ? WHERE id = ?", string(older.Identity.ID), onOlder).Error; err != nil {
		t.Fatal(err)
	}
	f.reward(onOlder)

	f.migrate(base)
	f.migrate(base)

	if got := f.rewardGateway(current); got == nil || *got != strings.ToLower(mainnetProxy) {
		t.Errorf("reward on the configured deployment = %v, want %s", got, strings.ToLower(mainnetProxy))
	}
	if got := f.rewardGateway(onOlder); got != nil {
		t.Errorf("reward on an older deployment = %s, want NULL", *got)
	}
}
