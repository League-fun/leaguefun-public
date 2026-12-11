package errtrack

import (
	"fmt"
	"regexp"
	"strings"
	"sync"

	sentry "github.com/getsentry/sentry-go"
)

// ---------------------------------------------------------------------------
// What this file redacts, and — just as importantly — what it deliberately does
// not.
//
// Every event that reaches Scrub is about to leave the process for a third
// party. The structured JSON logs (which this package never touches) stay the
// authoritative, unredacted record for on-call debugging, so when a rule is a
// judgement call the tie breaks toward redacting.
//
// REDACTED
//   - Authorization headers and any bearer token (Privy user JWTs, ADMIN_KEYS
//     machine keys).
//   - JWTs anywhere — message text, exception value, stack-frame vars.
//   - Session cookies, `lf_admin_session` above all (api/handlers/admin_auth.go),
//     plus anything shaped like `<something>token|secret|key|session=<value>`.
//   - TOTP material: the `otpauth://` enrolment URI (which carries BOTH the
//     base32 seed and the admin's email as its label), bare base32 seeds, and
//     6-digit verification codes.
//   - Email addresses. Admin identities per the brief; Privy email logins are
//     user PII under the same standard.
//   - Postgres DSNs and libpq keyword strings (gorm/pgx errors embed them).
//   - URL query strings, which are where tokens and codes end up in practice.
//   - League entry codes (`/by-code/<code>`) — shareable join credentials.
//   - Every literal secret loaded from secrets.yaml, via RegisterSecrets.
//
// KEPT ON PURPOSE — this is the debugging value, and the reason to run error
// tracking at all:
//   - Wallet addresses (`0x` + 40 hex). Pseudonymous, public on Base, and the
//     single most useful key for tracing a failed join or a stuck claim;
//     redacting them makes events nearly useless for the on-chain paths.
//   - Privy DIDs (`did:privy:...`). Identity in this system IS the DID (root
//     CLAUDE.md invariant 1). An event you cannot tie to a user is an event you
//     cannot action. Pseudonymous — it is not an email, a name, or a wallet.
//   - Transaction hashes and other 64+-hex runs. The indexer keys every event
//     by `txHash|logIndex`, so redacting hashes to catch the signer private key
//     would blind exactly the code most worth instrumenting. The signer key is
//     instead caught exactly, as a registered literal (RegisterSecrets, with
//     the 0x-stripped form too): the process holds no private key that did not
//     come from secrets.yaml.
//   - UUIDs (league / pending-league ids) and integer amounts. Not PII;
//     atomic-USDC amounts and block numbers are load-bearing debugging context.
//
// Order in the table below matters. Where two rules can match overlapping text,
// the more specific one runs first so a partial match can never strand a
// fragment of a secret in plain text. Per-rule notes call out the pairs that
// actually interact.
// ---------------------------------------------------------------------------

type redaction struct {
	re   *regexp.Regexp
	repl string
}

