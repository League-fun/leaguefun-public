package main

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
)

const (
	indexZero = "0xffffffffffffffffffffffffffffffffffffffff"
	indexOne  = "0x1111111111111111111111111111111111111111"
)

type fakeBindingRepo struct {
	rows      []store.WalletBinding
	allowSwap bool
	swapErr   error
	swapCalls int
	swapOld   string
	swapNew   string
}

func (r *fakeBindingRepo) ListWalletBindings(_ context.Context, limit, offset int) ([]store.WalletBinding, error) {
	if offset >= len(r.rows) {
		return nil, nil
	}
	end := min(offset+limit, len(r.rows))
	return r.rows[offset:end], nil
}

func (r *fakeBindingRepo) CompareAndSwapWalletAddress(_ context.Context, _ models.UserID, oldWallet, newWallet string) (bool, error) {
	r.swapCalls++
	r.swapOld = oldWallet
	r.swapNew = newWallet
	return r.allowSwap, r.swapErr
}

type fakeWalletResolver struct {
	wallets map[models.UserID][]privy.EmbeddedWallet
	errs    map[models.UserID]error
}

func (r fakeWalletResolver) GetEmbeddedWallets(_ context.Context, userID models.UserID) ([]privy.EmbeddedWallet, error) {
	return r.wallets[userID], r.errs[userID]
}

func intPtr(value int) *int { return &value }

func duplicateWallets() []privy.EmbeddedWallet {
	return []privy.EmbeddedWallet{
		{Address: indexOne, WalletIndex: intPtr(1)},
		{Address: indexZero, WalletIndex: intPtr(0)},
	}
}

func TestReconcileWalletsPreviewDoesNotWrite(t *testing.T) {
	old := indexOne
	repo := &fakeBindingRepo{rows: []store.WalletBinding{{
		PrivyUserID:   "did:privy:duplicate",
		WalletAddress: &old,
	}}}
	resolver := fakeWalletResolver{wallets: map[models.UserID][]privy.EmbeddedWallet{
		"did:privy:duplicate": duplicateWallets(),
	}}
	var output bytes.Buffer

	summary, err := reconcileWallets(context.Background(), repo, resolver, false, &output)
	if err != nil {
		t.Fatalf("reconcileWallets: %v", err)
	}
	if summary.Candidates != 1 || summary.Updated != 0 {
		t.Fatalf("summary = %+v, want one candidate and no update", summary)
	}
	if repo.swapCalls != 0 {
		t.Fatalf("compare-and-swap called %d times in preview", repo.swapCalls)
	}
	if !strings.Contains(output.String(), `"status":"candidate"`) {
		t.Fatalf("output = %s, want candidate status", output.String())
	}
}

func TestReconcileWalletsApplyUsesPreviewedOldValue(t *testing.T) {
	old := indexOne
	repo := &fakeBindingRepo{
		rows: []store.WalletBinding{{
			PrivyUserID:   "did:privy:duplicate",
			WalletAddress: &old,
		}},
		allowSwap: true,
	}
	resolver := fakeWalletResolver{wallets: map[models.UserID][]privy.EmbeddedWallet{
		"did:privy:duplicate": duplicateWallets(),
	}}

	summary, err := reconcileWallets(context.Background(), repo, resolver, true, &bytes.Buffer{})
	if err != nil {
		t.Fatalf("reconcileWallets: %v", err)
	}
	if summary.Updated != 1 || repo.swapCalls != 1 {
		t.Fatalf("summary = %+v, swap calls = %d", summary, repo.swapCalls)
	}
	if repo.swapOld != indexOne || repo.swapNew != indexZero {
		t.Fatalf("swap = %s -> %s, want %s -> %s", repo.swapOld, repo.swapNew, indexOne, indexZero)
	}
}

func TestReconcileWalletsRefusesUnownedStoredAddress(t *testing.T) {
	old := "0x2222222222222222222222222222222222222222"
	repo := &fakeBindingRepo{rows: []store.WalletBinding{{
		PrivyUserID:   "did:privy:foreign",
		WalletAddress: &old,
	}}, allowSwap: true}
	resolver := fakeWalletResolver{wallets: map[models.UserID][]privy.EmbeddedWallet{
		"did:privy:foreign": duplicateWallets(),
	}}

	summary, err := reconcileWallets(context.Background(), repo, resolver, true, &bytes.Buffer{})
	if err != nil {
		t.Fatalf("reconcileWallets: %v", err)
	}
	if summary.Anomalies != 1 || repo.swapCalls != 0 {
		t.Fatalf("summary = %+v, swap calls = %d", summary, repo.swapCalls)
	}
}

func TestReconcileWalletsReportsCompareAndSwapConflict(t *testing.T) {
	old := indexOne
	repo := &fakeBindingRepo{rows: []store.WalletBinding{{
		PrivyUserID:   "did:privy:changed",
		WalletAddress: &old,
	}}}
	resolver := fakeWalletResolver{wallets: map[models.UserID][]privy.EmbeddedWallet{
		"did:privy:changed": duplicateWallets(),
	}}

	summary, err := reconcileWallets(context.Background(), repo, resolver, true, &bytes.Buffer{})
	if err == nil || summary.Failures != 1 {
		t.Fatalf("summary = %+v, err = %v; want one failure", summary, err)
	}
}

func TestReconcileWalletsContinuesAfterResolutionError(t *testing.T) {
	first := indexOne
	second := indexZero
	repo := &fakeBindingRepo{rows: []store.WalletBinding{
		{PrivyUserID: "did:privy:error", WalletAddress: &first},
		{PrivyUserID: "did:privy:ok", WalletAddress: &second},
	}}
	resolver := fakeWalletResolver{
		wallets: map[models.UserID][]privy.EmbeddedWallet{
			"did:privy:ok": duplicateWallets(),
		},
		errs: map[models.UserID]error{
			"did:privy:error": errors.New("temporary failure"),
		},
	}

	summary, err := reconcileWallets(context.Background(), repo, resolver, false, &bytes.Buffer{})
	if err == nil || summary.Scanned != 2 || summary.Failures != 1 {
		t.Fatalf("summary = %+v, err = %v", summary, err)
	}
}
