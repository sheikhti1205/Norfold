// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import { ThemeProvider } from "../theme";
import { PolicyAcceptanceGate } from "./PolicyAcceptanceGate";
import type { PolicyStatus } from "../services/policyAcceptance";

const { loadPolicyStatus, acceptCurrentPolicies, logout } = vi.hoisted(() => ({
  loadPolicyStatus: vi.fn(),
  acceptCurrentPolicies: vi.fn(),
  logout: vi.fn(),
}));

vi.mock("../services/policyAcceptance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/policyAcceptance")>();
  return { ...actual, loadPolicyStatus, acceptCurrentPolicies };
});

vi.mock("../auth", () => ({ useAuth: () => ({ logout }) }));

const accepted: PolicyStatus = {
  requiredVersion: "2026-12-07",
  acceptedVersion: "2026-12-07",
  acceptedAt: "2026-12-07T10:00:00Z",
};
const pending: PolicyStatus = {
  requiredVersion: "2026-12-07",
  acceptedVersion: null,
  acceptedAt: null,
};

function renderGate(status: PolicyStatus | Error) {
  if (status instanceof Error) loadPolicyStatus.mockRejectedValueOnce(status);
  else loadPolicyStatus.mockResolvedValueOnce(status);
  return render(
    <MemoryRouter>
      <ThemeProvider>
        <PolicyAcceptanceGate userId="user-1">
          <p>Feed content</p>
        </PolicyAcceptanceGate>
      </ThemeProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  loadPolicyStatus.mockReset();
  acceptCurrentPolicies.mockReset();
  logout.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("PolicyAcceptanceGate", () => {
  it("does not stand in the way when the account is current", async () => {
    renderGate(accepted);
    expect(screen.getByText("Feed content")).toBeTruthy();
    await waitFor(() => expect(loadPolicyStatus).toHaveBeenCalledWith("user-1"));
    expect(screen.queryByRole("heading", { name: "Before you post" })).toBeNull();
  });

  it("shows the documents and blocks publishing until acceptance", async () => {
    renderGate(pending);
    expect(await screen.findByRole("heading", { name: "Before you post" })).toBeTruthy();
    expect(screen.queryByText("Feed content")).toBeNull();
    expect(screen.getByRole("link", { name: "Terms of use" }).getAttribute("href")).toBe("/terms");
    expect(screen.getByRole("link", { name: "Community guidelines" }).getAttribute("href")).toBe("/community-guidelines");
    expect(screen.getByRole("link", { name: "Privacy policy" }).getAttribute("href")).toBe("/privacy");
    expect(screen.getByRole("link", { name: "Delete my account instead" }).getAttribute("href")).toBe("/delete-account");
  });

  it("requires the explicit checkbox before it records acceptance", async () => {
    renderGate(pending);
    const button = await screen.findByRole("button", { name: "Accept and continue" });
    expect((button as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("checkbox"));
    expect((button as HTMLButtonElement).disabled).toBe(false);

    acceptCurrentPolicies.mockResolvedValueOnce(accepted);
    fireEvent.click(button);

    await waitFor(() => expect(acceptCurrentPolicies).toHaveBeenCalledWith("user-1"));
    expect(await screen.findByText("Feed content")).toBeTruthy();
  });

  it("keeps the gate and explains a failed save", async () => {
    renderGate(pending);
    fireEvent.click(await screen.findByRole("checkbox"));
    acceptCurrentPolicies.mockRejectedValueOnce(new Error("offline"));
    fireEvent.click(screen.getByRole("button", { name: "Accept and continue" }));

    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringContaining("could not be saved"),
    );
    expect(screen.queryByText("Feed content")).toBeNull();
  });

  it("fails open when the status cannot be read", async () => {
    renderGate(new Error("offline"));
    expect(screen.getByText("Feed content")).toBeTruthy();
    await waitFor(() => expect(loadPolicyStatus).toHaveBeenCalled());
    expect(screen.queryByRole("heading", { name: "Before you post" })).toBeNull();
  });

  it("lets the account leave without accepting", async () => {
    renderGate(pending);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(logout).toHaveBeenCalledTimes(1));
  });
});
