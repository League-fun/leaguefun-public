package cloudflare

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"
)

const (
	defaultEndpoint = "https://api.cloudflare.com/client/v4/graphql"
	httpTimeout     = 10 * time.Second
	maxResponseSize = 1 << 20

	webAnalyticsSource = "web_analytics"

	webAnalyticsQuery = `query DailyWebAnalytics($accountTag: string!, $siteTag: string!, $host: string!, $datetimeGeq: Time!, $datetimeLt: Time!) {
  viewer {
    accounts(filter: {accountTag: $accountTag}) {
      rumPageloadEventsAdaptiveGroups(limit: 1, filter: {siteTag: $siteTag, requestHost: $host, datetime_geq: $datetimeGeq, datetime_lt: $datetimeLt}) {
        count
        sum { visits }
        dimensions { date }
      }
    }
  }
}`
)

var ErrNoData = errors.New("cloudflare: no analytics data for day")

type Visits struct {
	PageViews int64
	Visits    int64
	Source    string
}

type Client struct {
	token      string
	accountID  string
	siteTag    string
	host       string
	endpoint   string
	httpClient *http.Client
}

func New(token, accountID, siteTag, host string, hc *http.Client) *Client {
	if hc == nil {
		hc = &http.Client{Timeout: httpTimeout}
	}
	return &Client{
		token:      token,
		accountID:  accountID,
		siteTag:    siteTag,
		host:       host,
		endpoint:   defaultEndpoint,
		httpClient: hc,
	}
}

func (c *Client) Configured() bool {
	return c.token != "" && c.accountID != "" && c.siteTag != "" && c.host != ""
}

func (c *Client) DailyVisits(ctx context.Context, day time.Time) (Visits, error) {
	utc := day.UTC()
	dayStart := time.Date(utc.Year(), utc.Month(), utc.Day(), 0, 0, 0, 0, time.UTC)
	visits, found, err := c.webAnalytics(ctx, dayStart)
	if err != nil {
		return Visits{}, err
	}
	if !found {
		return Visits{}, ErrNoData
	}
	return visits, nil
}

func (c *Client) webAnalytics(ctx context.Context, dayStart time.Time) (Visits, bool, error) {
	var response struct {
		Viewer struct {
			Accounts []struct {
				Groups []struct {
					Count int64 `json:"count"`
					Sum   struct {
						Visits int64 `json:"visits"`
					} `json:"sum"`
				} `json:"rumPageloadEventsAdaptiveGroups"`
			} `json:"accounts"`
		} `json:"viewer"`
	}
	variables := map[string]string{
		"accountTag":  c.accountID,
		"siteTag":     c.siteTag,
		"host":        c.host,
		"datetimeGeq": dayStart.Format(time.RFC3339),
		"datetimeLt":  dayStart.AddDate(0, 0, 1).Format(time.RFC3339),
	}
	if err := c.post(ctx, webAnalyticsQuery, variables, &response); err != nil {
		return Visits{}, false, fmt.Errorf("cloudflare: query Web Analytics: %w", err)
	}
	if len(response.Viewer.Accounts) == 0 || len(response.Viewer.Accounts[0].Groups) == 0 {
		return Visits{}, false, nil
	}
	group := response.Viewer.Accounts[0].Groups[0]
	return Visits{
		PageViews: group.Count,
		Visits:    group.Sum.Visits,
		Source:    webAnalyticsSource,
	}, true, nil
}

func (c *Client) post(ctx context.Context, query string, variables map[string]string, data any) error {
	body, err := json.Marshal(struct {
		Query     string            `json:"query"`
		Variables map[string]string `json:"variables"`
	}{Query: query, Variables: variables})
	if err != nil {
		return fmt.Errorf("encode request: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	req.Header.Set("Content-Type", "application/json")

	res, err := c.httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("send request: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP status %d", res.StatusCode)
	}

	var envelope struct {
		Data   json.RawMessage   `json:"data"`
		Errors []json.RawMessage `json:"errors"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, maxResponseSize)).Decode(&envelope); err != nil {
		return fmt.Errorf("decode response: %w", err)
	}
	if len(envelope.Errors) != 0 {
		return fmt.Errorf("GraphQL returned %d errors", len(envelope.Errors))
	}
	if len(envelope.Data) == 0 || bytes.Equal(bytes.TrimSpace(envelope.Data), []byte("null")) {
		return errors.New("response data is null")
	}
	if err := json.Unmarshal(envelope.Data, data); err != nil {
		return fmt.Errorf("decode response data: %w", err)
	}
	return nil
}
