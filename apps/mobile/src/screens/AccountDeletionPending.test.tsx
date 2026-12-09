// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const authMock = vi.hoisted(() => ({
  user: null as { id: string } | null,
  accountDeletionPending: null as { accountId: string } | null,
  resumeAccountDeletion: vi.fn(async () => undefined),
}));

vi.mock("../auth", () => ({ useAuth: () => authMock }));

import { AccountDeletionPendingRoute } from "./AccountDeletionPending";
import { ApiError } from "../services/session";

function renderAt(path = "/account-deletion-pending") {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/account-deletion-pending" element={<AccountDeletionPendingRoute />} />
        <Route path="/" element={<p>home-mark</p>} />
        <Route path="/auth" element={<p>auth-mark</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  authMock.user = null;
  authMock.accountDeletionPending = { accountId: "u1" };
  authMock.resumeAccountDeletion.mockReset();
  authMock.resumeAccountDeletion.mockResolvedValue(undefined);
});

afterEach(() => cleanup());

describe("A02 partial-deletion resume route", () => {
  it("offers only the finish action, never profile completion", () => {
    renderAt();
    expect(screen.getByText("Finish deleting your account")).toBeTruthy();
    expect(screen.getByRole("button", { name: /finish deleting my account/i })).toBeTruthy();
    expect(screen.queryByLabelText(/username/i)).toBeNull();
  });

  it("finishes the purge and returns to the signed-out gateway", async () => {
    renderAt();
    fireEvent.click(screen.getByRole("button", { name: /finish deleting my account/i }));
    await waitFor(() => expect(authMock.resumeAccountDeletion).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText("auth-mark")).toBeTruthy());
  });

  it("stays on the screen and shows the server reason when the retry fails", async () => {
    authMock.resumeAccountDeletion.mockRejectedValue(
      new ApiError("Your account deletion is pending. Try again to finish.", 502, "ACCOUNT_DELETION_PENDING"),
    );
    renderAt();
    fireEvent.click(screen.getByRole("button", { name: /finish deleting my account/i }));
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toMatch(/deletion is pending/i);
    expect(screen.queryByText("auth-mark")).toBeNull();
    expect(screen.getByRole("button", { name: /finish deleting my account/i })).toBeTruthy();
  });

  it("is never shown for a live profile", () => {
    authMock.accountDeletionPending = { accountId: "u1" };
    authMock.user = { id: "u1" };
    renderAt();
    expect(screen.getByText("home-mark")).toBeTruthy();
  });

  it("falls back to the auth gateway when no reservation exists", () => {
    authMock.accountDeletionPending = null;
    renderAt();
    expect(screen.getByText("auth-mark")).toBeTruthy();
  });
});
