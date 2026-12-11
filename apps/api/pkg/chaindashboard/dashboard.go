// Package chaindashboard computes chain forecasts and signer runway reports.
package chaindashboard

import (
	"fmt"
	"math/big"
	"sort"
	"time"
)

const (
	projectionDays = 14
)

// ForecastInput is the live treasury and the known demands on one deployment.
type ForecastInput struct {
	Allocable *big.Int
	Demands   []ForecastDemand
}

// ForecastDemand is one seed the scheduler would attempt in the window.
type ForecastDemand struct {
	At       time.Time
	SourceID string
	Name     string
	Amount   *big.Int
}

// ForecastRow is one treasury demand in time order.
type ForecastRow struct {
	At             time.Time
	SourceID       string
	Name           string
	Amount         *big.Int
	AllocableAfter *big.Int
	Uncovered      bool
}

// Forecast is the next seven days of seed demand.
type Forecast struct {
	Rows         []ForecastRow
	Total        *big.Int
	MinimumTopUp *big.Int
	FirstShort   *ForecastRow
}

// BuildForecast applies the live allocable balance to scheduler-derived demands.
func BuildForecast(input ForecastInput) (Forecast, error) {
	rows := make([]ForecastRow, 0, len(input.Demands))
	for _, demand := range input.Demands {
		if demand.Amount == nil || demand.Amount.Sign() < 0 {
			return Forecast{}, fmt.Errorf("forecast %s has an invalid amount", demand.Name)
		}
		rows = append(rows, ForecastRow{
			At: demand.At, SourceID: demand.SourceID, Name: demand.Name,
			Amount: new(big.Int).Set(demand.Amount),
		})
	}
	sort.SliceStable(rows, func(i, j int) bool { return rows[i].At.Before(rows[j].At) })
	return applyBalance(rows, input.Allocable), nil
}

func applyBalance(rows []ForecastRow, allocable *big.Int) Forecast {
	result := Forecast{Rows: rows, Total: new(big.Int), MinimumTopUp: new(big.Int)}
	var balance *big.Int
	if allocable != nil {
		balance = new(big.Int).Set(allocable)
	}
	for i := range result.Rows {
		row := &result.Rows[i]
		result.Total.Add(result.Total, row.Amount)
		if balance == nil {
			continue
		}
		if balance.Cmp(row.Amount) < 0 {
			row.AllocableAfter = new(big.Int).Set(balance)
			row.Uncovered = true
			if result.FirstShort == nil {
				result.FirstShort = row
			}
			continue
		}
		balance.Sub(balance, row.Amount)
		row.AllocableAfter = new(big.Int).Set(balance)
	}
	if allocable != nil && result.Total.Cmp(allocable) > 0 {
		result.MinimumTopUp.Sub(result.Total, allocable)
	}
	return result
}

// OperationCost is the current native-token cost of one signer operation.
type OperationCost struct {
	Name string
	Cost *big.Int
}

// SignerInput contains one balance, current costs, and the operation count of the trailing seven days.
type SignerInput struct {
	Now            time.Time
	Balance        *big.Int
	Costs          []OperationCost
	OperationCount uint64
	Warn           uint64
	Critical       uint64
}

// OperationRunway is the number of operations left at one current cost.
type OperationRunway struct {
	Name string
	Cost *big.Int
	Left *big.Int
}

// ProjectionPoint is one daily point in the straight-line projection.
type ProjectionPoint struct {
	Day     int
	Balance *big.Int
}

// SignerReport is a time-based runway report. DaysLeft is nil when no operations run.
type SignerReport struct {
	OperationsLeft   *big.Int
	OperationsPerDay float64
	DaysLeft         *float64
	EmptyAt          *time.Time
	Level            string
	TopUp30Days      *big.Int
	Runways          []OperationRunway
	Projection       []ProjectionPoint
}

