package webpush

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
)

func TestValidateEndpoint(t *testing.T) {
	refused := []string{
		"http://fcm.googleapis.com/fcm/send/abc", // not https
		"ftp://fcm.googleapis.com/abc",
		"//fcm.googleapis.com/abc",
		"fcm.googleapis.com/abc",
		"https:///abc",                              // no host
		"https://user:pw@fcm.googleapis.com/a",      // userinfo
		"https://127.0.0.1/a",                       // loopback
		"https://127.0.0.1:8443/a",                  //
		"https://[::1]/a",                           //
		"https://localhost/a",                       //
		"https://LOCALHOST./a",                      //
		"https://api.localhost:8080/a",              //
		"https://10.0.0.5/a",                        // private
		"https://172.16.0.1/a",                      //
		"https://192.168.1.1/a",                     //
		"https://[fd00:ec2::254]/a",                 // unique-local, the IPv6 metadata address
		"https://169.254.169.254/latest/meta-data/", // link-local, the cloud metadata address
		"https://[fe80::1]/a",                       //
		"https://[fe80::1%25eth0]/a",                // link-local with a zone
		"https://[::ffff:10.0.0.5]/a",               // IPv4-mapped private
		"https://[::ffff:127.0.0.1]/a",              //
		"https://0.0.0.0/a",                         // unspecified
		"https://[::]/a",                            //
		"https://100.64.0.1/a",                      // carrier-grade NAT
		"https://224.0.0.1/a",                       // multicast
		"https://255.255.255.255/a",                 // broadcast
		"https://[64:ff9b::a00:5]/a",                // NAT64 of 10.0.0.5
		"",
	}
	for _, endpoint := range refused {
		if err := ValidateEndpoint(endpoint); !errors.Is(err, ErrEndpointRefused) {
			t.Errorf("ValidateEndpoint(%q) = %v, want ErrEndpointRefused", endpoint, err)
		}
	}

	// One endpoint of each browser push service, and a public address literal.
	accepted := []string{
		"https://fcm.googleapis.com/fcm/send/abc:def",
		"https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
		"https://web.push.apple.com/QABC",
		"https://wns2-par02p.notify.windows.com/w/?token=abc",
		"https://push.example.net:8443/sub/abc",
		"https://93.184.215.14/sub/abc",
		"https://[2606:2800:21f:cb07:6820:80da:af6b:8b2c]/sub/abc",
	}
	for _, endpoint := range accepted {
		if err := ValidateEndpoint(endpoint); err != nil {
			t.Errorf("ValidateEndpoint(%q) = %v, want nil", endpoint, err)
		}
	}
}

func TestValidateEndpoint_ErrorNeverCarriesTheEndpoint(t *testing.T) {
	for _, endpoint := range []string{
		"http://push.example.net/sub/super-secret-capability-token",
		"https://10.0.0.5/sub/super-secret-capability-token",
		"https://user:super-secret-capability-token@push.example.net/",
		"https://push.example.net/%zz/super-secret-capability-token",
	} {
		err := ValidateEndpoint(endpoint)
		if err == nil {
			t.Fatalf("ValidateEndpoint(%q) = nil", endpoint)
		}
		if strings.Contains(err.Error(), "super-secret-capability-token") {
			t.Errorf("error leaked the endpoint: %v", err)
		}
	}
}

// A subscription stored before the subscribe check existed must be refused at
// send time, with no request.
func TestSend_RefusesANonPublicEndpoint(t *testing.T) {
	var hit atomic.Bool
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hit.Store(true)
		w.WriteHeader(http.StatusCreated)
	}))
	defer server.Close()
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hit.Store(true)
		w.WriteHeader(http.StatusCreated)
	}))
	defer plain.Close()

	// The production predicate, on a transport that trusts the test server.
	// Without the check, each of these requests reaches a server.
	c, err := NewClient(generateVAPIDKey(t), "mailto:ops@league.fun", server.Client())
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	for name, endpoint := range map[string]string{
		"private address": server.URL + "/sub/super-secret-capability-token",
		"not https":       plain.URL + "/sub/super-secret-capability-token",
	} {
		t.Run(name, func(t *testing.T) {
			sub := testSubscription(t)
			sub.Endpoint = endpoint
			err := c.Send(context.Background(), sub, []byte("x"), Options{})
			if !errors.Is(err, ErrEndpointRefused) {
				t.Fatalf("err = %v, want ErrEndpointRefused", err)
			}
			if errors.Is(err, ErrSubscriptionGone) {
				t.Fatal("a refusal must not read as a gone subscription")
			}
			if strings.Contains(err.Error(), "super-secret-capability-token") {
				t.Fatalf("error leaked the endpoint path: %v", err)
			}
			if hit.Load() {
				t.Fatal("the request reached the server")
			}
		})
	}
}

