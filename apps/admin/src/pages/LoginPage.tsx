import { Button, Card, ErrorState, Skeleton } from "@leaguefun/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import QRCode from "qrcode";
import { useState } from "react";
import { useNavigate } from "react-router";
import { adminApi, unwrap } from "../lib/api";

/**
 * Login state machine (docs/ADMIN_AUTH.md):
 *
 *   credentials --login--> enroll   (account has no TOTP yet: QR + first code)
 *   credentials --login--> verify   (account enrolled: code only)
 *   enroll --activate--> done       verify --verify--> done
 *
 * A password alone NEVER signs you in — the backend only opens /admin after a
 * valid TOTP code, and this page mirrors that: there is no path from
 * "credentials" to the app without a code.
 */
export type LoginStep = "credentials" | "enroll" | "verify";

/** Which second step follows a successful password login. Pure; unit tested. */
export function stepAfterLogin(totpEnrolled: boolean): LoginStep {
  return totpEnrolled ? "verify" : "enroll";
}

/** Maps backend error codes to operator-readable messages. Pure; unit tested. */
export function loginErrorMessage(raw: string): string {
  switch (raw) {
    case "invalid_credentials":
      return "Wrong email or password.";
    case "invalid_code":
      return "That code was not accepted — enter the current one.";
    case "rate_limited":
      return "Too many attempts — wait a minute and try again.";
    case "admin_auth_unavailable":
      return "Admin login is not configured on the server (missing TOTP encryption key).";
    case "unauthorized":
      return "Your session expired — sign in again.";
    default:
      return raw;
  }
}

interface EnrollmentData {
  otpauthUrl: string;
  qrDataUrl: string;
}

export function LoginPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [step, setStep] = useState<LoginStep>("credentials");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");

  async function finishAuth() {
    // The session state changed server-side; drop everything cached and enter.
    await queryClient.removeQueries();
    void navigate("/", { replace: true });
  }

  const enroll = useMutation({
    mutationFn: async (): Promise<EnrollmentData> => {
      const { otpauth_url } = await unwrap(adminApi.totpEnroll());
      // QR is rendered CLIENT-SIDE from the otpauth:// URI (qrcode → data
      // URL). The TOTP seed never leaves this page — no external QR service.
      const qrDataUrl = await QRCode.toDataURL(otpauth_url, { width: 220 });
      return { otpauthUrl: otpauth_url, qrDataUrl };
    },
  });

  const login = useMutation({
    mutationFn: () => unwrap(adminApi.login(email, password)),
    onSuccess: (data) => {
      const next = stepAfterLogin(data.totp_enrolled);
      setStep(next);
      setCode("");
      if (next === "enroll") enroll.mutate();
    },
  });

  const activate = useMutation({
    mutationFn: () => unwrap(adminApi.totpActivate(code)),
    onSuccess: finishAuth,
  });

  const verify = useMutation({
    mutationFn: () => unwrap(adminApi.totpVerify(code)),
    onSuccess: finishAuth,
  });

  const inputClass =
    "rounded-md border border-line bg-surface px-3 py-2 text-sm text-text placeholder:text-text-muted focus-visible:outline-2 focus-visible:outline-accent";

  return (
    <div className="flex min-h-screen items-center justify-center bg-bg px-6">
      <div className="w-full max-w-sm">
        <div className="mb-4 flex items-center justify-center gap-2">
          <img
            src="/wordmark.svg"
            alt="league.fun"
            width={283}
            height={75}
            className="h-9 w-auto"
          />
          <span className="font-display text-2xl font-bold text-text-muted">
            admin
          </span>
        </div>

        {step === "credentials" ? (
          <Card title="Sign in">
            <form
              className="flex flex-col gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                login.mutate();
              }}
            >
              <label className="flex flex-col gap-1 text-xs text-text-muted">
                Email
                <input
                  type="email"
                  autoComplete="username"
                  required
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  className={inputClass}
                />
              </label>
              <label className="flex flex-col gap-1 text-xs text-text-muted">
                Password
                <input
                  type="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  className={inputClass}
                />
              </label>
              {login.isError ? (
                <p role="alert" className="text-sm text-danger">
                  {loginErrorMessage(login.error.message)}
                </p>
              ) : null}
              <Button type="submit" loading={login.isPending}>
                Continue
              </Button>
            </form>
          </Card>
        ) : null}

        {step === "enroll" ? (
          <Card title="Set up two-factor auth">
            <div className="flex flex-col gap-4">
              <p className="text-sm text-text-secondary">
                Two-factor authentication is required. Scan the QR code with
                your authenticator app, then enter the 6-digit code it shows.
              </p>
              {enroll.isPending ? (
                <Skeleton className="mx-auto h-[220px] w-[220px]" />
              ) : enroll.isError ? (
                <ErrorState
                  message={loginErrorMessage(enroll.error.message)}
                  onRetry={() => enroll.mutate()}
                />
              ) : enroll.data ? (
                <img
                  src={enroll.data.qrDataUrl}
                  alt="TOTP enrollment QR code"
                  width={220}
                  height={220}
                  className="mx-auto rounded-md"
                />
              ) : null}
              <CodeForm
                label="First code"
                code={code}
                onCodeChange={setCode}
                onSubmit={() => activate.mutate()}
                pending={activate.isPending}
                error={activate.isError ? activate.error.message : null}
                submitLabel="Activate"
              />
            </div>
          </Card>
        ) : null}

        {step === "verify" ? (
          <Card title="Two-factor code">
            <div className="flex flex-col gap-4">
              <p className="text-sm text-text-secondary">
                Enter the 6-digit code from your authenticator app.
              </p>
              <CodeForm
                label="Code"
                code={code}
                onCodeChange={setCode}
                onSubmit={() => verify.mutate()}
                pending={verify.isPending}
                error={verify.isError ? verify.error.message : null}
                submitLabel="Sign in"
              />
            </div>
          </Card>
        ) : null}

        {step !== "credentials" ? (
          <button
            type="button"
            className="mt-3 w-full text-center text-xs text-text-muted hover:text-text"
            onClick={() => {
              setStep("credentials");
              setCode("");
            }}
          >
            Start over
          </button>
        ) : null}
      </div>
    </div>
  );
}

function CodeForm({
  label,
  code,
  onCodeChange,
  onSubmit,
  pending,
  error,
  submitLabel,
}: {
  label: string;
  code: string;
  onCodeChange: (value: string) => void;
  onSubmit: () => void;
  pending: boolean;
  error: string | null;
  submitLabel: string;
}) {
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <label className="flex flex-col gap-1 text-xs text-text-muted">
        {label}
        <input
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]{6}"
          maxLength={6}
          required
          value={code}
          onChange={(event) => onCodeChange(event.target.value)}
          className="rounded-md border border-line bg-surface px-3 py-2 text-center font-display text-lg tracking-[0.5em] text-text focus-visible:outline-2 focus-visible:outline-accent"
        />
      </label>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {loginErrorMessage(error)}
        </p>
      ) : null}
      <Button type="submit" loading={pending}>
        {submitLabel}
      </Button>
    </form>
  );
}