// AssessSigner converts current costs and a seven-day operation count into time.
func AssessSigner(input SignerInput) SignerReport {
	report := SignerReport{Level: "ok", TopUp30Days: new(big.Int)}
	if input.Balance == nil {
		return report
	}
	report.OperationsLeft = minimumRunway(input.Balance, input.Costs, &report.Runways)
	report.Level = operationsLevel(report.OperationsLeft, input.Warn, input.Critical)
	const daysObserved = 7
	count := input.OperationCount
	if count == 0 || len(input.Costs) == 0 {
		report.TopUp30Days = thresholdTopUp(input.Balance, maximumCost(input.Costs), input.Warn)
		report.Projection = flatProjection(input.Balance)
		return report
	}
	report.OperationsPerDay = float64(count) / float64(daysObserved)
	days := runwayDays(report.OperationsLeft, count, daysObserved)
	report.DaysLeft = &days
	if days <= 365 {
		empty := input.Now.Add(time.Duration(days * float64(24*time.Hour)))
		report.EmptyAt = &empty
	}
	switch {
	case days < 2:
		report.Level = worseLevel(report.Level, "critical")
	case days < 7:
		report.Level = worseLevel(report.Level, "warn")
	}
	worstCost := maximumCost(input.Costs)
	dailySpend := new(big.Int).Mul(worstCost, new(big.Int).SetUint64(count))
	dailySpend.Quo(dailySpend, big.NewInt(int64(daysObserved)))
	target := new(big.Int).Mul(dailySpend, big.NewInt(30))
	if target.Cmp(input.Balance) > 0 {
		report.TopUp30Days.Sub(target, input.Balance)
	}
	// A low-traffic signer can grade warn or critical on its operation count
	// while 30 days of its spend is below the balance: the top-up must still
	// clear the count threshold, or the alert asks for 0.
	if floor := thresholdTopUp(input.Balance, worstCost, input.Warn); floor.Cmp(report.TopUp30Days) > 0 {
		report.TopUp30Days = floor
	}
	report.Projection = decliningProjection(input.Balance, dailySpend)
	return report
}

func operationsLevel(left *big.Int, warn, critical uint64) string {
	if left == nil {
		return "unknown"
	}
	if left.Cmp(new(big.Int).SetUint64(critical)) < 0 {
		return "critical"
	}
	if left.Cmp(new(big.Int).SetUint64(warn)) < 0 {
		return "warn"
	}
	return "ok"
}

func worseLevel(left, right string) string {
	rank := map[string]int{"unknown": 0, "ok": 1, "warn": 2, "critical": 3}
	if rank[right] > rank[left] {
		return right
	}
	return left
}

func thresholdTopUp(balance, cost *big.Int, warn uint64) *big.Int {
	result := new(big.Int)
	if cost == nil || cost.Sign() <= 0 || warn == 0 {
		return result
	}
	target := new(big.Int).Mul(cost, new(big.Int).SetUint64(warn))
	if target.Cmp(balance) > 0 {
		result.Sub(target, balance)
	}
	return result
}

func minimumRunway(balance *big.Int, costs []OperationCost, out *[]OperationRunway) *big.Int {
	var minimum *big.Int
	for _, operation := range costs {
		if operation.Cost == nil || operation.Cost.Sign() <= 0 {
			continue
		}
		left := new(big.Int).Quo(balance, operation.Cost)
		*out = append(*out, OperationRunway{Name: operation.Name, Cost: new(big.Int).Set(operation.Cost), Left: left})
		if minimum == nil || left.Cmp(minimum) < 0 {
			minimum = new(big.Int).Set(left)
		}
	}
	return minimum
}

func maximumCost(costs []OperationCost) *big.Int {
	maximum := new(big.Int)
	for _, operation := range costs {
		if operation.Cost != nil && operation.Cost.Cmp(maximum) > 0 {
			maximum.Set(operation.Cost)
		}
	}
	return maximum
}

func runwayDays(operations *big.Int, count uint64, observed int) float64 {
	if operations == nil || count == 0 || observed == 0 {
		return 0
	}
	value, _ := new(big.Rat).SetFrac(
		new(big.Int).Mul(operations, big.NewInt(int64(observed))),
		new(big.Int).SetUint64(count),
	).Float64()
	return value
}

func flatProjection(balance *big.Int) []ProjectionPoint {
	points := make([]ProjectionPoint, 0, projectionDays+1)
	for day := 0; day <= projectionDays; day++ {
		points = append(points, ProjectionPoint{Day: day, Balance: new(big.Int).Set(balance)})
	}
	return points
}

func decliningProjection(balance, dailySpend *big.Int) []ProjectionPoint {
	points := make([]ProjectionPoint, 0, projectionDays+1)
	for day := 0; day <= projectionDays; day++ {
		value := new(big.Int).Sub(balance, new(big.Int).Mul(dailySpend, big.NewInt(int64(day))))
		if value.Sign() < 0 {
			value.SetInt64(0)
		}
		points = append(points, ProjectionPoint{Day: day, Balance: value})
	}
	return points
}
