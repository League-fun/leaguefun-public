package config

import (
	"fmt"
	"strings"
	"testing"
)

func TestDatabase_DSN_IncludesSslmode(t *testing.T) {
	// Default: no SSLMode set -> sslmode=disable.
	d := Database{Host: "db", User: "root"}
	dsn := d.DSN()
	if !strings.Contains(dsn, "sslmode=disable") {
		t.Fatalf("expected default DSN to contain sslmode=disable, got %q", dsn)
	}

	// Override via SSLMode field -> sslmode=require, no leftover disable.
	d.SSLMode = "require"
	dsn = d.DSN()
	if !strings.Contains(dsn, "sslmode=require") {
		t.Fatalf("expected DSN to contain sslmode=require, got %q", dsn)
	}
	if strings.Contains(dsn, "sslmode=disable") {
		t.Fatalf("expected override to replace default, got %q", dsn)
	}
}

func TestDatabase_PostgresURL_IncludesSslmode(t *testing.T) {
	// Default: no SSLMode set -> sslmode=disable query param.
	d := Database{Host: "db", User: "root"}
	url := d.PostgresURL()
	if !strings.Contains(url, "sslmode=disable") {
		t.Fatalf("expected default PostgresURL to contain sslmode=disable, got %q", url)
	}

	// Override via SSLMode field.
	d.SSLMode = "require"
	url = d.PostgresURL()
	if !strings.Contains(url, "sslmode=require") {
		t.Fatalf("expected PostgresURL to contain sslmode=require, got %q", url)
	}
	if strings.Contains(url, "sslmode=disable") {
		t.Fatalf("expected override to replace default, got %q", url)
	}
}

// TestDatabase_DSN_OmitsEmptyDbname documents the intentional behavior that an
// empty Name produces no dbname= token (libpq defaults dbname to user). The
// sslmode addition must not regress this.
func TestDatabase_DSN_OmitsEmptyDbname(t *testing.T) {
	d := Database{Host: "db", User: "root"}
	dsn := d.DSN()
	if strings.Contains(dsn, "dbname=") {
		t.Fatalf("expected no dbname= token for empty Name, got %q", dsn)
	}
}

// TestLoadGateway_ConfirmationBlocks documents the reorg-gate depth parsing:
// unset → safe default 5, "0" → gate disabled, a valid integer overrides, and a
// malformed value falls back to the default rather than silently disabling the
// gate. GATEWAY_CONFIRMATION_BLOCKS is compose-internal operational tuning, so
// it is a plain os.Getenv read; everything else loadGateway needs comes from
// its secrets/contractAddress/voucherValiditySeconds parameters.
func TestLoadGateway_ConfirmationBlocks(t *testing.T) {
	secrets := SecretsConfig{GatewayRPCURL: "http://localhost:8545"}

	cases := []struct {
		name string
		set  bool
		val  string
		want uint64
	}{
		{"unset defaults to 5", false, "", 5},
		{"zero disables gate", true, "0", 0},
		{"explicit override", true, "12", 12},
		{"malformed keeps default", true, "not-a-number", 5},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.set {
				t.Setenv("GATEWAY_CONFIRMATION_BLOCKS", tc.val)
			} else {
				// Ensure no ambient value leaks in from a prior subtest.
				t.Setenv("GATEWAY_CONFIRMATION_BLOCKS", "")
			}
			gw := loadGateway(secrets, "0xabc", nil, 0)
			if gw.ConfirmationBlocks != tc.want {
				t.Fatalf("ConfirmationBlocks = %d, want %d", gw.ConfirmationBlocks, tc.want)
			}
		})
	}
}

// TestNormalizePreviousGatewayAddresses covers the retired-proxy lineage validation.
// Both panic cases matter more than they look: a typo'd address would silently never
// match (leaving the reconcile alarm screaming forever), and the CURRENT proxy
// appearing in the retired list would move every wallet into the "stranded, not
// drift" bucket and permanently MUTE the only alarm guarding real money. Boot-time
// config must fail closed on both.
func TestNormalizePreviousGatewayAddresses(t *testing.T) {
	const current = "0xbe655B4a422a48D9ddE3c78508540B9DbaAd27D7"
	const retiredA = "0x9eb13b37a67A922A804539e56E712F739Bc88bfC"
	const retiredB = "0xc5a4a9E86670e4D3b03e030a6247E16015b26B86"

	t.Run("nil and empty yield nil", func(t *testing.T) {
		if got := normalizePreviousGatewayAddresses(current, nil); got != nil {
			t.Errorf("nil input -> %v, want nil", got)
		}
		if got := normalizePreviousGatewayAddresses(current, []string{}); got != nil {
			t.Errorf("empty input -> %v, want nil", got)
		}
		if got := normalizePreviousGatewayAddresses(current, []string{"", "   "}); got != nil {
			t.Errorf("all-blank input -> %v, want nil", got)
		}
	})

	t.Run("lowercases trims dedupes and preserves order", func(t *testing.T) {
		got := normalizePreviousGatewayAddresses(current, []string{
			"  " + retiredA + "  ",
			retiredB,
			strings.ToUpper("0X") + retiredA[2:], // same address, different case
		})
		want := []string{strings.ToLower(retiredA), strings.ToLower(retiredB)}
		if len(got) != len(want) {
			t.Fatalf("got %v, want %v", got, want)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("got %v, want %v", got, want)
			}
		}
	})

	t.Run("malformed address panics", func(t *testing.T) {
		defer func() {
			r := recover()
			if r == nil {
				t.Fatalf("a malformed retired address must panic at boot, not be silently ignored")
			}
			if !strings.Contains(fmt.Sprint(r), "not a valid hex address") {
				t.Errorf("panic message unhelpful: %v", r)
			}
		}()
		normalizePreviousGatewayAddresses(current, []string{"0xnope"})
	})

	t.Run("current gateway in retired list panics", func(t *testing.T) {
		defer func() {
			r := recover()
			if r == nil {
				t.Fatalf("listing the CURRENT gateway as retired must panic — it would mute the claimable-drift alarm")
			}
			if !strings.Contains(fmt.Sprint(r), "is the CURRENT gateway_contract_address") {
				t.Errorf("panic message unhelpful: %v", r)
			}
		}()
		// Different casing must still be caught.
		normalizePreviousGatewayAddresses(current, []string{strings.ToLower(current)})
	})
}

// TestLoadGateway_PreviousContractAddresses pins the plumbing: the raw config list
// reaches Gateway.PreviousContractAddresses normalized, and an absent key leaves
// it nil (the default).
func TestLoadGateway_PreviousContractAddresses(t *testing.T) {
	t.Setenv("GATEWAY_CONFIRMATION_BLOCKS", "")
	secrets := SecretsConfig{GatewayRPCURL: "http://localhost:8545"}

	gw := loadGateway(secrets, "0xbe655B4a422a48D9ddE3c78508540B9DbaAd27D7",
		[]string{"0x9eb13b37a67A922A804539e56E712F739Bc88bfC"}, 0)
	if len(gw.PreviousContractAddresses) != 1 ||
		gw.PreviousContractAddresses[0] != "0x9eb13b37a67a922a804539e56e712f739bc88bfc" {
		t.Fatalf("PreviousContractAddresses = %v, want one lowercased entry", gw.PreviousContractAddresses)
	}

	gw = loadGateway(secrets, "0xbe655B4a422a48D9ddE3c78508540B9DbaAd27D7", nil, 0)
	if gw.PreviousContractAddresses != nil {
		t.Fatalf("absent key must leave PreviousContractAddresses nil, got %v", gw.PreviousContractAddresses)
	}
}
