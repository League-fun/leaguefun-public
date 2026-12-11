package gormstore

import (
	"context"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
)

type gormTelegramRepo struct {
	db *gorm.DB
}

// UpsertChat keys on the chat_id primary key. Raw SQL, not GORM's
// clause.OnConflict: the ordering guard needs `DO UPDATE ... WHERE
// telegram_chats.event_at < EXCLUDED.event_at`, and OnConflict's DoUpdates
// has no portable way to condition the UPDATE half on the row it would
// overwrite. On a genuine INSERT (no existing row) the WHERE is irrelevant —
// there is nothing to compare against yet, so it always applies.
func (r *gormTelegramRepo) UpsertChat(ctx context.Context, chatID int64, chatType, title string, eventAt time.Time) error {
	return r.db.WithContext(ctx).Exec(`
		INSERT INTO telegram_chats (chat_id, type, title, event_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
		ON CONFLICT (chat_id) DO UPDATE SET
			type = EXCLUDED.type,
			title = EXCLUDED.title,
			event_at = EXCLUDED.event_at,
			updated_at = CURRENT_TIMESTAMP
		WHERE telegram_chats.event_at < EXCLUDED.event_at
	`, chatID, chatType, title, eventAt).Error
}

// RemoveChat only deletes when eventAt is strictly newer than the row's own
// event_at — the same ordering guard as UpsertChat, applied to the other
// direction (a stale "kicked" arriving after a newer "member" must not
// delete a chat that is, per the more recent event, still active).
func (r *gormTelegramRepo) RemoveChat(ctx context.Context, chatID int64, eventAt time.Time) error {
	return r.db.WithContext(ctx).
		Where("chat_id = ? AND event_at < ?", chatID, eventAt).
		Delete(&models.TelegramChat{}).Error
}

func (r *gormTelegramRepo) ListActiveChats(ctx context.Context) ([]models.TelegramChat, error) {
	var out []models.TelegramChat
	err := r.db.WithContext(ctx).
		Order("created_at ASC").
		Find(&out).Error
	if err != nil {
		return nil, err
	}
	return out, nil
}

// MarkAnnounced is CreateBroadcast's ON CONFLICT DO NOTHING idea, narrowed
// to one row: the insert either creates the (only) row for this league —
// this call is the real one, RowsAffected reports 1 — or it already
// existed, in which case DoNothing makes this an idempotent no-op and
// RowsAffected reports 0. See TelegramAnnouncement's doc comment for why
// this exists as a dedicated table rather than reusing a signal push/inbox
// already have.
func (r *gormTelegramRepo) MarkAnnounced(ctx context.Context, leagueID models.LeagueID) (bool, error) {
	res := r.db.WithContext(ctx).
		Clauses(clause.OnConflict{DoNothing: true}).
		Create(&models.TelegramAnnouncement{LeagueID: leagueID})
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected > 0, nil
}
