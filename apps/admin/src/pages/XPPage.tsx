import { Button, Card, Input, Modal, Switch } from "@leaguefun/ui";
import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import {
  adminApi,
  ledgerCsvUrl,
  unwrapMutation,
  type XPGrantBody,
} from "../lib/api";

/**
 * XP grants, XP bans and the ledger export (docs/DECISIONS.md, 2026-11-20,
 * row 18). The API writes every action to the audit log.
 */

interface GrantDraft {
  userId: string;
  allUsers: boolean;
  xp: string;
  note: string;
}

const blankGrant: GrantDraft = {
  userId: "",
  allUsers: false,
  xp: "",
  note: "",
};

/** The request a grant draft sends, or the reason it cannot be sent. */
export function grantBodyOf(
  draft: GrantDraft,
  grantId: string,
): { body: XPGrantBody } | { problem: string } {
  const xp = Number(draft.xp);
  // The API's bounds (minGrantXP, maxGrantXP in apps/api admin_xp.go).
  if (
    draft.xp.trim() === "" ||
    !Number.isFinite(xp) ||
    xp < 0.0001 ||
    xp > 1e9
  ) {
    return { problem: "XP must be from 0.0001 to 1,000,000,000." };
  }
  const base = { grant_id: grantId, xp, note: draft.note };
  if (draft.allUsers) return { body: { ...base, all_users: true } };
  const userId = draft.userId.trim();
  if (userId === "") {
    return { problem: "Enter the player's Privy ID, or choose all players." };
  }
  return { body: { ...base, user_id: userId } };
}

function PlayerInput({
  value,
  hint,
  onChange,
}: {
  value: string;
  hint?: string;
  onChange: (value: string) => void;
}) {
  return (
    <Input
      label="Player"
      placeholder="did:privy:…"
      hint={hint}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

export function GrantForm() {
  const [draft, setDraft] = useState<GrantDraft>(blankGrant);
  // One ID per filled form: a repeated click, or a retry after a lost
  // response, sends the same ID, and the API pays the grant once.
  const [grantId, setGrantId] = useState(() => crypto.randomUUID());
  const [confirming, setConfirming] = useState(false);
  // A second click can land before the pending state renders. It would send
  // the same ID, pay nobody, and its "Paid 0" would replace the first answer.
  const sending = useRef(false);
  const result = grantBodyOf(draft, grantId);
  // A new player or amount is a new grant. Keeping the ID would make the API
  // read it as a retry of the first one and pay nobody. A note edit keeps it.
  function editGrant(next: GrantDraft) {
    if (
      next.allUsers !== draft.allUsers ||
      next.userId !== draft.userId ||
      next.xp !== draft.xp
    ) {
      setGrantId(crypto.randomUUID());
    }
    setDraft(next);
  }
  const grant = useMutation({
    mutationFn: (body: XPGrantBody) => unwrapMutation(adminApi.grantXP(body)),
    onSuccess: () => {
      setDraft(blankGrant);
      setGrantId(crypto.randomUUID());
      setConfirming(false);
    },
  });

  function send() {
    if (!("body" in result)) return;
    if (draft.allUsers && !confirming) {
      setConfirming(true);
      return;
    }
    if (sending.current) return;
    sending.current = true;
    grant.mutate(result.body, {
      onSettled: () => {
        sending.current = false;
      },
    });
  }

  return (
    <Card title="Grant XP">
      <div className="flex flex-col gap-4">
        <div className="flex min-h-11 items-center justify-between gap-3">
          <div>
            <p className="text-sm font-semibold text-text">All players</p>
            <p className="text-xs text-text-muted">
              The Featured grant: every player except banned players.
            </p>
          </div>
          <Switch
            label="All players"
            checked={draft.allUsers}
            onChange={(value) => editGrant({ ...draft, allUsers: value })}
          />
        </div>
        {draft.allUsers ? null : (
          <PlayerInput
            value={draft.userId}
            onChange={(value) => editGrant({ ...draft, userId: value })}
          />
        )}
        <Input
          label="XP"
          type="number"
          min={0.0001}
          step="any"
          value={draft.xp}
          onChange={(event) => editGrant({ ...draft, xp: event.target.value })}
        />
        <Input
          label="Note"
          hint="For the audit log. Players do not see it."
          value={draft.note}
          onChange={(event) => setDraft({ ...draft, note: event.target.value })}
        />
        {"problem" in result && draft.xp !== "" ? (
          <p role="alert" className="text-sm text-danger">
            {result.problem}
          </p>
        ) : null}
        {grant.isError ? (
          <p role="alert" className="text-sm text-danger">
            Grant failed: {grant.error.message}
          </p>
        ) : null}
        {grant.isSuccess ? (
          <p role="status" className="text-sm text-text-secondary">
            Paid {grant.data.paid}{" "}
            {grant.data.paid === 1 ? "player" : "players"}.
          </p>
        ) : null}
        <div>
          <Button
            loading={grant.isPending && !confirming}
            disabled={!("body" in result)}
            onClick={send}
          >
            Grant
          </Button>
        </div>
      </div>
      <Modal
        open={confirming}
        onClose={() => setConfirming(false)}
        title="Grant XP to every player?"
        description={`Every player who is not banned gets ${draft.xp} XP and a notification.`}
        footer={
          <div className="flex gap-3">
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button loading={grant.isPending} onClick={send}>
              Grant to every player
            </Button>
          </div>
        }
      >
        <p className="text-sm text-text-secondary">
          A repeated grant pays nobody twice.
        </p>
      </Modal>
    </Card>
  );
}

function BanForm() {
  const [userId, setUserId] = useState("");
  const ban = useMutation({
    mutationFn: (banned: boolean) =>
      unwrapMutation(adminApi.setXPBan(userId.trim(), banned)),
  });
  const empty = userId.trim() === "";

  return (
    <Card title="XP ban">
      <div className="flex flex-col gap-4">
        <p className="text-sm text-text-secondary">
          A banned player gets no new XP. The player can still sign in, play and
          claim prizes, and keeps the XP they have.
        </p>
        <PlayerInput value={userId} onChange={setUserId} />
        {ban.isError ? (
          <p role="alert" className="text-sm text-danger">
            Failed: {ban.error.message}
          </p>
        ) : null}
        {ban.isSuccess ? (
          <p role="status" className="text-sm text-text-secondary">
            {ban.data.username}{" "}
            {ban.data.xp_banned_at ? "is banned from new XP." : "is unbanned."}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-3">
          <Button
            variant="danger"
            disabled={empty}
            loading={ban.isPending && ban.variables === true}
            onClick={() => ban.mutate(true)}
          >
            Ban
          </Button>
          <Button
            variant="ghost"
            disabled={empty}
            loading={ban.isPending && ban.variables === false}
            onClick={() => ban.mutate(false)}
          >
            Unban
          </Button>
        </div>
      </div>
    </Card>
  );
}

function LedgerExport() {
  const [userId, setUserId] = useState("");
  return (
    <Card title="XP history export">
      <div className="flex flex-col gap-4">
        <PlayerInput
          value={userId}
          hint="Empty exports every player."
          onChange={setUserId}
        />
        <a
          className="text-sm font-semibold text-accent underline"
          href={ledgerCsvUrl(userId.trim() || undefined)}
          download
        >
          Download CSV
        </a>
      </div>
    </Card>
  );
}

export function XPPage() {
  return (
    <div className="grid gap-6 md:grid-cols-2">
      <GrantForm />
      <BanForm />
      <LedgerExport />
    </div>
  );
}
