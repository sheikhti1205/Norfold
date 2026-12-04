// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => new Proxy({}, { get: () => async () => ({}) }),
}));
vi.mock("@capacitor/geolocation", () => ({
  Geolocation: {
    checkPermissions: async () => ({ coarseLocation: "prompt", location: "prompt" }),
    requestPermissions: async () => ({}),
    getCurrentPosition: async () => ({ coords: { latitude: 0, longitude: 0, accuracy: 10 }, timestamp: 0 }),
  },
}));
vi.mock("../components/MapPickerSheet", () => ({ MapPickerSheet: () => null }));

const { fetchPostMock, updatePostMock, removeAttachmentMock, openDocumentMock, authState, announceMock } =
  vi.hoisted(() => ({
    fetchPostMock: vi.fn(),
    updatePostMock: vi.fn(),
    removeAttachmentMock: vi.fn(),
    openDocumentMock: vi.fn(),
    authState: { user: { id: "u1", username: "alice" } },
    announceMock: vi.fn(),
  }));

vi.mock("../services/posts", () => ({
  fetchPost: fetchPostMock,
  updatePost: updatePostMock,
  removePostAttachment: removeAttachmentMock,
}));
vi.mock("../services/reportDocuments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/reportDocuments")>();
  return { ...actual, openReportDocument: (...args: unknown[]) => openDocumentMock(...args) };
});
vi.mock("../auth", () => ({ useAuth: () => authState }));
vi.mock("../components/LiveRegion", () => ({ announce: announceMock }));
vi.mock("../components/RichTextEditor", () => ({
  RichTextEditor: (props: { label: string; value: string; disabled?: boolean; onChange: (value: string) => void }) => (
    <label>
      {props.label}
      <textarea
        aria-label={props.label}
        value={props.value}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.target.value)}
      />
    </label>
  ),
}));

import { EditReport } from "./EditReport";

function attachment(overrides: Record<string, unknown> = {}) {
  return {
    id: "doc1",
    postId: "p1",
    mimeType: "application/pdf",
    fileUrl: "d1111111-1111-4111-8111-111111111111/doc1.pdf",
    fileName: "evidence.pdf",
    fileSize: 2048,
    createdAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

function post(overrides: Record<string, unknown> = {}) {
  return {
    id: "p1",
    userId: "u1",
    author: { id: "u1", username: "alice" },
    type: "LOST",
    status: "OPEN",
    title: "Scientific calculator",
    description: "A black scientific calculator lost near the science faculty.",
    category: "Electronics",
    eventDate: "2026-09-29",
    latitude: 23.81,
    longitude: 90.41,
    locationLabel: "Dhaka",
    youtubeUrl: null,
    createdAt: "2026-09-29T00:00:00.000Z",
    updatedAt: "2026-09-29T00:00:00.000Z",
    likeCount: 0,
    dislikeCount: 0,
    ratingAvg: null,
    ratingCount: 0,
    commentCount: 0,
    attachments: [],
    ...overrides,
  };
}

const routers: ReturnType<typeof createMemoryRouter>[] = [];
function renderEditor() {
  const router = createMemoryRouter(
    [
      { path: "/my", element: <div>My Reports</div> },
      { path: "/my/:id/edit", element: <EditReport /> },
    ],
    { initialEntries: ["/my/p1/edit"] },
  );
  routers.push(router);
  return render(<RouterProvider router={router} />);
}

beforeEach(() => {
  authState.user = { id: "u1", username: "alice" };
  announceMock.mockReset();
  fetchPostMock.mockReset();
  updatePostMock.mockReset();
  removeAttachmentMock.mockReset();
  openDocumentMock.mockReset();
  fetchPostMock.mockResolvedValue(post({ attachments: [attachment()] }));
  updatePostMock.mockResolvedValue(post());
  removeAttachmentMock.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  routers.splice(0).forEach((router) => router.dispose());
  vi.restoreAllMocks();
});

describe("EditReport documents", () => {
  it("lists an attached document beside the read-only photos", async () => {
    fetchPostMock.mockResolvedValue(
      post({
        attachments: [
          {
            id: "img1",
            postId: "p1",
            mimeType: "image/jpeg",
            fileUrl: "https://cdn.example/photo.jpg",
            fileName: "photo.jpg",
            fileSize: 4096,
            createdAt: "2026-09-01T00:00:00.000Z",
          },
          attachment(),
        ],
      }),
    );
    renderEditor();
    await screen.findByLabelText("What did you lose?");

    const documents = await screen.findByTestId("edit-report-documents");
    expect(within(documents).getByText("evidence.pdf")).toBeTruthy();
    expect(within(documents).getByText("2 KB")).toBeTruthy();
    // The photo reader never counts the document as a photo.
    const photos = screen.getByTestId("report-editor-photos");
    expect(within(photos).queryByText("evidence.pdf")).toBeNull();
  });

  it("removes a document through the owner-scoped RPC after confirmation", async () => {
    renderEditor();
    const documents = await screen.findByTestId("edit-report-documents");
    fireEvent.click(within(documents).getByRole("button", { name: /remove/i }));

    const confirm = await screen.findByRole("alertdialog");
    expect(confirm.textContent).toMatch(/evidence\.pdf/i);
    fireEvent.click(within(confirm).getByRole("button", { name: /remove document/i }));

    await waitFor(() => expect(removeAttachmentMock).toHaveBeenCalledWith("p1", "doc1"));
    await waitFor(() => expect(screen.queryByTestId("edit-report-documents")).toBeNull());
    expect(await screen.findByText(/removed\./i)).toBeTruthy();
  });

  it("opens a document without removing it", async () => {
    renderEditor();
    const documents = await screen.findByTestId("edit-report-documents");
    fireEvent.click(within(documents).getByRole("button", { name: /open/i }));

    await waitFor(() => expect(openDocumentMock).toHaveBeenCalledWith(expect.objectContaining({ id: "doc1" })));
    expect(removeAttachmentMock).not.toHaveBeenCalled();
  });

  it("does not offer document removal on a resolved report", async () => {
    fetchPostMock.mockResolvedValue(post({ status: "CLOSED", attachments: [attachment()] }));
    renderEditor();
    expect(await screen.findByText(/Set it back to Open/i)).toBeTruthy();
    expect(screen.queryByTestId("edit-report-documents")).toBeNull();
  });
});
