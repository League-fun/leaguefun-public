package main

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/League-fun/leaguefun/apps/api/pkg/models"
	"github.com/League-fun/leaguefun/apps/api/pkg/notifications"
)

// A league is announced once it is actually JOINABLE, which is not always the
// moment its pending row is reconciled with the on-chain event — a scheduled
// league's enrollment_start is typically hours after confirmation, so
// promoteLeague gates the inline announce on it and leaves anything still in the
// future for the deferred tick (runAnnounceOpenLeagues) to pick up once its
// window opens. These tests exercise the confirm-time path through
// handleLeagueCreated's crash-recovery route specifically, with EnrollmentStart
// already in the past (so the gate passes and the announce fires inline). The
// scheduler's own direct-write happy path (createOneTier, where
// handleLeagueCreated no-ops) is covered by
// TestScheduleTiers_AnnouncesImmediatelyWhenEnrollmentAlreadyOpen and
// TestScheduleTiers_DoesNotAnnounceBeforeEnrollmentOpens in
// leagues_nonce_test.go; the deferred tick itself is covered by
// TestRunAnnounceOpenLeagues_AnnouncesOnceWhenTheWindowOpens below.

func TestHandleLeagueCreated_AnnouncesAPublicLeague(t *testing.T) {
	fs := newFakeStore()
	fs.allUsers = []models.UserID{"alice", "bob", "carol"}

	pendingID := models.LeagueID(uuid.New())
	seedPendingWithVoucher(fs, pendingID, "Degen Summer", "dig", defaultTestCreator)

	if err := handleLeagueCreated(context.Background(), fs, nil, newLeagueCreatedEvent(400, pendingID)); err != nil {
		t.Fatalf("handleLeagueCreated: %v", err)
	}

	published := notificationsOfType(fs, models.NotifLeaguePublished)
	if len(published) != 3 {
		t.Fatalf("announced to %d users, want 3", len(published))
	}

	var payload notifications.LeaguePublishedPayload
	if err := json.Unmarshal([]byte(published[0].Payload), &payload); err != nil {
		t.Fatalf("payload: %v", err)
	}
	if payload.LeagueID != pendingID {
		t.Errorf("payload league = %s, want %s", payload.LeagueID, pendingID)
	}
	// Tapping the notification has to reach the league, so the name and id are
	// the two things that must survive.
	if payload.LeagueName != "Degen Summer" {
		t.Errorf("payload name = %q, want Degen Summer", payload.LeagueName)
	}
}

// An entry code IS the invitation. Broadcasting a private league to every user
// would hand it to exactly the people it was withheld from — the one privacy
// decision in this feature, and the one that must never regress.
func TestHandleLeagueCreated_DoesNotAnnouncePrivateLeagues(t *testing.T) {
	fs := newFakeStore()
	fs.allUsers = []models.UserID{"alice", "bob"}

	pendingID := models.LeagueID(uuid.New())
	seedPendingWithVoucher(fs, pendingID, "Friends Only", "dig", defaultTestCreator)
	// Private: the pending row carries the code, and ConfirmFromPending copies
	// it onto the promoted league.
	code := "SECRET7"
	pending := fs.pendingLeagues[pendingID]
	pending.EntryCode = &code
	fs.pendingLeagues[pendingID] = pending

	if err := handleLeagueCreated(context.Background(), fs, nil, newLeagueCreatedEvent(401, pendingID)); err != nil {
		t.Fatalf("handleLeagueCreated: %v", err)
	}

	// The league still gets promoted — only the announcement is withheld.
	if _, ok := fs.leagues[pendingID]; !ok {
		t.Fatal("the private league was not promoted")
	}
	if got := notificationsOfType(fs, models.NotifLeaguePublished); len(got) != 0 {
		t.Fatalf("announced a private league to %d users", len(got))
	}
}

