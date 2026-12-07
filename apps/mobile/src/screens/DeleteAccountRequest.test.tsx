// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

const { submitMock } = vi.hoisted(() => ({ submitMock: vi.fn() }));

vi.mock("../services/accountDeletionRequest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/accountDeletionRequest")>();
  return { ...actual, submitAccountDeletionRequest: submitMock };
});

import { DeleteAccountRequest } from "./DeleteAccountRequest";

afterEach(() => {
  cleanup();
  submitMock.mockReset();
});

function renderPage() {
  window.history.replaceState({ idx: 0 }, "");
  return render(<MemoryRouter><DeleteAccountRequest publicView /></MemoryRouter>);
}

function fill(email: string, reason = "") {
  fireEvent.change(screen.getByLabelText("Email address on the account"), { target: { value: email } });
  if (reason) fireEvent.change(screen.getByLabelText("Reason (optional)"), { target: { value: reason } });
}

function submit() {
  fireEvent.click(screen.getByRole("button", { name: "Send deletion request" }));
}

describe("public deletion request page", () => {
  it("renders without auth and states what goes, what stays and how long it takes", () => {
    renderPage();
    expect(screen.getByRole("heading", { level: 1, name: "Delete your account" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "What we delete" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "What we keep" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "How long it takes" })).toBeTruthy();
    expect(screen.getByText(/reports you published and their photos/i)).toBeTruthy();
    expect(screen.getByText(/reported-content evidence for up to 90 days/i)).toBeTruthy();
    expect(screen.getByText(/within 30 days of the request/i)).toBeTruthy();
    expect(screen.getByText(/confirm the request belongs to you/i)).toBeTruthy();
    expect(screen.getByText(/stays unverified for 90 days is closed without deletion/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to Norfold" })).toBeTruthy();
  });

  it("refuses an invalid address before any request leaves the device", () => {
    renderPage();
    fill("not an email");
    submit();
    expect(screen.getByText("Enter a valid email address.")).toBeTruthy();
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("refuses an over-long reason before any request leaves the device", () => {
    renderPage();
    fill("person@example.com", "x".repeat(501));
    submit();
    expect(screen.getByText(/Keep the reason under 500 characters/i)).toBeTruthy();
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("shows a pending state, sends the normalised request, then a conditional success", async () => {
    let resolve!: () => void;
    submitMock.mockReturnValue(new Promise<void>((res) => { resolve = res; }));
    renderPage();
    fill("  Person@Example.COM ", "  No longer needed  ");
    submit();

    expect(submitMock).toHaveBeenCalledWith("person@example.com", "No longer needed");
    const button = screen.getByRole("button", { name: "Send deletion request" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");

    await act(async () => { resolve(); });

    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("Nothing has been deleted yet");
    expect(status.textContent).toContain("person@example.com");
    expect(status.textContent).toContain("If that address belongs to a Norfold account");
    // Never asserts that an account exists.
    expect(status.textContent).not.toMatch(/we found your account|your account exists/i);
  });

  it("shows the service failure as an alert and offers the form again", async () => {
    submitMock.mockRejectedValue(new Error("We couldn't send your request. Check your connection and try again."));
    renderPage();
    fill("person@example.com");
    submit();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("We couldn't send your request");
    expect(screen.getByRole("button", { name: "Send deletion request" })).toBeTruthy();
  });
});
