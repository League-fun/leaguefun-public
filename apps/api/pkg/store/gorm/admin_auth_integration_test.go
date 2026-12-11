package gormstore_test

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"

	"github.com/League-fun/leaguefun/apps/api/pkg/adminauth"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

// create refuses an existing email, so disable then create is no recovery for
// a lost password (issue #243). Skipped unless TEST_ADMIN_DSN points at a
// database migrated by cmd/migrate.
func TestAdminPasswordRecovery_Integration(t *testing.T) {
	dsn := os.Getenv("TEST_ADMIN_DSN")
	if dsn == "" {
		t.Skip("set TEST_ADMIN_DSN (a cmd/migrate-migrated Postgres) to run the admin password recovery test")
	}
	st, err := gormstore.NewStore(dsn)
	if err != nil {
		t.Fatalf("NewStore: %v", err)
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatalf("gorm.Open: %v", err)
	}
	ctx := context.Background()
	sfx := uuid.NewString()[:8]
	users := st.AdminUser()
	var created []models.AdminUser
	t.Cleanup(func() {
		for _, user := range created {
			if err := db.Where("admin_user_id = ?", user.ID).Delete(&models.AdminSession{}).Error; err != nil {
				t.Logf("cleanup sessions of %s: %v", user.Email, err)
			}
			if err := db.Delete(&models.AdminUser{}, "id = ?", user.ID).Error; err != nil {
				t.Logf("cleanup admin %s: %v", user.Email, err)
			}
		}
	})

	newAdmin := func(name string) models.AdminUser {
		t.Helper()
		hash, err := adminauth.HashPassword("initial-" + sfx)
		if err != nil {
			t.Fatal(err)
		}
		user, err := users.Create(ctx, name+"-"+sfx+"@example.test", hash)
		if err != nil {
			t.Fatalf("Create: %v", err)
		}
		created = append(created, user)
		return user
	}
	newSession := func(user models.AdminUser) string {
		t.Helper()
		_, tokenHash, err := adminauth.NewSessionToken()
		if err != nil {
			t.Fatal(err)
		}
		session := models.AdminSession{TokenHash: tokenHash, AdminUserID: user.ID, ExpiresAt: time.Now().Add(time.Hour), CreatedIP: "127.0.0.1", TOTPVerified: true}
		if err := st.AdminSession().Create(ctx, session); err != nil {
			t.Fatalf("session Create: %v", err)
		}
		return tokenHash
	}

	t.Run("create refuses an email that was disabled", func(t *testing.T) {
		user := newAdmin("disabled")
		if err := users.Disable(ctx, user.Email, time.Now()); err != nil {
			t.Fatalf("Disable: %v", err)
		}
		if _, err := users.Create(ctx, user.Email, user.PasswordHash); !store.IsUniqueViolation(err) {
			t.Fatalf("Create on a disabled email = %v, want a unique violation", err)
		}
		if _, err := users.RotatePassword(ctx, user.Email, user.PasswordHash); !errors.Is(err, store.ErrAdminDisabled) {
			t.Fatalf("RotatePassword on a disabled admin = %v, want ErrAdminDisabled", err)
		}
	})

	t.Run("rotate-password keeps TOTP and revokes only that admin's sessions", func(t *testing.T) {
		user := newAdmin("rotated")
		other := newAdmin("bystander")
		enrolledAt := time.Now().UTC().Truncate(time.Second)
		if err := users.SetTOTPSecret(ctx, user.ID, "sealed-seed-"+sfx); err != nil {
			t.Fatal(err)
		}
		if err := users.SetTOTPEnrolled(ctx, user.ID, "sealed-seed-"+sfx, enrolledAt); err != nil {
			t.Fatal(err)
		}
		mine, theirs := newSession(user), newSession(other)

		hash, err := adminauth.HashPassword("rotated-" + sfx)
		if err != nil {
			t.Fatal(err)
		}
		rotateStart := time.Now()
		revoked, err := users.RotatePassword(ctx, user.Email, hash)
		if err != nil || revoked != 1 {
			t.Fatalf("RotatePassword = %d, %v; want 1 session revoked", revoked, err)
		}
		rotateEnd := time.Now()

		got, err := users.GetByID(ctx, user.ID)
		if err != nil {
			t.Fatal(err)
		}
		if !adminauth.VerifyPassword("rotated-"+sfx, got.PasswordHash) || adminauth.VerifyPassword("initial-"+sfx, got.PasswordHash) {
			t.Fatal("the stored hash does not match the rotated password only")
		}
		if got.TOTPSecretEnc == nil || *got.TOTPSecretEnc != "sealed-seed-"+sfx || got.TOTPEnrolledAt == nil || !got.TOTPEnrolledAt.Equal(enrolledAt) {
			t.Fatalf("TOTP enrollment changed: secret %v, enrolled %v", got.TOTPSecretEnc, got.TOTPEnrolledAt)
		}
		// Postgres keeps microseconds, so widen the window by one each side.
		if got.PasswordRotatedAt == nil ||
			got.PasswordRotatedAt.Before(rotateStart.Add(-time.Microsecond)) ||
			got.PasswordRotatedAt.After(rotateEnd.Add(time.Microsecond)) {
			t.Fatalf("password_rotated_at = %v, want within [%v, %v]", got.PasswordRotatedAt, rotateStart, rotateEnd)
		}
		if _, err := st.AdminSession().GetByTokenHash(ctx, mine); !st.IsErrNotFound(err) {
			t.Fatalf("the rotated admin's session survived: %v", err)
		}
		if _, err := st.AdminSession().GetByTokenHash(ctx, theirs); err != nil {
			t.Fatalf("another admin's session was revoked: %v", err)
		}
	})

	t.Run("enrollment writes are guarded by the enrollment state", func(t *testing.T) {
		user := newAdmin("guarded")
		if err := users.SetTOTPSecret(ctx, user.ID, "seed-a"); err != nil {
			t.Fatal(err)
		}
		if err := users.SetTOTPSecret(ctx, user.ID, "seed-b"); err != nil {
			t.Fatalf("re-enroll before activation: %v", err)
		}
		if err := users.SetTOTPEnrolled(ctx, user.ID, "seed-a", time.Now()); !errors.Is(err, store.ErrAdminTOTPEnrollmentChanged) {
			t.Fatalf("activate with a replaced seed = %v, want ErrAdminTOTPEnrollmentChanged", err)
		}
		if err := users.SetTOTPEnrolled(ctx, user.ID, "seed-b", time.Now()); err != nil {
			t.Fatalf("activate with the stored seed: %v", err)
		}
		if err := users.SetTOTPSecret(ctx, user.ID, "seed-c"); !errors.Is(err, store.ErrAdminTOTPEnrollmentChanged) {
			t.Fatalf("enroll after activation = %v, want ErrAdminTOTPEnrollmentChanged", err)
		}
		if err := users.SetTOTPEnrolled(ctx, user.ID, "seed-b", time.Now()); !errors.Is(err, store.ErrAdminTOTPEnrollmentChanged) {
			t.Fatalf("second activation = %v, want ErrAdminTOTPEnrollmentChanged", err)
		}
		got, err := users.GetByID(ctx, user.ID)
		if err != nil || got.TOTPSecretEnc == nil || *got.TOTPSecretEnc != "seed-b" {
			t.Fatalf("seed = %v (%v), want seed-b", got.TOTPSecretEnc, err)
		}
	})

	t.Run("a TOTP step is consumed once, even under concurrency", func(t *testing.T) {
		user := newAdmin("replay")
		const workers = 8
		errs := make(chan error, workers)
		for range workers {
			go func() { errs <- users.ConsumeTOTPStep(ctx, user.ID, 100) }()
		}
		won := 0
		for range workers {
			switch err := <-errs; {
			case err == nil:
				won++
			case !errors.Is(err, store.ErrAdminTOTPStepUsed):
				t.Fatalf("ConsumeTOTPStep: %v", err)
			}
		}
		if won != 1 {
			t.Fatalf("%d concurrent consumers won step 100, want 1", won)
		}
		if err := users.ConsumeTOTPStep(ctx, user.ID, 99); !errors.Is(err, store.ErrAdminTOTPStepUsed) {
			t.Fatalf("earlier step = %v, want ErrAdminTOTPStepUsed", err)
		}
		if err := users.ConsumeTOTPStep(ctx, user.ID, 101); err != nil {
			t.Fatalf("later step: %v", err)
		}
	})

	t.Run("a guarded write names a missing account as not found", func(t *testing.T) {
		missing := uuid.New()
		if err := users.SetTOTPSecret(ctx, missing, "seed"); !st.IsErrNotFound(err) {
			t.Fatalf("SetTOTPSecret = %v, want not found", err)
		}
		if err := users.SetTOTPEnrolled(ctx, missing, "seed", time.Now()); !st.IsErrNotFound(err) {
			t.Fatalf("SetTOTPEnrolled = %v, want not found", err)
		}
		if err := users.ConsumeTOTPStep(ctx, missing, 1); !st.IsErrNotFound(err) {
			t.Fatalf("ConsumeTOTPStep = %v, want not found", err)
		}
	})

	t.Run("rotate-password names an unknown email", func(t *testing.T) {
		if _, err := users.RotatePassword(ctx, "nobody-"+sfx+"@example.test", "x"); !st.IsErrNotFound(err) {
			t.Fatalf("err = %v, want not found", err)
		}
	})
}
