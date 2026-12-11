package handlers

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"testing"
)

// The web client treats an unknown refusal code as a generic error, so a code
// the API adds without core loses its remedy panel. The test fails on drift in
// either direction.
func TestEveryRefusalCodeIsAJoinRefusalInCore(t *testing.T) {
	file, err := parser.ParseFile(token.NewFileSet(), "eligibility.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	var api []string
	for _, decl := range file.Decls {
		gen, ok := decl.(*ast.GenDecl)
		if !ok || gen.Tok != token.CONST {
			continue
		}
		for _, spec := range gen.Specs {
			value := spec.(*ast.ValueSpec)
			if ident, ok := value.Type.(*ast.Ident); !ok || ident.Name != "Refusal" {
				continue
			}
			for _, v := range value.Values {
				code, err := strconv.Unquote(v.(*ast.BasicLit).Value)
				if err != nil {
					t.Fatal(err)
				}
				api = append(api, code)
			}
		}
	}

	source, err := os.ReadFile("../../../../packages/core/src/eligibility.ts")
	if err != nil {
		t.Fatal(err)
	}
	list := regexp.MustCompile(`(?s)const JOIN_REFUSALS[^=]*=\s*\[(.*?)\]`).FindSubmatch(source)
	if list == nil {
		t.Fatal("JOIN_REFUSALS not found in packages/core/src/eligibility.ts")
	}
	var core []string
	for _, m := range regexp.MustCompile(`"([a-z_]+)"`).FindAllSubmatch(list[1], -1) {
		core = append(core, string(m[1]))
	}

	sort.Strings(api)
	sort.Strings(core)
	if len(api) == 0 || !slices.Equal(api, core) {
		t.Fatalf("API refusals %v != core JOIN_REFUSALS %v", api, core)
	}
}
