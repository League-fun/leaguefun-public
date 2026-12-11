package handlers

import "testing"

func TestEntryCodeMatches(t *testing.T) {
	tests := []struct {
		supplied string
		actual   string
	}{
		{supplied: "ABCD12", actual: "ABCD12"},
		{supplied: "ABCD12", actual: "ABCD99"},
		{supplied: "abcd12", actual: "ABCD12"},
		{supplied: "", actual: "ABCD12"},
		{supplied: "", actual: ""},
		{supplied: "ABCD1", actual: "ABCD12"},
		{supplied: "ABCD123", actual: "ABCD12"},
	}
	for _, tc := range tests {
		if got, want := entryCodeMatches(tc.supplied, tc.actual), tc.supplied == tc.actual; got != want {
			t.Errorf("entryCodeMatches(%q, %q) = %v, want %v", tc.supplied, tc.actual, got, want)
		}
	}
}
