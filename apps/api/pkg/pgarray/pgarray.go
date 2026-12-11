// Package pgarray encodes and decodes Postgres array columns.
//
// It exists to remove github.com/lib/pq, which govulncheck reports with seven
// reachable advisories and no fixed release. lib/pq was never our driver (GORM
// uses pgx) — the only API we consumed was pq.StringArray. This is that one
// type, implemented against the Postgres array-literal syntax, with the same
// name so call sites change only their import.
package pgarray

import (
	"database/sql/driver"
	"fmt"
	"strconv"
	"strings"
)

// StringArray maps a Go []string onto a Postgres text[] column.
// Drop-in for pq.StringArray: implements driver.Valuer and sql.Scanner.
type StringArray []string

// IntArray maps a Go []int onto a Postgres integer[] column.
type IntArray []int

func (a IntArray) Value() (driver.Value, error) {
	if a == nil {
		return nil, nil
	}
	parts := make([]string, len(a))
	for i, value := range a {
		parts[i] = strconv.Itoa(value)
	}
	return "{" + strings.Join(parts, ",") + "}", nil
}

func (a *IntArray) Scan(src any) error {
	var raw string
	switch value := src.(type) {
	case nil:
		*a = nil
		return nil
	case []byte:
		raw = string(value)
	case string:
		raw = value
	default:
		return fmt.Errorf("pgarray: cannot scan %T into IntArray", src)
	}
	if len(raw) < 2 || raw[0] != '{' || raw[len(raw)-1] != '}' {
		return fmt.Errorf("pgarray: %q is not an array literal", raw)
	}
	if raw == "{}" {
		*a = IntArray{}
		return nil
	}
	parts := strings.Split(raw[1:len(raw)-1], ",")
	out := make(IntArray, len(parts))
	for i, part := range parts {
		value, err := strconv.Atoi(part)
		if err != nil {
			return fmt.Errorf("pgarray: %q is not an integer array: %w", raw, err)
		}
		out[i] = value
	}
	*a = out
	return nil
}

// Value encodes into a Postgres array literal. Every element is quoted, which
// is always valid and removes the "does this need quoting?" analysis entirely.
func (a StringArray) Value() (driver.Value, error) {
	if a == nil {
		return nil, nil
	}
	var b strings.Builder
	b.WriteByte('{')
	for i, s := range a {
		if i > 0 {
			b.WriteByte(',')
		}
		b.WriteByte('"')
		for j := 0; j < len(s); j++ {
			// Inside a quoted element only backslash and double-quote
			// are special; both escape with a backslash.
			if s[j] == '\\' || s[j] == '"' {
				b.WriteByte('\\')
			}
			b.WriteByte(s[j])
		}
		b.WriteByte('"')
	}
	b.WriteByte('}')
	return b.String(), nil
}

// Scan decodes a Postgres array literal. Handles quoted and unquoted
// elements, backslash escapes, and empty arrays. A NULL element is an
// error, matching pq.StringArray — our text[] columns never hold one,
// so seeing it means the query is wrong, not the data.
func (a *StringArray) Scan(src any) error {
	switch v := src.(type) {
	case nil:
		*a = nil
		return nil
	case []byte:
		return a.scan(string(v))
	case string:
		return a.scan(v)
	default:
		return fmt.Errorf("pgarray: cannot scan %T into StringArray", src)
	}
}

func (a *StringArray) scan(s string) error {
	if len(s) < 2 || s[0] != '{' || s[len(s)-1] != '}' {
		return fmt.Errorf("pgarray: %q is not an array literal", s)
	}
	body := s[1 : len(s)-1]
	if body == "" {
		*a = StringArray{}
		return nil
	}

	var out StringArray
	var cur strings.Builder
	quoted := false    // inside a "..." element
	wasQuoted := false // current element used quotes (so "NULL" is the string, not null)
	flush := func() error {
		e := cur.String()
		if !wasQuoted && e == "NULL" {
			return fmt.Errorf("pgarray: NULL element in text[] — column should be non-null")
		}
		out = append(out, e)
		cur.Reset()
		wasQuoted = false
		return nil
	}
	for i := 0; i < len(body); i++ {
		c := body[i]
		switch {
		case quoted:
			switch c {
			case '\\':
				i++
				if i >= len(body) {
					return fmt.Errorf("pgarray: dangling escape in %q", s)
				}
				cur.WriteByte(body[i])
			case '"':
				quoted = false
			default:
				cur.WriteByte(c)
			}
		case c == '"':
			quoted = true
			wasQuoted = true
		case c == ',':
			if err := flush(); err != nil {
				return err
			}
		default:
			cur.WriteByte(c)
		}
	}
	if quoted {
		return fmt.Errorf("pgarray: unterminated quote in %q", s)
	}
	if err := flush(); err != nil {
		return err
	}
	*a = out
	return nil
}
