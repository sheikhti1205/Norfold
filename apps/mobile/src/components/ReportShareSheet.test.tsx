// @vitest-environment jsdom
/**
 * The in-app share sheet: only people both sides can message, one canonical
 * link per choice, and Copy link that tells the truth when the clipboard is
 * unavailable. Choosing a person stages a draft and opens the conversation; it
 * never sends and never opens the platform sheet.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes, useParams } from "react-router";
import { ReportShareSheet } from "./ReportShareSheet";
import { resetBackInterceptors } from "./backNavigation";
import { takePendingTextFor } from "../services/shareTarget";
import { __resetNativeShare, __setNativeShare } from "../utils/shareReport";

const id = "5b6f7c8d-1234-4abc-8def-123456789012";
const origin = "https://findbackapp.social";
const url = `${origin}/api/share/${id}`;
const ADA_CHAT = "11111111-1111-4111-8111-222222222222";
const GRACE_CHAT = "11111111-1111-4111-8111-333333333333";
const LINUS_CHAT = "11111111-1111-4111-8111-444444444444";
const ALAN_CHAT = "11111111-1111-4111-8111-555555555555";
const ALL_CHATS = [ADA_CHAT, GRACE_CHAT, LINUS_CHAT, ALAN_CHAT];

const m = vi.hoisted(() => ({
  conversations: [] as Array<{
    conversationId: string;
    peerId: string;
    updatedAt: number;
    cachedProjection: { mode: string; ownBlocked: boolean } | null;
  }>,
  identities: new Map<string, { id: string; username: string; displayName: string | null; avatarUrl: string | null }>(),
}));

vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: "account" } }) }));

vi.mock("../services/accountLabels", () => ({
  readCachedAccountIdentities: () => new Map(m.identities),
  fetchAccountIdentities: async () => new Map(m.identities),
}));

vi.mock("../services/messaging/useMessaging", () => ({
  useMessaging: (select: (snapshot: { conversations: unknown[] }) => unknown) =>
    select({ conversations: m.conversations }),
}));

function ThreadProbe() {
  const { conversationId } = useParams();
  return <p data-testid="thread">{`/chats/${conversationId}`}</p>;
}

const onClose = vi.fn();

function renderSheet() {
  return render(
    <MemoryRouter initialEntries={["/"]}>
      <Routes>
        <Route path="/" element={<ReportShareSheet postId={id} onClose={onClose} />} />
        <Route path="/chats/:conversationId" element={<ThreadProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

function stubNavigator({ share, writeText }: { share?: unknown; writeText?: unknown } = {}) {
  vi.stubGlobal("navigator", {
    share,
    clipboard: writeText === undefined ? undefined : { writeText },
  });
}

beforeEach(() => {
  vi.stubEnv("VITE_PUBLIC_SHARE_ORIGIN", origin);
  m.identities = new Map<string, { id: string; username: string; displayName: string | null; avatarUrl: string | null }>([
    ["peer-ada", { id: "peer-ada", username: "ada", displayName: "Ada Lovelace", avatarUrl: null }],
    ["peer-grace", { id: "peer-grace", username: "grace", displayName: "Grace Hopper", avatarUrl: null }],
    ["peer-linus", { id: "peer-linus", username: "linus", displayName: "Linus Torvalds", avatarUrl: null }],
    ["peer-alan", { id: "peer-alan", username: "alan", displayName: "Alan Turing", avatarUrl: null }],
  ]);
  m.conversations = [
    { conversationId: ADA_CHAT, peerId: "peer-ada", updatedAt: 30, cachedProjection: { mode: "CONNECTED", ownBlocked: false } },
    { conversationId: GRACE_CHAT, peerId: "peer-grace", updatedAt: 20, cachedProjection: { mode: "CONNECTED", ownBlocked: false } },
    { conversationId: LINUS_CHAT, peerId: "peer-linus", updatedAt: 40, cachedProjection: { mode: "REQUEST", ownBlocked: false } },
    { conversationId: ALAN_CHAT, peerId: "peer-alan", updatedAt: 50, cachedProjection: { mode: "CONNECTED", ownBlocked: true } },
  ];
  onClose.mockReset();
  __resetNativeShare();
  for (const conversationId of ALL_CHATS) takePendingTextFor(conversationId);
});

afterEach(() => {
  cleanup();
  resetBackInterceptors();
  document.body.style.overflow = "";
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("ReportShareSheet", () => {
  it("offers only connected, unblocked people, most recent first", async () => {
    stubNavigator();
    renderSheet();
    const dialog = await screen.findByRole("dialog", { name: "Share report" });
    expect(within(dialog).getByText("Send to")).toBeTruthy();

    await within(dialog).findByText("Ada Lovelace");
    within(dialog).getByText("Grace Hopper");
    // A request thread and a blocked thread are not offered.
    expect(within(dialog).queryByText("Linus Torvalds")).toBeNull();
    expect(within(dialog).queryByText("Alan Turing")).toBeNull();

    const people = within(dialog).getAllByRole("button", { name: /Ada Lovelace|Grace Hopper/ });
    expect(people).toHaveLength(2);
    expect(people[0]!.textContent).toContain("Ada Lovelace");
  });

  it("stages the canonical link for the chosen person once and opens that conversation", async () => {
    const native = vi.fn().mockResolvedValue("shared");
    const share = vi.fn().mockResolvedValue(undefined);
    __setNativeShare(native);
    stubNavigator({ share });
    renderSheet();

    const dialog = await screen.findByRole("dialog", { name: "Share report" });
    fireEvent.click(await within(dialog).findByText("Ada Lovelace"));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect((await screen.findByTestId("thread")).textContent).toBe(`/chats/${ADA_CHAT}`);
    // Exactly one link, then the slot is empty: a remount cannot replay it.
    expect(takePendingTextFor(ADA_CHAT)).toBe(url);
    expect(takePendingTextFor(ADA_CHAT)).toBeNull();
    // Staging a draft is not sending, and nothing opens the system sheet.
    expect(native).not.toHaveBeenCalled();
    expect(share).not.toHaveBeenCalled();
  });

  it("copies the canonical link and says so", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubNavigator({ writeText });
    renderSheet();

    await screen.findByRole("dialog", { name: "Share report" });
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(url));
    expect(await screen.findByText("Link copied to clipboard.")).toBeTruthy();
    expect(screen.queryByLabelText("Report link")).toBeNull();
  });

  it("shows a selectable link when the clipboard is unavailable", async () => {
    stubNavigator();
    renderSheet();

    await screen.findByRole("dialog", { name: "Share report" });
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));

    const field = (await screen.findByLabelText("Report link")) as HTMLInputElement;
    expect(field.value).toBe(url);
    expect(field.readOnly).toBe(true);
    expect(screen.getByText("Select the link to copy it.")).toBeTruthy();
    // It must never claim a copy that did not happen.
    expect(screen.queryByText("Link copied to clipboard.")).toBeNull();
  });

  it("has no share-via-other-apps row", async () => {
    stubNavigator();
    renderSheet();
    await screen.findByRole("dialog", { name: "Share report" });
    expect(screen.queryByRole("button", { name: /other apps/i })).toBeNull();
  });

  it("reports an unbuildable link instead of copying a local one", async () => {
    vi.stubEnv("VITE_PUBLIC_SHARE_ORIGIN", "");
    stubNavigator({ writeText: vi.fn() });
    renderSheet();

    await screen.findByRole("dialog", { name: "Share report" });
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Couldn't build the link for this report.");
  });
});
