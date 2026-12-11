import { useQuery } from "@tanstack/react-query";
import { payoutPreviewQuery } from "../lib/queries";

/** The API owns this calculation so the form cannot drift from settlement. */
export function PayoutShape({
  winnerShareBps,
  payoutAlphaBps,
  fixedPrizeSplitBps,
}: {
  winnerShareBps: number;
  payoutAlphaBps: number;
  fixedPrizeSplitBps: number[];
}) {
  const payout = useQuery(
    payoutPreviewQuery(winnerShareBps, payoutAlphaBps, fixedPrizeSplitBps),
  );

  if (payout.isPending) {
    return (
      <p className="text-xs text-text-secondary">Working out what this pays…</p>
    );
  }
  if (payout.isError) {
    return <p className="text-xs text-danger">{payout.error.message}</p>;
  }

  return (
    <div className="flex flex-col gap-2 rounded-md bg-surface-raised px-3 py-3">
      <p className="text-sm text-text">{payout.data.summary}</p>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {payout.data.top.map((rank) => (
          <span key={rank.rank} className="text-xs text-text-secondary">
            rank {rank.rank}: <span className="text-text">{rank.percent}</span>
          </span>
        ))}
        {payout.data.top.every(
          (rank) => rank.rank !== payout.data.last_winner.rank,
        ) && (
          <span className="text-xs text-text-secondary">
            last paid (rank {payout.data.last_winner.rank}):{" "}
            <span className="text-text">{payout.data.last_winner.percent}</span>
          </span>
        )}
      </div>
      <p className="text-xs text-text-muted">
        Shares of the prize pool, for a league of {payout.data.players} players.
        The pool is 95% of the entry fees.
      </p>
    </div>
  );
}
