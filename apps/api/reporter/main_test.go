package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestExtractSecretsModeDoesNotLoadServiceDependencies(t *testing.T) {
	directory := t.TempDir()
	source := filepath.Join(directory, "full.yaml")
	destination := filepath.Join(directory, "reporter", "secrets.yaml")
	if err := os.WriteFile(source, []byte("privy_app_secret: secret\ngateway_rpc_url: https://base.example/rpc\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("APP_CONFIG_PATH", filepath.Join(directory, "missing-config.yaml"))
	t.Setenv("REPORTER_SECRETS_PATH", filepath.Join(directory, "missing-reporter-secrets.yaml"))
	originalArgs := os.Args
	os.Args = []string{"reporter", "--extract-secrets", source, destination}
	t.Cleanup(func() { os.Args = originalArgs })
	if code := run(); code != 0 {
		t.Fatalf("run returned %d", code)
	}
	if _, err := os.Stat(destination); err != nil {
		t.Fatal(err)
	}
}
