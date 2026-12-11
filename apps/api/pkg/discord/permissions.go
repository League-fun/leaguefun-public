package discord

import (
	"fmt"
	"strconv"
)

const (
	PermissionCreateInstantInvite uint64 = 1 << 0
	PermissionAdministrator       uint64 = 1 << 3
	PermissionViewChannel         uint64 = 1 << 10
	PermissionSendMessages        uint64 = 1 << 11
	PermissionEmbedLinks          uint64 = 1 << 14
)

func permissionBits(value string) (uint64, error) {
	if value == "" {
		return 0, nil
	}
	bits, err := strconv.ParseUint(value, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("discord: invalid permission bits %q: %w", value, err)
	}
	return bits, nil
}

func applyOverwrite(permissions, allow, deny uint64) uint64 {
	return permissions&^deny | allow
}

// EffectivePermissions follows Discord's overwrite order for one guild channel.
func EffectivePermissions(guildID string, roles []Role, member Member, channel Channel) (uint64, error) {
	memberRoles := make(map[string]bool, len(member.Roles))
	for _, id := range member.Roles {
		memberRoles[id] = true
	}
	var permissions uint64
	for _, role := range roles {
		if role.ID != guildID && !memberRoles[role.ID] {
			continue
		}
		bits, err := permissionBits(role.Permissions)
		if err != nil {
			return 0, err
		}
		permissions |= bits
	}
	if permissions&PermissionAdministrator != 0 {
		return ^uint64(0), nil
	}
	for _, overwrite := range channel.PermissionOverwrites {
		if overwrite.Type == 0 && overwrite.ID == guildID {
			allow, err := permissionBits(overwrite.Allow)
			if err != nil {
				return 0, err
			}
			deny, err := permissionBits(overwrite.Deny)
			if err != nil {
				return 0, err
			}
			permissions = applyOverwrite(permissions, allow, deny)
			break
		}
	}
	var roleAllow, roleDeny uint64
	for _, overwrite := range channel.PermissionOverwrites {
		if overwrite.Type != 0 || overwrite.ID == guildID || !memberRoles[overwrite.ID] {
			continue
		}
		allow, err := permissionBits(overwrite.Allow)
		if err != nil {
			return 0, err
		}
		deny, err := permissionBits(overwrite.Deny)
		if err != nil {
			return 0, err
		}
		roleAllow |= allow
		roleDeny |= deny
	}
	permissions = applyOverwrite(permissions, roleAllow, roleDeny)
	for _, overwrite := range channel.PermissionOverwrites {
		if overwrite.Type == 1 && overwrite.ID == member.UserID {
			allow, err := permissionBits(overwrite.Allow)
			if err != nil {
				return 0, err
			}
			deny, err := permissionBits(overwrite.Deny)
			if err != nil {
				return 0, err
			}
			permissions = applyOverwrite(permissions, allow, deny)
			break
		}
	}
	return permissions, nil
}

func HasPermissions(actual uint64, required uint64) bool {
	return actual&required == required
}
