package gormstore

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// errClaimLost marks a claim that lost its race: another caller moved the
// cursor first. It is internal, so callers see (nil, 0, nil) instead.
var errClaimLost = errors.New("schedule: lost the fire claim to another caller")

type gormScheduledJobRepo struct {
	db *gorm.DB
}

type gormScheduledJobFireRepo struct {
	db *gorm.DB
}

func (r *gormScheduledJobRepo) ListEnabled(ctx context.Context) ([]models.ScheduledJob, error) {
	var jobs []models.ScheduledJob
	if err := r.db.WithContext(ctx).
		Where("enabled = ?", true).
		Order("display_name ASC").
		Find(&jobs).Error; err != nil {
		return nil, err
	}
	return jobs, nil
}

func (r *gormScheduledJobRepo) GetByID(ctx context.Context, id uuid.UUID) (*models.ScheduledJob, error) {
	var job models.ScheduledJob
	if err := r.db.WithContext(ctx).First(&job, "id = ?", id).Error; err != nil {
		return nil, err
	}
	return &job, nil
}

// UpsertByName inserts the job or refreshes it by display_name. The cursor
// and the counter keep their stored values on the conflict path, so a
// re-run of the importer moves neither.
func (r *gormScheduledJobRepo) UpsertByName(ctx context.Context, job *models.ScheduledJob) error {
	job.DiscordRoleIDs = nonNilStringArray(job.DiscordRoleIDs)
	job.DiscordRoleNames = nonNilStringArray(job.DiscordRoleNames)
	db := r.db.WithContext(ctx)
	res := db.Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "display_name"}},
		DoNothing: true,
	}).Create(job)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 1 {
		// Postgres answers RETURNING only when a row is inserted, and a
		// conflict inserts nothing. Read the row back when the ID is
		// still empty so the caller always holds it.
		if job.ID == uuid.Nil {
			return db.Where("display_name = ?", job.DisplayName).First(job).Error
		}
		return nil
	}
	var existing models.ScheduledJob
	if err := db.Where("display_name = ?", job.DisplayName).First(&existing).Error; err != nil {
		return err
	}
	// Every mutable column moves except the cursor and the counter, which
	// the claim alone advances.
	updates := map[string]any{
		"enabled":                job.Enabled,
		"kind":                   job.Kind,
		"cron_expr":              job.CronExpr,
		"timezone":               job.Timezone,
		"anchor_at":              job.AnchorAt,
		"interval_ns":            job.IntervalNs,
		"wave_key":               job.WaveKey,
		"wave_window_ns":         job.WaveWindowNs,
		"enrollment_duration_ns": job.EnrollmentDurationNs,
		"league_duration_ns":     job.LeagueDurationNs,
		"round_duration_ns":      job.RoundDurationNs,
		"entry_fee_cents":        job.EntryFeeCents,
		"sponsor_amount_cents":   job.SponsorAmountCents,
		"super_subs":             job.SuperSubs,
		"bot_count":              job.BotCount,
		"discord_guild_id":       job.DiscordGuildID,
		"discord_guild_name":     job.DiscordGuildName,
		"discord_role_ids":       nonNilStringArray(job.DiscordRoleIDs),
		"discord_role_names":     nonNilStringArray(job.DiscordRoleNames),
		"discord_channel_id":     job.DiscordChannelID,
		"discord_invite_url":     job.DiscordInviteURL,
		"unlisted":               job.Unlisted,
		"min_xp":                 job.MinXP,
		"exclude_from_waves":     job.ExcludeFromWaves,
		"updated_at":             time.Now(),
		"updated_by":             job.UpdatedBy,
	}
	if err := db.Model(&models.ScheduledJob{}).Where("id = ?", existing.ID).Updates(updates).Error; err != nil {
		return err
	}
	return db.Where("id = ?", existing.ID).First(job).Error
}

