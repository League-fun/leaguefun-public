import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReferralCodeCard } from "./ReferralCodeCard";

function stubSetReferrer(status: number, body: unknown) {
  const calls: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init?: { body?: string }) => {
      calls.push(init?.body ? JSON.parse(init.body) : undefined);
      return Promise.resolve({
        ok: status < 400,
        status,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(""),
      });
    }),
  );
  return calls;
}

function renderCard(hasReferrer: boolean | undefined) {
  const queryClient = new QueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <ReferralCodeCard hasReferrer={hasReferrer} />
      </ToastProvider>
    </QueryClientProvider>,
  );
}

function submitCode(code: string) {
  fireEvent.change(screen.getByLabelText("Referral code"), {
    target: { value: code },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ReferralCodeCard", () => {
  it("renders only when the profile says there is no referrer", () => {
    const { rerender } = renderCard(true);
    expect(screen.queryByLabelText("Referral code")).toBeNull();

    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <ToastProvider>
          <ReferralCodeCard hasReferrer={undefined} />
        </ToastProvider>
      </QueryClientProvider>,
    );
    expect(screen.queryByLabelText("Referral code")).toBeNull();
  });

  it("sends the normalized code and confirms the referrer", async () => {
    const calls = stubSetReferrer(200, { referrer_username: "friend" });
    renderCard(false);

    submitCode("  ab12cd34 ");

    await waitFor(() => expect(calls).toEqual([{ code: "AB12CD34" }]));
    expect(await screen.findByText(/friend is your referrer/)).toBeTruthy();
  });

  it("shows the server's refusal under the field", async () => {
    stubSetReferrer(400, { error: "referrer_code_frozen" });
    renderCard(false);

    submitCode("AB12CD34");

    expect(await screen.findByText(/no longer active/)).toBeTruthy();
  });

  it("does not submit an empty code", () => {
    const calls = stubSetReferrer(200, {});
    renderCard(false);

    const save = screen.getByRole("button", { name: "Save" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(save.closest("form") as HTMLFormElement);
    expect(calls).toEqual([]);
  });
});
