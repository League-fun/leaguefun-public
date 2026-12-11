package main

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"slices"
	"sort"
	"strings"
	"testing"
)

// A route that builds a transaction for the player's wallet to send can make
// the gas sponsor pay, so it carries the sensitive rate limits
// (docs/DECISIONS.md, 2026-11-09). The Solana handlers come from the code, so
// a new handler that builds a Solana transaction joins the list itself.
func TestEveryPlayerTransactionRouteIsRateLimited(t *testing.T) {
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	// The builders, and the wire types a handler could fill by hand.
	solana := handlersReaching(t, "handlers", "solanaTransaction", "solanaInstructionBody", "SolanaTransactionRequest", "SolanaAccountInstruction")
	// exempt lists the handlers that build Solana instructions and keep other
	// limits. Each one must still build them, so a stale entry fails.
	exempt := map[string]string{
		"HandleAdminSponsorLeague": "admin-authenticated, and every call writes admin_audit_log",
		"HandleListSelfClaims":     "a read the wallet page polls; its claims pay out the player's own prize",
		"HandleGetReferralStatus":  "a read the referral page polls; its claim pays out the player's own balance",
	}
	for name := range exempt {
		if !slices.Contains(solana, name) {
			t.Errorf("%s is exempt but builds no Solana instruction; remove it from the list", name)
		}
	}
	for _, want := range []string{"HandleCreateLeague", "HandleJoinLeague", "HandleInitProPurchase", "HandleSolanaWithdraw", "HandleSolanaDeposit"} {
		if !slices.Contains(solana, want) {
			t.Errorf("the call graph lost %s; the search no longer finds the Solana builders", want)
		}
	}
	for _, name := range solana {
		if _, ok := exempt[name]; ok {
			continue
		}
		handler := "app." + name
		found := false
		for _, line := range strings.Split(string(raw), "\n") {
			if !strings.Contains(line, handler+")") || !strings.Contains(line, "router.") {
				continue
			}
			found = true
			if !strings.Contains(line, "rl.PerIP(), mw.Authenticated(), rl.PerUser(middleware.ClassSensitive), "+handler) {
				t.Errorf("%s lacks the sensitive rate limits: %s", handler, strings.TrimSpace(line))
			}
		}
		if !found {
			t.Errorf("%s has no route", handler)
		}
	}
}

// handlersReaching returns the exported Handle methods in dir that use a
// target, directly or through other functions and variables of the package.
func handlersReaching(t *testing.T, dir string, targets ...string) []string {
	t.Helper()
	packages, err := parser.ParseDir(token.NewFileSet(), dir, func(info os.FileInfo) bool {
		return !strings.HasSuffix(info.Name(), "_test.go")
	}, 0)
	if err != nil {
		t.Fatal(err)
	}
	// calls maps each top-level function or variable to the names its body
	// uses, so a package-level func value is a node like a function.
	calls := map[string][]string{}
	record := func(name string, body ast.Node) {
		ast.Inspect(body, func(node ast.Node) bool {
			switch used := node.(type) {
			case *ast.SelectorExpr:
				calls[name] = append(calls[name], used.Sel.Name)
			case *ast.Ident:
				calls[name] = append(calls[name], used.Name)
			}
			return true
		})
	}
	for _, pkg := range packages {
		for _, file := range pkg.Files {
			for _, decl := range file.Decls {
				switch decl := decl.(type) {
				case *ast.FuncDecl:
					if decl.Body != nil {
						record(decl.Name.Name, decl.Body)
					}
				case *ast.GenDecl:
					for _, spec := range decl.Specs {
						if value, ok := spec.(*ast.ValueSpec); ok {
							for _, name := range value.Names {
								for _, v := range value.Values {
									record(name.Name, v)
								}
							}
						}
					}
				}
			}
		}
	}
	reaches := map[string]bool{}
	for _, target := range targets {
		reaches[target] = true
	}
	for changed := true; changed; {
		changed = false
		for caller, callees := range calls {
			if reaches[caller] {
				continue
			}
			for _, callee := range callees {
				if reaches[callee] {
					reaches[caller], changed = true, true
					break
				}
			}
		}
	}
	var handlers []string
	for name := range reaches {
		if strings.HasPrefix(name, "Handle") {
			handlers = append(handlers, name)
		}
	}
	sort.Strings(handlers)
	return handlers
}
