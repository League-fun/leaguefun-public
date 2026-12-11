// Command influencer toggles the is_influencer_referrer flag for a user
// via the SSH-only production access path.
//
// Usage:
//
//	influencer --user-id <privy_user_id> --is-influencer <true|false>
//
// On success, prints a JSON object {"user_id":"...","is_influencer":<bool>,
// "referral_code":"..."|null} to stdout and exits 0. On error, prints the
// error message to stderr and exits non-zero.
//
// Exit codes:
//
//	0 — success
//	1 — store error (SetInfluencerFlag failed, or read-back failed)
//	2 — invalid flags (missing --user-id, or --is-influencer not explicitly set)
//
// Run from a host with access to the same database the API service uses.
// Config is loaded via pkg/config.LoadAPI() — same config/config.yaml +
// config/secrets.yaml contract as the API binary. Missing required values
// panic at startup.
//
// This is the production access path. Dev/test parallel is
// POST /dev/referrals/influencer (handlers/referral.go, gated by cfg.DevAPI).
// NO production HTTP route ships.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
)

func main() {
	userIDFlag := flag.String("user-id", "", "Privy user ID to flip the influencer flag for (required)")
	isInfluencerFlag := flag.Bool("is-influencer", false, "Target value for is_influencer_referrer (must be set explicitly)")
	flag.Parse()

	// Track whether --is-influencer was explicitly passed. flag.Bool
	// defaults to false, so we can't distinguish "absent" from "explicitly
	// false" by value alone. Use flag.Visit to walk the actually-set flags.
	isInfluencerSet := false
	flag.Visit(func(f *flag.Flag) {
		if f.Name == "is-influencer" {
			isInfluencerSet = true
		}
	})

	if *userIDFlag == "" {
		fmt.Fprintln(os.Stderr, "error: --user-id is required")
		os.Exit(2)
	}
	if !isInfluencerSet {
		fmt.Fprintln(os.Stderr, "error: --is-influencer must be set explicitly (true or false)")
		os.Exit(2)
	}

	cfg := config.LoadAPI()
	store, err := gormstore.NewStore(cfg.Database.DSN())
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: failed to connect to database: %v\n", err)
		os.Exit(1)
	}

	ctx := context.Background()
	userID := models.UserID(*userIDFlag)

	if err := store.Referral().SetInfluencerFlag(ctx, userID, *isInfluencerFlag); err != nil {
		fmt.Fprintf(os.Stderr, "error: SetInfluencerFlag failed: %v\n", err)
		os.Exit(1)
	}

	// Read back the user row to surface the (possibly newly-generated)
	// referral_code in the success JSON. SetInfluencerFlag's contract:
	// flipping ON generates a code if missing; flipping OFF preserves the
	// existing code. The read-back is the simplest way to learn the post-
	// state code for the operator.
	user, err := store.User().GetByPrivyID(ctx, userID)
	if err != nil {
		fmt.Fprintf(os.Stderr, "error: post-update GetByPrivyID failed: %v\n", err)
		os.Exit(1)
	}

	out := map[string]any{
		"user_id":       string(user.PrivyUserID),
		"is_influencer": *isInfluencerFlag,
		"referral_code": user.ReferralCode, // *string — encodes as null when nil
	}
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		fmt.Fprintf(os.Stderr, "error: json encode failed: %v\n", err)
		os.Exit(1)
	}
}
