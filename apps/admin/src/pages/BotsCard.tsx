import { formatDateTime } from "@leaguefun/core";
import { Button, Card, ErrorState, Input, Skeleton } from "@leaguefun/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  adminApi,
  type BotAllocation,
  type BotGameMode,
  unwrapMutation,
} from "../lib/api";
import {
  BOT_PRESETS,
  botChangeSummary,
  botCountIssue,
  botRefusalText,
} from "../lib/bots";
import { adminQueryKeys, botsQuery } from "../lib/queries";

/**
 * Bot players for one competition (docs/DECISIONS.md, 2026-12-03). The
 * component takes the game mode, so FLY HIGH and The Arcade can mount it when
 * their bot runners exist.
 */
export function BotsCard({
  gameMode,
  competitionId,
}: {
  gameMode: BotGameMode;
  competitionId: string;
}) {
  const bots = useQuery(botsQuery(gameMode, competitionId));

  if (bots.isPending) {
    return (
      <Card title="Bot players">
        <div className="flex flex-col gap-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      </Card>
    );
  }
  if (bots.isError) {
    return (
      <Card title="Bot players">
        <ErrorState
          message={`Bots failed to load: ${botRefusalText(bots.error.message)}`}
          onRetry={() => void bots.refetch()}
        />
      </Card>
    );
  }
  return <BotsForm allocation={bots.data} />;
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-xs font-medium uppercase tracking-wide text-text-muted">
        {label}
      </span>
      <span className="text-sm text-text">{value}</span>
    </div>
  );
}

function BotsForm({ allocation }: { allocation: BotAllocation }) {
  const queryClient = useQueryClient();
  const [count, setCount] = useState(String(allocation.target_count));
  // The count a press of Apply asked for, shown with what it does until the
  // operator confirms or cancels.
  const [pending, setPending] = useState<number | null>(null);
  const current = allocation.bots_joined + allocation.bots_planned;

  const save = useMutation({
    mutationFn: (target: number) =>
      unwrapMutation(
        adminApi.setBots(
          allocation.game_mode,
          allocation.competition_id,
          target,
          current,
        ),
      ),
    onSuccess: (next) => {
      queryClient.setQueryData(
        adminQueryKeys.bots.one(next.game_mode, next.competition_id),
        next,
      );
      setCount(String(next.target_count));
      void queryClient.invalidateQueries({
        queryKey: adminQueryKeys.leagues.detail(next.competition_id),
      });
    },
    onSettled: () => setPending(null),
  });

  const issue = botCountIssue(count, allocation.max_bots);
  const raiseBlocked =
    allocation.refusal !== "" && issue === null && Number(count) > current;

  return (
    <Card title="Bot players">
      <div className="flex flex-col gap-4">
        <p className="text-sm text-text-secondary">
          Bots fill the league so real players have rivals. A bot joins at a
          spread-out time while enrollment is open, picks its own team, and
          scores like any player. It is never on chain and never paid.
        </p>
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <Fact label="Real players" value={String(allocation.real_players)} />
          <Fact label="Bots joined" value={String(allocation.bots_joined)} />
          <Fact label="Bots waiting" value={String(allocation.bots_planned)} />
          <Fact label="Target" value={String(allocation.target_count)} />
        </div>
        {allocation.refusal !== "" ? (
          <p className="text-sm text-warn">
            {botRefusalText(allocation.refusal)}
          </p>
        ) : null}
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (issue || raiseBlocked || save.isPending) return;
            setPending(Number(count));
          }}
        >
          <div className="flex flex-wrap items-end gap-3">
            {BOT_PRESETS.map((preset) => (
              <Button
                key={preset}
                type="button"
                variant={count === String(preset) ? "primary" : "ghost"}
                aria-pressed={count === String(preset)}
                onClick={() => {
                  setCount(String(preset));
                  setPending(null);
                }}
              >
                {preset}
              </Button>
            ))}
            <div className="w-36">
              <Input
                label="Number of bots"
                type="number"
                inputMode="numeric"
                min={0}
                max={allocation.max_bots}
                value={count}
                onChange={(event) => {
                  setCount(event.target.value);
                  setPending(null);
                }}
              />
            </div>
            <Button
              type="submit"
              disabled={issue !== null || raiseBlocked}
              loading={save.isPending}
            >
              Apply
            </Button>
            <Button
              type="button"
              variant="danger"
              disabled={current === 0 || save.isPending}
              onClick={() => setPending(0)}
            >
              Remove all bots
            </Button>
          </div>
          {issue && count !== "" ? (
            <p className="text-sm text-warn">{issue}</p>
          ) : null}
        </form>
        {pending !== null ? (
          <div className="flex flex-col gap-3 rounded-md border border-line p-3">
            <p className="text-sm text-text">
              {botChangeSummary(
                current,
                pending,
                allocation.can_remove_joined,
                allocation.bots_joined,
              )}
            </p>
            <div className="flex gap-3">
              <Button
                type="button"
                loading={save.isPending}
                onClick={() => save.mutate(pending)}
              >
                Confirm
              </Button>
              <Button
                type="button"
                variant="ghost"
                disabled={save.isPending}
                onClick={() => setPending(null)}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : null}
        {save.isError ? (
          <p role="alert" className="text-sm text-danger">
            Failed: {botRefusalText(save.error.message)}
          </p>
        ) : null}
        {allocation.updated_by && allocation.updated_at ? (
          <p className="text-xs text-text-muted">
            Last set by {allocation.updated_by} on{" "}
            {formatDateTime(allocation.updated_at)}
          </p>
        ) : null}
      </div>
    </Card>
  );
}
