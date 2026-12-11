package pgarray

import (
	"context"
	"database/sql"
	"os"
	"reflect"
	"testing"

	_ "github.com/jackc/pgx/v5/stdlib"
)

// The encode side must produce literals Postgres accepts; the decode side
// must accept what Postgres emits. Postgres emits UNQUOTED elements when no
// special characters are present, so round-tripping our own output is not
// enough — the decode cases below include Postgres-style unquoted forms.

func TestValue(t *testing.T) {
	cases := []struct {
		name string
		in   StringArray
		want string
	}{
		{"nil is SQL NULL", nil, "<nil>"},
		{"empty", StringArray{}, "{}"},
		{"tickers", StringArray{"btc", "eth", "sol"}, `{"btc","eth","sol"}`},
		{"comma inside", StringArray{"a,b"}, `{"a,b"}`},
		{"quote inside", StringArray{`say "hi"`}, `{"say \"hi\""}`},
		{"backslash inside", StringArray{`c:\tmp`}, `{"c:\\tmp"}`},
		{"empty element", StringArray{""}, `{""}`},
		{"literal NULL stays a string", StringArray{"NULL"}, `{"NULL"}`},
		{"braces inside", StringArray{"{x}"}, `{"{x}"}`},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			v, err := c.in.Value()
			if err != nil {
				t.Fatalf("Value: %v", err)
			}
			got := "<nil>"
			if v != nil {
				got = v.(string)
			}
			if got != c.want {
				t.Fatalf("Value = %q, want %q", got, c.want)
			}
		})
	}
}

func TestScan(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want StringArray
	}{
		{"empty", "{}", StringArray{}},
		{"unquoted, as Postgres emits", "{btc,eth,sol}", StringArray{"btc", "eth", "sol"}},
		{"quoted", `{"btc","eth"}`, StringArray{"btc", "eth"}},
		{"mixed", `{btc,"e,th"}`, StringArray{"btc", "e,th"}},
		{"escaped quote", `{"say \"hi\""}`, StringArray{`say "hi"`}},
		{"escaped backslash", `{"c:\\tmp"}`, StringArray{`c:\tmp`}},
		{"empty element", `{""}`, StringArray{""}},
		{"quoted NULL is a string", `{"NULL"}`, StringArray{"NULL"}},
		{"privy DIDs", "{did:privy:cm7u1q8fv0011,did:privy:abc}", StringArray{"did:privy:cm7u1q8fv0011", "did:privy:abc"}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var got StringArray
			if err := got.Scan(c.in); err != nil {
				t.Fatalf("Scan(%q): %v", c.in, err)
			}
			if len(got) != len(c.want) {
				t.Fatalf("Scan(%q) = %#v, want %#v", c.in, got, c.want)
			}
			for i := range got {
				if got[i] != c.want[i] {
					t.Fatalf("Scan(%q)[%d] = %q, want %q", c.in, i, got[i], c.want[i])
				}
			}
		})
	}
}

func TestScanBytesAndNil(t *testing.T) {
	var a StringArray
	if err := a.Scan([]byte(`{x,y}`)); err != nil || len(a) != 2 {
		t.Fatalf("Scan bytes = %#v, %v", a, err)
	}
	if err := a.Scan(nil); err != nil || a != nil {
		t.Fatalf("Scan nil = %#v, %v — want nil slice", a, err)
	}
}

func TestScanErrors(t *testing.T) {
	for name, in := range map[string]string{
		"not an array":       "btc,eth",
		"unterminated quote": `{"btc}`,
		"dangling escape":    `{"btc\`,
		"unquoted null":      "{btc,NULL}",
	} {
		t.Run(name, func(t *testing.T) {
			var a StringArray
			if err := a.Scan(in); err == nil {
				t.Fatalf("Scan(%q) accepted, want error", in)
			}
		})
	}
	var a StringArray
	if err := a.Scan(42); err == nil {
		t.Fatal("Scan(int) accepted, want error")
	}
}

func TestRoundTrip(t *testing.T) {
	nasty := StringArray{"btc", "", `a,b`, `say "hi"`, `c:\tmp`, "NULL", "{x}", "line\nbreak"}
	v, err := nasty.Value()
	if err != nil {
		t.Fatalf("Value: %v", err)
	}
	var back StringArray
	if err := back.Scan(v.(string)); err != nil {
		t.Fatalf("Scan: %v", err)
	}
	if len(back) != len(nasty) {
		t.Fatalf("round trip length %d, want %d", len(back), len(nasty))
	}
	for i := range nasty {
		if back[i] != nasty[i] {
			t.Fatalf("round trip [%d] = %q, want %q", i, back[i], nasty[i])
		}
	}
}

func TestIntArrayRoundTrip(t *testing.T) {
	original := IntArray{5000, 3000, 2000}
	value, err := original.Value()
	if err != nil {
		t.Fatal(err)
	}
	if value != "{5000,3000,2000}" {
		t.Fatalf("Value = %q", value)
	}
	var back IntArray
	if err := back.Scan(value); err != nil {
		t.Fatal(err)
	}
	for i := range original {
		if back[i] != original[i] {
			t.Fatalf("back[%d] = %d, want %d", i, back[i], original[i])
		}
	}
}

func TestIntArrayRoundTripsThroughPostgres(t *testing.T) {
	dsn := os.Getenv("TEST_MIGRATION_DSN")
	if dsn == "" {
		t.Skip("set TEST_MIGRATION_DSN to run the IntArray Postgres test")
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := conn.ExecContext(context.Background(), "CREATE TEMP TABLE int_array_round_trip (value integer[])"); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		in   IntArray
	}{
		{"nil", nil},
		{"empty", IntArray{}},
		{"value", IntArray{5000, 3000, 2000}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var got IntArray
			if err := conn.QueryRowContext(context.Background(),
				"INSERT INTO int_array_round_trip (value) VALUES ($1) RETURNING value", tc.in).Scan(&got); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, tc.in) {
				t.Fatalf("round trip = %#v, want %#v", got, tc.in)
			}
		})
	}
}
