import { formatDateTime } from "@leaguefun/core";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Modal,
  Skeleton,
  Switch,
} from "@leaguefun/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { adminApi, type InviteVoid, unwrapMutation } from "../lib/api";
import { adminQueryKeys, invitesQuery } from "../lib/queries";

/**
 * The invites that the funding check withheld (docs/DECISIONS.md,
 * 2026-11-21). An approval pays the inviter and writes the audit log.
 */

const REASONS: Record<InviteVoid["reason"], string> = {
  shared_wallet: "Shared wallet",
  direct_transfer: "Direct transfer",
  same_funder: "Same funding source",
  untraced_wallet: "Paying wallet not tracked",
  banned: "Inviter banned",
};

// The fallback shows a reason that a newer API sends and this build does not
// name yet.
function reasonLabel(reason: InviteVoid["reason"]): string {
  return REASONS[reason] ?? reason;
}

export function InvitesPage() {
  const queryClient = useQueryClient();
  const [approved, setApproved] = useState(false);
  const status = approved ? "approved" : "void";
  const list = useQuery(invitesQuery(status));
  const [confirm, setConfirm] = useState<InviteVoid | null>(null);
  // A second click can land before the pending state renders, and its 409
  // invite_not_void would replace the first answer.
  const approving = useRef(false);
  const approve = useMutation({
    mutationFn: (friend: string) =>
      unwrapMutation(adminApi.approveInvite(friend)),
    onSuccess: () => {
      setConfirm(null);
      void queryClient.invalidateQueries({
        queryKey: adminQueryKeys.invites.all(),
      });
    },
  });

  return (
    <Card title={approved ? "Approved invites" : "Invites in review"}>
      <div className="flex flex-col gap-4">
        <div className="flex min-h-11 items-center justify-between gap-3">
          <p className="text-sm text-text-secondary">
            The funding check withheld these inviter rewards. Approve one to pay
            the inviter.
          </p>
          <span className="flex shrink-0 items-center gap-2 text-sm text-text-secondary">
            <span aria-hidden="true">Show approved</span>
            <Switch
              label="Show approved"
              checked={approved}
              onChange={setApproved}
            />
          </span>
        </div>
        {list.isPending ? (
          <div className="flex flex-col gap-3">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ) : list.isError ? (
          <ErrorState
            message={`Invites failed to load: ${list.error.message}`}
            onRetry={() => void list.refetch()}
          />
        ) : list.data.length === 0 ? (
          <EmptyState
            title={approved ? "No approved invites" : "No invites in review"}
            description="The scheduler checks each invite at the friend's first paid league."
          />
        ) : (
          <ul className="flex flex-col divide-y divide-line">
            {list.data.map((row) => (
              <li
                key={row.friend_user_id}
                data-testid={`invite-${row.friend_user_id}`}
                className="flex min-w-0 flex-col gap-2 py-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="min-w-0 break-all text-sm font-semibold text-text">
                    {row.inviter_username} invited {row.friend_username}
                  </p>
                  <Badge tone={row.overridden_at ? "success" : "warn"}>
                    {reasonLabel(row.reason)}
                  </Badge>
                </div>
                <p className="break-all text-xs text-text-muted">
                  Inviter {row.inviter_user_id} · friend {row.friend_user_id}
                </p>
                <pre className="whitespace-pre-wrap break-all rounded-md bg-surface-bright p-2 text-xs text-text-secondary">
                  {JSON.stringify(row.evidence)}
                </pre>
                <p className="text-xs text-text-muted">
                  Voided {formatDateTime(row.voided_at)}
                  {row.overridden_at
                    ? ` · approved by ${row.overridden_by} ${formatDateTime(row.overridden_at)}`
                    : ""}
                </p>
                {row.overridden_at ? null : (
                  <div>
                    <Button variant="ghost" onClick={() => setConfirm(row)}>
                      Approve
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <Modal
        open={confirm !== null}
        onClose={() => setConfirm(null)}
        title="Approve this invite?"
        description={
          confirm
            ? `${confirm.inviter_username} gets the inviter XP for ${confirm.friend_username}, and a notification.`
            : ""
        }
        footer={
          <div className="flex gap-3">
            <Button variant="ghost" onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button
              loading={approve.isPending}
              onClick={() => {
                if (!confirm || approving.current) return;
                approving.current = true;
                approve.mutate(confirm.friend_user_id, {
                  onSettled: () => {
                    approving.current = false;
                  },
                });
              }}
            >
              Approve and pay
            </Button>
          </div>
        }
      >
        {approve.isError ? (
          <p role="alert" className="text-sm text-danger">
            Failed: {approve.error.message}
          </p>
        ) : (
          <p className="text-sm text-text-secondary">
            An approval cannot be undone. XP never goes down.
          </p>
        )}
      </Modal>
    </Card>
  );
}
