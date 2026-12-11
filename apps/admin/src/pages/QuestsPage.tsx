import { formatDateTime } from "@leaguefun/core";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Input,
  Skeleton,
  Switch,
} from "@leaguefun/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  adminApi,
  type QuestPatch,
  type QuestRow,
  unwrapMutation,
} from "../lib/api";
import { adminQueryKeys, questsQuery } from "../lib/queries";
import { RepostPostPanel } from "./RepostPostPanel";

/**
 * The Reward Hub quests (docs/DECISIONS.md, 2026-11-20, row 18). An operator
 * edits the copy, the XP and whether a quest is on. What a quest verifies
 * stays in the API code, so no field here can point a quest at another
 * account.
 */

const LADDER = "win_ladder";

export interface QuestDraft {
  title: string;
  description: string;
  url: string;
  xp: string;
  levels: string;
  enabled: boolean;
}

export function draftOfQuest(row: QuestRow): QuestDraft {
  return {
    title: row.title,
    description: row.description,
    url: row.url,
    xp: String(row.xp),
    levels: JSON.stringify(row.levels, null, 2),
    enabled: row.enabled,
  };
}

/**
 * The patch a draft saves, or the reason it cannot be saved. The API checks
 * the ladder again; this check catches a typing error before the request.
 */
export function questPatchOf(
  row: QuestRow,
  draft: QuestDraft,
): { patch: QuestPatch } | { problem: string } {
  if (draft.title.trim() === "") return { problem: "Give the quest a title." };
  const xp = Number(draft.xp);
  if (draft.xp.trim() === "" || !Number.isFinite(xp) || xp < 0) {
    return { problem: "XP must be a number, 0 or more." };
  }
  const patch: QuestPatch = {
    title: draft.title,
    description: draft.description,
    url: draft.url,
    xp,
    enabled: draft.enabled,
  };
  if (row.kind !== LADDER) return { patch };
  let levels: unknown;
  try {
    levels = JSON.parse(draft.levels);
  } catch {
    return { problem: "Levels must be valid JSON." };
  }
  // A `steps` list exists only on an object, so this also refuses null,
  // arrays, numbers and strings.
  const steps = (levels as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(steps) || steps.length === 0) {
    return {
      problem:
        'Levels must be an object with a "steps" list, for example {"steps":[{"at":1,"xp":50}]}.',
    };
  }
  return { patch: { ...patch, levels } };
}

function QuestEditor({ row }: { row: QuestRow }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(() => draftOfQuest(row));
  const ladder = row.kind === LADDER;
  const result = questPatchOf(row, draft);
  const save = useMutation({
    mutationFn: (patch: QuestPatch) =>
      unwrapMutation(adminApi.updateQuest(row.id, patch)),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: adminQueryKeys.quests.list() }),
  });

  function set<K extends keyof QuestDraft>(key: K, value: QuestDraft[K]) {
    setDraft({ ...draft, [key]: value });
  }

  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          {row.title}
          <Badge tone={row.enabled ? "success" : "neutral"}>
            {row.enabled ? "on" : "paused"}
          </Badge>
        </span>
      }
    >
      <div className="flex flex-col gap-4">
        <p className="text-xs text-text-muted">
          <code>{row.id}</code> · {row.kind} · updated{" "}
          {formatDateTime(row.updated_at)}
        </p>
        <div className="grid gap-4 md:grid-cols-2">
          <Input
            label="Title"
            value={draft.title}
            onChange={(event) => set("title", event.target.value)}
          />
          <Input
            label="Link"
            value={draft.url}
            hint="A path such as /leagues, an https URL, or empty."
            onChange={(event) => set("url", event.target.value)}
          />
          <Input
            label="Description"
            value={draft.description}
            onChange={(event) => set("description", event.target.value)}
          />
          {ladder ? null : (
            <Input
              label="XP"
              type="number"
              min={0}
              value={draft.xp}
              onChange={(event) => set("xp", event.target.value)}
            />
          )}
        </div>
        {ladder ? (
          <label className="flex flex-col gap-1 text-sm text-text">
            <span className="font-semibold">Levels</span>
            <span className="text-xs text-text-muted">
              Each step pays its XP at that many wins. Past the last step, every
              &quot;every&quot; wins pay &quot;every_xp&quot;.
            </span>
            <textarea
              className="min-h-40 rounded-md border border-line bg-bg-deep p-3 font-mono text-sm text-text"
              value={draft.levels}
              onChange={(event) => set("levels", event.target.value)}
            />
          </label>
        ) : null}
        <div className="flex min-h-11 items-center justify-between gap-3">
          <p className="text-sm font-semibold text-text">On</p>
          <Switch
            label={`${row.title} on`}
            checked={draft.enabled}
            onChange={(value) => set("enabled", value)}
          />
        </div>
        {"problem" in result ? (
          <p role="alert" className="text-sm text-danger">
            {result.problem}
          </p>
        ) : null}
        {save.isError ? (
          <p role="alert" className="text-sm text-danger">
            Save failed: {save.error.message}
          </p>
        ) : null}
        <div>
          <Button
            loading={save.isPending}
            disabled={"problem" in result}
            onClick={() => {
              if ("patch" in result) save.mutate(result.patch);
            }}
          >
            Save
          </Button>
        </div>
      </div>
    </Card>
  );
}

export function QuestsPage() {
  const quests = useQuery(questsQuery());

  if (quests.isPending || quests.isError || quests.data.length === 0) {
    return (
      <Card title="Quests">
        {quests.isPending ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ) : quests.isError ? (
          <ErrorState
            message={`Quests failed to load: ${quests.error.message}`}
            onRetry={() => void quests.refetch()}
          />
        ) : (
          <EmptyState
            title="No quests"
            description="The migration seeds the quests. Run it on this database."
          />
        )}
      </Card>
    );
  }
  return (
    <div className="flex flex-col gap-6">
      <RepostPostPanel />
      {quests.data.map((row) => (
        <QuestEditor key={`${row.id}:${row.updated_at}`} row={row} />
      ))}
    </div>
  );
}
