package telegram

import (
	"encoding/json"
	"testing"
)

func TestIsGroupChat(t *testing.T) {
	cases := map[string]bool{
		"group":      true,
		"supergroup": true,
		"private":    false,
		"channel":    false,
		"":           false,
	}
	for chatType, want := range cases {
		if got := IsGroupChat(chatType); got != want {
			t.Errorf("IsGroupChat(%q) = %v, want %v", chatType, got, want)
		}
	}
}

func TestIsActiveMembership(t *testing.T) {
	cases := []struct {
		name   string
		member ChatMember
		want   bool
	}{
		{"creator", ChatMember{Status: "creator"}, true},
		{"administrator", ChatMember{Status: "administrator"}, true},
		{"member", ChatMember{Status: "member"}, true},
		{"restricted member (is_member: true)", ChatMember{Status: "restricted", IsMember: true}, true},
		{"restricted non-member (is_member: false) — effectively banned via this status", ChatMember{Status: "restricted", IsMember: false}, false},
		{"left", ChatMember{Status: "left"}, false},
		{"kicked", ChatMember{Status: "kicked"}, false},
		{"empty status", ChatMember{Status: ""}, false},
		{"unknown future status fails closed", ChatMember{Status: "something_new_telegram_adds_later"}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := IsActiveMembership(tc.member); got != tc.want {
				t.Errorf("IsActiveMembership(%+v) = %v, want %v", tc.member, got, tc.want)
			}
		})
	}
}

func TestVerifyWebhookSecret(t *testing.T) {
	cases := []struct {
		name       string
		header     string
		configured string
		want       bool
	}{
		{"matching secret", "correct-secret", "correct-secret", true},
		{"wrong secret", "wrong", "correct-secret", false},
		{"empty header", "", "correct-secret", false},
		{
			name:   "unconfigured secret always fails closed, even against an empty header",
			header: "", configured: "", want: false,
		},
		{
			name:   "unconfigured secret fails closed even if the header happens to be empty-string too",
			header: "anything", configured: "", want: false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := VerifyWebhookSecret(tc.header, tc.configured); got != tc.want {
				t.Errorf("VerifyWebhookSecret(%q, %q) = %v, want %v", tc.header, tc.configured, got, tc.want)
			}
		})
	}
}

func TestUpdate_UnmarshalsMyChatMember(t *testing.T) {
	// A trimmed real my_chat_member webhook payload (Telegram Bot API docs
	// example shape) — proves the JSON tags actually line up with the wire
	// format, not just with each other.
	raw := `{
		"update_id": 123456789,
		"my_chat_member": {
			"chat": {"id": -1001234567890, "type": "supergroup", "title": "League.fun Announcements"},
			"from": {"id": 42, "is_bot": false, "first_name": "Ada"},
			"date": 1735689600,
			"old_chat_member": {"status": "left"},
			"new_chat_member": {"status": "member"}
		}
	}`

	var update Update
	if err := json.Unmarshal([]byte(raw), &update); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if update.UpdateID != 123456789 {
		t.Errorf("UpdateID = %d, want 123456789", update.UpdateID)
	}
	if update.MyChatMember == nil {
		t.Fatal("MyChatMember is nil")
	}
	if update.MyChatMember.Chat.ID != -1001234567890 {
		t.Errorf("Chat.ID = %d, want -1001234567890", update.MyChatMember.Chat.ID)
	}
	if update.MyChatMember.Chat.Type != "supergroup" {
		t.Errorf("Chat.Type = %q, want supergroup", update.MyChatMember.Chat.Type)
	}
	if update.MyChatMember.Chat.Title != "League.fun Announcements" {
		t.Errorf("Chat.Title = %q, want %q", update.MyChatMember.Chat.Title, "League.fun Announcements")
	}
	if update.MyChatMember.NewChatMember.Status != "member" {
		t.Errorf("NewChatMember.Status = %q, want member", update.MyChatMember.NewChatMember.Status)
	}
	if update.MyChatMember.Date != 1735689600 {
		t.Errorf("Date = %d, want 1735689600", update.MyChatMember.Date)
	}
	if got := update.MyChatMember.EventAt().Unix(); got != 1735689600 {
		t.Errorf("EventAt().Unix() = %d, want 1735689600", got)
	}
}

func TestChatMember_DecodesIsMemberForRestricted(t *testing.T) {
	raw := `{"status": "restricted", "is_member": false}`
	var member ChatMember
	if err := json.Unmarshal([]byte(raw), &member); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if member.Status != "restricted" || member.IsMember != false {
		t.Errorf("member = %+v, want {Status:restricted IsMember:false}", member)
	}
}

func TestUpdate_NonMyChatMemberUpdateDecodesToNilPointer(t *testing.T) {
	// A message update — never subscribed to (allowed_updates is
	// ["my_chat_member"] only), but must still decode safely if one ever
	// arrived rather than panicking the handler.
	raw := `{"update_id": 1, "message": {"text": "hello"}}`

	var update Update
	if err := json.Unmarshal([]byte(raw), &update); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if update.MyChatMember != nil {
		t.Fatalf("MyChatMember = %+v, want nil", update.MyChatMember)
	}
}
