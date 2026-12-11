import {
  normalizeReferralCode,
  setReferrerErrorMessage,
  setReferrerMutation,
} from "@leaguefun/core";
import { Button, Card, Input, useToast } from "@leaguefun/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { apiClient } from "../lib/api";

/**
 * Lets a player who signed up without a referral link add a friend's code
 * later. The server sets a referrer once, so the card renders only while the
 * profile says there is none (docs/DECISIONS.md, 2026-10-06).
 */
export function ReferralCodeCard({
  hasReferrer,
}: {
  hasReferrer: boolean | undefined;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const save = useMutation(setReferrerMutation(apiClient, queryClient));
  const [code, setCode] = useState("");

  // `undefined` is a profile that has not loaded, or an API that predates the
  // field. Neither may offer a form the server could refuse.
  if (hasReferrer !== false) return null;

  const normalized = normalizeReferralCode(code);
  const submit = () => {
    if (normalized.length === 0 || save.isPending) return;
    save.mutate(normalized, {
      onSuccess: ({ referrer_username }) => {
        toast({
          message: `Referral saved: ${referrer_username} is your referrer.`,
          tone: "success",
        });
      },
    });
  };

  return (
    <Card title="Referral code">
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <p className="text-sm text-text-secondary">
          Have a referral code? Add it once. Its owner earns a share of the fee
          on the leagues you join from now on. An invite code works only when
          you sign up.
        </p>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
          <div className="min-w-0 flex-1">
            <Input
              label="Referral code"
              hideLabel
              placeholder="Referral code"
              value={code}
              autoCapitalize="characters"
              autoComplete="off"
              disabled={save.isPending}
              error={
                save.isError
                  ? setReferrerErrorMessage(save.error.message)
                  : undefined
              }
              onChange={(event) => {
                setCode(event.target.value);
                if (save.isError) save.reset();
              }}
            />
          </div>
          <Button
            type="submit"
            size="lg"
            disabled={normalized.length === 0}
            loading={save.isPending}
          >
            Save
          </Button>
        </div>
      </form>
    </Card>
  );
}
