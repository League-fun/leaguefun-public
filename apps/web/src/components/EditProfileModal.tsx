import {
  displayIdentity,
  isChosenUsername,
  type UpdateSelfRequest,
  type User,
  updateSelfMutation,
} from "@leaguefun/core";
import {
  Avatar,
  Button,
  cx,
  Input,
  Modal,
  Switch,
  useToast,
} from "@leaguefun/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useAuth } from "../host/AuthProvider";
import { apiClient } from "../lib/api";
import { PLAYER_MASCOTS, resolvePlayerMascotUrl } from "../lib/playerMascot";

/**
 * Edit the identity card: username, name choice, avatar, status line.
 *
 * POST /users/self is a partial update with three-state semantics on `status`:
 * omitted is unchanged, a string sets it, null clears the column. This is the
 * one place the request is assembled, so an emptied status field becomes
 * `status: null` and an untouched field is never sent — sending it would stamp
 * `updated_at` and make a no-op edit look like a change.
 */
export function buildUpdate(
  user: Pick<User, "username" | "pfp_index" | "status" | "prefers_username">,
  draft: {
    username: string;
    pfpIndex: number;
    status: string;
    prefersUsername?: boolean;
  },
): UpdateSelfRequest {
  const update: UpdateSelfRequest = {};
  const username = draft.username.trim();
  if (username.length > 0 && username !== user.username) {
    update.username = username;
  }
  if (draft.pfpIndex !== user.pfp_index) {
    update.pfp_index = draft.pfpIndex;
  }
  const status = draft.status.trim();
  const currentStatus = user.status ?? "";
  if (status !== currentStatus) {
    update.status = status.length === 0 ? null : status;
  }
  if (
    draft.prefersUsername !== undefined &&
    draft.prefersUsername !== Boolean(user.prefers_username)
  ) {
    update.prefers_username = draft.prefersUsername;
  }
  return update;
}

/**
 * The switch "Show my X handle as my name". It is off by default
 * (docs/DECISIONS.md, 2026-12-04). It always renders so the player can find
 * the choice, and the hint says what is missing.
 *
 * It reads the stored handle, because `displayIdentity` reads it to pick the
 * name other players see. Privy's handle is not stored until `XHandleBridge`
 * syncs it, and a switch enabled before then would save nothing. The username
 * is the draft, so a player who types one here can choose at once.
 */
function nameSwitchState(
  x: { linked: boolean; handle?: string | null },
  user: Pick<User, "x_handle">,
  draft: { username: string; prefersUsername: boolean },
): { canChoose: boolean; showsHandle: boolean; hint: string | null } {
  const stored = x.linked && Boolean(user.x_handle?.trim());
  const hasUsername = isChosenUsername(draft.username.trim());
  let hint: string | null = null;
  if (!x.linked) hint = "Link X to use your handle as your name.";
  else if (!stored && !x.handle)
    hint = "X didn't share a handle, so your username is your name.";
  else if (!stored)
    hint = "Your handle isn't saved yet. If this stays, reload the page.";
  else if (!hasUsername)
    hint = "Choose a username above to use it instead of your handle.";
  const shown = displayIdentity({
    username: draft.username,
    x_handle: stored ? user.x_handle : null,
    prefers_username: draft.prefersUsername,
  });
  return {
    canChoose: stored && hasUsername,
    showsHandle: shown.source === "x",
    hint,
  };
}

export interface EditProfileModalProps {
  open: boolean;
  onClose: () => void;
  user: User;
}