// redactions is compiled once at package init — never per event.
var redactions = []redaction{
	// TOTP enrolment URI. FIRST among the shape rules: an otpauth URI contains
	// a base32 seed AND an email label, so letting the seed or email rule chew
	// it first would leave the rest of the URI (issuer, account) behind.
	{regexp.MustCompile(`(?i)otpauth://\S+`), "[OTPAUTH_URI]"},

	// Authorization headers. Runs before the JWT rule so the common
	// "Bearer eyJ..." collapses to one clean token rather than
	// "Bearer [JWT]", and so it also catches bearer credentials that are NOT
	// JWTs — an ADMIN_KEYS machine key is an opaque string.
	{regexp.MustCompile(`(?i)bearer\s+[A-Za-z0-9\-._~+/]+=*`), "Bearer [REDACTED]"},

	// Privy JWTs standing alone (a cookie value, a log line, a struct field).
	// "eyJ" is base64 for the `{"` that opens every JWT header.
	{regexp.MustCompile(`eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`), "[JWT]"},

	// Cookie values and token-ish assignments, by NAME rather than by value
	// shape: `lf_admin_session=...` (the admin session cookie), Privy's
	// `privy-token=` / `privy-refresh-token=`, plus any `*token|secret|key|
	// session*=<value>` pair that shows up in a header dump, a DSN, or a query
	// string. Value-shape rules cannot catch an opaque session token; this one
	// does not need to know what the value looks like.
	//
	// The 8-char floor keeps it off short config echoes (`sort_key=id`). It can
	// over-match a harmless `cache_key=leaderboard_v2`; redacting that costs
	// nothing.
	{regexp.MustCompile(`(?i)\b([A-Za-z0-9_.\-]*(?:session|token|secret|key)[A-Za-z0-9_.\-]*)=([^;,&\s"'` + "`" + `]{8,})`), "$1=[REDACTED]"},

	// Bare TOTP seeds: base32 (RFC 4648, uppercase A-Z + 2-7). pquerna/otp
	// emits 32 chars for a 20-byte seed.
	//
	// Cannot collide with on-chain hex in practice, and there are tests
	// pinning that: go-ethereum renders hashes lowercase (common.Hash.Hex())
	// and addresses in mixed-case EIP-55, while this rule requires an unbroken
	// uppercase run. Go SCREAMING_CASE identifiers are safe too — `_` is not in
	// the class, so DEFAULT_ADMIN_ROLE splits into runs far under 16.
	{regexp.MustCompile(`\b[A-Z2-7]{16,}={0,6}\b`), "[TOTP_SECRET]"},

	// 6-digit TOTP verification codes, keyed off the field name that carries
	// them (`{"code":"123456"}` — see api/handlers/admin_auth.go's activate and
	// verify handlers). A bare 6-digit number is left alone: unlabelled it is
	// far more likely to be a block height or an amount.
	{regexp.MustCompile(`(?i)\b(code|totp|otp)("?\s*[:=]\s*"?)\d{6}\b`), "${1}${2}[TOTP_CODE]"},

	// Email addresses: admin logins (docs/ADMIN_AUTH.md) and Privy email
	// identities.
	{regexp.MustCompile(`[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}`), "[EMAIL]"},

	// Postgres connection strings. pkg/config.Database.PostgresURL() (pgnotify)
	// produces the URL form; DSN() (gorm/pgx) produces the libpq keyword form,
	// and both surface verbatim in driver errors.
	{regexp.MustCompile(`(?i)postgres(ql)?://\S+`), "[DB_DSN]"},
	{regexp.MustCompile(`(?i)\b(password|dbname|user)=[^\s"'` + "`" + `]+`), "[DB_DSN]"},

	// Query strings, host and path preserved. Production RPC URLs and OAuth-ish
	// callbacks put credentials here; the path is what an operator actually
	// needs to read. Scoped to real URLs so ordinary prose containing "?" is
	// untouched.
	{regexp.MustCompile(`(?i)((?:https?|wss?)://[^\s"'` + "`" + `?]*)\?[^\s"'` + "`" + `]*`), "$1?[QUERY]"},

	// League entry codes — shareable join credentials, not identifiers.
	//
	// The leading [^:...] is load-bearing: gin's route template for this
	// endpoint is "/leagues/by-code/:code", and api/middleware/errors.go sends
	// that template as the `path` tag. Matching only a segment that does not
	// start with ":" redacts real codes and leaves the template intact. (RE2 has
	// no lookahead, hence the character-class form.)
	{regexp.MustCompile(`(?i)/by-code/[^:/\s"'` + "`" + `?][^/\s"'` + "`" + `?]*`), "/by-code/[REDACTED]"},
}

// dropKeyRe matches map keys whose VALUE is dropped wholesale rather than
// string-scrubbed, wherever the key appears in Contexts, breadcrumb Data, or a
// stack frame's Vars. A value-shape rule can only redact what it recognises; a
// key named "authorization" or "private_key" tells us the value is unsafe no
// matter its shape (and no matter its type — a []byte seed, a struct, a nested
// map).
var dropKeyRe = regexp.MustCompile(`(?i)(authorization|cookie|password|passwd|secret|api[_-]?key|private[_-]?key|signer[_-]?key|token|totp|otp|seed|mnemonic|dsn|credential)`)

var (
	secretsMu sync.RWMutex
	secrets   []string
)

