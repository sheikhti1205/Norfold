// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  saveRequiredPassword: vi.fn(),
  confirmRequiredPassword: vi.fn(),
  dismissPasswordSetup: vi.fn(),
  logout: vi.fn(),
}));
vi.mock("../auth", () => ({ useAuth: () => auth }));
import { CreatePassword } from "./CreatePassword";

beforeEach(() => { vi.clearAllMocks(); });
afterEach(cleanup);

function open() {
  return render(<MemoryRouter initialEntries={["/create-password"]}><Routes><Route path="/create-password" element={<CreatePassword />} /><Route path="/" element={<p>Public entry</p>} /></Routes></MemoryRouter>);
}
function fillPassword(password = "password123", confirm = password) {
  fireEvent.change(screen.getByLabelText("New password"), { target: { value: password } });
  fireEvent.change(screen.getByLabelText("Confirm new password"), { target: { value: confirm } });
}
function submitPassword() {
  fillPassword();
  fireEvent.click(screen.getByRole("button", { name: "Save password" }));
}

it("saves the password once on the signed-in session and continues", async () => {
  auth.saveRequiredPassword.mockResolvedValue({ confirmed: true });
  open();
  submitPassword();
  await screen.findByText("Public entry");
  expect(auth.saveRequiredPassword).toHaveBeenCalledOnce();
  expect(auth.saveRequiredPassword).toHaveBeenCalledWith("password123");
});

it("asks for no email code on the signed-in password screen", () => {
  open();
  expect(screen.queryByLabelText("Email code")).toBeNull();
  expect(screen.queryByRole("button", { name: /send code/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /resend/i })).toBeNull();
});

it("rejects a short password without saving", async () => {
  open();
  fillPassword("short", "short");
  fireEvent.click(screen.getByRole("button", { name: "Save password" }));
  expect((await screen.findByRole("alert")).textContent).toContain("at least 8 characters");
  expect(auth.saveRequiredPassword).not.toHaveBeenCalled();
});

it("rejects a mismatched confirmation without saving", async () => {
  open();
  fillPassword("password123", "password124");
  fireEvent.click(screen.getByRole("button", { name: "Save password" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/don't match/i);
  expect(auth.saveRequiredPassword).not.toHaveBeenCalled();
});

it("retries only the confirmation when the server record has not caught up", async () => {
  auth.saveRequiredPassword.mockResolvedValue({ confirmed: false });
  open();
  submitPassword();
  expect((await screen.findByRole("alert")).textContent).toMatch(/saved/i);
  expect(auth.saveRequiredPassword).toHaveBeenCalledOnce();

  auth.confirmRequiredPassword.mockResolvedValue(true);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await screen.findByText("Public entry");
  expect(auth.confirmRequiredPassword).toHaveBeenCalledOnce();
  expect(auth.saveRequiredPassword).toHaveBeenCalledOnce();
});

it("keeps the password after a save error", async () => {
  auth.saveRequiredPassword.mockRejectedValue(new Error("Could not save your password. Try again."));
  open();
  submitPassword();
  await screen.findByRole("alert");
  expect(screen.getByLabelText("New password")).toHaveProperty("value", "password123");
  expect(screen.getByRole("button", { name: "Save password" })).toBeTruthy();
});

it("lets the reader choose Not now and leave without saving", async () => {
  open();
  fireEvent.click(screen.getByRole("button", { name: "Not now" }));
  await screen.findByText("Public entry");
  expect(auth.dismissPasswordSetup).toHaveBeenCalledOnce();
  expect(auth.saveRequiredPassword).not.toHaveBeenCalled();
});

it("allows sign out to the public entry", async () => {
  auth.logout.mockResolvedValue(undefined);
  open();
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  await screen.findByText("Public entry");
  expect(auth.logout).toHaveBeenCalledOnce();
});