// ClaimFire takes ownership of one scheduled time and records the decision in
// the same transaction. The WHERE on last_fire_at makes the update lose for
// every caller but one, so two scheduler processes cannot both mint a fire.
//
// The cursor advances for every terminal decision, a skip included. It never
// rewinds: a rewind would race this claim, so a failed fire is retried from its
// own row through ListOpenFailures instead.
func (r *gormScheduledJobRepo) ClaimFire(
	ctx context.Context,
	jobID uuid.UUID,
	prev *time.Time,
	fire time.Time,
	status string,
	reason string,
) (*models.ScheduledJobFire, int, bool, error) {
	var (
		row      models.ScheduledJobFire
		index    int
		inserted bool
	)
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		// The cursor always advances, for a skip as much as for a mint. Parking it
		// would make the next tick re-plan the same fire, hit the unique index,
		// and fail before its heartbeat, on every tick, forever.
		res := tx.Model(&models.ScheduledJob{}).
			Where("id = ? AND last_fire_at IS NOT DISTINCT FROM ?", jobID, prev).
			Updates(map[string]any{"last_fire_at": fire, "updated_at": time.Now()})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return errClaimLost
		}

		row = models.ScheduledJobFire{
			JobID: jobID, FireAt: fire, Status: status, Reason: reason,
		}
		// A conflict means this fire is already decided, usually by the history
		// backfill. That is an answer, not a failure: an error here would roll
		// the cursor back too, and the next tick would re-plan the same fire.
		ins := tx.Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "job_id"}, {Name: "fire_at"}},
			DoNothing: true,
		}).Create(&row)
		if ins.Error != nil {
			return ins.Error
		}
		if ins.RowsAffected == 0 {
			// Somebody else already decided this fire. Hand back THEIR row, so
			// the caller can see it is minted or skipped and send nothing. The
			// counter must not move: a rewound cursor walking over backfilled
			// history would otherwise burn a #N per fire and leave holes in the
			// numbering the seed migration exists to get right.
			if err := tx.First(&row, "job_id = ? AND fire_at = ?", jobID, fire).Error; err != nil {
				return err
			}
			return nil
		}
		inserted = true
		// Only a claim advances the counter. Every skip reason — superseded, a
		// closed window — stands in for no league, so consuming a display
		// number for one would leave a gap that reads as a lost slot.
		if status == models.FireClaimed {
			if err := tx.Model(&models.ScheduledJob{}).Where("id = ?", jobID).
				Update("next_index", gorm.Expr("next_index + 1")).Error; err != nil {
				return err
			}
			var job models.ScheduledJob
			if err := tx.Select("next_index").First(&job, "id = ?", jobID).Error; err != nil {
				return err
			}
			index = job.NextIndex - 1
		}
		return nil
	})
	if errors.Is(err, errClaimLost) {
		return nil, 0, false, nil
	}
	if err != nil {
		return nil, 0, false, err
	}
	if !inserted {
		// row carries the decision somebody else recorded. index is zero and
		// meaningless; the caller branches on row.Status, not on index.
		return &row, 0, false, nil
	}
	return &row, index, true, nil
}

// ListOpenFailures returns the failed or claimed fires whose enrollment
// window still contains now. The comparison is rewritten as fire_at >
// now - enrollment, which needs no interval arithmetic in SQL.
func (r *gormScheduledJobRepo) ListOpenFailures(
	ctx context.Context,
	jobID uuid.UUID,
	now time.Time,
	enrollment time.Duration,
) ([]models.ScheduledJobFire, error) {
	var fires []models.ScheduledJobFire
	if err := r.db.WithContext(ctx).
		Where("job_id = ? AND status IN ? AND fire_at > ?",
			jobID,
			[]string{models.FireFailed, models.FireClaimed},
			now.Add(-enrollment)).
		Order("fire_at ASC").
		Find(&fires).Error; err != nil {
		return nil, err
	}
	return fires, nil
}