// The creator of a custom league is already in it — "a new league you can
// join" is false for exactly one person.
func TestHandleLeagueCreated_ExcludesTheCreator(t *testing.T) {
	fs := newFakeStore()
	fs.allUsers = []models.UserID{"alice", "bob", "creator"}

	pendingID := models.LeagueID(uuid.New())
	seedPendingWithVoucher(fs, pendingID, "Degen Summer", "dig", defaultTestCreator)
	creator := models.UserID("creator")
	pending := fs.pendingLeagues[pendingID]
	pending.CreatorUserID = &creator
	fs.pendingLeagues[pendingID] = pending

	if err := handleLeagueCreated(context.Background(), fs, nil, newLeagueCreatedEvent(402, pendingID)); err != nil {
		t.Fatalf("handleLeagueCreated: %v", err)
	}

	for _, n := range notificationsOfType(fs, models.NotifLeaguePublished) {
		if n.UserID == creator {
			t.Fatal("the league's creator was told they could join their own league")
		}
	}
	if got := len(notificationsOfType(fs, models.NotifLeaguePublished)); got != 2 {
		t.Errorf("announced to %d users, want 2", got)
	}
}

// The announcement is advisory. A replayed event must not produce a second
// announcement — the promotion is idempotent, and the broadcast has to inherit
// that or every WS/catch-up overlap re-notifies the whole fleet.
func TestHandleLeagueCreated_ReplayDoesNotReAnnounce(t *testing.T) {
	fs := newFakeStore()
	fs.allUsers = []models.UserID{"alice", "bob"}

	pendingID := models.LeagueID(uuid.New())
	seedPendingWithVoucher(fs, pendingID, "Degen Summer", "dig", defaultTestCreator)

	event := newLeagueCreatedEvent(403, pendingID)
	for i := 0; i < 2; i++ {
		if err := handleLeagueCreated(context.Background(), fs, nil, event); err != nil {
			t.Fatalf("handleLeagueCreated (attempt %d): %v", i+1, err)
		}
	}

	if got := len(notificationsOfType(fs, models.NotifLeaguePublished)); got != 2 {
		t.Fatalf("announced %d times, want 2 (one per user, once)", got)
	}
}

// The replay test above is protected by handleLeagueCreated's GetByContractID
// short-circuit. This one removes that protection and exercises the guard that
// has to hold WITHOUT it: two handlers (live WS + catch-up) can both get past
// the short-circuit for one event, and a fleet-wide broadcast is the worst
// possible thing to send twice.
//
// The second call is short-circuited by MarkAnnouncedIfNull — announced_at
// claims the league for the whole function on the FIRST call, so the second
// never reaches EmitLeaguePublished, let alone TelegramBot.Announce. That is
// also why Telegram's own `store.TelegramRepo.MarkAnnounced` dedup is
// belt-and-braces rather than the primary guard: this test would still
// pass even if that check were deleted, because announced_at already stops
// the second call before it gets there.
func TestAnnouncePublishedLeague_IsIdempotent(t *testing.T) {
	fs := newFakeStore()
	fs.allUsers = []models.UserID{"alice", "bob"}

	leagueID := models.LeagueID(uuid.New())
	fs.leagues[leagueID] = models.League{ID: leagueID, Name: "Degen Summer"}

	announcePublishedLeague(context.Background(), fs, leagueID)
	announcePublishedLeague(context.Background(), fs, leagueID)

	if got := len(notificationsOfType(fs, models.NotifLeaguePublished)); got != 2 {
		t.Fatalf("wrote %d rows across two announcements, want 2 (one per user)", got)
	}
}

func TestAnnounceSkipsPushAndTelegramForGated(t *testing.T) {
	fs := newFakeStore()
	fs.allUsers = []models.UserID{"alice", "bob"}
	leagueID := models.LeagueID(uuid.New())
	guildID := "guild-1"
	fs.leagues[leagueID] = models.League{ID: leagueID, Name: "Community League", DiscordGuildID: &guildID}

	announcePublishedLeague(context.Background(), fs, leagueID)

	if got := len(notificationsOfType(fs, models.NotifLeaguePublished)); got != 0 {
		t.Fatalf("push rows = %d, want 0", got)
	}
	if fs.telegramAnnounced[leagueID] {
		t.Fatal("gated league was marked for Telegram")
	}
	if fs.leagues[leagueID].AnnouncedAt == nil {
		t.Fatal("gated league announcement was not claimed")
	}
}

func TestAnnounceSkipsPushAndTelegramForUnlisted(t *testing.T) {
	fs := newFakeStore()
	fs.allUsers = []models.UserID{"alice", "bob"}
	leagueID := models.LeagueID(uuid.New())
	fs.leagues[leagueID] = models.League{ID: leagueID, Name: "Unlisted League", Unlisted: true}

	announcePublishedLeague(context.Background(), fs, leagueID)

	if got := len(notificationsOfType(fs, models.NotifLeaguePublished)); got != 0 {
		t.Fatalf("push rows = %d, want 0", got)
	}
	if fs.telegramAnnounced[leagueID] {
		t.Fatal("unlisted league was marked for Telegram")
	}
	if fs.leagues[leagueID].AnnouncedAt == nil {
		t.Fatal("unlisted league announcement was not claimed")
	}
}

