package handlers

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"time"

	"github.com/gin-gonic/gin"

	apimodels "github.com/League-fun/leaguefun/apps/api/api/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/kpireport"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// HandleAdminDailyReport implements GET /admin/reports/daily.
func (app *App) HandleAdminDailyReport(c *gin.Context) {
	month := c.Query("month")
	start, err := time.Parse("2006-01", month)
	if err != nil || len(month) != len("2006-01") || start.Format("2006-01") != month {
		c.JSON(http.StatusBadRequest, gin.H{"error": "month must use YYYY-MM"})
		return
	}
	end := start.AddDate(0, 1, 0)

	reportStore, ok := app.store.(store.KPIDayStore)
	if !ok {
		_ = c.Error(fmt.Errorf("daily KPI report store is unavailable"))
		return
	}
	storedRows, err := reportStore.KPIDay().ListByRange(c.Request.Context(), start, end)
	if err != nil {
		_ = c.Error(err)
		return
	}
	latest, hasLatest, err := reportStore.KPIDay().LatestRecompute(c.Request.Context())
	if err != nil {
		_ = c.Error(err)
		return
	}

	rows := make([]apimodels.DailyReportRow, 0, len(storedRows))
	missingByDay := make(map[string]map[string]string)
	for _, stored := range storedRows {
		var row kpireport.Row
		if err := json.Unmarshal([]byte(stored.Row), &row); err != nil {
			_ = c.Error(fmt.Errorf("decode daily KPI row for %s: %w", stored.Day.Format(time.DateOnly), err))
			return
		}
		var missing map[string]string
		if err := json.Unmarshal([]byte(stored.Missing), &missing); err != nil {
			_ = c.Error(fmt.Errorf("decode daily KPI missing values for %s: %w", stored.Day.Format(time.DateOnly), err))
			return
		}
		responseRow := dailyReportRow(row)
		responseRow.ComputedAt = stored.ComputedAt.UTC()
		rows = append(rows, responseRow)
		if len(missing) > 0 {
			missingByDay[stored.Day.UTC().Format(time.DateOnly)] = missing
		}
	}
	sort.Slice(rows, func(i, j int) bool { return rows[i].Day < rows[j].Day })

	response := apimodels.DailyReportResponse{
		Month: month, LaunchMonth: app.ReporterLaunchDate.UTC().Format("2006-01"), Rows: rows, Missing: missingByDay,
	}
	if hasLatest {
		recompute := dailyReportRecompute(latest)
		response.Recompute = &recompute
	}
	c.JSON(http.StatusOK, response)
}

// HandleAdminRecomputeReport implements POST /admin/reports/recompute.
func (app *App) HandleAdminRecomputeReport(c *gin.Context) {
	var body struct {
		From string `json:"from" binding:"required"`
		To   string `json:"to" binding:"required"`
	}
	if err := c.ShouldBindJSON(&body); err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "from and to must use YYYY-MM-DD"})
		return
	}
	from, err := parseReportDay(body.From)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "from must use YYYY-MM-DD"})
		return
	}
	to, err := parseReportDay(body.To)
	if err != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": "to must use YYYY-MM-DD"})
		return
	}
	from, to, problem := app.clampRecomputeRange(from, to)
	if problem != "" {
		c.JSON(http.StatusBadRequest, gin.H{"error": problem})
		return
	}

	requestedBy := c.MustGet("admin_name").(string)
	request := models.KPIRecomputeRequest{FromDay: from, ToDay: to, RequestedBy: requestedBy}
	var created models.KPIRecomputeRequest
	var inserted bool
	err = app.store.WithTx(c.Request.Context(), func(tx store.Store) error {
		reportStore, ok := tx.(store.KPIDayStore)
		if !ok {
			return fmt.Errorf("daily KPI report store is unavailable")
		}
		var createErr error
		created, inserted, createErr = reportStore.KPIDay().CreateRecompute(c.Request.Context(), request)
		if createErr != nil || !inserted {
			return createErr
		}
		detail := fmt.Sprintf("from=%s to=%s", from.Format(time.DateOnly), to.Format(time.DateOnly))
		return tx.AdminAudit().Insert(c.Request.Context(), models.AdminAuditLog{
			AdminName: requestedBy, Action: "kpi_recompute_requested", Detail: &detail,
		})
	})
	if err != nil {
		_ = c.Error(err)
		return
	}
	if !inserted {
		c.JSON(http.StatusConflict, gin.H{"error": "A recalculation is already running."})
		return
	}
	c.JSON(http.StatusAccepted, dailyReportRecompute(created))
}

