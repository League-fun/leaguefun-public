package config

import (
	"reflect"
	"testing"
)

// TestParseAdminKeys covers the fail-closed ADMIN_KEYS parser.
// Format: comma-separated "name:key" pairs → map[key]name. Malformed entries
// are skipped individually; the result is always a non-nil map so an
// empty/garbage ADMIN_KEYS grants nobody access.
func TestParseAdminKeys(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want map[string]string
	}{
		{
			name: "well-formed pairs map key->name",
			raw:  "alice:key1,bob:key2",
			want: map[string]string{"key1": "alice", "key2": "bob"},
		},
		{
			name: "empty string -> empty map",
			raw:  "",
			want: map[string]string{},
		},
		{
			name: "whitespace only -> empty map",
			raw:  "   ",
			want: map[string]string{},
		},
		{
			name: "all-malformed -> empty map",
			raw:  "garbage,alsobad,:onlyname",
			want: map[string]string{},
		},
		{
			name: "malformed entries skipped individually",
			raw:  "alice:key1,garbage,:nokey,name:,bob:key2",
			want: map[string]string{"key1": "alice", "key2": "bob"},
		},
		{
			name: "leading/trailing whitespace trimmed on name and key",
			raw:  "  alice : key1 , bob:key2  ",
			want: map[string]string{"key1": "alice", "key2": "bob"},
		},
		{
			name: "duplicate key -> last wins",
			raw:  "alice:dup,bob:dup",
			want: map[string]string{"dup": "bob"},
		},
		{
			name: "duplicate name allowed (names are not keys)",
			raw:  "ops:key1,ops:key2",
			want: map[string]string{"key1": "ops", "key2": "ops"},
		},
		{
			name: "split on first colon keeps a colon-bearing key",
			raw:  "alice:key:with:colons",
			want: map[string]string{"key:with:colons": "alice"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := parseAdminKeys(tc.raw)
			if got == nil {
				t.Fatalf("parseAdminKeys(%q) returned a nil map; must be non-nil (fail-closed)", tc.raw)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("parseAdminKeys(%q) = %#v, want %#v", tc.raw, got, tc.want)
			}
		})
	}
}