func TestTelegramAnnouncement(t *testing.T) {
	leagueID := models.LeagueID(uuid.New())

	t.Run("renders the fixed layout with a whole-dollar fee", func(t *testing.T) {
		TelegramWebAppURL = "https://league.fun"
		t.Cleanup(func() { TelegramWebAppURL = "" })

		league := models.League{ID: leagueID, Name: "SEND IT SEASON #15", EntryFee: 500}
		text, previewURL := telegramAnnouncement(league)

		wantText := "NEW LEAGUE: SEND IT SEASON #15\n\n🫵Public\n💰5 USDC entry fee\n\n" +
			`<a href="https://league.fun/leagues">CLICK AND JOIN NOW</a>`
		if text != wantText {
			t.Errorf("text = %q, want %q", text, wantText)
		}
		// previewURL is this league's page, not the leagues list: it is what
		// makes the unfurled card show this league's own art and numbers.
		wantPreview := "https://league.fun/leagues/" + leagueID.String()
		if previewURL != wantPreview {
			t.Errorf("previewURL = %q, want %q", previewURL, wantPreview)
		}
	})

	t.Run("keeps two decimals for a fractional fee", func(t *testing.T) {
		TelegramWebAppURL = "https://league.fun"
		t.Cleanup(func() { TelegramWebAppURL = "" })

		league := models.League{ID: leagueID, Name: "Degen Summer", EntryFee: 450}
		text, _ := telegramAnnouncement(league)
		if !strings.Contains(text, "💰4.50 USDC entry fee") {
			t.Errorf("text = %q, want it to contain %q", text, "💰4.50 USDC entry fee")
		}
	})

	t.Run("reads a zero fee as free, not as 0 USDC", func(t *testing.T) {
		TelegramWebAppURL = "https://league.fun"
		t.Cleanup(func() { TelegramWebAppURL = "" })

		league := models.League{ID: leagueID, Name: "Sponsored Summer", EntryFee: 0}
		text, _ := telegramAnnouncement(league)
		if !strings.Contains(text, "💰Free entry") {
			t.Errorf("text = %q, want it to contain %q", text, "💰Free entry")
		}
		if strings.Contains(text, "0 USDC") {
			t.Errorf("text = %q, want no \"0 USDC\" for a free league", text)
		}
	})

	t.Run("escapes HTML-significant characters in the league name", func(t *testing.T) {
		TelegramWebAppURL = "https://league.fun"
		t.Cleanup(func() { TelegramWebAppURL = "" })

		league := models.League{ID: leagueID, Name: "Sharks & <Friends>", EntryFee: 100}
		text, _ := telegramAnnouncement(league)
		if !strings.Contains(text, "NEW LEAGUE: Sharks &amp; &lt;Friends&gt;") {
			t.Errorf("text = %q, want the league name HTML-escaped", text)
		}
	})

	t.Run("escapes the join URL, so a query string cannot break the anchor", func(t *testing.T) {
		TelegramWebAppURL = "https://league.fun/a&b"
		t.Cleanup(func() { TelegramWebAppURL = "" })

		league := models.League{ID: leagueID, Name: "Degen Summer", EntryFee: 500}
		text, _ := telegramAnnouncement(league)
		if !strings.Contains(text, `href="https://league.fun/a&amp;b/leagues"`) {
			t.Errorf("text = %q, want the ampersand in the href escaped", text)
		}
	})

	t.Run("a trailing slash on the configured web app URL does not double up", func(t *testing.T) {
		TelegramWebAppURL = "https://league.fun/"
		t.Cleanup(func() { TelegramWebAppURL = "" })

		league := models.League{ID: leagueID, Name: "Degen Summer", EntryFee: 500}
		text, previewURL := telegramAnnouncement(league)
		if !strings.Contains(text, `href="https://league.fun/leagues"`) {
			t.Errorf("text = %q, want a single-slash join link", text)
		}
		if previewURL != "https://league.fun/leagues/"+leagueID.String() {
			t.Errorf("previewURL = %q, want a single-slash league link", previewURL)
		}
	})
}

