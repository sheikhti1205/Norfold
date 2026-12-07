import { beforeEach, describe, expect, it, vi } from "vitest";

const { clientMock } = vi.hoisted(() => ({
  clientMock: { functions: { invoke: vi.fn() } },
}));

vi.mock("./supabaseClient", () => ({ getSupabase: () => clientMock }));

import {
  MAX_DELETION_REASON_LENGTH,
  normalizeDeletionEmail,
  normalizeDeletionReason,
  submitAccountDeletionRequest,
} from "./accountDeletionRequest";

beforeEach(() => {
  clientMock.functions.invoke.mockReset();
});

describe("deletion request input", () => {
  it("normalises the address and trims an optional reason", () => {
    expect(normalizeDeletionEmail("  Person@Example.COM ")).toBe("person@example.com");
    expect(normalizeDeletionEmail("not an email")).toBeNull();
    expect(normalizeDeletionReason("  no longer needed  ")).toEqual({ ok: true, reason: "no longer needed" });
    expect(normalizeDeletionReason("   ")).toEqual({ ok: true, reason: null });
    expect(normalizeDeletionReason("x".repeat(MAX_DELETION_REASON_LENGTH + 1)).ok).toBe(false);
  });
});

describe("submitAccountDeletionRequest", () => {
  it("files one request with the normalised body and no user token of its own", async () => {
    clientMock.functions.invoke.mockResolvedValue({ data: { ok: true }, error: null });
    await submitAccountDeletionRequest("  Person@Example.COM ", "  no longer needed  ");
    expect(clientMock.functions.invoke).toHaveBeenCalledWith("account-deletion-request", {
      method: "POST",
      body: { email: "person@example.com", reason: "no longer needed" },
    });
  });

  it("does not send an invalid address or an over-long reason", async () => {
    await expect(submitAccountDeletionRequest("not an email", "")).rejects.toThrow("Enter a valid email address.");
    await expect(
      submitAccountDeletionRequest("person@example.com", "x".repeat(MAX_DELETION_REASON_LENGTH + 1)),
    ).rejects.toThrow(`Keep the reason under ${MAX_DELETION_REASON_LENGTH} characters.`);
    expect(clientMock.functions.invoke).not.toHaveBeenCalled();
  });

  it("reports a service failure as a connection problem, without the server's message", async () => {
    clientMock.functions.invoke.mockResolvedValue({
      data: null,
      error: { message: "duplicate key value violates unique constraint" },
    });
    await expect(submitAccountDeletionRequest("person@example.com", "")).rejects.toMatchObject({
      status: 503,
      message: "We couldn't send your request. Check your connection and try again.",
    });
  });

  it("treats a transport throw the same way", async () => {
    clientMock.functions.invoke.mockRejectedValue(new Error("network down"));
    await expect(submitAccountDeletionRequest("person@example.com", "")).rejects.toMatchObject({
      status: 503,
    });
  });

  it("reports an admission refusal as a wait, not a connection problem", async () => {
    clientMock.functions.invoke.mockResolvedValue({
      data: null,
      error: { message: "Edge Function returned a non-2xx status code", context: { status: 429 } },
    });
    await expect(submitAccountDeletionRequest("person@example.com", "")).rejects.toMatchObject({
      status: 429,
      message: "Too many requests right now. Try again in an hour.",
    });
  });
});
