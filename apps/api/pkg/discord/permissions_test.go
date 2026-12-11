package discord

import "testing"

func TestEffectivePermissions(t *testing.T) {
	const guildID = "12345678901234567"
	const botID = "92345678901234567"
	roles := []Role{
		{ID: guildID, Permissions: "1025"},
		{ID: "22345678901234567", Permissions: "18432"},
	}
	member := Member{UserID: botID, Roles: []string{"22345678901234567"}}
	for _, tc := range []struct {
		name    string
		roles   []Role
		channel Channel
		want    uint64
	}{
		{name: "base role permissions", roles: roles, want: PermissionViewChannel | PermissionSendMessages | PermissionEmbedLinks | PermissionCreateInstantInvite},
		{name: "administrator bypasses overwrites", roles: []Role{{ID: guildID, Permissions: "8"}}, channel: Channel{PermissionOverwrites: []PermissionOverwrite{{ID: guildID, Type: 0, Deny: "18433"}}}, want: ^uint64(0)},
		{name: "everyone overwrite then role aggregate", roles: roles, channel: Channel{PermissionOverwrites: []PermissionOverwrite{
			{ID: guildID, Type: 0, Deny: "2048"},
			{ID: "22345678901234567", Type: 0, Allow: "2048", Deny: "16384"},
		}}, want: PermissionViewChannel | PermissionSendMessages | PermissionCreateInstantInvite},
		{name: "member overwrite is last", roles: roles, channel: Channel{PermissionOverwrites: []PermissionOverwrite{
			{ID: "22345678901234567", Type: 0, Deny: "2048"},
			{ID: botID, Type: 1, Allow: "2048", Deny: "1024"},
		}}, want: PermissionSendMessages | PermissionEmbedLinks | PermissionCreateInstantInvite},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := EffectivePermissions(guildID, tc.roles, member, tc.channel)
			if err != nil || got != tc.want {
				t.Fatalf("EffectivePermissions = %d, %v; want %d", got, err, tc.want)
			}
		})
	}
}

func TestEffectivePermissionsRejectsMalformedBits(t *testing.T) {
	_, err := EffectivePermissions("12345678901234567", []Role{{ID: "12345678901234567", Permissions: "bad"}}, Member{}, Channel{})
	if err == nil {
		t.Fatal("malformed permissions were accepted")
	}
}
