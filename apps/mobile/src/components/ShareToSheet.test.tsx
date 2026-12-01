// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { ShareToSheet } from "./ShareToSheet";
import { resetBackInterceptors } from "./backNavigation";

const TOKEN = "11111111-1111-4111-8111-111111111111";
const NEWEST = "11111111-1111-4111-8111-222222222222";
const OLDER = "11111111-1111-4111-8111-333333333333";

const m = vi.hoisted(() => ({
  pendingShare: vi.fn(),
  onShareReceived: vi.fn(),
  discardShare: vi.fn(),
  handOffShare: vi.fn(),
  conversations: [
    {
      conversationId: "11111111-1111-4111-8111-222222222222", peerId: "peer-ada", updatedAt: 20,
      cachedProjection: { mode: "CONNECTED", ownBlocked: false },
    },
    {
      conversationId: "11111111-1111-4111-8111-333333333333", peerId: "peer-grace", updatedAt: 10,
      cachedProjection: { mode: "CONNECTED", ownBlocked: false },
    },
  ] as Array<{
    conversationId: string;
    peerId: string;
    updatedAt: number;
    cachedProjection: { mode: string; ownBlocked: boolean } | null;
  }>,
}));

const DEFAULT_CONVERSATIONS = m.conversations;

vi.mock("../services/shareTarget", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/shareTarget")>();
  return {
    ...actual,
    pendingShare: m.pendingShare,
    onShareReceived: m.onShareReceived,
    discardShare: m.discardShare,
    handOffShare: m.handOffShare,
  };
});

vi.mock("../auth", () => ({
  useAuth: () => ({ user: { id: "11111111-1111-4111-8111-999999999999" } }),
}));

vi.mock("../services/accountLabels", () => ({
  readCachedAccountIdentities: () => new Map(),
  fetchAccountIdentities: async () => new Map([
    ["peer-ada", { id: "peer-ada", username: "ada", displayName: "Ada Lovelace", avatarUrl: null }],
    ["peer-grace", { id: "peer-grace", username: "grace", displayName: "Grace Hopper", avatarUrl: null }],
  ]),
}));

vi.mock("../services/messaging/useMessaging", () => ({
  useMessaging: (select: (snapshot: { conversations: unknown[] }) => unknown) =>
    select({ conversations: m.conversations }),
}));

function share(overrides: Record<string, unknown> = {}) {
  return {
    token: TOKEN,
    text: "",
    items: [{ index: 0, name: "Report.pdf", mime: "application/pdf", size: 2 * 1024 * 1024 }],
    refused: [],
    ...overrides,
  };
}

