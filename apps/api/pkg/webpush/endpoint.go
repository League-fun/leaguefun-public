package webpush

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
	"time"
)

// ErrEndpointRefused marks an endpoint that the server must not POST to. The
// player chooses the endpoint, so without this check the player chooses a
// host inside the server's network.
//
// No error that wraps it carries the endpoint path, which is a credential.
var ErrEndpointRefused = errors.New("webpush: endpoint refused")

// ValidateEndpoint is the check at the door, for a subscription that is not
// stored yet. It reads only the URL and resolves no name: a name can resolve
// to another address later, so the dial guard in the Client checks the address
// that each connection uses.
//
// There is no list of allowed push services. A browser can use a service that
// such a list does not name, and that browser would get no push and no error.
func ValidateEndpoint(endpoint string) error {
	return checkEndpoint(endpoint, isPublicAddr)
}

func checkEndpoint(endpoint string, permit func(netip.Addr) bool) error {
	u, err := url.Parse(endpoint)
	if err != nil {
		return fmt.Errorf("%w: not a URL", ErrEndpointRefused)
	}
	if u.Scheme != "https" {
		return fmt.Errorf("%w: not an https URL", ErrEndpointRefused)
	}
	// Userinfo has no use on a push endpoint, and it hides the real host from
	// a person who reads the URL.
	if u.User != nil {
		return fmt.Errorf("%w: carries credentials", ErrEndpointRefused)
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if host == "" {
		return fmt.Errorf("%w: no host", ErrEndpointRefused)
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		if !permit(addr) {
			return fmt.Errorf("%w: not a public address", ErrEndpointRefused)
		}
		return nil
	}
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return fmt.Errorf("%w: not a public host", ErrEndpointRefused)
	}
	return nil
}

// nonPublicPrefixes are the ranges that netip's own predicates do not cover.
var nonPublicPrefixes = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),       // "this network"
	netip.MustParsePrefix("100.64.0.0/10"),   // carrier-grade NAT, used by cloud private networks
	netip.MustParsePrefix("192.0.0.0/24"),    // IETF protocol assignments
	netip.MustParsePrefix("192.0.2.0/24"),    // documentation
	netip.MustParsePrefix("198.18.0.0/15"),   // benchmarking
	netip.MustParsePrefix("198.51.100.0/24"), // documentation
	netip.MustParsePrefix("203.0.113.0/24"),  // documentation
	netip.MustParsePrefix("240.0.0.0/4"),     // reserved, and broadcast
	netip.MustParsePrefix("64:ff9b::/96"),    // NAT64, carries an IPv4 address
	netip.MustParsePrefix("64:ff9b:1::/48"),  // local-use NAT64
	netip.MustParsePrefix("2001::/32"),       // Teredo, carries an IPv4 address
	netip.MustParsePrefix("2001:db8::/32"),   // documentation
	netip.MustParsePrefix("2002::/16"),       // 6to4, carries an IPv4 address
}

// isPublicAddr reports whether addr is an address on the public internet.
// Loopback, private, unique-local and link-local addresses are refused. The
// cloud metadata address 169.254.169.254 is link-local.
func isPublicAddr(addr netip.Addr) bool {
	// An IPv4-mapped IPv6 address reaches the IPv4 host, and Prefix.Contains
	// is false for an address with a zone.
	addr = addr.Unmap().WithZone("")
	if !addr.IsValid() || !addr.IsGlobalUnicast() || addr.IsPrivate() {
		return false
	}
	for _, prefix := range nonPublicPrefixes {
		if prefix.Contains(addr) {
			return false
		}
	}
	return true
}

// guardedTransport returns a copy of base that connects only to an address
// that permit accepts.
//
// The check runs in the dialer's Control hook, after name resolution and on
// the address of each connection attempt. A check before the dial does not
// hold: the name can resolve to a public address for the check and to an
// internal one for the connection.
func guardedTransport(base *http.Transport, permit func(netip.Addr) bool) *http.Transport {
	dialer := &net.Dialer{
		Timeout:   10 * time.Second,
		KeepAlive: 30 * time.Second,
		Control: func(_, address string, _ syscall.RawConn) error {
			ap, err := netip.ParseAddrPort(address)
			if err != nil || !permit(ap.Addr()) {
				return fmt.Errorf("%w: not a public address", ErrEndpointRefused)
			}
			return nil
		},
	}
	t := base.Clone()
	// With a proxy, the dialer connects to the proxy, and the proxy connects
	// to the endpoint with no check.
	t.Proxy = nil
	t.DialContext = dialer.DialContext
	// net/http turns HTTP/2 off for a transport with its own dialer unless
	// this is set. The client used HTTP/2 to the push services before the
	// guard, and the guard must not change that.
	t.ForceAttemptHTTP2 = true
	t.DialTLSContext = nil
	t.Dial = nil    //nolint:staticcheck // cleared so that no caller-supplied dialer skips the guard
	t.DialTLS = nil //nolint:staticcheck // cleared so that no caller-supplied dialer skips the guard
	return t
}