func parseReportDay(raw string) (time.Time, error) {
	day, err := time.Parse(time.DateOnly, raw)
	if err != nil || day.Format(time.DateOnly) != raw {
		return time.Time{}, fmt.Errorf("invalid report day %q", raw)
	}
	return day, nil
}

func (app *App) clampRecomputeRange(from, to time.Time) (time.Time, time.Time, string) {
	if from.Before(app.ReporterLaunchDate) {
		from = utcReportDay(app.ReporterLaunchDate)
	}
	yesterday := utcReportDay(app.clock()).AddDate(0, 0, -1)
	if to.After(yesterday) {
		to = yesterday
	}
	if to.Before(from) {
		return from, to, "clamped range is empty"
	}
	if int(to.Sub(from)/(24*time.Hour))+1 > 92 {
		return from, to, "range must not exceed 92 days"
	}
	return from, to, ""
}

func utcReportDay(value time.Time) time.Time {
	value = value.UTC()
	return time.Date(value.Year(), value.Month(), value.Day(), 0, 0, 0, 0, time.UTC)
}

func dailyReportRecompute(request models.KPIRecomputeRequest) apimodels.KPIRecomputeRequest {
	return apimodels.KPIRecomputeRequest{
		ID: request.ID.String(), From: request.FromDay.Format(time.DateOnly), To: request.ToDay.Format(time.DateOnly),
		RequestedBy: request.RequestedBy, RequestedAt: request.RequestedAt.UTC(),
		StartedAt: utcTimePointer(request.StartedAt), FinishedAt: utcTimePointer(request.FinishedAt), Error: request.Error,
	}
}

func utcTimePointer(value *time.Time) *time.Time {
	if value == nil {
		return nil
	}
	utc := value.UTC()
	return &utc
}

func dailyReportRow(row kpireport.Row) apimodels.DailyReportRow {
	return apimodels.DailyReportRow{
		Day:                       row.Day,
		ActiveDAU:                 row.ActiveDAU,
		ActiveMAU:                 row.ActiveMAU,
		TransactingDAU:            dailyReportSplit(row.TransactingDAU),
		TransactingMAU:            dailyReportSplit(row.TransactingMAU),
		NewSignups:                row.NewSignups,
		DepositCount:              dailyReportSplit(row.DepositCount),
		DepositVolume:             dailyReportMoneySplit(row.DepositVolume),
		WithdrawalCount:           dailyReportSplit(row.WithdrawalCount),
		WithdrawalVolume:          dailyReportMoneySplit(row.WithdrawalVolume),
		NetDeposits:               dailyReportMoneySplit(row.NetDeposits),
		ProtocolFeeRevenue:        dailyReportMoneySplit(row.ProtocolFeeRevenue),
		ProRevenue:                dailyReportMoneySplit(row.ProRevenue),
		TotalRevenue:              dailyReportMoneySplit(row.TotalRevenue),
		FreeEntries:               dailyReportSplit(row.FreeEntries),
		PaidEntries:               dailyReportSplit(row.PaidEntries),
		FreeToPaidConversionBps:   dailyReportSplit(row.FreeToPaidConversionBps),
		RevenuePerTransactingUser: dailyReportMoneySplit(row.RevenuePerTransactingUser),
		PageViews:                 row.PageViews,
		Visits:                    row.Visits,
		VisitsSource:              row.VisitsSource,
	}
}

func dailyReportSplit(split kpireport.Split) apimodels.DailyReportSplit {
	return apimodels.DailyReportSplit{Base: split.Base, Solana: split.Solana, Total: split.Total}
}

func dailyReportMoneySplit(split kpireport.Split) apimodels.DailyReportMoneySplit {
	return apimodels.DailyReportMoneySplit{
		Base: moneyString(split.Base), Solana: moneyString(split.Solana), Total: moneyString(split.Total),
	}
}

func moneyString(value *int64) *string {
	if value == nil {
		return nil
	}
	formatted := strconv.FormatInt(*value, 10)
	return &formatted
}
