package chaindashboard

import (
	"bytes"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEmbeddedBaseManifestsMatchContractDeploymentsBothDirections(t *testing.T) {
	sourceDir := filepath.Join("..", "..", "..", "..", "packages", "contracts", "deployments")
	sourceEntries, err := os.ReadDir(sourceDir)
	if err != nil {
		t.Fatal(err)
	}
	want := map[string][]byte{}
	for _, entry := range sourceEntries {
		name := entry.Name()
		if !strings.HasPrefix(name, "base-") || !strings.HasSuffix(name, ".json") || strings.HasSuffix(name, ".layout.json") {
			continue
		}
		want[name], err = os.ReadFile(filepath.Join(sourceDir, name))
		if err != nil {
			t.Fatal(err)
		}
	}
	embeddedEntries, err := fs.ReadDir(deploymentManifests, "deployments")
	if err != nil {
		t.Fatal(err)
	}
	if len(embeddedEntries) != len(want) {
		t.Fatalf("embedded manifests = %d, source deployments = %d", len(embeddedEntries), len(want))
	}
	for _, entry := range embeddedEntries {
		raw, readErr := deploymentManifests.ReadFile("deployments/" + entry.Name())
		if readErr != nil {
			t.Fatal(readErr)
		}
		source, ok := want[entry.Name()]
		if !ok || !bytes.Equal(raw, source) {
			t.Fatalf("embedded %s is absent from or differs from the contract deployment", entry.Name())
		}
		var header struct {
			Proxy string `json:"proxy"`
		}
		if err := json.Unmarshal(raw, &header); err != nil {
			t.Fatal(err)
		}
		selected, selectErr := BaseDeploymentManifest(header.Proxy)
		if selectErr != nil || !bytes.Equal(selected, raw) {
			t.Fatalf("select proxy %s: %v", header.Proxy, selectErr)
		}
	}
}

func TestBaseDeploymentManifestRejectsUnregisteredProxy(t *testing.T) {
	if _, err := BaseDeploymentManifest("0x0000000000000000000000000000000000000001"); err == nil {
		t.Fatal("unregistered proxy returned a manifest")
	}
}