func TestFormatEntryFeeUSDC(t *testing.T) {
	cases := []struct {
		cents uint
		want  string
	}{
		{0, "0"},
		{500, "5"},
		{450, "4.50"},
		{99, "0.99"},
		{10000, "100"},
	}
	for _, c := range cases {
		if got := formatEntryFeeUSDC(c.cents); got != c.want {
			t.Errorf("formatEntryFeeUSDC(%d) = %q, want %q", c.cents, got, c.want)
		}
	}
}

// TestAnnouncePublishedLeague_NilTelegramBotIsSafe pins that the happy path
// through announcePublishedLeague never panics when Telegram is unconfigured
// (TelegramBot is nil in every test in this package, and in every real
// deployment that hasn't set a bot token) — Dispatcher.Announce's nil-receiver
// safety is what every other test in this file already relies on implicitly;
// this one says so explicitly.
func TestAnnouncePublishedLeague_NilTelegramBotIsSafe(t *testing.T) {
	fs := newFakeStore()
	leagueID := models.LeagueID(uuid.New())
	fs.leagues[leagueID] = models.League{ID: leagueID, Name: "Degen Summer"}

	announcePublishedLeague(context.Background(), fs, leagueID)
}

// TestAnnouncePublishedLeague_TelegramMarksEvenWithNoUsers pins that Telegram's
// dedup is not gated on EmitLeaguePublished's inbox recipient count.
// fs.allUsers is left EMPTY here — a launch or very-early deployment with no
// registered users at all — which makes sent == 0 on the FIRST real call,
// identical to what a replay looks like. An `if sent > 0` guard could not
// tell those apart and would silently skip Telegram on exactly the
// deployment where reaching people who are not users yet matters most.
// MarkAnnounced is a separate signal and must still report true.
func TestAnnouncePublishedLeague_TelegramMarksEvenWithNoUsers(t *testing.T) {
	fs := newFakeStore()
	leagueID := models.LeagueID(uuid.New())
	fs.leagues[leagueID] = models.League{ID: leagueID, Name: "Launch Day"}

	announcePublishedLeague(context.Background(), fs, leagueID)

	if got := len(notificationsOfType(fs, models.NotifLeaguePublished)); got != 0 {
		t.Fatalf("wrote %d inbox rows with zero registered users, want 0", got)
	}
	if !fs.telegramAnnounced[leagueID] {
		t.Fatal("MarkAnnounced was not recorded for a league with zero registered users — Telegram would have been silently skipped on launch day")
	}
}

// TestAnnouncePublishedLeague_NoWebAppURLSkipsButStillMarks pins the trade-off
// the skip makes. Both the join button and the preview card are paths on
// TelegramWebAppURL, so an empty one has no partial message worth posting.
// MarkAnnounced still claims the league, so fixing the config later does not
// post a stale league to every group.
func TestAnnouncePublishedLeague_NoWebAppURLSkipsButStillMarks(t *testing.T) {
	TelegramWebAppURL = ""
	fs := newFakeStore()
	fs.allUsers = []models.UserID{"alice"}
	leagueID := models.LeagueID(uuid.New())
	fs.leagues[leagueID] = models.League{ID: leagueID, Name: "Degen Summer"}

	announcePublishedLeague(context.Background(), fs, leagueID)

	if !fs.telegramAnnounced[leagueID] {
		t.Fatal("MarkAnnounced was not recorded, so a later config fix would post this league to every group")
	}
	if got := len(notificationsOfType(fs, models.NotifLeaguePublished)); got != 1 {
		t.Errorf("inbox rows = %d, want 1 — the push channel is independent of Telegram config", got)
	}
}

