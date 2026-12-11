import { Button, Card, Input } from "@leaguefun/ui";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { adminApi, unwrap } from "../lib/api";

export function AdminsPage() {
  const [email, setEmail] = useState("");
  const invite = useMutation({
    mutationFn: () => unwrap(adminApi.createAdmin(email.trim())),
    gcTime: 0,
    retry: false,
  });

  return (
    <Card title="Invite an admin">
      <div className="flex max-w-xl flex-col gap-4">
        <p className="text-sm text-text-secondary">
          Create an account with full admin access. Share the generated
          credentials privately. The new admin must set up an authenticator
          before accessing the panel. This does not send an email.
        </p>
        {invite.data ? (
          <div className="flex flex-col gap-4" role="status">
            <p className="text-sm text-text">
              Account created for {invite.data.email}.
            </p>
            <Input
              label="Initial password"
              value={invite.data.initial_password}
              readOnly
              autoComplete="off"
            />
            <p className="text-sm text-text-secondary">
              Sign in at {window.location.origin}/login. Save this password now;
              it cannot be displayed again after you close this message.
            </p>
            <Button
              onClick={() => {
                invite.reset();
                setEmail("");
              }}
            >
              Done
            </Button>
          </div>
        ) : (
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (!invite.isPending) invite.mutate();
            }}
          >
            <Input
              label="Admin email"
              type="email"
              required
              maxLength={254}
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              autoComplete="off"
              disabled={invite.isPending}
            />
            {invite.isError ? (
              <p role="alert" className="text-sm text-text">
                {invite.error.message}
              </p>
            ) : null}
            <Button type="submit" loading={invite.isPending}>
              Create admin account
            </Button>
          </form>
        )}
      </div>
    </Card>
  );
}
