import {
  formatMinXp,
  formatXp,
  type GateAction,
  gateAction,
  gatedLeagueAccess,
  type JoinRefusal,
  type LeagueGate,
  leagueEligibilityQuery,
  xpGateLabel,
} from "@leaguefun/core";
import { Badge, Button, buttonClasses } from "@leaguefun/ui";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useCallback } from "react";
import { Link } from "react-router";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { SignInCta } from "./SignInCta";

export interface LeagueGatePanelProps {
  gate: LeagueGate;
  refusal: JoinRefusal;
  /** The player's XP from the eligibility check, once it answered. */
  xp?: number | null;
  onLinkDiscord: () => Promise<void>;
  onRetry: () => Promise<unknown> | unknown;
}

function guildName(gate: LeagueGate): string {
  return gate.discord?.guildName ?? "community";
}

function gateMessage(action: GateAction, gate: LeagueGate): string {
  switch (action.kind) {
    case "link_discord":
      return "Link your Discord account to join.";
    case "join_server":
      return `Join the ${guildName(gate)} Discord to enter.`;
    case "need_role":
      return `You need the ${action.roles.join(" or ")} role in ${guildName(gate)}.`;
    case "need_xp": {
      // The way to earn the XP matches the button under it.
      const earn = action.rewardHub
        ? "Complete Reward Hub quests to earn XP."
        : "Play public leagues to earn XP.";
      const have =
        action.xp === null ? "" : ` You have ${formatXp(action.xp)}.`;
      return `You need ${formatMinXp(action.minXp)} XP to enter this league.${have} ${earn}`;
    }
    case "retry":
      return gate.discord
        ? "We could not check Discord. Try again."
        : "We could not check your eligibility. Try again.";
    case "blocked":
      return action.message;
  }
}

/** The gated-league action chosen by core, with no eligibility policy here. */
export function LeagueGatePanel({
  gate,
  refusal,
  xp = null,
  onLinkDiscord,
  onRetry,
}: LeagueGatePanelProps) {
  const action = gateAction(refusal, gate, xp);
  const retry = useCallback(() => void onRetry(), [onRetry]);

  const linkDiscord = useCallback(async () => {
    await onLinkDiscord();
    await onRetry();
  }, [onLinkDiscord, onRetry]);

  let control: ReactNode = null;
  if (action.kind === "link_discord") {
    control = (
      <Button fullWidth size="lg" onClick={() => void linkDiscord()}>
        Link Discord
      </Button>
    );
  } else if (action.kind === "join_server") {
    control = (
      <a
        href={action.url}
        target="_blank"
        rel="noreferrer"
        className={buttonClasses({ size: "lg", fullWidth: true })}
      >
        Join the server
      </a>
    );
  } else if (action.kind === "need_xp" && action.rewardHub) {
    control = (
      <Link
        to="/reward-hub"
        className={buttonClasses({ size: "lg", fullWidth: true })}
      >
        Earn {formatMinXp(action.minXp)} XP in the Reward Hub
      </Link>
    );
  } else if (action.kind === "retry") {
    control = (
      <Button fullWidth size="lg" onClick={retry}>
        Try again
      </Button>
    );
  }

  return (
    <div className="flex w-full flex-col gap-3 rounded-lg border border-line bg-surface/60 p-3 text-center">
      <p className="text-sm font-semibold text-text">
        {gateMessage(action, gate)}
      </p>
      {control}
    </div>
  );
}

export function LeagueGateBadges({
  gate,
  tone = "accent",
}: {
  gate: LeagueGate;
  /** `scrim` over a cover photo, where the soft accent tint disappears. */
  tone?: "accent" | "scrim";
}) {
  return (
    <>
      {gate.minXp > 0 ? (
        <Badge tone={tone}>{xpGateLabel(gate.minXp)}</Badge>
      ) : null}
      {gate.discord ? (
        <Badge tone={tone}>Members of {gate.discord.guildName}</Badge>
      ) : null}
    </>
  );
}

/** Replaces a join action until the authenticated player passes the gate. */
export function LeagueEligibilityAction({
  leagueId,
  gate,
  children,
}: {
  leagueId: string;
  gate: LeagueGate;
  children: ReactNode;
}) {
  const { host, isAuthenticated } = useAuth();
  const eligibility = useQuery({
    ...leagueEligibilityQuery(apiClient, leagueId),
    enabled: isAuthenticated,
  });
  const access = gatedLeagueAccess(isAuthenticated, eligibility.data?.eligible);

  if (access.kind === "open") return children;

  if (access.kind === "sign_in") {
    return (
      <SignInCta fullWidth size="lg">
        Sign in to check eligibility
      </SignInCta>
    );
  }

  if (eligibility.isPending) {
    return (
      <p className="flex min-h-[50px] w-full items-center justify-center rounded-full border border-line bg-surface/40 text-sm font-semibold text-text-muted">
        Checking eligibility…
      </p>
    );
  }

  return (
    <LeagueGatePanel
      gate={gate}
      refusal={eligibility.data?.refusal ?? "discord_unavailable"}
      xp={eligibility.data?.xp}
      onLinkDiscord={() => host.linkDiscord?.() ?? Promise.resolve()}
      onRetry={() => eligibility.refetch()}
    />
  );
}
