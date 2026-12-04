// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" },
  Plugins: {},
  registerPlugin: () => ({}),
}));
vi.mock("@capacitor/app-launcher", () => ({
  AppLauncher: { openUrl: vi.fn() },
}));

const { postsMock, findMock, authState, signedUrlMock } = vi.hoisted(() => ({
  postsMock: {
    fetchPost: vi.fn(),
    fetchComments: vi.fn(),
    fetchSocialState: vi.fn(),
    addComment: vi.fn(),
    deleteComment: vi.fn(),
    reactToPost: vi.fn(),
    updatePostStatus: vi.fn(),
  },
  findMock: vi.fn(),
  signedUrlMock: vi.fn(),
  authState: { user: { id: "u2", username: "owner" } as { id: string; username: string } | null },
}));

vi.mock("../services/posts", () => postsMock);
vi.mock("../services/supabaseClient", () => ({
  getSupabase: () => ({
    auth: {
      getSession: async () => ({
        data: { session: authState.user ? { user: { id: authState.user.id } } : null },
      }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
    },
    storage: { from: () => ({ createSignedUrl: signedUrlMock }) },
  }),
}));
vi.mock("../services/realtime", () => ({
  joinPostRoom: vi.fn(),
  leavePostRoom: vi.fn(),
  onRealtime: vi.fn(() => () => {}),
}));
vi.mock("../auth", () => ({ useAuth: () => ({ user: authState.user }) }));
vi.mock("../services/possibleMatches", () => ({
  findPossibleMatches: findMock,
  applyMatchesEngineToRuntime: () => true,
}));

import { PostDetail } from "./PostDetail";

const imageAttachment = {
  id: "img1",
  postId: "p1",
  mimeType: "image/jpeg",
  fileUrl: "https://cdn.example/photo.jpg",
  fileName: "photo.jpg",
  fileSize: 4096,
  createdAt: "2026-09-01T00:00:00.000Z",
  displayOrder: 1,
};

function documentAttachment(overrides: Record<string, unknown> = {}) {
  return {
    id: "doc1",
    postId: "p1",
    mimeType: "application/pdf",
    // A private Storage key (what the staging RPC derives), not a public URL.
    fileUrl: "d1111111-1111-4111-8111-111111111111/doc1.pdf",
    fileName: "evidence.pdf",
    fileSize: 2048,
    createdAt: "2026-09-01T00:00:00.000Z",
    displayOrder: 2,
    ...overrides,
  };
}

const basePost = {
  id: "p1",
  userId: "u2",
  author: { id: "u2", username: "owner" },
  type: "FOUND",
  status: "OPEN",
  title: "Found camera",
  description: "plain description",
  category: "Electronics",
  eventDate: "2026-09-01",
  latitude: null,
  longitude: null,
  locationLabel: null,
  youtubeUrl: null,
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
  likeCount: 0,
  dislikeCount: 0,
  ratingAvg: null,
  ratingCount: 0,
  commentCount: 0,
  attachments: [],
};

function renderDetail() {
  return render(
    <MemoryRouter initialEntries={["/posts/p1"]}>
      <Routes>
        <Route path="/posts/:id" element={<PostDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("PostDetail report documents", () => {
  beforeEach(() => {
    authState.user = { id: "u2", username: "owner" };
    postsMock.fetchComments.mockResolvedValue([]);
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: null });
    findMock.mockResolvedValue({ available: true, candidatesConsidered: 0, matches: [] });
    signedUrlMock.mockReset();
    (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => "blob:document");
    (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
    vi.stubGlobal("open", vi.fn(() => ({ opener: {}, location: { href: "" }, close: vi.fn() })));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("shows a document beside the photos and never inside the hero gallery", async () => {
    postsMock.fetchPost.mockResolvedValue({
      ...basePost,
      attachments: [imageAttachment, documentAttachment()],
    });
    renderDetail();

    // The one image is the single-photo hero; the document never becomes a slide.
    await screen.findByRole("img", { name: /photo for found camera/i });
    expect(screen.queryByRole("img", { name: /photo 2 of/i })).toBeNull();
    expect(screen.queryByRole("img", { name: /evidence\.pdf/i })).toBeNull();
    expect(screen.getAllByTestId("detail-hero-slide")).toHaveLength(1);

    const documents = await screen.findByRole("region", { name: /documents/i });
    expect(within(documents).getByText("evidence.pdf")).toBeTruthy();
    expect(within(documents).getByText("2 KB")).toBeTruthy();
    expect(within(documents).getByRole("button", { name: /open/i })).toBeTruthy();
    expect(within(documents).getByRole("button", { name: /download/i })).toBeTruthy();
  });

  it("reports the access denial instead of opening an unauthorized document", async () => {
    signedUrlMock.mockResolvedValue({ data: null, error: { message: "denied" } });
    postsMock.fetchPost.mockResolvedValue({
      ...basePost,
      attachments: [documentAttachment({ id: "doc-denied", fileUrl: "d1111111-1111-4111-8111-111111111111/denied.pdf" })],
    });
    renderDetail();

    const documents = await screen.findByRole("region", { name: /documents/i });
    fireEvent.click(within(documents).getByRole("button", { name: /open/i }));

    expect(await within(documents).findByText(/access to this document/i)).toBeTruthy();
    expect(screen.queryByTestId("media-viewer")).toBeNull();
  });

  it("opens an authorized PDF from a typed blob URL, never the signed URL in the address bar", async () => {
    signedUrlMock.mockResolvedValue({ data: { signedUrl: "https://signed.test/doc-open.pdf" }, error: null });
    const bytes = new TextEncoder().encode("%PDF-1.7\n%fake\n%%EOF");
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => bytes.buffer,
    }));
    vi.stubGlobal("fetch", fetchMock);
    const popup = { opener: {}, location: { href: "" } };
    const openMock = vi.fn(() => popup);
    vi.stubGlobal("open", openMock);

    postsMock.fetchPost.mockResolvedValue({
      ...basePost,
      attachments: [documentAttachment({ id: "doc-open", fileUrl: "d1111111-1111-4111-8111-111111111111/open.pdf" })],
    });
    renderDetail();

    const documents = await screen.findByRole("region", { name: /documents/i });
    fireEvent.click(within(documents).getByRole("button", { name: /open/i }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("https://signed.test/doc-open.pdf"));
    await waitFor(() => expect(openMock).toHaveBeenCalled());
    const objectUrl = (URL.createObjectURL as unknown as ReturnType<typeof vi.fn>).mock.results[0]?.value;
    expect(popup.location.href).toBe(objectUrl);
    expect(popup.opener).toBeNull();
  });
});