// SetOutcome settles the fire ClaimFire wrote. It never creates a row: a fire
// nobody claimed has no outcome to record, and inserting one here would write a
// terminal status over a claim another process still holds.
func (r *gormScheduledJobFireRepo) SetOutcome(
	ctx context.Context,
	jobID uuid.UUID,
	fireAt time.Time,
	status, reason string,
	leagueID, pendingID *uuid.UUID,
) error {
	return r.db.WithContext(ctx).Model(&models.ScheduledJobFire{}).
		Where("job_id = ? AND fire_at = ?", jobID, fireAt).
		Updates(map[string]any{
			"status":            status,
			"reason":            reason,
			"league_id":         leagueID,
			"pending_league_id": pendingID,
			"updated_at":        time.Now(),
		}).Error
}

func (r *gormScheduledJobFireRepo) RecordFire(ctx context.Context, fire models.ScheduledJobFire) error {
	return r.db.WithContext(ctx).Create(&fire).Error
}

var (
	_ store.ScheduledJobRepo     = (*gormScheduledJobRepo)(nil)
	_ store.ScheduledJobFireRepo = (*gormScheduledJobFireRepo)(nil)
)

// List implements store.ScheduledJobRepo.
func (r *gormScheduledJobRepo) List(ctx context.Context) ([]models.ScheduledJob, error) {
	var jobs []models.ScheduledJob
	err := r.db.WithContext(ctx).Order("display_name").Find(&jobs).Error
	return jobs, err
}

// ClaimForManualMint implements store.ScheduledJobRepo.
func (r *gormScheduledJobRepo) ClaimForManualMint(ctx context.Context, jobID uuid.UUID, fire time.Time) (int, error) {
	var index int
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var row models.ScheduledJobFire
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			First(&row, "job_id = ? AND fire_at = ?", jobID, fire).Error
		switch {
		case errors.Is(err, gorm.ErrRecordNotFound):
			row = models.ScheduledJobFire{JobID: jobID, FireAt: fire}
		case err != nil:
			return err
		case row.Status == models.FireMinted:
			return fmt.Errorf("fire at %s is already minted", fire.Format(time.RFC3339))
		case row.Status == models.FireClaimed:
			return fmt.Errorf("fire at %s is claimed; a mint may be on the wire", fire.Format(time.RFC3339))
		}
		row.Status = models.FireClaimed
		row.Reason = "minted by hand after an outage"
		if err := tx.Save(&row).Error; err != nil {
			return err
		}
		if err := tx.Model(&models.ScheduledJob{}).Where("id = ?", jobID).
			Update("next_index", gorm.Expr("next_index + 1")).Error; err != nil {
			return err
		}
		var job models.ScheduledJob
		if err := tx.Select("next_index").First(&job, "id = ?", jobID).Error; err != nil {
			return err
		}
		index = job.NextIndex - 1
		return nil
	})
	return index, err
}

// Create implements store.ScheduledJobRepo.
func (r *gormScheduledJobRepo) Create(ctx context.Context, job *models.ScheduledJob) error {
	return r.db.WithContext(ctx).Create(job).Error
}

