package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/adminauth"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

// hashRecorder keeps the hash each subcommand hands the store. Other methods
// panic through the nil embedded interface.
type hashRecorder struct {
	store.AdminUserRepo
	hash string
}

func (r *hashRecorder) Create(_ context.Context, email, passwordHash string) (models.AdminUser, error) {
	r.hash = passwordHash
	return models.AdminUser{Email: email}, nil
}

func (r *hashRecorder) RotatePassword(_ context.Context, _ string, passwordHash string) (int64, error) {
	r.hash = passwordHash
	return 1, nil
}

type fakeStore struct {
	store.Store
	users *hashRecorder
}

func (f fakeStore) AdminUser() store.AdminUserRepo { return f.users }

// TestPrintedPasswordMatchesStoredHash proves the password an operator reads
// is the one login will accept.
func TestPrintedPasswordMatchesStoredHash(t *testing.T) {
	for _, tc := range []struct {
		name string
		run  func(context.Context, store.Store, io.Writer, string) error
		key  string
	}{
		{"create", runCreate, "initial_password"},
		{"rotate-password", runRotatePassword, "new_password"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			users := &hashRecorder{}
			var out bytes.Buffer
			if err := tc.run(context.Background(), fakeStore{users: users}, &out, "ops@example.com"); err != nil {
				t.Fatalf("%s: %v", tc.name, err)
			}
			var printed map[string]any
			if err := json.Unmarshal(out.Bytes(), &printed); err != nil {
				t.Fatalf("output %q is not JSON: %v", out.String(), err)
			}
			password, _ := printed[tc.key].(string)
			if password == "" {
				t.Fatalf("output %q has no %s", out.String(), tc.key)
			}
			if !adminauth.VerifyPassword(password, users.hash) {
				t.Errorf("printed %s does not verify against the stored hash", tc.key)
			}
		})
	}
}
