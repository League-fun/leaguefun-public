import { formatDateTime } from "@leaguefun/core";
import { Button, Card, Input } from "@leaguefun/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { adminApi, unwrapMutation } from "../lib/api";
import { adminQueryKeys, repostPostQuery } from "../lib/queries";

/**
 * The repost quest's post (docs/DECISIONS.md, 2026-11-21). The scheduler
 * finds each new League.fun post on X. An admin can set a post by hand; the
 * next newer post that the scheduler finds replaces it.
 */
export function RepostPostPanel() {
  const queryClient = useQueryClient();
  const current = useQuery(repostPostQuery());
  const [url, setUrl] = useState("");
  const save = useMutation({
    mutationFn: (value: string) =>
      unwrapMutation(adminApi.setRepostPost(value)),
    onSuccess: (data) => {
      queryClient.setQueryData(adminQueryKeys.quests.repostPost(), data);
      setUrl("");
    },
  });
  const post = current.data?.post ?? null;

  return (
    <Card title="Repost quest post">
      <div className="flex flex-col gap-4">
        {current.isPending ? (
          <p className="text-sm text-text-muted">Loading the current post…</p>
        ) : current.isError ? (
          <p role="alert" className="text-sm text-danger">
            The current post failed to load: {current.error.message}
          </p>
        ) : post ? (
          <div className="flex flex-col gap-1 text-sm">
            <a
              className="break-all font-semibold text-accent underline"
              href={post.url}
              target="_blank"
              rel="noreferrer"
            >
              {post.url}
            </a>
            <p className="text-text-muted">
              {post.source === "admin"
                ? `Set by ${post.set_by}`
                : "Found by the scheduler"}{" "}
              · current since {formatDateTime(post.activated_at)}
            </p>
          </div>
        ) : (
          <p className="text-sm text-text-muted">
            No post yet. Players see the quest as not available.
          </p>
        )}
        <Input
          label="Post link"
          placeholder="https://x.com/Leaguedotfun/status/…"
          hint="The post is current from now. Each post pays a player once."
          value={url}
          onChange={(event) => setUrl(event.target.value)}
        />
        {save.isError ? (
          <p role="alert" className="text-sm text-danger">
            Failed: {save.error.message}
          </p>
        ) : null}
        <div>
          <Button
            disabled={url.trim() === ""}
            loading={save.isPending}
            onClick={() => save.mutate(url.trim())}
          >
            Set post
          </Button>
        </div>
      </div>
    </Card>
  );
}
