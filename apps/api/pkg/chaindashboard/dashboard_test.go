package chaindashboard

import (
	"math/big"
	"testing"
	"time"
)

func TestBuildForecastOrdersScheduledSeedsAndFindsTheFirstShort(t *testing.T) {
	now := time.Date(2026, 11, 5, 9, 0, 0, 0, time.UTC)
	demands := make([]ForecastDemand, 0, 4)
	for day := 1; day <= 4; day++ {
		demands = append(demands, ForecastDemand{At: now.Add(time.Duration(day) * 24 * time.Hour), Name: "Free money", Amount: big.NewInt(50_000_000)})
	}
	forecast, err := BuildForecast(ForecastInput{
		Allocable: big.NewInt(120_000_000), Demands: demands,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(forecast.Rows) != 4 {
		t.Fatalf("rows = %d, want four scheduled", len(forecast.Rows))
	}
	if forecast.Rows[0].AllocableAfter.String() != "70000000" {
		t.Fatalf("first row = %+v", forecast.Rows[0])
	}
	if forecast.FirstShort == nil || forecast.FirstShort.At != forecast.Rows[2].At {
		t.Fatalf("first short = %+v, want row 3", forecast.FirstShort)
	}
	if forecast.Total.String() != "200000000" || forecast.MinimumTopUp.String() != "80000000" {
		t.Fatalf("total/top-up = %s/%s", forecast.Total, forecast.MinimumTopUp)
	}
}

func TestBuildForecastKeepsRowsWhenTheAllocableReadFails(t *testing.T) {
	forecast, err := BuildForecast(ForecastInput{})
	if err != nil || len(forecast.Rows) != 0 || forecast.FirstShort != nil {
		t.Fatalf("forecast = %+v, %v", forecast, err)
	}
}

func TestApplyBalanceLeavesFundsForLaterAffordableSeed(t *testing.T) {
	rows := []ForecastRow{
		{Name: "too large", Amount: big.NewInt(150)},
		{Name: "affordable", Amount: big.NewInt(50)},
	}
	forecast := applyBalance(rows, big.NewInt(100))
	if !forecast.Rows[0].Uncovered || forecast.Rows[0].AllocableAfter.String() != "100" {
		t.Fatalf("first row = %+v", forecast.Rows[0])
	}
	if forecast.Rows[1].Uncovered || forecast.Rows[1].AllocableAfter.String() != "50" {
		t.Fatalf("second row = %+v", forecast.Rows[1])
	}
}

func TestAssessSignerUsesTheWorstCurrentCostAndSevenDayAverage(t *testing.T) {
	now := time.Date(2026, 11, 5, 9, 0, 0, 0, time.UTC)
	report := AssessSigner(SignerInput{
		Now: now, Balance: big.NewInt(700),
		Costs:          []OperationCost{{Name: "create", Cost: big.NewInt(10)}, {Name: "publish", Cost: big.NewInt(20)}},
		OperationCount: 70,
		Warn:           20, Critical: 5,
	})
	if report.OperationsLeft.String() != "35" || report.DaysLeft == nil || *report.DaysLeft != 3.5 {
		t.Fatalf("report = %+v", report)
	}
	if report.Level != "warn" || report.EmptyAt == nil || !report.EmptyAt.Equal(now.Add(84*time.Hour)) {
		t.Fatalf("level/empty = %s/%v", report.Level, report.EmptyAt)
	}
	if report.TopUp30Days.String() != "5300" || len(report.Projection) != 15 || report.Projection[4].Balance.Sign() != 0 {
		t.Fatalf("top-up/projection = %s/%+v", report.TopUp30Days, report.Projection)
	}
}

func TestAssessSignerWithNoRecentOperationsUsesOperationThreshold(t *testing.T) {
	report := AssessSigner(SignerInput{
		Balance: big.NewInt(100), Costs: []OperationCost{{Name: "create", Cost: big.NewInt(10)}},
		OperationCount: 0, Warn: 20, Critical: 5,
	})
	if report.OperationsLeft.String() != "10" || report.DaysLeft != nil || report.EmptyAt != nil || report.Level != "warn" || report.TopUp30Days.String() != "100" {
		t.Fatalf("report = %+v", report)
	}
}

func TestAssessSignerTopUpClearsTheOperationThresholdOnALowTrafficSigner(t *testing.T) {
	// 5 operations left grades critical (under 10), yet 30 days at 1 per week
	// costs about 4.3 operations, which the balance already covers.
	report := AssessSigner(SignerInput{
		Now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), Balance: big.NewInt(50),
		Costs: []OperationCost{{Name: "create", Cost: big.NewInt(10)}}, OperationCount: 1, Warn: 50, Critical: 10,
	})
	if report.Level != "critical" || report.TopUp30Days.String() != "450" {
		t.Fatalf("level = %s, top-up = %s; want critical and 450", report.Level, report.TopUp30Days)
	}
}

func TestAssessSignerCapsEmptyDateAfterOneYear(t *testing.T) {
	report := AssessSigner(SignerInput{Now: time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC), Balance: big.NewInt(4_000), Costs: []OperationCost{{Name: "create", Cost: big.NewInt(1)}}, OperationCount: 7, Warn: 20, Critical: 5})
	if report.DaysLeft == nil || *report.DaysLeft <= 365 || report.EmptyAt != nil {
		t.Fatalf("report = %+v", report)
	}
}
