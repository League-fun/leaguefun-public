import { ApiError } from "@leaguefun/core";
import { Button, buttonClasses, Select, Switch } from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import type { DiscordGateBody } from "../lib/api";
import {
  discordChannelsQuery,
  discordGuildsQuery,
  discordInviteQuery,
  discordRolesQuery,
} from "../lib/queries";
import { DiscordGateGuide } from "./DiscordGateGuide";

export function DiscordGateFields({
  value,
  onChange,
}: {
  value: DiscordGateBody | null;
  onChange: (value: DiscordGateBody | null) => void;
}) {
  const invite = useQuery(discordInviteQuery());
  const inviteUrl = invite.data?.url ?? null;
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const [guideOpen, setGuideOpen] = useState(false);
  const guideId = useId();
  const guilds = useQuery(discordGuildsQuery());
  const guildId = value?.guild_id ?? "";
  const roles = useQuery(discordRolesQuery(guildId));
  const channels = useQuery(discordChannelsQuery(guildId));
  const unconfigured =
    guilds.error instanceof ApiError &&
    guilds.error.status === 503 &&
    guilds.error.message === "discord_unconfigured";

  const toggleRole = (roleId: string, checked: boolean) => {
    if (!value) return;
    onChange({
      ...value,
      role_ids: checked
        ? [...value.role_ids, roleId]
        : value.role_ids.filter((id) => id !== roleId),
    });
  };

  return (
    <fieldset className="flex flex-col gap-3 rounded-md border border-line p-3">
      <div className="flex min-h-11 items-center justify-between gap-3">
        <div>
          <legend className="text-sm font-semibold text-text">
            Discord gate
          </legend>
          <p className="text-xs text-text-muted">
            Limit entry to members of one Discord server.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={guideOpen}
            aria-controls={guideId}
            onClick={() => setGuideOpen(!guideOpen)}
          >
            {guideOpen ? "Hide guide" : "Guide"}
          </Button>
          <Switch
            label="Discord gate"
            checked={value !== null}
            disabled={guilds.isPending || unconfigured}
            onChange={(checked) => {
              if (!checked) {
                onChange(null);
                return;
              }
              onChange({
                guild_id: guilds.data?.[0]?.id ?? "",
                role_ids: [],
                channel_id: null,
              });
            }}
          />
        </div>
      </div>

      {guideOpen ? <DiscordGateGuide id={guideId} /> : null}

      {unconfigured ? (
        <p className="text-sm text-danger">
          The Discord bot is not configured on this server.
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2">
        {inviteUrl ? (
          <a
            href={inviteUrl}
            target="_blank"
            rel="noreferrer"
            className={buttonClasses({ variant: "ghost", size: "sm" })}
          >
            Invite bot
          </a>
        ) : (
          <Button type="button" variant="ghost" size="sm" disabled>
            Invite bot
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!inviteUrl}
          onClick={() => {
            if (!inviteUrl) return;
            navigator.clipboard.writeText(inviteUrl).then(
              () => setCopy("copied"),
              () => setCopy("failed"),
            );
          }}
        >
          {copy === "copied" ? "Copied" : "Copy link"}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={guilds.isFetching}
          onClick={() => void guilds.refetch()}
        >
          Refresh servers
        </Button>
      </div>

      {copy === "failed" && inviteUrl ? (
        <p className="break-all text-xs text-text-muted">
          Copy this link by hand: {inviteUrl}
        </p>
      ) : null}
      {invite.isError && !unconfigured ? (
        <p className="text-sm text-danger">Couldn't load the invite link.</p>
      ) : null}
      {guilds.isError && !unconfigured ? (
        <p className="text-sm text-danger">
          Couldn't load the bot's servers from Discord. Try Refresh servers.
        </p>
      ) : null}
      {guilds.data?.length === 0 ? (
        <p className="text-xs text-text-muted">
          The bot is in no server yet. Invite it, then return to this tab.
        </p>
      ) : null}

      {value ? (
        <>
          <Select
            label="Discord server"
            value={value.guild_id}
            placeholder="Choose a server"
            options={(guilds.data ?? []).map((guild) => ({
              value: guild.id,
              label: guild.name,
            }))}
            onChange={(event) =>
              onChange({
                guild_id: event.target.value,
                role_ids: [],
                channel_id: null,
              })
            }
          />

          <fieldset className="grid gap-1.5 sm:grid-cols-2">
            <legend className="mb-1.5 text-sm font-medium text-text-secondary">
              Required roles
            </legend>
            <p className="text-xs text-text-muted sm:col-span-2">
              {value.role_ids.length === 0
                ? "Every server member can join. Check roles to limit it."
                : "A member needs any one of the checked roles."}
            </p>
            <RoleChoice
              label="Any member"
              checked={value.role_ids.length === 0}
              onChange={() => onChange({ ...value, role_ids: [] })}
            />
            {(roles.data ?? []).map((role) => (
              <RoleChoice
                key={role.id}
                label={role.name}
                checked={value.role_ids.includes(role.id)}
                onChange={(checked) => toggleRole(role.id, checked)}
              />
            ))}
          </fieldset>

          <Select
            label="Post channel"
            value={value.channel_id ?? ""}
            placeholder="Choose a channel"
            options={(channels.data ?? []).map((channel) => ({
              value: channel.id,
              label: `#${channel.name}`,
            }))}
            onChange={(event) =>
              onChange({ ...value, channel_id: event.target.value || null })
            }
          />
        </>
      ) : null}
    </fieldset>
  );
}

function RoleChoice({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex min-h-11 items-center gap-3 rounded-xs border border-line bg-field px-3 text-sm text-text">
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
        className="size-5 accent-accent"
      />
      {label}
    </label>
  );
}
