import { leaguesQuery, summarizeLeague } from "@leaguefun/core";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useRef } from "react";
import { useSearchParams } from "react-router";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { LeagueRevealSheet } from "./LeagueRevealSheet";

/**
 * The winners reveal over the dashboard, for the league named by
 * `?reveal=<id>`. A completed card's View and Claim open it, so a player sees
 * the result and claims without leaving the grid (`docs/DECISIONS.md`,
 * 2026-12-01).
 *
 * The open state is the URL, as on league detail: a reload and Back both
 * work. Opening pushes (the card's link). Closing replaces, so Back does not
 * reopen what was just dismissed.
 *
 * `LeaguesPage` is on first paint, and the claim hooks and the canvas are
 * not, so the page loads this module lazily. It takes no props for that
 * reason: it reads the URL and the cached league list itself.
 */
export function DashboardReveal() {
  const [params, setParams] = useSearchParams();
  const id = params.get("reveal");
  const { isAuthenticated } = useAuth();
  const leagues = useQuery(leaguesQuery(apiClient));
  /*
    Every reveal opened in this page view stays mounted, closed, as league
    detail keeps its own. The claim's in-flight state lives in the sheet
    (`useClaim`), so an unmount on close would let a reopen send a second
    claim while the first is unconfirmed: `Gateway.claim()` still reads the
    undrained balance, and the preflight passes.
  */
  const opened = useRef<string[]>([]).current;
  if (id !== null && !opened.includes(id)) opened.push(id);
  const close = useCallback(() => {
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("reveal");
        return next;
      },
      { replace: true },
    );
  }, [setParams]);

  const nowMs = Date.now();
  return (
    <>
      {opened.map((openedId) => {
        const league = leagues.data?.find((entry) => entry.id === openedId);
        if (!league) return null;
        const live =
          isAuthenticated &&
          league.joined &&
          summarizeLeague(league, nowMs).phase === "completed";
        if (!live) return null;
        // Keyed, so each league keeps its own foil and its own claim.
        return (
          <LeagueRevealSheet
            key={league.id}
            league={league}
            live={live}
            open={openedId === id}
            onClose={close}
          />
        );
      })}
    </>
  );
}
