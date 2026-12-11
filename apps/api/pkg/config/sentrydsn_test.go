package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestAppConfig_SentryDSNComesFromConfigYAML pins the tier the DSN is read
// from.
//
// It lives in config.yaml, not secrets.yaml, for a reason invisible from the
// Go code alone: secrets.yaml is the ONE payload member deploy-api.yml never
// ships, so a key parked there can only be set by someone with shell access
// on the box, out of reach of everyone who deploys through GitHub.
// config.yaml is shipped every deploy.
//
// A refactor that quietly moves it would not fail any other test — the field
// would simply read empty forever and error tracking would stay dormant,
// silently.
func TestAppConfig_SentryDSNComesFromConfigYAML(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.yaml")
	const dsn = "https://publickey@o1.ingest.de.sentry.io/2"

	// Reuses the package's own valid fixture so this test exercises the real
	// validation path rather than a shape LoadConfig would reject anyway.
	if err := os.WriteFile(path, []byte("sentry_dsn: \""+dsn+"\"\n"+validConfigYAML), 0o600); err != nil {
		t.Fatalf("writing config: %v", err)
	}

	appCfg, _ := LoadConfig("test", path)
	if appCfg.SentryDSN != dsn {
		t.Errorf("SentryDSN = %q, want %q — is it still being read from config.yaml?", appCfg.SentryDSN, dsn)
	}
}

// Absent is a supported state, not a failure: an environment not wired to
// Sentry must deploy and boot exactly as it did before, with errtrack dormant.
func TestAppConfig_SentryDSNAbsentIsEmpty(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.yaml")
	if err := os.WriteFile(path, []byte(validConfigYAML), 0o600); err != nil {
		t.Fatalf("writing config: %v", err)
	}

	appCfg, _ := LoadConfig("test", path)
	if appCfg.SentryDSN != "" {
		t.Errorf("SentryDSN = %q, want empty when the key is absent", appCfg.SentryDSN)
	}
}

// The deploy substitutes into `sentry_dsn: ""` by exact match, so the shipped
// template must keep that exact spelling. A reformat to `sentry_dsn:` or
// single quotes would make the sed a silent no-op and leave every deployment
// dormant with no error — the workflow greps to catch it, and this catches it
// one step earlier, in the tree.
func TestDeployConfigKeepsTheSubstitutableSentryKey(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "deploy", "test", "config.yaml"))
	if err != nil {
		t.Skipf("deploy/test/config.yaml not readable from here (%v)", err)
	}
	if !strings.Contains(string(raw), "\nsentry_dsn: \"\"") {
		t.Error(`deploy/test/config.yaml no longer contains the exact line ` +
			`'sentry_dsn: ""' that .github/workflows/deploy-api.yml substitutes into. ` +
			`Keep that spelling, or update the sed in the workflow to match.`)
	}
}

// deploy-api.yml fills the R2 store by exact match on these three lines, in both
// deploy configs; a reformat would leave settlement files with no off-site copy.
func TestDeployConfigsKeepTheSubstitutableR2Keys(t *testing.T) {
	for _, env := range []string{"test", "prod"} {
		raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "deploy", env, "config.yaml"))
		if err != nil {
			t.Skipf("deploy/%s/config.yaml not readable from here (%v)", env, err)
		}
		for _, line := range []string{"\n    r2_endpoint: \"\"\n", "\n    r2_bucket: \"\"\n", "\n    public_url: \"\"\n"} {
			if !strings.Contains(string(raw), line) {
				t.Errorf("deploy/%s/config.yaml no longer contains the line %q that deploy-api.yml fills", env, strings.TrimSpace(line))
			}
		}
	}
}

// The API deploy fills these settlement placeholders by exact line matches.
func TestDeployConfigsKeepTheSettlementPlaceholders(t *testing.T) {
	for _, env := range []string{"test", "prod"} {
		raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "deploy", env, "config.yaml"))
		if err != nil {
			t.Skipf("deploy/%s/config.yaml not readable from here (%v)", env, err)
		}
		for _, line := range []string{"\n  base_history_from_block: 0\n", "\n  solana: []\n"} {
			if !strings.Contains(string(raw), line) {
				t.Errorf("deploy/%s/config.yaml no longer contains settlement placeholder %q", env, strings.TrimSpace(line))
			}
		}
	}
}