// Update implements store.ScheduledJobRepo.
//
// The column list is the allow-list, and its two omissions are the point:
// last_fire_at and next_index belong to ClaimFire alone. An operator editing a
// schedule must not be able to rewind the cursor — the next tick would re-plan
// fires the unique index then refuses, on every tick, forever — or to renumber a
// league that already exists.
func (r *gormScheduledJobRepo) Update(ctx context.Context, job *models.ScheduledJob) error {
	job.DiscordRoleIDs = nonNilStringArray(job.DiscordRoleIDs)
	job.DiscordRoleNames = nonNilStringArray(job.DiscordRoleNames)
	res := r.db.WithContext(ctx).Model(&models.ScheduledJob{}).
		Where("id = ?", job.ID).
		Updates(map[string]any{
			"display_name":           job.DisplayName,
			"comment":                job.Comment,
			"enabled":                job.Enabled,
			"kind":                   job.Kind,
			"cron_expr":              job.CronExpr,
			"timezone":               job.Timezone,
			"anchor_at":              job.AnchorAt,
			"interval_ns":            job.IntervalNs,
			"wave_key":               job.WaveKey,
			"wave_window_ns":         job.WaveWindowNs,
			"enrollment_duration_ns": job.EnrollmentDurationNs,
			"league_duration_ns":     job.LeagueDurationNs,
			"round_duration_ns":      job.RoundDurationNs,
			"announce_lead_ns":       job.AnnounceLeadNs,
			"coin_pool_size":         job.CoinPoolSize,
			"winner_share_bps":       job.WinnerShareBps,
			"payout_alpha_bps":       job.PayoutAlphaBps,
			"fixed_prize_split_bps":  job.FixedPrizeSplitBps,
			"one_shot":               job.OneShot,
			"entry_fee_cents":        job.EntryFeeCents,
			"sponsor_amount_cents":   job.SponsorAmountCents,
			"super_subs":             job.SuperSubs,
			"bot_count":              job.BotCount,
			"discord_guild_id":       job.DiscordGuildID,
			"discord_guild_name":     job.DiscordGuildName,
			"discord_role_ids":       nonNilStringArray(job.DiscordRoleIDs),
			"discord_role_names":     nonNilStringArray(job.DiscordRoleNames),
			"discord_channel_id":     job.DiscordChannelID,
			"discord_invite_url":     job.DiscordInviteURL,
			"unlisted":               job.Unlisted,
			"min_xp":                 job.MinXP,
			"exclude_from_waves":     job.ExcludeFromWaves,
			"updated_at":             time.Now(),
			"updated_by":             job.UpdatedBy,
		})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return r.db.WithContext(ctx).First(job, "id = ?", job.ID).Error
}

// SetEnabled implements store.ScheduledJobRepo.
func (r *gormScheduledJobRepo) SetEnabled(ctx context.Context, id uuid.UUID, enabled bool) error {
	res := r.db.WithContext(ctx).Model(&models.ScheduledJob{}).
		Where("id = ?", id).
		Updates(map[string]any{"enabled": enabled, "updated_at": time.Now()})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

// Delete implements store.ScheduledJobRepo.
func (r *gormScheduledJobRepo) Delete(ctx context.Context, id uuid.UUID) error {
	res := r.db.WithContext(ctx).Delete(&models.ScheduledJob{}, "id = ?", id)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return gorm.ErrRecordNotFound
	}
	return nil
}

// CountFires implements store.ScheduledJobRepo.
func (r *gormScheduledJobRepo) CountFires(ctx context.Context, id uuid.UUID) (int64, error) {
	var n int64
	err := r.db.WithContext(ctx).Model(&models.ScheduledJobFire{}).
		Where("job_id = ?", id).Count(&n).Error
	return n, err
}

// ListOneShotDue implements store.ScheduledJobRepo.
//
// The EXISTS arm is what makes a one-shot league survive a failed mint. The job
// retires itself on the claim, so a failure leaves it disabled — and a disabled
// job is not in any tick's job list, so nothing would ever retry its fire. The
// window is the job's own enrollment duration: past that, a league nobody can
// join is not worth minting, which is the same rule ListOpenFailures applies.
func (r *gormScheduledJobRepo) ListOneShotDue(ctx context.Context) ([]models.ScheduledJob, error) {
	var jobs []models.ScheduledJob
	err := r.db.WithContext(ctx).
		Where(`one_shot = ? AND (enabled = ? OR EXISTS (
			SELECT 1 FROM scheduled_job_fires f
			 WHERE f.job_id = scheduled_jobs.id
			   AND f.status = ?
			   AND f.fire_at > now() - make_interval(secs => scheduled_jobs.enrollment_duration_ns / 1e9)))`,
			true, true, models.FireFailed).
		Order("display_name ASC").
		Find(&jobs).Error
	return jobs, err
}
