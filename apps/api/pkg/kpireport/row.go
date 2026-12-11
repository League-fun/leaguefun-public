package kpireport

import (
	"context"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/cloudflare"
)

type VisitsReader interface {
	DailyVisits(ctx context.Context, day time.Time) (cloudflare.Visits, error)
	Configured() bool
}

type Split struct {
	Base   *int64 `json:"base"`
	Solana *int64 `json:"solana"`
	Total  *int64 `json:"total"`
}

type Row struct {
	Day                       string `json:"day"`
	ActiveDAU                 *int64 `json:"active_dau"`
	ActiveMAU                 *int64 `json:"active_mau"`
	TransactingDAU            Split  `json:"transacting_dau"`
	TransactingMAU            Split  `json:"transacting_mau"`
	NewSignups                *int64 `json:"new_signups"`
	DepositCount              Split  `json:"deposit_count"`
	DepositVolume             Split  `json:"deposit_volume"`
	WithdrawalCount           Split  `json:"withdrawal_count"`
	WithdrawalVolume          Split  `json:"withdrawal_volume"`
	NetDeposits               Split  `json:"net_deposits"`
	ProtocolFeeRevenue        Split  `json:"protocol_fee_revenue"`
	ProRevenue                Split  `json:"pro_revenue"`
	TotalRevenue              Split  `json:"total_revenue"`
	FreeEntries               Split  `json:"free_entries"`
	PaidEntries               Split  `json:"paid_entries"`
	FreeToPaidConversionBps   Split  `json:"free_to_paid_conversion_bps"`
	RevenuePerTransactingUser Split  `json:"revenue_per_transacting_user"`
	PageViews                 *int64 `json:"page_views"`
	Visits                    *int64 `json:"visits"`
	VisitsSource              string `json:"visits_source"`
}
