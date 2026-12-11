package telegram

import (
	"crypto/sha256"
	"crypto/subtle"
	"time"
)

// Update is Telegram's webhook payload, narrowed to the ONE field this bot
// ever asks for. It never subscribes to message updates (SetWebhook's
// allowed_updates is exactly ["my_chat_member"]), so there is nothing to
// decode here that could contain what someone said in a group — the type
// itself is the scoping.
type Update struct {
	UpdateID     int64              `json:"update_id"`
	MyChatMember *ChatMemberUpdated `json:"my_chat_member"`
}

// ChatMemberUpdated is Telegram's chat_member_updated object, narrowed to the
// chat identity, when the change happened, and the bot's new status.
type ChatMemberUpdated struct {
	Chat Chat `json:"chat"`
	// Date is Telegram's own Unix timestamp for this change — the ordering
	// guard UpsertChat/RemoveChat need, since delivery over up to 40
	// concurrent connections carries no ordering guarantee of its own.
	Date          int64      `json:"date"`
	NewChatMember ChatMember `json:"new_chat_member"`
}

// EventAt converts Date to the time.Time the store repo's ordering guard
// compares against.
func (u ChatMemberUpdated) EventAt() time.Time {
	return time.Unix(u.Date, 0)
}

// Chat identifies the group. Type distinguishes "group"/"supergroup" (what
// this feature means by "a group chat the bot is in") from "channel" (the
// bot needs admin rights to post there at all — a different product surface)
// and "private" (a 1:1 DM with the bot, which fires my_chat_member updates
// too — a player opening a chat with the bot must never end up on the
// broadcast list).
type Chat struct {
	ID    int64  `json:"id"`
	Type  string `json:"type"`
	Title string `json:"title"`
}

// ChatMember carries the bot's membership status after the change, plus the
// one field that qualifies "restricted" (see IsActiveMembership). Telegram
// only ever populates IsMember for the restricted variant of this object;
// it decodes to false — the zero value — for every other status, which is
// why IsActiveMembership never reads it outside that one case.
type ChatMember struct {
	Status   string `json:"status"`
	IsMember bool   `json:"is_member"`
}

// IsGroupChat reports whether chatType is one this feature tracks.
func IsGroupChat(chatType string) bool {
	return chatType == "group" || chatType == "supergroup"
}

// IsActiveMembership reports whether member still lets the bot post here.
// Telegram's chat member statuses: creator, administrator, member,
// restricted, left, kicked.
func IsActiveMembership(member ChatMember) bool {
	switch member.Status {
	case "creator", "administrator", "member":
		return true
	case "restricted":
		// "restricted" is TWO different facts folded into one status, and
		// only one of them is about the bot's own standing: an ordinary
		// member can be restricted (muted from posting media, say) while
		// the BOT is still a member and can post — is_member: true. A
		// restricted member who is NOT a member — effectively banned via
		// this status rather than "kicked" — has is_member: false, and
		// treating that as active would keep announcing to a chat the bot
		// cannot actually reach.
		return member.IsMember
	default: // "left", "kicked", or anything Telegram adds later — fail closed
		return false
	}
}

// VerifyWebhookSecret checks the X-Telegram-Bot-Api-Secret-Token header
// against the secret this deployment registered with SetWebhook.
//
// This is the ONLY thing standing between the webhook endpoint and anyone
// who can reach it, since the endpoint itself is otherwise unauthenticated
// by necessity — Telegram cannot present a bearer credential of ours. An
// empty configured secret always fails closed rather than comparing against
// "", which would make every unset deployment accept an unsigned header.
//
// Hashed before comparing, not compared directly: subtle.ConstantTimeCompare
// is only timing-safe for EQUAL-LENGTH inputs — a length mismatch short-
// circuits immediately (see its doc comment), and header is attacker-
// controlled length. Comparing two fixed-size SHA-256 digests instead removes
// that branch entirely, so the guarantee holds regardless of what length of
// header shows up. Mirrors pkg/adminauth's bearer check, whose two operands
// happen to already be equal-length by construction (both are Argon2 outputs
// sized from the same len(want)) — this doesn't have that luxury, since
// header is whatever request headers the world decides to send.
func VerifyWebhookSecret(header, configured string) bool {
	if configured == "" {
		return false
	}
	got := sha256.Sum256([]byte(header))
	want := sha256.Sum256([]byte(configured))
	return subtle.ConstantTimeCompare(got[:], want[:]) == 1
}
