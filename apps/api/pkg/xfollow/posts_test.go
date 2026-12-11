package xfollow

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestParseStatusURL(t *testing.T) {
	for _, tc := range []struct {
		raw    string
		handle string
		id     int64
	}{
		{"https://x.com/Leaguedotfun/status/1891234567890123456", "Leaguedotfun", 1891234567890123456},
		{"https://twitter.com/Leaguedotfun/status/1891234567890123456?s=20", "Leaguedotfun", 1891234567890123456},
		{"https://www.x.com/leaguedotfun/status/42/", "leaguedotfun", 42},
		{"https://mobile.twitter.com/a_b/status/7", "a_b", 7},
		{" https://x.com/i/web/status/99 ", "i", 99},
	} {
		handle, id, err := ParseStatusURL(tc.raw)
		if err != nil || handle != tc.handle || id != tc.id {
			t.Errorf("ParseStatusURL(%q) = %q, %d, %v", tc.raw, handle, id, err)
		}
	}
	for _, bad := range []string{
		"", "x.com/Leaguedotfun/status/1", "https://evil.com/Leaguedotfun/status/1",
		"https://x.com.evil.com/a/status/1", "https://x.com/Leaguedotfun", "https://x.com/a/status/0",
		"https://x.com/a/status/99999999999999999999", "javascript:alert(1)", "https://x.com/a/status/1/photo/1",
	} {
		if _, _, err := ParseStatusURL(bad); err == nil {
			t.Errorf("ParseStatusURL(%q) accepted", bad)
		}
	}
	if got := StatusURL("Leaguedotfun", 1891234567890123456); got != "https://x.com/Leaguedotfun/status/1891234567890123456" {
		t.Errorf("StatusURL = %q", got)
	}
}

// The page is padded past the 64 KiB cap of the other calls, as a real page
// of 20 posts with their authors can be. The body has the shape the vendor
// sent on 2026-12-02: top-level tweets, no status envelope, a null cursor.
func TestPostsSinceSearchesNewOwnPosts(t *testing.T) {
	pad := strings.Repeat("x", 100<<10)
	body := `{"tweets":[
		{"id":"1891234567890123455","isReply":false,"inReplyToId":null,"createdAt":"Tue Dec 10 07:00:30 +0000 2024","text":"` + pad + `"},
		{"id":"1891234567890123459","isReply":true,"inReplyToId":"1"},
		{"id":"1891234567890123458","isReply":false,"isRetweet":true,"retweeted_tweet":{"id":"5"}},
		{"id":"1891234567890123457","isReply":false,"isQuote":true,"quoted_tweet":{"id":"6"}},
		{"id":"1891234567890123456","isReply":false},
		{"id":"1891234567890123450","isReply":false}
	],"has_next_page":false,"next_cursor":null}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if r.URL.Path != "/twitter/tweet/advanced_search" || r.Header.Get("x-api-key") != "k" ||
			q.Get("query") != "from:Leaguedotfun -filter:replies -filter:nativeretweets since_id:1891234567890123450" ||
			q.Get("queryType") != "Latest" {
			t.Errorf("request %s %v", r.URL, r.Header)
		}
		_, _ = w.Write([]byte(body))
	}))
	defer srv.Close()
	api := NewTwitterAPIIO("k")
	api.BaseURL = srv.URL
	posts, err := api.PostsSince(context.Background(), "@Leaguedotfun", 1891234567890123450)
	if err != nil {
		t.Fatalf("PostsSince: %v", err)
	}
	want := []Post{{1891234567890123457}, {1891234567890123456}, {1891234567890123455}}
	if len(posts) != len(want) {
		t.Fatalf("posts = %v, want %v", posts, want)
	}
	for i := range want {
		if posts[i] != want[i] {
			t.Fatalf("posts = %v, want %v (the quote counts; replies, reposts and the since post do not)", posts, want)
		}
	}
}

// With no mark, the poll reads the newest page: the query has no since_id.
func TestPostsSinceWithNoMark(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.URL.Query().Get("query"); got != "from:Leaguedotfun -filter:replies -filter:nativeretweets" {
			t.Errorf("query = %q", got)
		}
		_, _ = w.Write([]byte(`{"tweets":[{"id":"7","isReply":false}],"has_next_page":false,"next_cursor":null}`))
	}))
	defer srv.Close()
	api := NewTwitterAPIIO("k")
	api.BaseURL = srv.URL
	if posts, err := api.PostsSince(context.Background(), "Leaguedotfun", 0); err != nil || len(posts) != 1 || posts[0].ID != 7 {
		t.Fatalf("PostsSince = %v %v, want post 7", posts, err)
	}
}

func TestPostsSinceEmptyAndErrors(t *testing.T) {
	for _, tc := range []struct {
		name    string
		status  int
		body    string
		n       int
		wantErr bool
	}{
		{"no new posts", 200, `{"tweets":[],"has_next_page":false,"next_cursor":null}`, 0, false},
		{"only replies", 200, `{"tweets":[{"id":"5","isReply":true}]}`, 0, false},
		{"status envelope", 200, `{"status":"success","tweets":[{"id":"5"}]}`, 1, false},
		{"vendor error", 200, `{"status":"error","msg":"boom"}`, 0, true},
		{"bad key", 401, `{"error":"Unauthorized","message":"API key is invalid"}`, 0, true},
		{"out of credits", 402, `{"error":"credits"}`, 0, true},
		{"bad id", 200, `{"tweets":[{"id":"x"}]}`, 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()
			api := NewTwitterAPIIO("k")
			api.BaseURL = srv.URL
			posts, err := api.PostsSince(context.Background(), "Leaguedotfun", 0)
			if len(posts) != tc.n || (err != nil) != tc.wantErr {
				t.Fatalf("posts %v err %v", posts, err)
			}
		})
	}
}

// A page of posts answers slower than a follow check. The repost poll waits
// longer for it; a player-facing check still gives up at its own bound.
func TestPostsSinceWaitsLongerThanAFollowCheck(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(200 * time.Millisecond)
		if r.URL.Path == "/twitter/tweet/advanced_search" {
			_, _ = w.Write([]byte(`{"tweets":[{"id":"7","isReply":false}]}`))
			return
		}
		_, _ = w.Write([]byte(`{"status":"success","data":{"following":true}}`))
	}))
	defer srv.Close()
	api := NewTwitterAPIIO("k")
	api.BaseURL = srv.URL
	api.checkTimeout, api.postsTimeout = 50*time.Millisecond, 2*time.Second

	if posts, err := api.PostsSince(context.Background(), "Leaguedotfun", 0); err != nil || len(posts) != 1 || posts[0].ID != 7 {
		t.Fatalf("PostsSince = %v %v, want post 7", posts, err)
	}
	if _, err := api.Follows(context.Background(), "a", "b"); err == nil {
		t.Fatal("a follow check past its bound answered; want a timeout")
	}
}
