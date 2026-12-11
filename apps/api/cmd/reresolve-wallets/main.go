// Command reresolve-wallets reconciles stored wallets with Privy ownership.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"

	"github.com/League-fun/leaguefun/apps/api/pkg/config"
	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/privy"
	"github.com/League-fun/leaguefun/apps/api/pkg/store"
	gormstore "github.com/League-fun/leaguefun/apps/api/pkg/store/gorm"
	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

const walletPageSize = 100

type bindingRepo interface {
	ListWalletBindings(context.Context, int, int) ([]store.WalletBinding, error)
	CompareAndSwapWalletAddress(context.Context, models.UserID, string, string) (bool, error)
}

type walletResolver interface {
	GetEmbeddedWallets(context.Context, models.UserID) ([]privy.EmbeddedWallet, error)
}

type reconciliationResult struct {
	PrivyUserID models.UserID `json:"privy_user_id"`
	Status      string        `json:"status"`
	OldWallet   string        `json:"old_wallet,omitempty"`
	NewWallet   string        `json:"new_wallet,omitempty"`
	WalletCount int           `json:"wallet_count"`
	Error       string        `json:"error,omitempty"`
}

type reconciliationSummary struct {
	Apply      bool `json:"apply"`
	Scanned    int  `json:"scanned"`
	Candidates int  `json:"candidates"`
	Updated    int  `json:"updated"`
	Anomalies  int  `json:"anomalies"`
	Failures   int  `json:"failures"`
}

func main() {
	apply := flag.Bool("apply", false, "Apply safe changes; default is read-only")
	flag.Parse()

	cfg := config.LoadAPI()
	if cfg.Privy.AppSecret == "" {
		fmt.Fprintln(os.Stderr, "Privy app secret is required")
		os.Exit(1)
	}
	st, err := gormstore.NewStore(cfg.Database.DSN())
	if err == nil {
		_, err = reconcileWallets(
			context.Background(),
			st.User(),
			privy.New(cfg.Privy.AppID, cfg.Privy.AppSecret, nil),
			*apply,
			os.Stdout,
		)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func reconcileWallets(ctx context.Context, repo bindingRepo, resolver walletResolver, apply bool, output io.Writer) (reconciliationSummary, error) {
	encoder := json.NewEncoder(output)
	summary := reconciliationSummary{Apply: apply}
	for offset := 0; ; {
		rows, err := repo.ListWalletBindings(ctx, walletPageSize, offset)
		if err != nil {
			return summary, fmt.Errorf("list wallet bindings at offset %d: %w", offset, err)
		}
		for _, row := range rows {
			summary.Scanned++
			result, failed := reconcileWallet(ctx, repo, resolver, row, apply)
			switch result.Status {
			case "candidate":
				summary.Candidates++
			case "updated":
				summary.Candidates++
				summary.Updated++
			case "no_embedded_wallet", "missing_binding", "foreign_binding":
				summary.Anomalies++
			}
			if failed {
				summary.Failures++
			}
			if err := encoder.Encode(result); err != nil {
				return summary, fmt.Errorf("write reconciliation result: %w", err)
			}
		}
		offset += len(rows)
		if len(rows) < walletPageSize {
			break
		}
	}
	if err := encoder.Encode(struct {
		Summary reconciliationSummary `json:"summary"`
	}{Summary: summary}); err != nil {
		return summary, fmt.Errorf("write reconciliation summary: %w", err)
	}
	if summary.Failures > 0 {
		return summary, fmt.Errorf("%d wallet reconciliation operations failed", summary.Failures)
	}
	return summary, nil
}

func reconcileWallet(ctx context.Context, repo bindingRepo, resolver walletResolver, row store.WalletBinding, apply bool) (reconciliationResult, bool) {
	result := reconciliationResult{PrivyUserID: row.PrivyUserID}
	wallets, err := resolver.GetEmbeddedWallets(ctx, row.PrivyUserID)
	if err != nil {
		if errors.Is(err, privy.ErrNoEmbeddedWallet) {
			result.Status = "no_embedded_wallet"
			return result, false
		}
		result.Status = "resolution_error"
		result.Error = err.Error()
		return result, true
	}

	owned := make(map[string]struct{}, len(wallets))
	for _, embedded := range wallets {
		owned[wallet.Normalize(embedded.Address)] = struct{}{}
	}
	result.WalletCount = len(owned)
	canonical, ok := privy.SelectEmbeddedWallet(wallets)
	if !ok {
		result.Status = "no_embedded_wallet"
		return result, false
	}
	result.NewWallet = canonical.Address
	if row.WalletAddress == nil {
		result.Status = "missing_binding"
		return result, false
	}
	result.OldWallet = *row.WalletAddress
	current := wallet.Normalize(*row.WalletAddress)
	if _, ok := owned[current]; !ok {
		result.Status = "foreign_binding"
		return result, false
	}
	if current == canonical.Address {
		result.Status = "unchanged"
		return result, false
	}
	if len(owned) < 2 {
		result.Status = "foreign_binding"
		return result, false
	}
	if !apply {
		result.Status = "candidate"
		return result, false
	}
	swapped, err := repo.CompareAndSwapWalletAddress(ctx, row.PrivyUserID, *row.WalletAddress, canonical.Address)
	if err != nil {
		result.Status = "update_error"
		result.Error = err.Error()
		return result, true
	}
	if !swapped {
		result.Status = "conflict"
		return result, true
	}
	result.Status = "updated"
	return result, false
}