// MinSecretLength is the shortest value RegisterSecrets redacts.
const MinSecretLength = 8

// RegisterSecrets records literal secret values for an exact substring sweep
// run ahead of the regex table on every string Scrub touches. This is what
// catches secrets with no recognisable shape — an opaque CoinGecko key, a PEM
// body, an RPC URL whose provider key sits in the path — and it is what makes
// keeping transaction hashes safe: the gateway signer private key is caught by
// identity here rather than by guessing at 64-hex runs (see the file header).
//
// pkg/config's LoadAPI / LoadScheduler call this once at boot, immediately
// after LoadSecretsConfig, with every value in secrets.yaml. Callers should
// register derived forms too where the same secret has more than one rendering
// (the signer key with and without its 0x prefix, each parsed admin key as well
// as the raw admin_keys string).
//
// Blank values are ignored rather than turned into a match-everything empty
// replacement. Duplicate registration is harmless. Safe for concurrent use.
func RegisterSecrets(values ...string) {
	secretsMu.Lock()
	defer secretsMu.Unlock()
	for _, v := range values {
		v = strings.TrimSpace(v)
		if v == "" {
			continue
		}
		// A one- or two-character "secret" would shred every message it
		// appeared in for no security benefit; a real credential is never
		// that short.
		if len(v) < MinSecretLength {
			continue
		}
		if !containsSecret(secrets, v) {
			secrets = append(secrets, v)
		}
	}
}

func containsSecret(haystack []string, needle string) bool {
	for _, v := range haystack {
		if v == needle {
			return true
		}
	}
	return false
}

// resetSecretsForTest clears the registered-literal set. Test-only.
func resetSecretsForTest() {
	secretsMu.Lock()
	secrets = nil
	secretsMu.Unlock()
}

// scrubString applies the registered-literal sweep, then the ordered regex
// table, to s.
func scrubString(s string) string {
	if s == "" {
		return s
	}

	secretsMu.RLock()
	for _, v := range secrets {
		s = strings.ReplaceAll(s, v, "[REDACTED]")
	}
	secretsMu.RUnlock()

	for _, r := range redactions {
		s = r.re.ReplaceAllString(s, r.repl)
	}
	return s
}

// ScrubString exposes the string-level scrubber so call sites that build their
// own event text (api/middleware/errors.go) can redact before handing it over,
// and so tests can assert on the rules directly.
func ScrubString(s string) string { return scrubString(s) }

// maxScrubDepth bounds recursion so a pathological (or cyclic-by-construction)
// context map cannot spin BeforeSend, which runs on the event-submission path.
const maxScrubDepth = 12

// scrubValue recursively scrubs an arbitrary JSON-ish value — the shape
// sentry-go uses for Context and breadcrumb Data — preserving structure and
// non-string types. Keys matching dropKeyRe have their values replaced with a
// placeholder rather than scrubbed, since a bad key means a bad value at any
// type.
func scrubValue(v interface{}, depth int) interface{} {
	if depth > maxScrubDepth {
		return "[TRUNCATED]"
	}
	switch t := v.(type) {
	case string:
		return scrubString(t)
	case map[string]interface{}:
		out := make(map[string]interface{}, len(t))
		for k, vv := range t {
			if dropKeyRe.MatchString(k) {
				out[k] = "[REDACTED]"
				continue
			}
			// Scrub the key too: a key can carry a leaked literal (a map
			// keyed by wallet, header name, or session id).
			out[scrubString(k)] = scrubValue(vv, depth+1)
		}
		return out
	case map[string]string:
		out := make(map[string]string, len(t))
		for k, vv := range t {
			if dropKeyRe.MatchString(k) {
				out[k] = "[REDACTED]"
				continue
			}
			out[scrubString(k)] = scrubString(vv)
		}
		return out
	case []interface{}:
		out := make([]interface{}, len(t))
		for i, vv := range t {
			out[i] = scrubValue(vv, depth+1)
		}
		return out
	case []string:
		out := make([]string, len(t))
		for i, vv := range t {
			out[i] = scrubString(vv)
		}
		return out
	case error:
		return scrubString(t.Error())
	case fmt.Stringer:
		return scrubString(t.String())
	default:
		return v
	}
}

