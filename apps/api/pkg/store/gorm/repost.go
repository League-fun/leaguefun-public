package gormstore

import (
	"context"
	"errors"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"gorm.io/gorm"
)

// repostLockKey is the advisory lock that orders repost claims against a post
// change. A claim holds it shared; a post change holds it exclusive. So a
// claim that read the current post commits before a newer post replaces it,
// or it reads the newer post and answers 409 (docs/DECISIONS.md, 2026-11-21).
const repostLockKey = 0x7265706f7374 // "repost"

func lockRepostPosts(tx *gorm.DB, shared bool) error {
	fn := "pg_advisory_xact_lock"
	if shared {
		fn = "pg_advisory_xact_lock_shared"
	}
	return tx.Exec("SELECT "+fn+"(?)", int64(repostLockKey)).Error
}

func currentRepostPost(db *gorm.DB) (*models.RepostPost, error) {
	var post models.RepostPost
	err := db.Order("activated_at DESC, tweet_id DESC").Take(&post).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &post, nil
}

func (r *gormXPRepo) CurrentRepostPost(ctx context.Context) (*models.RepostPost, error) {
	return currentRepostPost(r.db.WithContext(ctx))
}

// offerRepostQuery writes a polled post only when it is newer than every
// polled post, so a deleted newest post never brings an older one back. An
// admin ID typed too high is not polled, so it does not stop the poll. A post
// that an admin set first is only marked polled; its activation stays.
const offerRepostQuery = `
INSERT INTO repost_posts (tweet_id, url, source, polled, activated_at, set_by)
SELECT @id, @url, 'auto', true, NOW(), ''
WHERE NOT EXISTS (SELECT 1 FROM repost_posts WHERE polled AND tweet_id >= @id)
ON CONFLICT (tweet_id) DO UPDATE SET polled = true
RETURNING (xmax = 0) AS inserted`

func (r *gormXPRepo) OfferRepostPost(ctx context.Context, post models.RepostPost) (bool, error) {
	added := false
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := lockRepostPosts(tx, false); err != nil {
			return err
		}
		var rows []struct{ Inserted bool }
		if err := tx.Raw(offerRepostQuery, map[string]any{"id": post.TweetID, "url": post.URL}).Scan(&rows).Error; err != nil {
			return err
		}
		added = len(rows) == 1 && rows[0].Inserted
		return nil
	})
	return added, err
}

func (r *gormXPRepo) RepostPollMark(ctx context.Context) (int64, error) {
	var mark int64
	err := r.db.WithContext(ctx).
		Raw("SELECT COALESCE(MAX(tweet_id), 0) FROM repost_posts WHERE polled").
		Scan(&mark).Error
	return mark, err
}

// SetRepostPost activates the post now. An admin can make an older post
// current again; the next newer post that the poll finds replaces it.
func (r *gormXPRepo) SetRepostPost(ctx context.Context, post models.RepostPost) (models.RepostPost, error) {
	post.Source = models.RepostSourceAdmin
	var out models.RepostPost
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := lockRepostPosts(tx, false); err != nil {
			return err
		}
		return tx.Raw(`
INSERT INTO repost_posts (tweet_id, url, source, activated_at, set_by)
VALUES (?, ?, ?, NOW(), ?)
ON CONFLICT (tweet_id) DO UPDATE SET url = EXCLUDED.url, source = EXCLUDED.source,
	activated_at = EXCLUDED.activated_at, set_by = EXCLUDED.set_by
RETURNING *`, post.TweetID, post.URL, post.Source, post.SetBy).Scan(&out).Error
	})
	return out, err
}
