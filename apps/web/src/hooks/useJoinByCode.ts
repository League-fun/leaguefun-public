import {
  ApiError,
  leagueByCodeQuery,
  normalizeEntryCode,
} from "@leaguefun/core";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useNavigate } from "react-router";
import { apiClient } from "../lib/api";

/**
 * The invite-code lookup: one implementation for the leagues page's inline
 * form and for the custom-league sheet.
 *
 * A match sends the player to that league's draft. The by-code response
 * redacts `entry_code`, and a custom league's detail endpoint answers 404 to
 * an outsider. Therefore the typed code travels in the URL, and the draft
 * screen attaches it to the join payload.
 */
export interface JoinByCode {
  code: string;
  setCode: (value: string) => void;
  error: string | null;
  /** Set when the code names a league the player is already in. */
  joinedLeagueId: string | null;
  busy: boolean;
  submit: () => Promise<void>;
}

export function useJoinByCode(onFound?: () => void): JoinByCode {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [code, setCodeValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [joinedLeagueId, setJoinedLeagueId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The field stays editable during a lookup. An answer for a code the
  // player has since changed must not land under the new code.
  const codeRef = useRef("");

  const setCode = (value: string) => {
    codeRef.current = value.toUpperCase();
    setCodeValue(value.toUpperCase());
    setError(null);
    setJoinedLeagueId(null);
  };

  const submit = async () => {
    // A held-down Enter must not start a second lookup.
    if (busy) return;
    setError(null);
    setJoinedLeagueId(null);

    const normalized = normalizeEntryCode(code);
    if (!normalized) {
      setError("Entry codes are 4 letters followed by 2 digits, like ABCD12.");
      return;
    }

    setBusy(true);
    try {
      // fetchQuery so the league lands in the cache the draft page reads.
      const league = await queryClient.fetchQuery(
        leagueByCodeQuery(apiClient, normalized),
      );
      if (normalizeEntryCode(codeRef.current) !== normalized) return;
      if (league.joined) {
        setJoinedLeagueId(league.id);
        setError("You're already in this league.");
        return;
      }
      onFound?.();
      void navigate(
        `/leagues/${encodeURIComponent(league.id)}/draft?code=${normalized}`,
      );
    } catch (caught) {
      if (normalizeEntryCode(codeRef.current) !== normalized) return;
      if (caught instanceof ApiError && caught.status === 404) {
        setError("No league found for this code.");
      } else if (caught instanceof ApiError && caught.status === 409) {
        setError(
          "This code matches more than one open league right now. Ask the league creator for help.",
        );
      } else {
        setError(
          caught instanceof Error ? caught.message : "Something went wrong.",
        );
      }
    } finally {
      setBusy(false);
    }
  };

  return { code, setCode, error, joinedLeagueId, busy, submit };
}
