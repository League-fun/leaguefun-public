package xfollow

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Post is one post on X.
type Post struct {
	ID int64
}

// StatusURL is the address of a post. It is built from the ID, never copied
// from a vendor answer or an admin's input.
func StatusURL(handle string, id int64) string {
	return "https://x.com/" + handle + "/status/" + strconv.FormatInt(id, 10)
}

var (
	statusPath = regexp.MustCompile(`^/([A-Za-z0-9_]{1,15})/status/([0-9]{1,19})/?$`)
	webPath    = regexp.MustCompile(`^/i/web/status/([0-9]{1,19})/?$`)
)

// ParseStatusURL reads the handle and the post ID from a link to a post on X
// or Twitter. It refuses any other host.
func ParseStatusURL(raw string) (string, int64, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") {
		return "", 0, errors.New("not a link to a post on X")
	}
	switch strings.TrimPrefix(strings.ToLower(u.Hostname()), "www.") {
	case "x.com", "twitter.com", "mobile.twitter.com", "mobile.x.com":
	default:
		return "", 0, errors.New("not a link to a post on X")
	}
	handle, digits := "i", ""
	if m := statusPath.FindStringSubmatch(u.Path); m != nil {
		handle, digits = m[1], m[2]
	} else if m := webPath.FindStringSubmatch(u.Path); m != nil {
		digits = m[1]
	} else {
		return "", 0, errors.New("not a link to a post on X")
	}
	id, err := strconv.ParseInt(digits, 10, 64)
	if err != nil || id <= 0 {
		return "", 0, errors.New("not a link to a post on X")
	}
	return handle, id, nil
}

// searchResponse is the advanced_search answer. Unlike the other endpoints,
// it has no status envelope and no data wrapper; vendorStatus still reads a
// status field if the vendor sends one.
type searchResponse struct {
	Tweets []struct {
		ID             string    `json:"id"`
		IsReply        bool      `json:"isReply"`
		InReplyToID    string    `json:"inReplyToId"`
		RetweetedTweet *struct{} `json:"retweeted_tweet"`
	} `json:"tweets"`
	vendorStatus
}

// searchBodyLimit is the largest answer PostsSince reads. A page holds up to
// 20 full post objects, each with its author, which can exceed the 64 KiB cap
// of the other calls.
const searchBodyLimit = 2 << 20

// PostsSince returns the account's posts with an ID above sinceID, newest
// first. It skips replies and reposts; a quote counts. sinceID 0 reads the
// newest page.
//
// It searches with since_id, so a poll that finds nothing new returns an empty
// page. The vendor bills per post returned, with a 15-credit minimum per call
// (docs/KEYS.md §2.20). The timeline endpoint has no since_id and bills a
// full page of 20 posts on every poll (docs/DECISIONS.md, 2026-12-02).
func (t *TwitterAPIIO) PostsSince(ctx context.Context, handle string, sinceID int64) ([]Post, error) {
	// The vendor bills each post it returns, so replies and native reposts
	// are dropped in the query. A repost newer than the mark would otherwise
	// come back and be billed on every poll. A quote is not a native repost,
	// so it still counts. The client filter below stays as a second check.
	query := "from:" + strings.TrimPrefix(handle, "@") + " -filter:replies -filter:nativeretweets"
	if sinceID > 0 {
		query += " since_id:" + strconv.FormatInt(sinceID, 10)
	}
	var parsed searchResponse
	err := t.getLimit(ctx, "/twitter/tweet/advanced_search", url.Values{
		"query":     {query},
		"queryType": {"Latest"},
	}, &parsed, searchBodyLimit, t.postsTimeout)
	if err != nil {
		return nil, err
	}
	if parsed.Status != "" {
		if err := parsed.status(); err != nil {
			return nil, err
		}
	}
	var posts []Post
	for _, tw := range parsed.Tweets {
		if tw.IsReply || tw.InReplyToID != "" || tw.RetweetedTweet != nil {
			continue
		}
		// IDs exceed 2^53, so they are compared as integers, never as
		// floats or strings.
		id, err := strconv.ParseInt(tw.ID, 10, 64)
		if err != nil || id <= 0 {
			return nil, fmt.Errorf("twitterapi.io: post id %q", tw.ID)
		}
		if id > sinceID {
			posts = append(posts, Post{ID: id})
		}
	}
	sort.Slice(posts, func(i, j int) bool { return posts[i].ID > posts[j].ID })
	return posts, nil
}
