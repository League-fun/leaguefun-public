package config

import (
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

// Turbo hashes only the files of apps/api and the root globalDependencies. A
// Go test that reads a file outside apps/api must name it in the inputs of
// apps/api/turbo.json. Otherwise a change to that file alone replays a cached
// PASS, and a signoff can pass a tree whose CI fails.
//
// The test finds each path that an apps/api test builds from string literals,
// resolves it, and checks that the inputs cover each one outside apps/api.

const apiDir = "apps/api"

// Paths that an input cannot or need not cover.
var turboUncoverable = map[string]string{
	"packages/contracts/out": "gitignored forge output; the inputs cover its sources",
	"turbo.json":             "turbo hashes its own config",
}

func TestTurboInputsCoverEveryFileThatAPITestsRead(t *testing.T) {
	repo, err := filepath.Abs(filepath.Join("..", "..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	covers := turboInputs(t, repo)
	read := outsideReads(t, repo)
	if len(read) == 0 {
		t.Fatal("found no read outside apps/api; the scan is broken")
	}
	for _, p := range slices.Sorted(mapKeys(read)) {
		if reason, ok := uncoverable(p); ok {
			t.Logf("skip %s: %s", p, reason)
			continue
		}
		if !covered(p, covers) {
			t.Errorf("%s reads %s, but no input in apps/api/turbo.json or the root globalDependencies covers it", read[p], p)
		}
	}
}

// A task without an input that the test needs would keep its stale hash.
func TestAPITurboTasksShareTheOutsideInputs(t *testing.T) {
	cfg := readTurbo(t, filepath.Join("..", "..", "turbo.json"))
	var want []string
	for _, task := range []string{"check", "test", "test:cov"} {
		inputs := cfg.Tasks[task].Inputs
		if !slices.Contains(inputs, "$TURBO_DEFAULT$") {
			t.Errorf("task %s drops the package's own files: add $TURBO_DEFAULT$", task)
		}
		if want == nil {
			want = inputs
			continue
		}
		if !slices.Equal(inputs, want) {
			t.Errorf("task %s inputs %v differ from check inputs %v", task, inputs, want)
		}
	}
}

type turboConfig struct {
	GlobalDependencies []string `json:"globalDependencies"`
	Tasks              map[string]struct {
		Inputs []string `json:"inputs"`
	} `json:"tasks"`
}

var jsoncComment = regexp.MustCompile(`(?m)^\s*//.*$`)

func readTurbo(t *testing.T, path string) turboConfig {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var cfg turboConfig
	if err := json.Unmarshal(jsoncComment.ReplaceAll(raw, nil), &cfg); err != nil {
		t.Fatalf("%s: %v", path, err)
	}
	return cfg
}

// turboInputs returns repo-relative patterns that an API task hashes.
func turboInputs(t *testing.T, repo string) []string {
	t.Helper()
	root := readTurbo(t, filepath.Join(repo, "turbo.json"))
	api := readTurbo(t, filepath.Join(repo, apiDir, "turbo.json"))
	out := slices.Clone(root.GlobalDependencies)
	for _, in := range api.Tasks["check"].Inputs {
		if p, ok := strings.CutPrefix(in, "$TURBO_ROOT$/"); ok {
			out = append(out, p)
		}
	}
	return out
}

func covered(p string, patterns []string) bool {
	for _, pat := range patterns {
		if pat == p {
			return true
		}
		if dir, ok := strings.CutSuffix(pat, "/**"); ok && (p == dir || strings.HasPrefix(p, dir+"/")) {
			return true
		}
	}
	return false
}

func uncoverable(p string) (string, bool) {
	for dir, reason := range turboUncoverable {
		if p == dir || strings.HasPrefix(p, dir+"/") {
			return reason, true
		}
	}
	return "", false
}

// outsideReads maps each repo-relative path outside apps/api to the first test
// file that names it.
func outsideReads(t *testing.T, repo string) map[string]string {
	t.Helper()
	found := map[string]string{}
	base := filepath.Join(repo, apiDir)
	err := filepath.WalkDir(base, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() && (d.Name() == "node_modules" || d.Name() == "coverage") {
			return filepath.SkipDir
		}
		if d.IsDir() || !strings.HasSuffix(path, "_test.go") {
			return nil
		}
		file, err := parser.ParseFile(token.NewFileSet(), path, nil, 0)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(repo, path)
		for _, p := range pathsIn(file, filepath.Dir(path), repo) {
			if p == "" || p == "." || p == "apps" || p == apiDir || strings.HasPrefix(p, apiDir+"/") {
				continue
			}
			if _, seen := found[p]; !seen {
				found[p] = rel
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return found
}

// pathsIn resolves the literal paths in a file: a string literal that starts
// with "..", and the literal segments of a filepath.Join call. A Join whose
// first argument is not a literal counts when its first literal segment
// names an entry at the repo root, as in filepath.Join(repoRoot(t), "packages").
func pathsIn(file *ast.File, dir, repo string) []string {
	var out []string
	resolve := func(from string, segs []string) {
		abs := filepath.Join(append([]string{from}, segs...)...)
		if rel, err := filepath.Rel(repo, abs); err == nil && !strings.HasPrefix(rel, "..") {
			out = append(out, filepath.ToSlash(rel))
		}
	}
	ast.Inspect(file, func(n ast.Node) bool {
		switch n := n.(type) {
		case *ast.BasicLit:
			if s, ok := literal(n); ok && strings.HasPrefix(s, "../") {
				resolve(dir, strings.Split(s, "/"))
			}
		case *ast.CallExpr:
			if !isFilepathJoin(n) || len(n.Args) == 0 {
				return true
			}
			var segs []string
			start := 0
			if _, ok := literal(n.Args[0]); !ok {
				start = 1
			}
			for _, a := range n.Args[start:] {
				s, ok := literal(a)
				if !ok {
					break
				}
				segs = append(segs, s)
			}
			switch {
			case len(segs) == 0:
			case start == 0 || segs[0] == "..":
				resolve(dir, segs)
			case rootEntry(repo, segs[0]):
				resolve(repo, segs)
			}
			return false
		}
		return true
	})
	return out
}

func literal(e ast.Expr) (string, bool) {
	lit, ok := e.(*ast.BasicLit)
	if !ok || lit.Kind != token.STRING {
		return "", false
	}
	s, err := strconv.Unquote(lit.Value)
	return s, err == nil
}

func isFilepathJoin(c *ast.CallExpr) bool {
	sel, ok := c.Fun.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "Join" {
		return false
	}
	pkg, ok := sel.X.(*ast.Ident)
	return ok && pkg.Name == "filepath"
}

func rootEntry(repo, name string) bool {
	if name == "" || strings.Contains(name, "/") {
		return false
	}
	_, err := os.Stat(filepath.Join(repo, name))
	return err == nil
}

func mapKeys(m map[string]string) func(func(string) bool) {
	return func(yield func(string) bool) {
		for k := range m {
			if !yield(k) {
				return
			}
		}
	}
}