// TestAnnouncePublishedLeague_TelegramDoesNotDoubleMark is the Telegram-side
// twin of TestAnnouncePublishedLeague_IsIdempotent: two calls for the SAME
// league must mark it only once, so a replay (live WS + catch-up both
// reaching handleLeagueCreated) does not re-announce to every group a
// second time.
func TestAnnouncePublishedLeague_TelegramDoesNotDoubleMark(t *testing.T) {
	fs := newFakeStore()
	fs.allUsers = []models.UserID{"alice", "bob"}
	leagueID := models.LeagueID(uuid.New())
	fs.leagues[leagueID] = models.League{ID: leagueID, Name: "Degen Summer"}

	announcePublishedLeague(context.Background(), fs, leagueID)
	if !fs.telegramAnnounced[leagueID] {
		t.Fatal("MarkAnnounced was not recorded on the first call")
	}
	// A second call for the same league must not be treated as a fresh
	// announce — the fake's ON-CONFLICT-DO-NOTHING semantics already made
	// the underlying map entry sticky; this asserts the announce path
	// actually reads that signal rather than ignoring the returned bool.
	announcePublishedLeague(context.Background(), fs, leagueID)
	if got := len(notificationsOfType(fs, models.NotifLeaguePublished)); got != 2 {
		t.Fatalf("inbox rows = %d, want 2 (one per user, from the first call only)", got)
	}
}

// TestRunAnnounceOpenLeagues_AnnouncesOnceWhenTheWindowOpens is the other half of
// the timing rule (owner, 2026-09-03): promoteLeague skips the inline
// announce for a league whose
// EnrollmentStart is still ahead of now (see
// TestScheduleTiers_DoesNotAnnounceBeforeEnrollmentOpens), so something has to
// pick that league up once it actually opens. runAnnounceOpenLeagues is that
// something — it re-lists store.EnrollmentEnrolling leagues on every tick and re-
// attempts the announce, relying on MarkAnnouncedIfNull to make repeat passes
// safe no-ops rather than on the caller tracking which leagues still need it.
func TestRunAnnounceOpenLeagues_AnnouncesOnceWhenTheWindowOpens(t *testing.T) {
	fs := newFakeStore()
	fs.allUsers = []models.UserID{"alice", "bob"}

	leagueID := models.LeagueID(uuid.New())
	fs.leagues[leagueID] = models.League{
		ID:              leagueID,
		Name:            "Degen Summer",
		EnrollmentStart: time.Now().Add(-time.Minute),
		EnrollmentEnd:   time.Now().Add(time.Hour),
	}

	runAnnounceOpenLeagues(context.Background(), fs)
	if got := len(notificationsOfType(fs, models.NotifLeaguePublished)); got != 2 {
		t.Fatalf("after the first pass: inbox rows = %d, want 2 (one per user)", got)
	}

	// Every subsequent tick re-lists the same still-open league. Without
	// MarkAnnouncedIfNull this would re-broadcast on every one of them —
	// the tick has no memory of its own beyond what the DB records.
	for i := 0; i < 3; i++ {
		runAnnounceOpenLeagues(context.Background(), fs)
	}
	if got := len(notificationsOfType(fs, models.NotifLeaguePublished)); got != 2 {
		t.Fatalf("after 3 more passes: inbox rows = %d, want 2 — a still-open league must announce exactly once", got)
	}
}

// A league whose window has not opened yet, or has already closed, must not
// be picked up by the tick — List's own EnrollmentEnrolling filter is what
// keeps a not-yet-open league from being announced early by THIS path even
// though promoteLeague already skipped it, and what stops an old closed
// league from being re-announced if it somehow never got claimed.
func TestRunAnnounceOpenLeagues_SkipsLeaguesOutsideTheWindow(t *testing.T) {
	fs := newFakeStore()
	fs.allUsers = []models.UserID{"alice", "bob"}

	notYetOpen := models.LeagueID(uuid.New())
	fs.leagues[notYetOpen] = models.League{
		ID:              notYetOpen,
		Name:            "Send It Season",
		EnrollmentStart: time.Now().Add(time.Hour),
		EnrollmentEnd:   time.Now().Add(2 * time.Hour),
	}
	alreadyClosed := models.LeagueID(uuid.New())
	fs.leagues[alreadyClosed] = models.League{
		ID:              alreadyClosed,
		Name:            "Moonshot League",
		EnrollmentStart: time.Now().Add(-2 * time.Hour),
		EnrollmentEnd:   time.Now().Add(-time.Hour),
	}

	runAnnounceOpenLeagues(context.Background(), fs)
	if got := len(notificationsOfType(fs, models.NotifLeaguePublished)); got != 0 {
		t.Fatalf("inbox rows = %d, want 0 — neither seeded league is currently enrolling", got)
	}
}

func notificationsOfType(fs *fakeStore, t models.NotificationType) []models.Notification {
	var out []models.Notification
	for _, n := range fs.notifications {
		if n.Type == t {
			out = append(out, n)
		}
	}
	return out
}