// Scrub is installed as sentry.ClientOptions.BeforeSend (see Init) and is the
// single choke point every outbound event passes through, whatever produced it
// — CaptureError, CaptureMessage, a panic recovered by sentrygin, or an
// Error-level slog record. sentry-go runs BeforeSend last, after every
// integration has merged its data in, so there is no path around it.
//
// Beyond the string-level table it makes four structural decisions:
//
//   - Request: Headers, Cookies, QueryString, Env and the body (Data) are
//     dropped outright. This is the requirement's "strip Authorization and
//     cookies" clause, enforced by construction rather than by pattern. The
//     sentrygin integration attaches the request to every event's scope, and
//     while SendDefaultPII=false already makes sentry-go skip Cookie and
//     Authorization, a dropped map cannot regress when that default, that
//     header list, or that option changes. Method and a scrubbed URL survive:
//     they are the useful half and carry no credential once the query string
//     is gone.
//   - User is force-zeroed. sentry-go would otherwise populate Email / IPAddress
//     from the request. The DID we DO want travels as a tag, set explicitly by
//     our own call sites (see the file header on why DIDs are kept).
//   - Attachments are dropped. They are separate envelope items (json:"-"), so
//     no field-level rule can reach inside one. Nothing sets them today; this
//     keeps a future AddAttachment from silently bypassing every rule above.
//   - Tags are scrubbed as strings but never dropped. They come only from our
//     own call sites — method, route template, status, request_id — so this is
//     a backstop rather than the primary defence. Two tag values must survive
//     the pass intact and there are tests pinning both: request_id, so an event
//     can be joined byte-for-byte against the unredacted structured logs, and
//     the gin route template, which is the event's endpoint label.
func Scrub(event *sentry.Event, _ *sentry.EventHint) *sentry.Event {
	if event == nil {
		return nil
	}

	event.Message = scrubString(event.Message)
	event.Transaction = scrubString(event.Transaction)
	event.ServerName = scrubString(event.ServerName)

	for i := range event.Exception {
		event.Exception[i].Type = scrubString(event.Exception[i].Type)
		event.Exception[i].Value = scrubString(event.Exception[i].Value)
		scrubStacktrace(event.Exception[i].Stacktrace)
	}

	for i := range event.Threads {
		scrubStacktrace(event.Threads[i].Stacktrace)
	}

	for name, ctx := range event.Contexts {
		for k, v := range ctx {
			if dropKeyRe.MatchString(k) {
				ctx[k] = "[REDACTED]"
				continue
			}
			ctx[k] = scrubValue(v, 0)
		}
		event.Contexts[name] = ctx
	}

	for _, b := range event.Breadcrumbs {
		if b == nil {
			continue
		}
		b.Message = scrubString(b.Message)
		for k, v := range b.Data {
			if dropKeyRe.MatchString(k) {
				b.Data[k] = "[REDACTED]"
				continue
			}
			b.Data[k] = scrubValue(v, 0)
		}
	}

	for k, v := range event.Tags {
		event.Tags[k] = scrubString(v)
	}

	if event.Request != nil {
		event.Request = &sentry.Request{
			URL:    scrubString(event.Request.URL),
			Method: event.Request.Method,
		}
	}
	event.User = sentry.User{}
	event.Attachments = nil

	return event
}

// scrubStacktrace redacts a stack trace's per-frame source context and captured
// locals. Frame function/file/line are code identity and stay intact; Vars and
// the source lines are the parts that can quote a literal.
func scrubStacktrace(st *sentry.Stacktrace) {
	if st == nil {
		return
	}
	for i := range st.Frames {
		f := &st.Frames[i]
		f.ContextLine = scrubString(f.ContextLine)
		for j, line := range f.PreContext {
			f.PreContext[j] = scrubString(line)
		}
		for j, line := range f.PostContext {
			f.PostContext[j] = scrubString(line)
		}
		for k, v := range f.Vars {
			if dropKeyRe.MatchString(k) {
				f.Vars[k] = "[REDACTED]"
				continue
			}
			f.Vars[k] = scrubValue(v, 0)
		}
	}
}
