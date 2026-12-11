package quests

import (
	"os"
	"strconv"
	"strings"
	"testing"
)

// The profile quest pays for an icon other than the one every account
// registers with. If the web changes its default icon and this does not,
// every new account completes the quest at sign-up.
func TestDefaultPfpIndexMatchesSignup(t *testing.T) {
	const path = "../../../../packages/core/src/signup.ts"
	src, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	want := "export const DEFAULT_PFP_INDEX = " + strconv.Itoa(DefaultPfpIndex) + ";"
	if !strings.Contains(string(src), want) {
		t.Fatalf("%s does not declare %q; change DefaultPfpIndex and signup.ts together", path, want)
	}
}
