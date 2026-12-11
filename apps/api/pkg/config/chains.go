package config

import (
	"fmt"
	"net/url"
	"regexp"
	"strings"
)

// ChainDisplay is how pages name one chain and link into its explorer. Key is
// the CAIP-2 chain key (chainidentity.ChainKey). ExplorerTx and ExplorerAddress
// are URL templates with {} where the hash or address goes; empty means no
// explorer link.
type ChainDisplay struct {
	Key             string `yaml:"key"`
	Name            string `yaml:"name"`
	ExplorerTx      string `yaml:"explorer_tx"`
	ExplorerAddress string `yaml:"explorer_address"`
}

var chainKeyPattern = regexp.MustCompile(`^(eip155:[1-9][0-9]*|solana:[1-9A-HJ-NP-Za-km-z]{32})$`)

// parseChains validates config.yaml's chains list: a CAIP-2 key, a name, and
// https templates that hold exactly one {}. Pages render the templates as
// links, so any other scheme could run in an operator's browser.
func parseChains(entries []ChainDisplay) ([]ChainDisplay, error) {
	seen := map[string]bool{}
	chains := make([]ChainDisplay, 0, len(entries))
	for i, entry := range entries {
		entry.Key = strings.TrimSpace(entry.Key)
		entry.Name = strings.TrimSpace(entry.Name)
		if !chainKeyPattern.MatchString(entry.Key) {
			return nil, fmt.Errorf("chains[%d].key %q is not an eip155:<chain id> or solana:<genesis prefix> key", i, entry.Key)
		}
		if seen[entry.Key] {
			return nil, fmt.Errorf("chains[%d].key %q is duplicated", i, entry.Key)
		}
		if entry.Name == "" {
			return nil, fmt.Errorf("chains[%d].name is empty", i)
		}
		for label, template := range map[string]string{"explorer_tx": entry.ExplorerTx, "explorer_address": entry.ExplorerAddress} {
			if template == "" {
				continue
			}
			if strings.Count(template, "{}") != 1 {
				return nil, fmt.Errorf("chains[%d].%s must hold one {}", i, label)
			}
			if !isHTTPSURL(strings.Replace(template, "{}", "x", 1)) {
				return nil, fmt.Errorf("chains[%d].%s must be an https URL", i, label)
			}
		}
		seen[entry.Key] = true
		chains = append(chains, entry)
	}
	return chains, nil
}

func isHTTPSURL(raw string) bool {
	parsed, err := url.Parse(raw)
	return err == nil && parsed.Scheme == "https" && parsed.Host != ""
}
