package middleware

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

const recordSeenTimeout = 2 * time.Second

type SeenRecorder interface {
	RecordSeenDay(ctx context.Context, userID models.UserID, day time.Time) (bool, error)
}

func RecordSeen(store SeenRecorder, now func() time.Time) gin.HandlerFunc {
	var mu sync.Mutex
	lastSeen := make(map[models.UserID]time.Time)

	return func(c *gin.Context) {
		c.Next()
		if c.Writer.Status() >= 400 || len(c.Errors) != 0 {
			return
		}

		userID := models.UserID(c.GetString("user_id"))
		if userID == "" {
			return
		}

		current := now().UTC()
		day := time.Date(current.Year(), current.Month(), current.Day(), 0, 0, 0, 0, time.UTC)

		mu.Lock()
		if lastSeen[userID].Equal(day) {
			mu.Unlock()
			return
		}
		mu.Unlock()

		ctx, cancel := context.WithTimeout(context.Background(), recordSeenTimeout)
		defer cancel()
		registered, err := store.RecordSeenDay(ctx, userID, day)
		if err != nil {
			slog.Error("record seen day", "user", userID, "day", day.Format(time.DateOnly), "err", err)
			return
		}
		if !registered {
			return
		}

		mu.Lock()
		if lastSeen[userID].Before(day) {
			lastSeen[userID] = day
		}
		mu.Unlock()
	}
}
