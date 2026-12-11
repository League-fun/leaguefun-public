package models

import (
	"time"

	"github.com/google/uuid"
)

// AdminUser is one human operator of the admin panel (admin.league.fun).
// It is deliberately DECOUPLED from the users table and from Privy: admin
// identity is an email + argon2id password hash + mandatory TOTP, managed via
// cmd/adminuser or the authenticated admin panel — never public signup.
//
// PasswordHash is a PHC-encoded argon2id string (pkg/adminauth) — never the
// password, never reversible. TOTPSecretEnc is the base32 TOTP seed encrypted
// with AES-256-GCM under the admin_totp_enc_key secret (pkg/adminauth), so a
// database dump alone cannot mint valid codes. TOTPSecretEnc is set at enroll
// time; TOTPEnrolledAt flips non-nil only after the operator proves possession
// by submitting a valid code (activate). DisabledAt non-nil disables the
// account everywhere immediately: login rejects, and the session middleware
// re-checks it on every request.
type AdminUser struct {
	ID             uuid.UUID  `gorm:"column:id;primaryKey;type:uuid;default:gen_random_uuid()"`
	Email          string     `gorm:"column:email;not null;uniqueIndex"`
	PasswordHash   string     `gorm:"column:password_hash;not null"`
	TOTPSecretEnc  *string    `gorm:"column:totp_secret_enc"`
	TOTPEnrolledAt *time.Time `gorm:"column:totp_enrolled_at"`
	// TOTPLastStep is the last TOTP step this account accepted. A code for it or
	// an earlier step is refused, so a code works once.
	TOTPLastStep *int64     `gorm:"column:totp_last_step"`
	CreatedAt    time.Time  `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
	DisabledAt   *time.Time `gorm:"column:disabled_at"`
	// Sessions created at or before PasswordRotatedAt are refused.
	PasswordRotatedAt *time.Time `gorm:"column:password_rotated_at"`
}

func (AdminUser) TableName() string {
	return "admin_users"
}

// AdminSession is one browser session on the admin panel. The primary key is
// NOT the cookie value: the cookie carries an opaque 256-bit random token, and
// only its SHA-256 hash is stored here (TokenHash), so a database dump cannot
// be replayed as a cookie.
//
// TOTPVerified is the second factor's state: a session is created false at
// password login and flips true only after a valid TOTP code (verify, or the
// first activate). The /admin gate requires TOTPVerified AND the user being
// enrolled AND not disabled AND ExpiresAt in the future — anything less only
// reaches the /admin/auth/* endpoints needed to finish authenticating.
//
// No FK to admin_users on purpose (mirrors AdminAuditLog): admin_users rows
// are disabled, never deleted, and the middleware re-reads the user row on
// every request anyway.
type AdminSession struct {
	TokenHash    string    `gorm:"column:token_hash;primaryKey"`
	AdminUserID  uuid.UUID `gorm:"column:admin_user_id;type:uuid;not null;index"`
	CreatedAt    time.Time `gorm:"column:created_at;not null;default:CURRENT_TIMESTAMP"`
	ExpiresAt    time.Time `gorm:"column:expires_at;not null"`
	CreatedIP    string    `gorm:"column:created_ip;not null"`
	TOTPVerified bool      `gorm:"column:totp_verified;not null;default:false"`
}

func (AdminSession) TableName() string {
	return "admin_sessions"
}
