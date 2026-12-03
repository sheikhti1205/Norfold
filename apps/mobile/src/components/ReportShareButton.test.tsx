// @vitest-environment jsdom
/**
 * The report Share control opens the app's own compact share sheet. It never
 * opens the platform's sheet, and it never sends anything from the tap: the
 * sheet offers people (a staged draft) and Copy link.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes } from "react-router";
import { ReportShareButton } from "./ReportShareButton";
import { resetBackInterceptors } from "./backNavigation";
import { __resetNativeShare, __setNativeShare } from "../utils/shareReport";
import { takePendingTextFor } from "../services/shareTarget";

const id = "5b6f7c8d-1234-4abc-8def-123456789012";
const secondId = "aaaaaaaa-1111-4111-8111-111111111111";
const origin = "https://findbackapp.social";
const CHAT = "11111111-1111-4111-8111-222222222222";

const m = vi.hoisted(() => ({
  conversations: [
    {
      conversationId: "11111111-1111-4111-8111-222222222222",
      peerId: "peer-ada",
      updatedAt: 20,
      cachedProjection: { mode: "CONNECTED", ownBlocked: false },
    },
    {
      conversationId: "11111111-1111-4111-8111-333333333333",
      peerId: "peer-grace",
      updatedAt: 10,
      cachedProjection: { mode: "CONNECTED", ownBlocked: false },
    },
  ],
  identities: new Map<string, { id: string; username: string; displayName: string | null; avatarUrl: string | null }>([
    ["peer-ada", { id: "peer-ada", username: "ada", displayName: "Ada Lovelace", avatarUrl: null }],
    ["peer-grace", { id: "peer-grace", username: "grace", displayName: "Grace Hopper", avatarUrl: null }],
  ]),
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

function stubNavigator({ share, writeText }: { share?: unknown; writeText?: unknown } = {}) {
  vi.stubGlobal("navigator", {
    share,
    clipboard: writeText === undefined ? undefined : { writeText },
  });
}

function App({ postId }: { postId: string }) {
  return (
    <MemoryRouter initialEntries={["/"]}>
      <Routes>
        <Route path="/" element={<ReportShareButton postId={postId} title="Lost keys" />} />
        <Route path="/chats/:conversationId" element={<p>thread open</p>} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.stubEnv("VITE_PUBLIC_SHARE_ORIGIN", origin);
  takePendingTextFor(CHAT);
});

afterEach(() => {
  cleanup();
  resetBackInterceptors();
  __resetNativeShare();
  document.body.style.overflow = "";
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("ReportShareButton", () => {
  it("opens the in-app share sheet and never touches the system share seam", async () => {
    const native = vi.fn().mockResolvedValue("shared");
    const share = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    __setNativeShare(native);
    stubNavigator({ share, writeText });
    render(<App postId={id} />);

    fireEvent.click(screen.getByRole("button", { name: "Share report" }));

    expect(await screen.findByRole("dialog", { name: "Share report" })).toBeTruthy();
    // A people chooser, not a second app launcher.
    expect(screen.queryByRole("button", { name: /other apps/i })).toBeNull();
    expect(native).not.toHaveBeenCalled();
    expect(share).not.toHaveBeenCalled();
    // Opening the chooser is not a copy either; that is a separate press.
    expect(writeText).not.toHaveBeenCalled();
  });

  it("closes with Escape and returns focus to the Share button", async () => {
    stubNavigator();
    render(<App postId={id} />);
    const trigger = screen.getByRole("button", { name: "Share report" });
    fireEvent.click(trigger);
    await screen.findByRole("dialog", { name: "Share report" });

    fireEvent.keyDown(screen.getByTestId("bottom-sheet"), { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Share report" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("closes on a backdrop press", async () => {
    stubNavigator();
    render(<App postId={id} />);
    fireEvent.click(screen.getByRole("button", { name: "Share report" }));
    await screen.findByRole("dialog", { name: "Share report" });

    fireEvent.click(screen.getByTestId("bottom-sheet-backdrop"));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Share report" })).toBeNull());
  });

  it("closes the previous report's sheet when the control is reused", async () => {
    stubNavigator();
    const view = render(<App postId={id} />);
    fireEvent.click(screen.getByRole("button", { name: "Share report" }));
    await screen.findByRole("dialog", { name: "Share report" });

    view.rerender(<App postId={secondId} />);

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Share report" })).toBeNull());
  });
});
