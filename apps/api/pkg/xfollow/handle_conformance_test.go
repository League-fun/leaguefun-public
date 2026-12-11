package xfollow

import (
	"os"
	"strings"
	"testing"
)

// The gate and the site must name one X account. A renamed account would
// otherwise fail every check open while the site's link 404s.
func TestHandleMatchesTheSiteLink(t *testing.T) {
	const path = "../../../web/edge/pageMeta.ts"
	src, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	want := `"https://x.com/` + Handle + `"`
	if !strings.Contains(string(src), want) {
		t.Fatalf("%s does not link %s; change Handle and the site together", path, want)
	}
}
