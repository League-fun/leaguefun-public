package schedule

import "testing"

// The maxima measured on the test server, 2026-09-09.
//
// Telegram Smoke Test is the proof case: it has legacy-prefix rows only, so a
// seed that reads one prefix returns 0 and mints "#1" beside an existing "#92".
// No UNIQUE violation fires, because the full strings differ. That is #217.
func TestSeedNextIndex_ReadsBothNamePrefixes(t *testing.T) {
	s, suffix := censusStore(t)

	for _, tc := range []struct {
		base string
		want int
	}{
		{"Degen Summer", 96},
		{"Moonshot League", 96},
		{"Send It Season", 96},
		{"Free Money", 95},
		{"Telegram Smoke Test", 93},
	} {
		got, err := SeedNextIndex(t.Context(), s, tc.base+suffix)
		if err != nil {
			t.Fatalf("SeedNextIndex(%q): %v", tc.base, err)
		}
		if got != tc.want {
			t.Errorf("SeedNextIndex(%q) = %d, want %d", tc.base, got, tc.want)
		}
	}
}

func TestSeedNextIndex_AnUnknownNameStartsAtOne(t *testing.T) {
	s, suffix := censusStore(t)
	got, err := SeedNextIndex(t.Context(), s, "Flash League"+suffix)
	if err != nil {
		t.Fatalf("SeedNextIndex: %v", err)
	}
	if got != 1 {
		t.Fatalf("SeedNextIndex for a name with no history = %d, want 1", got)
	}
}