// A name passes the check at the door, because the check resolves nothing. The
// dialer must refuse the address that the name resolves to.
func TestSend_DialGuardRefusesANameThatResolvesToANonPublicAddress(t *testing.T) {
	var hit atomic.Bool
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hit.Store(true)
		w.WriteHeader(http.StatusCreated)
	}))
	defer server.Close()
	u, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}

	c, err := NewClient(generateVAPIDKey(t), "mailto:ops@league.fun", server.Client())
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	sub := testSubscription(t)
	// "localhost" resolves with no network. Send refuses it by name, so the
	// test calls post, the step after that check.
	sub.Endpoint = "https://localhost:" + u.Port() + "/sub/super-secret-capability-token"
	err = c.post(context.Background(), sub, []byte("x"), Options{})
	if !errors.Is(err, ErrEndpointRefused) {
		t.Fatalf("err = %v, want ErrEndpointRefused from the dialer", err)
	}
	if strings.Contains(err.Error(), "super-secret-capability-token") {
		t.Fatalf("error leaked the endpoint path: %v", err)
	}
	if hit.Load() {
		t.Fatal("the request reached the server")
	}
}

func TestIsPublicAddr(t *testing.T) {
	for addr, want := range map[string]bool{
		"8.8.8.8":              true,
		"2606:4700:4700::1111": true,
		"127.0.0.1":            false,
		"10.1.2.3":             false,
		"169.254.169.254":      false,
		"100.100.100.200":      false,
		"::ffff:192.168.0.1":   false,
		"fe80::1%eth0":         false,
		"fc00::1":              false,
		"2002:a00:5::1":        false,
	} {
		if got := isPublicAddr(netip.MustParseAddr(addr)); got != want {
			t.Errorf("isPublicAddr(%s) = %v, want %v", addr, got, want)
		}
	}
	if isPublicAddr(netip.Addr{}) {
		t.Error("the zero address is not public")
	}
}

// A caller cannot hand in a transport that skips the guard.
func TestNewClient_ReplacesACallerDialerAndProxy(t *testing.T) {
	dialed := false
	base := &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: func(context.Context, string, string) (net.Conn, error) {
			dialed = true
			return nil, errors.New("caller dialer")
		},
	}
	c, err := NewClient(generateVAPIDKey(t), "mailto:ops@league.fun", &http.Client{Transport: base})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	got, ok := c.http.Transport.(*http.Transport)
	if !ok || got == base {
		t.Fatal("the client kept the caller's transport")
	}
	if got.Proxy != nil {
		t.Error("the client kept a proxy, which hides the endpoint address from the dial guard")
	}
	sub := testSubscription(t)
	sub.Endpoint = "https://localhost:1/sub/abc"
	if err := c.post(context.Background(), sub, []byte("x"), Options{}); !errors.Is(err, ErrEndpointRefused) {
		t.Errorf("err = %v, want ErrEndpointRefused from the dial guard", err)
	}
	if dialed {
		t.Error("the client used the caller's dialer")
	}

	if _, err := NewClient(generateVAPIDKey(t), "mailto:ops@league.fun",
		&http.Client{Transport: opaqueTransport{}}); err == nil {
		t.Error("a transport with no dialer to guard must be refused")
	}
}

// A transport with its own dialer loses HTTP/2 unless it asks for it, and no
// error shows the change.
func TestSend_KeepsHTTP2(t *testing.T) {
	var proto atomic.Int32
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proto.Store(int32(r.ProtoMajor))
		w.WriteHeader(http.StatusCreated)
	}))
	server.EnableHTTP2 = true
	server.StartTLS()
	defer server.Close()

	// The transport is built as pkg/push builds it: no ForceAttemptHTTP2.
	base, ok := server.Client().Transport.(*http.Transport)
	if !ok {
		t.Fatal("the test server client has no *http.Transport")
	}
	c, err := NewClient(generateVAPIDKey(t), "mailto:ops@league.fun", &http.Client{
		Transport: &http.Transport{TLSClientConfig: base.TLSClientConfig.Clone()},
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	c.permitAddr = anyAddr

	sub := testSubscription(t)
	sub.Endpoint = server.URL + "/sub/abc"
	if err := c.Send(context.Background(), sub, []byte("x"), Options{}); err != nil {
		t.Fatalf("Send: %v", err)
	}
	if got := proto.Load(); got != 2 {
		t.Fatalf("the request used HTTP/%d, want HTTP/2", got)
	}
}

type opaqueTransport struct{}

func (opaqueTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, errors.New("not used")
}