// deploy-api.yml fills the Discord app ID, and the test box's community server
// ID, by exact match on their empty lines. The Privy block also has an app_id,
// so each line must stay unique and inside discord:, or the sed writes the
// wrong key or the deploy stops. Production commits its community server ID.
func TestDeployConfigsKeepTheDiscordPlaceholders(t *testing.T) {
	workflow, err := os.ReadFile(filepath.Join("..", "..", "..", "..", ".github", "workflows", "deploy-api.yml"))
	if err != nil {
		t.Skipf(".github/workflows/deploy-api.yml not readable from here (%v)", err)
	}
	const guildVar = "TEST_DISCORD_COMMUNITY_GUILD_ID"
	if !strings.Contains(string(workflow), guildVar+": ${{ vars."+guildVar+" }}") {
		t.Errorf("deploy-api.yml does not pass the %s repository variable", guildVar)
	}
	t.Run("app_id", func(t *testing.T) {
		checkDiscordPlaceholder(t, string(workflow), `  app_id: ""`, "test", "prod")
	})
	t.Run("community_guild_id", func(t *testing.T) {
		checkDiscordPlaceholder(t, string(workflow), `  community_guild_id: ""`, "test")
		checkDiscordPlaceholder(t, string(workflow), `  community_guild_id: "1501898244110946414"`, "prod")
	})
}

func checkDiscordPlaceholder(t *testing.T, workflow, placeholder string, envs ...string) {
	if strings.HasSuffix(placeholder, `""`) && !strings.Contains(workflow, `grep -q '^`+placeholder+`$' payload/config.yaml`) {
		t.Errorf("deploy-api.yml no longer matches the line %q; update this test with the workflow", placeholder)
	}
	for _, env := range envs {
		raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "deploy", env, "config.yaml"))
		if err != nil {
			t.Skipf("deploy/%s/config.yaml not readable from here (%v)", env, err)
		}
		section, matches := "", 0
		for _, line := range strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n") {
			if line != "" && line[0] != ' ' && line[0] != '#' {
				section = line
			}
			if line != placeholder {
				continue
			}
			matches++
			if section != "discord:" {
				t.Errorf("deploy/%s/config.yaml has %q under %q, want discord:", env, placeholder, section)
			}
		}
		if matches != 1 {
			t.Errorf("deploy/%s/config.yaml has %d lines %q, want exactly 1 for deploy-api.yml to fill", env, matches, placeholder)
		}
	}
}

func TestDeployConfigsKeepTheCloudflareReporterPlaceholders(t *testing.T) {
	placeholders := []string{
		`  cloudflare_account_id: ""`,
		`  cloudflare_site_tag: ""`,
		`  cloudflare_host: ""`,
	}
	for _, env := range []string{"test", "prod"} {
		raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "deploy", env, "config.yaml"))
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n")
		for _, placeholder := range placeholders {
			matches := 0
			for _, line := range lines {
				if line == placeholder {
					matches++
				}
			}
			if matches != 1 {
				t.Errorf("deploy/%s/config.yaml has %d lines %q, want exactly 1", env, matches, placeholder)
			}
		}
	}
}

func TestDeployWorkflowWiresCloudflareReporterConfig(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", ".github", "workflows", "deploy-api.yml"))
	if err != nil {
		t.Fatal(err)
	}
	workflow := string(raw)
	for _, placeholder := range []string{"cloudflare_account_id", "cloudflare_site_tag", "cloudflare_host"} {
		match := `grep -q "^  ${key}: \"\"$" payload/config.yaml`
		if !strings.Contains(workflow, match) || !strings.Contains(workflow, `s|^  `+placeholder+`: \"\"$|  `+placeholder+`:`) {
			t.Errorf("deploy-api.yml does not guard and substitute reporter.%s", placeholder)
		}
	}
	for _, name := range []string{
		"TEST_CLOUDFLARE_ANALYTICS_TOKEN",
		"PROD_CLOUDFLARE_ANALYTICS_TOKEN",
	} {
		if !strings.Contains(workflow, name+": ${{ secrets."+name+" }}") {
			t.Errorf("deploy-api.yml does not pass %s", name)
		}
	}
	if !strings.Contains(workflow, `("cloudflare_analytics_token",   False),`) {
		t.Error("deploy-api.yml does not list cloudflare_analytics_token in KEYS")
	}
	for _, name := range []string{"TEST_CLOUDFLARE_HOST", "PROD_CLOUDFLARE_HOST"} {
		if !strings.Contains(workflow, name+": ${{ vars."+name+" }}") {
			t.Errorf("deploy-api.yml does not pass %s", name)
		}
	}
	if strings.Contains(workflow, "CLOUDFLARE_ZONE_ID") || strings.Contains(workflow, "cloudflare_zone_id") {
		t.Error("deploy-api.yml still wires Cloudflare zone analytics")
	}
	if !strings.Contains(workflow, `host_var="${p}_CLOUDFLARE_HOST"`) ||
		!strings.Contains(workflow, `cloudflare_host: \"${!host_var:-}\"`) {
		t.Error("deploy-api.yml does not select the environment's Cloudflare host")
	}
}
