package middleware

import (
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
)

// corsPattern is a compiled single-`*`-wildcard allowlist entry, split at
// construction into the literal text before and after the wildcard label.
type corsPattern struct {
	prefix string
	suffix string
}

// matches reports whether origin satisfies p: it must carry p's prefix and
// suffix, and the wildcard segment between them must be non-empty and contain
// neither '.' nor '/'.
//
// The dot and slash exclusion is security-critical. Without it
// "https://*.league.fun" would also accept "https://evil.com/x.league.fun",
// because the wildcard segment would swallow "evil.com/x" and still end in
// ".league.fun", and a multi-label host would pass a pattern meant for one
// label. Restricting the wildcard to a single opaque segment — a port, or a
// deploy-preview hash — keeps the allowlist closed.
func (p corsPattern) matches(origin string) bool {
	if len(origin) <= len(p.prefix)+len(p.suffix) {
		return false // the wildcard segment would be empty
	}
	if !strings.HasPrefix(origin, p.prefix) || !strings.HasSuffix(origin, p.suffix) {
		return false
	}
	middle := origin[len(p.prefix) : len(origin)-len(p.suffix)]
	return !strings.ContainsAny(middle, "./")
}

// newCORSMatcher splits allowedOrigins into an exact-match set and a slice of
// compiled single-wildcard patterns.
//
// An entry with more than one '*' becomes an exact literal, which can never
// equal a real Origin and so never matches. Expanding it into a multi-segment
// pattern could over-permit in a way that is hard to see, while failing closed
// surfaces a typo at once instead of quietly widening the allowlist.
func newCORSMatcher(allowedOrigins []string) (exact map[string]struct{}, patterns []corsPattern) {
	exact = make(map[string]struct{}, len(allowedOrigins))
	for _, o := range allowedOrigins {
		if strings.Count(o, "*") == 1 {
			i := strings.IndexByte(o, '*')
			patterns = append(patterns, corsPattern{prefix: o[:i], suffix: o[i+1:]})
			continue
		}
		exact[o] = struct{}{}
	}
	return exact, patterns
}

// CORSMiddleware returns a CORS handler driven by the explicit origin allowlist
// in config.yaml's cors.allowed_origins.
//
//   - A request Origin that matches an entry exactly, or matches a
//     single-`*`-wildcard entry (see corsPattern.matches), is echoed back
//     verbatim with Access-Control-Allow-Credentials: true. Only the concrete
//     request Origin is echoed, never the pattern and never the literal "*".
//   - A non-matching Origin gets no Access-Control-* headers at all.
//   - Vary: Origin is set whenever an Origin header is present, matched or not,
//     with Set rather than Add so middleware cannot stack duplicate values. A
//     CDN fronts the API, and without this a cached response could serve one
//     origin's Access-Control-Allow-Origin to a different origin.
//   - Access-Control-Max-Age: 86400 lets browsers cache the preflight for a day
//     instead of re-preflighting every request.
func CORSMiddleware(allowedOrigins []string) gin.HandlerFunc {
	exact, patterns := newCORSMatcher(allowedOrigins)

	return func(c *gin.Context) {
		origin := c.Request.Header.Get("Origin")
		h := c.Writer.Header()

		if origin != "" {
			h.Set("Vary", "Origin")

			matched := false
			if _, ok := exact[origin]; ok {
				matched = true
			} else {
				for _, p := range patterns {
					if p.matches(origin) {
						matched = true
						break
					}
				}
			}

			if matched {
				// Echo the concrete Origin, never the pattern and never "*".
				h.Set("Access-Control-Allow-Origin", origin)
				h.Set("Access-Control-Allow-Credentials", "true")
			}
		}

		// `sentry-trace` and `baggage` stitch a browser span to the server span it
		// caused. They are also required for the app to work at all: apps/web
		// sets `tracePropagationTargets` to the API origin, so the browser
		// attaches both headers to every cross-origin API request, and a header
		// the preflight does not allow fails the preflight, so the request never
		// happens.
		//
		// This makes the header list a deploy-ordering constraint. deploy-pages
		// and deploy-api both trigger on push to main with no ordering between
		// them, and Pages usually wins because the API path builds and ships a
		// Docker image. If the client half lands first, every preflight fails and
		// every browser API call dies until the API deploy catches up.
		//
		// So widen this list in a deploy that reaches production BEFORE the
		// apps/web change that starts sending the header. Adding a name here
		// cannot break a bundle that does not send it, so the API can ship from
		// the branch first:
		//
		//   gh workflow run deploy-api.yml --ref <branch> -f environment=<env>
		//
		// then confirm with an OPTIONS request carrying
		// Access-Control-Request-Headers set to the new names.
		h.Set("Access-Control-Allow-Headers", "Content-Type, Content-Length, Accept-Encoding, X-CSRF-Token, Authorization, accept, origin, Cache-Control, X-Requested-With, Cookie, sentry-trace, baggage")
		h.Set("Access-Control-Allow-Methods", "POST, OPTIONS, GET, PUT, DELETE, PATCH")
		h.Set("Access-Control-Max-Age", "86400")

		if c.Request.Method == "OPTIONS" {
			c.AbortWithStatus(http.StatusNoContent)
			return
		}

		c.Next()
	}
}
