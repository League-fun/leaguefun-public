package config

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"gopkg.in/yaml.v3"

	"github.com/League-fun/leaguefun/apps/api/pkg/wallet"
)

// Each box names its invite shared funders, so the owner's list reaches the
// scheduler by a deploy and not by a hand edit. An address the check could
// not match (not normalized) would silently exempt nobody.
func TestDeployConfigsNameTheInviteSharedFunders(t *testing.T) {
	for _, env := range []string{"test", "prod"} {
		raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "deploy", env, "config.yaml"))
		if err != nil {
			t.Skipf("deploy/%s/config.yaml not readable from here (%v)", env, err)
		}
		var doc struct {
			Invites *struct {
				SharedFunders *[]string `yaml:"shared_funders"`
			} `yaml:"invites"`
		}
		if err := yaml.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("%s: %v", env, err)
		}
		if doc.Invites == nil || doc.Invites.SharedFunders == nil {
			t.Errorf("deploy/%s/config.yaml has no invites.shared_funders", env)
			continue
		}
		for _, a := range *doc.Invites.SharedFunders {
			if wallet.Normalize(a) != a {
				t.Errorf("deploy/%s: shared funder %q is not normalized (want %q)", env, a, wallet.Normalize(a))
			}
		}
	}
}

// Each box names its repost poll interval, and the loader accepts it: a bad
// value would stop the scheduler at boot after the deploy.
func TestDeployConfigsNameTheRepostPollInterval(t *testing.T) {
	want := map[string]time.Duration{"test": time.Hour, "prod": 15 * time.Minute}
	for env, interval := range want {
		path := filepath.Join("..", "..", "..", "..", "deploy", env, "config.yaml")
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Skipf("deploy/%s/config.yaml not readable from here (%v)", env, err)
		}
		var doc struct {
			Repost *repostConfigDoc `yaml:"repost"`
		}
		if err := yaml.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("%s: %v", env, err)
		}
		if doc.Repost == nil || doc.Repost.PollInterval == "" {
			t.Errorf("deploy/%s/config.yaml has no repost.poll_interval", env)
			continue
		}
		if got := loadRepostPollInterval(path, *doc.Repost); got != interval {
			t.Errorf("deploy/%s: repost.poll_interval = %s, want %s", env, got, interval)
		}
	}
}

func TestLoadRepostPollInterval(t *testing.T) {
	for raw, want := range map[string]time.Duration{"": RepostPollTick, "15m": RepostPollTick, "1h": time.Hour, " 30m ": 30 * time.Minute} {
		if got := loadRepostPollInterval("c", repostConfigDoc{PollInterval: raw}); got != want {
			t.Errorf("%q = %s, want %s", raw, got, want)
		}
	}
	for _, bad := range []string{"5m", "20m", "0", "-15m", "hourly"} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%q: no panic", bad)
				}
			}()
			loadRepostPollInterval("c", repostConfigDoc{PollInterval: bad})
		}()
	}
}
