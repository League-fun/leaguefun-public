package store

import (
	"errors"

	"github.com/jackc/pgerrcode"
	"github.com/jackc/pgx/v5/pgconn"
)

// IsUniqueViolation reports whether err is, or wraps, a Postgres
// unique-constraint violation (SQLSTATE 23505). It is the single place the
// pgconn/pgerrcode unwrap lives, so no caller re-implements the errors.As plus
// code compare.
func IsUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == pgerrcode.UniqueViolation
}

// ErrAdminDisabled is returned by AdminUserRepo.RotatePassword for a disabled
// admin. Login refuses that account whatever its password, so a new one would
// recover nothing.
var ErrAdminDisabled = errors.New("admin account is disabled")

// ErrAdminTOTPEnrollmentChanged is returned by SetTOTPSecret and
// SetTOTPEnrolled when the account enrolled, or its pending seed changed,
// after the caller read it.
var ErrAdminTOTPEnrollmentChanged = errors.New("admin TOTP enrollment changed")

// ErrAdminTOTPStepUsed is returned by ConsumeTOTPStep when the account has
// already accepted a code for that step or a later one.
var ErrAdminTOTPStepUsed = errors.New("admin TOTP step already used")
// IsUniqueViolationOn reports a unique violation from one named constraint or index.
func IsUniqueViolationOn(err error, name string) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == pgerrcode.UniqueViolation && pgErr.ConstraintName == name
}

// ErrSelfReferral is returned by UserRepo.Create and ReferralRepo.SetReferrer when the referrer_user_id ==
// privy_user_id CHECK constraint trips, detected via pgErr.Code ==
// pgerrcode.CheckViolation. The constraint is the single source of truth; there is
// no Go-side duplicate of the rule.
var ErrSelfReferral = errors.New("self-referral is not allowed")

// ErrReferrerAlreadySet is returned by ReferralRepo.SetReferrer when the player
// already has a referrer.
var ErrReferrerAlreadySet = errors.New("referrer already set")

// ErrCodeGenerationExhausted is returned by the referral code-generation path
// after 5 UNIQUE-collision retries. With Crockford-32 at length 8 (about 1.1e12
// keys) it is unreachable in normal operation.
var ErrCodeGenerationExhausted = errors.New("referral code generation exhausted retries")

// ErrProPurchasePendingExists is returned by ProPurchaseRepo.CreatePending when
// a pending_pro_purchases row already exists for the wallet (the unique index on
// LOWER(wallet_address) tripped). The HTTP handler surfaces it as 409
// pending_purchase_exists.
var ErrProPurchasePendingExists = errors.New("pending pro purchase already exists for this wallet")

// ProCodeRepo.Redeem and Revoke refuse a code with one of these.
var (
	ErrProCodeNotFound     = errors.New("pro code not found")
	ErrProCodeRedeemed     = errors.New("pro code already redeemed")
	ErrProCodeRevoked      = errors.New("pro code revoked")
	ErrProCodeUserRedeemed = errors.New("user already redeemed a pro code")
)