export function EditProfileModal({
  open,
  onClose,
  user,
}: EditProfileModalProps) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { x } = useAuth();
  const nameLabelId = useId();
  // The fields sit in the modal body and Save in the footer slot; the `form`
  // attribute ties them together, so Enter and the click share one submit path.
  const formId = useId();

  const [username, setUsername] = useState(user.username);
  const [pfpIndex, setPfpIndex] = useState(user.pfp_index);
  const [status, setStatus] = useState(user.status ?? "");
  const [prefersUsername, setPrefersUsername] = useState(
    Boolean(user.prefers_username),
  );

  const save = useMutation(updateSelfMutation(apiClient, queryClient));

  const update = buildUpdate(user, {
    username,
    pfpIndex,
    status,
    prefersUsername,
  });
  const nameSwitch = x
    ? nameSwitchState(x, user, { username, prefersUsername })
    : null;
  const dirty = Object.keys(update).length > 0;

  const close = () => {
    // Re-seed from the profile, or a cancelled edit survives into the next open.
    setUsername(user.username);
    setPfpIndex(user.pfp_index);
    setStatus(user.status ?? "");
    setPrefersUsername(Boolean(user.prefers_username));
    save.reset();
    onClose();
  };

  const submit = () => {
    if (!dirty) return;
    save.mutate(update, {
      onSuccess: () => {
        toast({ message: "Profile updated." });
        close();
      },
    });
  };

  return (
    <Modal
      open={open}
      onClose={close}
      title="Edit profile"
      footer={
        <div className="flex gap-2">
          <Button variant="ghost" fullWidth onClick={close}>
            Cancel
          </Button>
          <Button
            fullWidth
            type="submit"
            form={formId}
            disabled={!dirty}
            loading={save.isPending}
          >
            Save
          </Button>
        </div>
      }
    >
      <form
        id={formId}
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          // The pending guard keeps a held-down Enter from firing a second
          // save mid-flight.
          if (!save.isPending) submit();
        }}
      >
        <Input
          label="Username"
          value={username}
          onChange={(event) => setUsername(event.target.value)}
          maxLength={32}
        />

        {nameSwitch ? (
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <p id={nameLabelId} className="text-sm text-text">
                Show my X handle as my name
              </p>
              {nameSwitch.hint ? (
                <p className="text-xs text-text-muted">{nameSwitch.hint}</p>
              ) : null}
            </div>
            <Switch
              checked={nameSwitch.showsHandle}
              disabled={!nameSwitch.canChoose || save.isPending}
              onChange={(showHandle) => setPrefersUsername(!showHandle)}
              labelledBy={nameLabelId}
            />
          </div>
        ) : null}

        <fieldset>
          <legend className="mb-2 text-sm font-medium text-text">
            Profile icon
          </legend>
          <div className="flex flex-col items-center gap-3">
            {/* The selected mascot, large, so a pick reads back before Save
                is pressed. */}
            <Avatar
              pfpIndex={pfpIndex}
              username={username}
              imageUrl={resolvePlayerMascotUrl(pfpIndex)}
              size="lg"
            />
            <div className="grid w-full max-w-xs grid-cols-5 gap-2">
              {PLAYER_MASCOTS.map((mascot) => (
                <button
                  key={mascot.index}
                  type="button"
                  aria-pressed={pfpIndex === mascot.index}
                  aria-label={mascot.name}
                  title={mascot.name}
                  onClick={() => setPfpIndex(mascot.index)}
                  className={cx(
                    "rounded-full p-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
                    pfpIndex === mascot.index
                      ? "ring-2 ring-accent"
                      : "ring-1 ring-line hover:ring-line-strong",
                  )}
                >
                  <Avatar
                    pfpIndex={mascot.index}
                    imageUrl={mascot.url}
                    size="md"
                  />
                </button>
              ))}
            </div>
          </div>
        </fieldset>

        <Input
          label="Status"
          value={status}
          onChange={(event) => setStatus(event.target.value)}
          placeholder="Say something to your rivals"
          hint="Leave empty to clear it."
          maxLength={140}
        />

        {save.isError ? (
          <div role="alert" className="rounded-md bg-danger-soft p-3">
            <p className="text-sm font-semibold text-text">Couldn't save</p>
            <p className="mt-1 text-xs text-text-secondary">
              {save.error.message}
            </p>
          </div>
        ) : null}
      </form>
    </Modal>
  );
}