function renderSheet() {
  return render(
    <MemoryRouter initialEntries={["/"]}>
      <Routes>
        <Route
          path="/"
          element={(
            <>
              <ShareToSheet />
              <p>home</p>
            </>
          )}
        />
        <Route path="/chats/:conversationId" element={<p>thread open</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  m.conversations = DEFAULT_CONVERSATIONS;
  m.pendingShare.mockReset().mockResolvedValue(share());
  m.onShareReceived.mockReset().mockResolvedValue(() => undefined);
  m.discardShare.mockReset().mockResolvedValue(undefined);
  m.handOffShare.mockReset().mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  resetBackInterceptors();
  document.body.style.overflow = "";
});

describe("ShareToSheet", () => {
  it("lists the accepted items, the refused items and the summary", async () => {
    m.pendingShare.mockResolvedValue(share({
      text: "Look at this",
      refused: [{ name: "setup.exe", reason: "refused_type" }],
    }));
    renderSheet();

    const dialog = await screen.findByRole("dialog", { name: "Share to Norfold" });
    expect(within(dialog).getByText("1 file · 2.0 MB · 1 not added")).toBeTruthy();
    expect(within(dialog).getByText("Report.pdf")).toBeTruthy();
    expect(within(dialog).getByText("Look at this")).toBeTruthy();
    // A refused item is reported without hiding the accepted one.
    expect(within(dialog).getByText("setup.exe")).toBeTruthy();
    expect(within(dialog).getByText("This file type can't be sent")).toBeTruthy();

    await within(dialog).findByText("Ada Lovelace");
    const rows = within(dialog).getAllByRole("button", { name: /Ada Lovelace|Grace Hopper/ });
    expect(rows).toHaveLength(2);
    // Most recent conversation first.
    expect(rows[0]!.textContent).toContain("Ada Lovelace");
  });

  it("keeps Share here disabled until a conversation is chosen", async () => {
    renderSheet();
    const dialog = await screen.findByRole("dialog", { name: "Share to Norfold" });
    const primary = within(dialog).getByRole("button", { name: "Share here" }) as HTMLButtonElement;
    expect(primary.disabled).toBe(true);

    fireEvent.click(await within(dialog).findByText("Ada Lovelace"));
    expect(primary.disabled).toBe(false);

    fireEvent.click(primary);
    expect(m.handOffShare).toHaveBeenCalledWith(TOKEN, NEWEST);
    expect(await screen.findByText("thread open")).toBeTruthy();
    // Handing off is not cancelling: the staged copy stays for the composer.
    expect(m.discardShare).not.toHaveBeenCalled();
  });

  it("choosing an older conversation hands off to that one", async () => {
    renderSheet();
    const dialog = await screen.findByRole("dialog", { name: "Share to Norfold" });
    fireEvent.click(await within(dialog).findByText("Grace Hopper"));
    fireEvent.click(within(dialog).getByRole("button", { name: "Share here" }));
    expect(m.handOffShare).toHaveBeenCalledWith(TOKEN, OLDER);
  });

  it("does not offer a conversation that cannot take a file", async () => {
    // A request thread has no file lane, so picking it would strand the share.
    m.conversations = [
      { ...DEFAULT_CONVERSATIONS[0]!, cachedProjection: { mode: "REQUEST", ownBlocked: false } },
      { ...DEFAULT_CONVERSATIONS[1]!, cachedProjection: { mode: "CONNECTED", ownBlocked: true } },
    ];
    renderSheet();

    const dialog = await screen.findByRole("dialog", { name: "Share to Norfold" });
    expect(within(dialog).queryByText("Ada Lovelace")).toBeNull();
    expect(within(dialog).queryByText("Grace Hopper")).toBeNull();
    expect(within(dialog).getByText("No conversations you can send files to yet.")).toBeTruthy();
    const primary = within(dialog).getByRole("button", { name: "Share here" }) as HTMLButtonElement;
    expect(primary.disabled).toBe(true);
  });

  it("Escape discards the staged share", async () => {
    renderSheet();
    await screen.findByRole("dialog", { name: "Share to Norfold" });
    fireEvent.keyDown(screen.getByTestId("bottom-sheet"), { key: "Escape" });
    await waitFor(() => expect(m.discardShare).toHaveBeenCalledWith(TOKEN));
  });

  it("Cancel discards the staged share", async () => {
    renderSheet();
    const dialog = await screen.findByRole("dialog", { name: "Share to Norfold" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(m.discardShare).toHaveBeenCalledWith(TOKEN));
  });

  it("shows a text-only share with no file rows", async () => {
    m.pendingShare.mockResolvedValue(share({ text: "https://example.com/report", items: [] }));
    renderSheet();

    const dialog = await screen.findByRole("dialog", { name: "Share to Norfold" });
    expect(within(dialog).getByText("0 files · 0 B")).toBeTruthy();
    expect(within(dialog).getByText("https://example.com/report")).toBeTruthy();
    const primary = within(dialog).getByRole("button", { name: "Share here" }) as HTMLButtonElement;
    fireEvent.click(await within(dialog).findByText("Ada Lovelace"));
    expect(primary.disabled).toBe(true);
  });

  it("stays closed when nothing is pending", async () => {
    m.pendingShare.mockResolvedValue(null);
    renderSheet();
    await waitFor(() => expect(m.pendingShare).toHaveBeenCalled());
    expect(screen.queryByRole("dialog", { name: "Share to Norfold" })).toBeNull();
    expect(m.discardShare).not.toHaveBeenCalled();
  });

  it("opens on a live share that arrives while the app is running", async () => {
    m.pendingShare.mockResolvedValue(null);
    renderSheet();
    await waitFor(() => expect(m.onShareReceived).toHaveBeenCalled());

    const listener = m.onShareReceived.mock.calls[0]![0] as (preview: unknown) => void;
    act(() => {
      listener(share({ items: [{ index: 0, name: "Live.png", mime: "image/png", size: 2048 }] }));
    });
    const dialog = await screen.findByRole("dialog", { name: "Share to Norfold" });
    expect(within(dialog).getByText("Live.png")).toBeTruthy();
  });
});
