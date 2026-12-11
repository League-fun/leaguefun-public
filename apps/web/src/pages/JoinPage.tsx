import { capturePendingReferral } from "@leaguefun/core";
import { Navigate, useSearchParams } from "react-router";
import { inviteStore } from "../lib/inviteStore";

/**
 * Public landing for shareable links: `league.fun/join?ref=CODE` for a
 * referral code and `league.fun/join?invite=CODE` for a free invite code. Both
 * go into the one pending slot: a player signs up with one code, and the
 * server tells the kinds apart by length.
 *
 * Captures `?ref=` into storage before anything can wipe the URL: the X sign-in
 * is a full-page OAuth redirect that returns without the query params. The
 * capture is synchronous during render, because an effect leaves a frame where
 * navigation wins the race.
 *
 * The backend checks the stored code at registration.
 */
export function JoinPage() {
  const [params] = useSearchParams();
  const ref = params.get("invite") ?? params.get("ref") ?? "";

  capturePendingReferral(inviteStore, ref);

  return <Navigate to="/login" replace />;
}
