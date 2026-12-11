package errtrack

import (
	"context"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"
)

// The release reaches a backend event through three files that nothing else
// ties together: the deploy workflow passes a build arg, the Dockerfile turns
// it into an -X link flag, and the linker writes it into a Go variable. Each
// link fails silently. Docker only warns on an unused build arg. The linker
// ignores an -X that names no variable. Every event then has an empty release
// again, and no other test notices. These tests read the real files and fail
// when either side of each link drifts.

const (
	dockerfilePath     = "../../Dockerfile"
	deployAPIPath      = "../../../../.github/workflows/deploy-api.yml"
	deployPagesPath    = "../../../../.github/workflows/deploy-pages.yml"
	sampleReleaseSHA   = "aed0a5513c1e4f2b9d8a7c6b5e4f3a2b1c0d9e8f"
	githubSHAExpansion = "${{ github.sha }}"
)

var (
	linkFlagRE  = regexp.MustCompile(`-X ([^=\s"]+)=\$\{([A-Z_]+)\}`)
	dockerArgRE = regexp.MustCompile(`(?m)^ARG ([A-Z_]+)`)
	buildArgRE  = regexp.MustCompile(`--build-arg ([A-Z_]+)=("[^"]*"|\$\{\{[^}]*\}\}|\S+)`)
	goBuildRE   = regexp.MustCompile(`go build [^&\n]*`)
)

func readRepoFile(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return string(b)
}

// releaseLinkFlag returns the one -X target the Dockerfile sets and the ARG
// whose value it takes.
func releaseLinkFlag(t *testing.T) (symbol, arg string) {
	t.Helper()
	m := linkFlagRE.FindAllStringSubmatch(readRepoFile(t, dockerfilePath), -1)
	if len(m) != 1 {
		t.Fatalf("apps/api/Dockerfile: want exactly one `-X <symbol>=${ARG}` link flag, found %d", len(m))
	}
	return m[0][1], m[0][2]
}

// packageStringVars lists the package-level `var x string` declarations with
// no initializer in this package's non-test files: the only form that -X sets
// for every value.
func packageStringVars(t *testing.T) map[string]bool {
	t.Helper()
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]bool{}
	fset := token.NewFileSet()
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(fset, f, nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", f, err)
		}
		for _, decl := range file.Decls {
			gen, ok := decl.(*ast.GenDecl)
			if !ok || gen.Tok != token.VAR {
				continue
			}
			for _, spec := range gen.Specs {
				vs := spec.(*ast.ValueSpec)
				ident, ok := vs.Type.(*ast.Ident)
				if !ok || ident.Name != "string" || len(vs.Values) != 0 {
					continue
				}
				for _, n := range vs.Names {
					out[n.Name] = true
				}
			}
		}
	}
	return out
}

func TestDockerfileLinkFlagNamesTheReleaseVariable(t *testing.T) {
	symbol, _ := releaseLinkFlag(t)
	pkg := reflect.TypeOf(Options{}).PkgPath()
	name, ok := strings.CutPrefix(symbol, pkg+".")
	if !ok {
		t.Fatalf("Dockerfile -X target %q is not in package %q: the linker would set nothing", symbol, pkg)
	}
	if name != "release" {
		t.Errorf("Dockerfile -X target is %q, but clientOptions reads `release`", symbol)
	}
	if !packageStringVars(t)[name] {
		t.Errorf("package %s has no uninitialized package-level `var %s string`: -X %s would set nothing", pkg, name, symbol)
	}
}

func TestEveryDockerfileGoBuildCarriesTheLinkFlags(t *testing.T) {
	builds := goBuildRE.FindAllString(readRepoFile(t, dockerfilePath), -1)
	if len(builds) == 0 {
		t.Fatal("apps/api/Dockerfile: found no `go build` command")
	}
	for _, b := range builds {
		if !strings.Contains(b, `-ldflags "$LDFLAGS"`) {
			t.Errorf("Dockerfile build has no release link flag, so its events carry no release: %q", b)
		}
	}
}

func TestDeployWorkflowPassesTheReleaseBuildArg(t *testing.T) {
	_, arg := releaseLinkFlag(t)
	dockerfile := readRepoFile(t, dockerfilePath)

	declared := map[string]bool{}
	for _, m := range dockerArgRE.FindAllStringSubmatch(dockerfile, -1) {
		declared[m[1]] = true
	}
	if !declared[arg] {
		t.Errorf("Dockerfile -X reads ${%s}, but the Dockerfile declares no `ARG %s`", arg, arg)
	}

	passed := map[string]string{}
	for _, m := range buildArgRE.FindAllStringSubmatch(readRepoFile(t, deployAPIPath), -1) {
		passed[m[1]] = m[2]
	}
	// Dockerfile to workflow: the release ARG gets the deployed commit.
	if got, ok := passed[arg]; !ok {
		t.Errorf("deploy-api.yml passes no `--build-arg %s`: every backend event ships with no release", arg)
	} else if got != githubSHAExpansion {
		t.Errorf("deploy-api.yml passes %s=%s, want %s: the web release is the commit SHA", arg, got, githubSHAExpansion)
	}
	// Workflow to Dockerfile: Docker only warns about an arg nothing declares.
	for name := range passed {
		if !declared[name] {
			t.Errorf("deploy-api.yml passes --build-arg %s, but apps/api/Dockerfile declares no `ARG %s`", name, name)
		}
	}
}

// The backend and web must report one release for one commit, or Sentry
// cannot put a browser event and its API event in the same release.
func TestWebReleaseIsTheSameCommitSHA(t *testing.T) {
	if !strings.Contains(readRepoFile(t, deployPagesPath), `SENTRY_RELEASE=${GITHUB_SHA}`) {
		t.Errorf("deploy-pages.yml no longer sets SENTRY_RELEASE=${GITHUB_SHA}; the backend release (%s in deploy-api.yml) must change with it", githubSHAExpansion)
	}
}

func setReleaseForTest(t *testing.T, v string) {
	t.Helper()
	prev := release
	release = v
	t.Cleanup(func() { release = prev })
}

// An unstamped build must not invent a release. sentry-go fills an empty
// Release from the environment at Init, so this checks the options, not an
// event.
func TestClientOptions_UnstampedReleaseStaysEmpty(t *testing.T) {
	setReleaseForTest(t, "")
	if got := clientOptions("https://key@localhost/1", "test", "api").Release; got != "" {
		t.Errorf("Release = %q, want empty for an unstamped build", got)
	}
}

func TestStampedReleaseReachesTheEvent(t *testing.T) {
	setReleaseForTest(t, sampleReleaseSHA)
	tr := enableRecording(t)

	CaptureMessage(context.Background(), "release probe", nil)
	Flush(2 * time.Second)

	events := tr.captured()
	if len(events) != 1 {
		t.Fatalf("expected 1 captured event, got %d", len(events))
	}
	if events[0].Release != sampleReleaseSHA {
		t.Errorf("event Release = %q, want %q", events[0].Release, sampleReleaseSHA)
	}
}
