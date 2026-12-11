package chaindashboard

import (
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"strings"
)

//go:embed deployments/base-*.json
var deploymentManifests embed.FS

// BaseDeploymentManifest returns the committed manifest shipped in the API binary.
func BaseDeploymentManifest(proxy string) ([]byte, error) {
	entries, err := fs.ReadDir(deploymentManifests, "deployments")
	if err != nil {
		return nil, fmt.Errorf("read embedded deployments: %w", err)
	}
	for _, entry := range entries {
		raw, readErr := deploymentManifests.ReadFile("deployments/" + entry.Name())
		if readErr != nil {
			return nil, fmt.Errorf("read embedded deployment %s: %w", entry.Name(), readErr)
		}
		var manifest struct {
			Proxy string `json:"proxy"`
		}
		if err := json.Unmarshal(raw, &manifest); err != nil {
			return nil, fmt.Errorf("parse embedded deployment %s: %w", entry.Name(), err)
		}
		if strings.EqualFold(manifest.Proxy, proxy) {
			return raw, nil
		}
	}
	return nil, fmt.Errorf("no committed Base deployment manifest for proxy %s", proxy)
}
