package models

import "time"

type DailyReportResponse struct {
	Month       string                       `json:"month"`
	LaunchMonth string                       `json:"launch_month"`
	Rows      []DailyReportRow             `json:"rows"`
	Missing   map[string]map[string]string `json:"missing"`
	Recompute *KPIRecomputeRequest         `json:"recompute"`
}

type KPIRecomputeRequest struct {
	ID          string     `json:"id"`
	From        string     `json:"from"`
	To          string     `json:"to"`
	RequestedBy string     `json:"requested_by"`
	RequestedAt time.Time  `json:"requested_at"`
	StartedAt   *time.Time `json:"started_at"`
	FinishedAt  *time.Time `json:"finished_at"`
	Error       string     `json:"error"`
}

type DailyReportSplit struct {
	Base   *int64 `json:"base"`
	Solana *int64 `json:"solana"`
	Total  *int64 `json:"total"`
}

type DailyReportMoneySplit struct {
	Base   *string `json:"base"`
	Solana *string `json:"solana"`
	Total  *string `json:"total"`
}

type DailyReportRow struct {
	Day                       string                `json:"day"`
	ComputedAt                time.Time             `json:"computed_at"`
	ActiveDAU                 *int64                `json:"active_dau"`
	ActiveMAU                 *int64                `json:"active_mau"`
	TransactingDAU            DailyReportSplit      `json:"transacting_dau"`
	TransactingMAU            DailyReportSplit      `json:"transacting_mau"`
	NewSignups                *int64                `json:"new_signups"`
	DepositCount              DailyReportSplit      `json:"deposit_count"`
	DepositVolume             DailyReportMoneySplit `json:"deposit_volume"`
	WithdrawalCount           DailyReportSplit      `json:"withdrawal_count"`
	WithdrawalVolume          DailyReportMoneySplit `json:"withdrawal_volume"`
	NetDeposits               DailyReportMoneySplit `json:"net_deposits"`
	ProtocolFeeRevenue        DailyReportMoneySplit `json:"protocol_fee_revenue"`
	ProRevenue                DailyReportMoneySplit `json:"pro_revenue"`
	TotalRevenue              DailyReportMoneySplit `json:"total_revenue"`
	FreeEntries               DailyReportSplit      `json:"free_entries"`
	PaidEntries               DailyReportSplit      `json:"paid_entries"`
	FreeToPaidConversionBps   DailyReportSplit      `json:"free_to_paid_conversion_bps"`
	RevenuePerTransactingUser DailyReportMoneySplit `json:"revenue_per_transacting_user"`
	PageViews                 *int64                `json:"page_views"`
	Visits                    *int64                `json:"visits"`
	VisitsSource              string                `json:"visits_source"`
}
