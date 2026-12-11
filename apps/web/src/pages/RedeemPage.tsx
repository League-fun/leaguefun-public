import {
  PRO_CODE_PARAM,
  PRO_CODE_PITCH,
  type ProCodeRedeemed,
} from "@leaguefun/core";
import { buttonClasses, Card, Title } from "@leaguefun/ui";
import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import { ProCodeSuccess } from "../components/ProCodeSuccess";
import { RedeemProCodeForm } from "../components/RedeemProCodeForm";

/**
 * /redeem — where a contest winner lands from `/redeem?code=PRO-…`. The route
 * is guarded, and `RequireAuth` keeps the query across sign-in, so the code
 * is already in the field when the player arrives.
 */
export function RedeemPage() {
  const [params] = useSearchParams();
  const [redeemed, setRedeemed] = useState<ProCodeRedeemed | null>(null);

  return (
    <div className="mx-auto flex w-full max-w-[30rem] flex-col gap-6">
      <Title as="h1" level="section">
        Redeem a PRO code
      </Title>
      <Card>
        {redeemed ? (
          <div className="flex flex-col gap-4">
            <ProCodeSuccess code={redeemed.code} />
            <Link
              to="/leagues"
              className={buttonClasses({ size: "lg", fullWidth: true })}
            >
              Play a league
            </Link>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <p className="text-sm text-text-secondary">{PRO_CODE_PITCH}</p>
            <RedeemProCodeForm
              initialCode={params.get(PRO_CODE_PARAM) ?? ""}
              onRedeemed={setRedeemed}
            />
          </div>
        )}
      </Card>
    </div>
  );
}
