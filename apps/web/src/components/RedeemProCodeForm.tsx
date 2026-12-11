import {
  normalizeProCode,
  type ProCodeRedeemed,
  type ProCodeRefusal,
  proCodeRefusal,
  redeemProCodeMutation,
} from "@leaguefun/core";
import { Button, Input } from "@leaguefun/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { apiClient } from "../lib/api";

const REFUSAL_COPY: Record<ProCodeRefusal, string> = {
  invalid: "That doesn't look like a PRO code. Check it and try again.",
  not_found: "We can't find that code. Check it and try again.",
  redeemed: "This code has already been used.",
  revoked: "This code is no longer valid.",
  already_pro:
    "Your PRO badge is already permanent. Keep the code for a friend — it is still unused.",
  rate_limited: "Too many tries. Wait a minute and try again.",
  unknown: "Something went wrong. Try again.",
};

/**
 * The one PRO code form. `/redeem` and `BuyProModal` both render it, so the
 * two cannot disagree about what a code is or what a refusal says.
 */
export function RedeemProCodeForm({
  initialCode = "",
  onRedeemed,
}: {
  initialCode?: string;
  onRedeemed: (result: ProCodeRedeemed) => void;
}) {
  const queryClient = useQueryClient();
  const redeem = useMutation(redeemProCodeMutation(apiClient, queryClient));
  const [code, setCode] = useState(initialCode);
  const [typo, setTypo] = useState(false);

  const submit = () => {
    if (redeem.isPending) return;
    const normalized = normalizeProCode(code);
    if (normalized === null) {
      setTypo(true);
      return;
    }
    redeem.mutate(normalized, { onSuccess: onRedeemed });
  };

  const error = typo
    ? REFUSAL_COPY.invalid
    : redeem.isError
      ? REFUSAL_COPY[proCodeRefusal(redeem.error)]
      : undefined;

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <Input
        label="PRO code"
        placeholder="PRO-XXXXX-XXXXX"
        value={code}
        autoCapitalize="characters"
        autoComplete="off"
        spellCheck={false}
        disabled={redeem.isPending}
        error={error}
        onChange={(event) => {
          setCode(event.target.value);
          setTypo(false);
          if (redeem.isError) redeem.reset();
        }}
      />
      <Button
        type="submit"
        size="lg"
        fullWidth
        loading={redeem.isPending}
        disabled={redeem.isPending || code.trim() === ""}
      >
        Redeem code
      </Button>
    </form>
  );
}
