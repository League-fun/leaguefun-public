// Command adminuser provisions or disables admin accounts through database access.
// The admin panel also supports authenticated provisioning.
//
// Usage:
//
//	adminuser create          --email <email>
//	adminuser rotate-password --email <email>
//	adminuser disable         --email <email>
//
// create inserts a new admin_users row with a generated strong random initial
// password and prints {"email":..., "initial_password":...} to stdout — the
// ONLY time the password is ever visible. It is stored only as an argon2id
// hash. The new admin logs in with it and is forced through TOTP enrollment
// before reaching anything. create refuses an email that admin_users already
// holds, disabled or not.
//
// rotate-password is the recovery for a lost password. It prints a new
// password once, deletes every session of the account, and keeps the TOTP
// enrollment, so the operator needs no rescan. It refuses a disabled account.
//
// disable sets disabled_at: login rejects immediately and existing sessions
// die on their next request (the /admin gate re-checks the user row). It is
// terminal for that email.
//
// Exit codes:
//
//	0 — success
//	1 — store/crypto error (connect, insert, update, hash, read-back)
//	2 — invalid usage (unknown subcommand, missing/invalid --email)
//
// Config is loaded via pkg/config.LoadAPI() — same config/config.yaml +
// config/secrets.yaml contract as the API binary. Missing
// required values panic at startup (same as cmd/influencer).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/League-fun/leaguefun/apps/api/pkg/adminauth"
	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"time"
)

func usage() {
	fmt.Fprintln(os.Stderr, "usage: adminuser <create|rotate-password|disable> --email <email>")
}

func main() {
	if len(os.Args) < 2 {
		usage()
		os.Exit(2)
	}
	sub := os.Args[1]

	fs := flag.NewFlagSet(sub, flag.ExitOnError)
	emailFlag := fs.String("email", "", "admin email address (required)")
	if err := fs.Parse(os.Args[2:]); err != nil {
		os.Exit(2)
	}

	email := strings.ToLower(strings.TrimSpace(*emailFlag))
	if email == "" || !strings.Contains(email, "@") {
		fmt.Fprintln(os.Stderr, "error: --email is required and must look like an email address")
		os.Exit(2)
	}

	var run func(ctx context.Context, st store.Store, out io.Writer, email string) error
	switch sub {
	case "create":
		run = runCreate
	case "rotate-password":
		run = runRotatePassword
	case "disable":
		run = runDisable
	default:
		usage()
		os.Exit(2)
	}

	cfg := config.LoadAPI()
	st, err := gormstore.NewStore(cfg.Database.DSN())
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: failed to connect to database: %v\n", err)
		os.Exit(1)
	}

	if err := run(context.Background(), st, os.Stdout, email); err != nil {
		fmt.Fprintf(os.Stderr, "error: %v\n", err)
		os.Exit(1)
	}
}

func runCreate(ctx context.Context, st store.Store, out io.Writer, email string) error {
	password, err := adminauth.GeneratePassword()
	if err != nil {
		return err
	}
	hash, err := adminauth.HashPassword(password)
	if err != nil {
		return err
	}

	user, err := st.AdminUser().Create(ctx, email, hash)
	if err != nil {
		return fmt.Errorf("create admin user: %w", err)
	}

	// The ONE place the initial password is ever printed. It is not stored in
	// the clear anywhere; hand it to the operator over a secure channel.
	return json.NewEncoder(out).Encode(map[string]any{
		"email":            user.Email,
		"initial_password": password,
		"created_at":       user.CreatedAt,
	})
}

func runRotatePassword(ctx context.Context, st store.Store, out io.Writer, email string) error {
	password, err := adminauth.GeneratePassword()
	if err != nil {
		return err
	}
	hash, err := adminauth.HashPassword(password)
	if err != nil {
		return err
	}
	revoked, err := st.AdminUser().RotatePassword(ctx, email, hash)
	if err != nil {
		if st.IsErrNotFound(err) {
			return fmt.Errorf("no admin user with email %q", email)
		}
		if errors.Is(err, store.ErrAdminDisabled) {
			return fmt.Errorf("admin %q is disabled, and disable is terminal for that email", email)
		}
		return fmt.Errorf("rotate admin password: %w", err)
	}
	return json.NewEncoder(out).Encode(map[string]any{
		"email":            email,
		"new_password":     password,
		"sessions_revoked": revoked,
	})
}

func runDisable(ctx context.Context, st store.Store, out io.Writer, email string) error {
	now := time.Now()
	if err := st.AdminUser().Disable(ctx, email, now); err != nil {
		if st.IsErrNotFound(err) {
			return fmt.Errorf("no admin user with email %q", email)
		}
		return fmt.Errorf("disable admin user: %w", err)
	}
	return json.NewEncoder(out).Encode(map[string]any{
		"email":       email,
		"disabled_at": now,
	})
}
