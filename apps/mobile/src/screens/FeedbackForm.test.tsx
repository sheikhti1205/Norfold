// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";

const { mockSubmitFeedback, mockListMyFeedback, mockRatingContext, mockRateApp, mockSubmitWithAttachments, mockUploadAttachment, mockRemoveAttachment } = vi.hoisted(() => ({
  mockSubmitFeedback: vi.fn(),
  mockListMyFeedback: vi.fn(),
  mockRatingContext: vi.fn(),
  mockRateApp: vi.fn(),
  mockSubmitWithAttachments: vi.fn(),
  mockUploadAttachment: vi.fn(),
  mockRemoveAttachment: vi.fn(),
}));

const realtimeMock = vi.hoisted(() => {
  const handlers = new Set<(payload: Record<string, unknown>) => void>();
  return {
    handlers,
    join: vi.fn(),
    leave: vi.fn(),
  };
});

vi.mock("../services/realtime", () => ({
  joinAppRatingRoom: () => {
    realtimeMock.join();
    return realtimeMock.leave;
  },
  onRealtime: (event: string, handler: (payload: Record<string, unknown>) => void) => {
    if (event === "app-rating:changed") realtimeMock.handlers.add(handler);
    return () => {
      realtimeMock.handlers.delete(handler);
    };
  },
}));

vi.mock("../services/feedback", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/feedback")>();
  return {
    ...actual,
    submitFeedback: (...args: unknown[]) => mockSubmitFeedback(...args),
    submitFeedbackWithAttachments: (...args: unknown[]) => mockSubmitWithAttachments(...args),
    uploadFeedbackAttachment: (...args: unknown[]) => mockUploadAttachment(...args),
    removeFeedbackAttachment: (...args: unknown[]) => mockRemoveAttachment(...args),
    listMyFeedback: (...args: unknown[]) => mockListMyFeedback(...args),
    fetchAppRatingContext: (...args: unknown[]) => mockRatingContext(...args),
    rateApp: (...args: unknown[]) => mockRateApp(...args),
  };
});

import { FeedbackForm } from "./FeedbackForm";
import { FEEDBACK_MESSAGE_MAX } from "../services/feedback";
import { ApiError } from "../services/session";
const viewer = vi.hoisted(() => ({ id: "me" }));
vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: viewer.id } }) }));

afterEach(cleanup);

beforeEach(() => {
  viewer.id = "me";
  vi.clearAllMocks();
  realtimeMock.handlers.clear();
  realtimeMock.join.mockClear();
  realtimeMock.leave.mockClear();
  mockSubmitFeedback.mockResolvedValue("feedback-1");
  mockSubmitWithAttachments.mockResolvedValue("feedback-2");
  mockUploadAttachment.mockResolvedValue("me/attachment.jpg");
  mockRemoveAttachment.mockResolvedValue(undefined);
  mockRatingContext.mockReset().mockResolvedValue({ myScore: null, average: null, count: 0 });
  mockRateApp.mockReset();
  mockListMyFeedback.mockResolvedValue([
    {
      id: "feedback-1",
      category: "BUG",
      status: "NEW",
      createdAt: "2026-10-22T10:00:00.000Z",
      updatedAt: "2026-10-22T10:00:00.000Z",
    },
  ]);
});

function renderScreen() {
  return render(
    <MemoryRouter>
      <FeedbackForm />
    </MemoryRouter>,
  );
}

describe("the one feedback form", () => {
  it("keeps the task's headings in the order a reader answers them", () => {
    renderScreen();
    expect(screen.getAllByRole("heading").map((heading) => heading.textContent)).toEqual([
      "Send feedback",
      "Rate your experience with Norfold",
      "What kind of feedback is this?",
      "Your message",
      "Feedback you sent",
    ]);
  });

  it.each([
    "/settings/feedback?email=synthetic-person@example.invalid",
    "/u/synthetic-member-id?access_token=synthetic-not-a-credential",
    `/settings/feedback?context=${"synthetic-".repeat(20)}`,
  ])("never adds URL parameters or dynamic identity to opted-in screen context: %s", async (path) => {
    const previous = window.location.href;
    try {
      window.history.replaceState(null, "", path);
      renderScreen();
      fireEvent.click(screen.getByRole("switch", { name: /include technical details/i }));
      fireEvent.click(screen.getByRole("radio", { name: /an idea/i }));
      fireEvent.change(screen.getByLabelText(/tell us what happened/i), { target: { value: "A synthetic suggestion" } });
      fireEvent.click(screen.getByRole("button", { name: /send feedback/i }));
      await waitFor(() => expect(mockSubmitFeedback).toHaveBeenCalledTimes(1));
      expect(mockSubmitFeedback.mock.calls[0]![0].screen).toBe("feedback");
    } finally { window.history.replaceState(null, "", previous); }
  });

  it("suppresses old-account history reads", async () => {
    let finish!: (rows: unknown[]) => void;
    mockListMyFeedback.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const view = renderScreen();
    viewer.id = "other";
    mockListMyFeedback.mockResolvedValue([]);
    view.rerender(<MemoryRouter><FeedbackForm /></MemoryRouter>);
    await screen.findByText(/haven’t sent any feedback yet/i);
    await act(async () => { finish([{ id: "old", category: "BUG", status: "RECEIVED", createdAt: "2026-10-22" }]); });
    expect(screen.queryByTestId("feedback-history-row")).toBeNull();
  });

  it("suppresses old-account submit completion, feedback text and announcement", async () => {
    let finish!: () => void;
    mockSubmitFeedback.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    const heard = vi.fn(); window.addEventListener("norfold:announce", heard);
    try {
      const view = renderScreen();
      fireEvent.click(screen.getByRole("radio", { name: /something is broken/i }));
      fireEvent.change(screen.getByLabelText(/tell us what happened/i), { target: { value: "Private old account text" } });
      fireEvent.click(screen.getByRole("button", { name: /send feedback/i }));
      viewer.id = "other";
      view.rerender(<MemoryRouter><FeedbackForm /></MemoryRouter>);
      await act(async () => { finish(); });
      expect(screen.queryByDisplayValue("Private old account text")).toBeNull();
      expect(screen.queryByTestId("feedback-notice")).toBeNull();
      expect(heard).not.toHaveBeenCalled();
    } finally { window.removeEventListener("norfold:announce", heard); }
  });
  it.each([new ApiError("missing", 500, "PGRST202"), new Error("network")])("keeps failed history distinct from empty and retries without submitting", async (failure) => {
    mockListMyFeedback.mockRejectedValueOnce(failure);
    renderScreen();
    expect(await screen.findByTestId("feedback-history-error")).toBeTruthy();
    if (failure instanceof ApiError) expect(screen.getByTestId("feedback-history-error").textContent).toMatch(/not available in this build/i);
    expect(screen.queryByText(/haven’t sent any feedback yet/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry feedback history" }));
    expect(await screen.findByText("Received")).toBeTruthy();
    expect(mockSubmitFeedback).not.toHaveBeenCalled();
  });
  it("offers the four kinds the server knows", () => {
    renderScreen();
    expect(screen.getAllByRole("radio", { name: /something is broken|an idea|hard to use|something else/i })).toHaveLength(4);
    expect(screen.getByRole("radio", { name: /something is broken/i })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /hard to use/i })).toBeTruthy();
  });

  it("makes each kind a checked card with its hint and a real radio", () => {
    renderScreen();
    const bug = screen.getByRole("radio", { name: /something is broken/i }) as HTMLInputElement;
    const card = bug.closest(".fb-feedback-category") as HTMLElement;
    expect(card).toBeTruthy();
    expect(bug.checked).toBe(false);
    expect(card.getAttribute("data-checked")).toBeNull();
    expect(card.textContent).toMatch(/something crashes/i);
    fireEvent.click(bug);
    expect(bug.checked).toBe(true);
    expect(card.getAttribute("data-checked")).toBe("true");
  });

  it("counts the message inside the composer and warns near the limit", () => {
    renderScreen();
    const area = screen.getByLabelText(/tell us what happened/i) as HTMLTextAreaElement;
    const counter = screen.getByTestId("feedback-counter");
    expect(area.closest(".fb-composer-shell")).toBeTruthy();
    expect(counter.textContent).toBe(`0 / ${FEEDBACK_MESSAGE_MAX}`);
    expect(counter.getAttribute("data-warning")).toBeNull();
    fireEvent.change(area, { target: { value: "x".repeat(FEEDBACK_MESSAGE_MAX - 10) } });
    expect(counter.textContent).toBe(`${FEEDBACK_MESSAGE_MAX - 10} / ${FEEDBACK_MESSAGE_MAX}`);
    expect(counter.getAttribute("data-warning")).toBe("true");
  });

  it("keeps the primary send in the composer and blocks a second send while one is in flight", async () => {
    let finish!: () => void;
    mockSubmitFeedback.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    renderScreen();
    fireEvent.click(screen.getByRole("radio", { name: /something is broken/i }));
    fireEvent.change(screen.getByLabelText(/tell us what happened/i), {
      target: { value: "The map does not load." },
    });
    const send = screen.getByRole("button", { name: /send feedback/i }) as HTMLButtonElement;
    expect(send.closest(".fb-feedback-composer")).toBeTruthy();
    fireEvent.click(send);
    await waitFor(() => expect(send.disabled).toBe(true));
    fireEvent.click(send);
    expect(mockSubmitFeedback).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
  });

  it("sends the kind, the message and no technical value while the switch is off", async () => {
    renderScreen();
    fireEvent.click(screen.getByRole("radio", { name: /something is broken/i }));
    fireEvent.change(screen.getByLabelText(/tell us what happened/i), {
      target: { value: "The map does not load." },
    });
    fireEvent.click(screen.getByRole("button", { name: /send feedback/i }));

    await waitFor(() => expect(mockSubmitFeedback).toHaveBeenCalledTimes(1));
    const draft = mockSubmitFeedback.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(draft.category).toBe("BUG");
    expect(draft.message).toBe("The map does not load.");
    expect(draft.includeTechnicalInfo).toBe(false);
    expect(draft.appVersion).toBeNull();
    expect(draft.platform).toBeNull();
    expect(draft.screen).toBeNull();
    expect(draft.deviceClass).toBeNull();
  });

  it("sends the four named scalars — and nothing else — while the switch is on", async () => {
    renderScreen();
    fireEvent.click(screen.getByRole("switch", { name: /include technical details/i }));
    fireEvent.click(screen.getByRole("radio", { name: /an idea/i }));
    fireEvent.change(screen.getByLabelText(/tell us what happened/i), {
      target: { value: "Please add dark mode." },
    });
    fireEvent.click(screen.getByRole("button", { name: /send feedback/i }));

    await waitFor(() => expect(mockSubmitFeedback).toHaveBeenCalledTimes(1));
    const draft = mockSubmitFeedback.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(draft.includeTechnicalInfo).toBe(true);
    expect(typeof draft.appVersion).toBe("string");
    expect(typeof draft.platform).toBe("string");
    expect(typeof draft.deviceClass).toBe("string");
    // Never a blob.
    expect(Object.keys(draft).sort()).toEqual([
      "appVersion",
      "category",
      "deviceClass",
      "includeTechnicalInfo",
      "message",
      "platform",
      "screen",
    ]);
  });

  it("refuses an empty message without a round trip", async () => {
    renderScreen();
    fireEvent.click(screen.getByRole("radio", { name: /something is broken/i }));
    fireEvent.click(screen.getByRole("button", { name: /send feedback/i }));
    expect(await screen.findByTestId("feedback-error")).toBeTruthy();
    expect(mockSubmitFeedback).not.toHaveBeenCalled();
  });

  it("shows the reader their own status, and nothing else", async () => {
    renderScreen();
    expect(await screen.findByText("Something is broken")).toBeTruthy();
    expect(screen.getByText("Received")).toBeTruthy();
    // The server does not grant the message or the moderator's note.
    expect(document.body.textContent).not.toMatch(/admin_note|technical_context/);
  });

  it("says thanks only after the server confirmed it", async () => {
    renderScreen();
    fireEvent.click(screen.getByRole("radio", { name: /something is broken/i }));
    fireEvent.change(screen.getByLabelText(/tell us what happened/i), {
      target: { value: "The map does not load." },
    });
    fireEvent.click(screen.getByRole("button", { name: /send feedback/i }));
    expect(await screen.findByTestId("feedback-notice")).toBeTruthy();
  });

  it("shows a refusal as a sentence", async () => {
    mockSubmitFeedback.mockRejectedValue(new Error("boom"));
    renderScreen();
    fireEvent.click(screen.getByRole("radio", { name: /something is broken/i }));
    fireEvent.change(screen.getByLabelText(/tell us what happened/i), {
      target: { value: "The map does not load." },
    });
    fireEvent.click(screen.getByRole("button", { name: /send feedback/i }));
    await waitFor(() => expect(screen.getByTestId("feedback-error")).toBeTruthy());
    expect(screen.queryByTestId("feedback-notice")).toBeNull();
  });

  it("says plainly that sending is not in this build when the server has no such function", async () => {
    mockSubmitFeedback.mockRejectedValue(new ApiError("Could not find the function", 500, "PGRST202"));
    renderScreen();
    fireEvent.click(screen.getByRole("radio", { name: /something is broken/i }));
    fireEvent.change(screen.getByLabelText(/tell us what happened/i), {
      target: { value: "The map does not load." },
    });
    fireEvent.click(screen.getByRole("button", { name: /send feedback/i }));

    const error = await screen.findByTestId("feedback-error");
    expect(error.textContent).toMatch(/not available in this build/i);
    expect(error.textContent).not.toMatch(/PGRST202|schema/i);
    // No fake success.
    expect(screen.queryByTestId("feedback-notice")).toBeNull();
  });

  it("uploads a selected file and submits with its staged id, not the blob", async () => {
    renderScreen();
    fireEvent.click(screen.getByRole("radio", { name: /something is broken/i }));
    fireEvent.change(screen.getByLabelText(/tell us what happened/i), {
      target: { value: "Here is a screenshot." },
    });
    const file = new File([new Uint8Array(64)], "screenshot.png", { type: "image/png" });
    fireEvent.change(screen.getByTestId("feedback-attachment-input"), { target: { files: [file] } });
    expect(await screen.findByText("screenshot.png")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /send feedback/i }));

    await waitFor(() => expect(mockSubmitWithAttachments).toHaveBeenCalledTimes(1));
    const [draft, ids] = mockSubmitWithAttachments.mock.calls[0] as [Record<string, unknown>, string[]];
    expect(draft.message).toBe("Here is a screenshot.");
    expect(ids).toHaveLength(1);
    expect(mockUploadAttachment).toHaveBeenCalledTimes(1);
    // The bytes went to storage; the submit carries only the staged id.
    expect(mockSubmitFeedback).not.toHaveBeenCalled();
    expect(Object.keys(draft).sort()).toEqual([
      "appVersion", "category", "deviceClass", "includeTechnicalInfo", "message", "platform", "screen",
    ]);
  });

  it("lets the reader remove a selected file before sending", async () => {
    renderScreen();
    const file = new File([new Uint8Array(16)], "notes.txt", { type: "text/plain" });
    fireEvent.change(screen.getByTestId("feedback-attachment-input"), { target: { files: [file] } });
    fireEvent.click(await screen.findByRole("button", { name: "Remove notes.txt" }));
    await waitFor(() => expect(screen.queryByText("notes.txt")).toBeNull());
    expect(mockRemoveAttachment).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("feedback-attachments")).toBeNull();
  });

  it("refuses a type outside the narrow policy without uploading", async () => {
    renderScreen();
    const file = new File([new Uint8Array(12)], "animation.gif", { type: "image/gif" });
    fireEvent.change(screen.getByTestId("feedback-attachment-input"), { target: { files: [file] } });
    expect(await screen.findByTestId("feedback-error")).toBeTruthy();
    expect(screen.queryByText("animation.gif")).toBeNull();
    expect(mockUploadAttachment).not.toHaveBeenCalled();
  });

  it("keeps a failed upload attached and retries it on the next send", async () => {
    mockUploadAttachment.mockRejectedValueOnce(new ApiError("offline", 502, "UPLOAD_FAILED"));
    renderScreen();
    fireEvent.click(screen.getByRole("radio", { name: /something is broken/i }));
    fireEvent.change(screen.getByLabelText(/tell us what happened/i), { target: { value: "Retry this file." } });
    const file = new File([new Uint8Array(32)], "retry.png", { type: "image/png" });
    fireEvent.change(screen.getByTestId("feedback-attachment-input"), { target: { files: [file] } });
    await screen.findByText("retry.png");
    fireEvent.click(screen.getByRole("button", { name: /send feedback/i }));
    expect(await screen.findByTestId("feedback-error")).toBeTruthy();
    expect(mockSubmitWithAttachments).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /send feedback/i }));
    await waitFor(() => expect(mockSubmitWithAttachments).toHaveBeenCalledTimes(1));
    expect(mockUploadAttachment).toHaveBeenCalledTimes(2);
  });

  it("keeps sending without attachments on the shipped submit", async () => {
    renderScreen();
    fireEvent.click(screen.getByRole("radio", { name: /something is broken/i }));
    fireEvent.change(screen.getByLabelText(/tell us what happened/i), { target: { value: "No files here." } });
    fireEvent.click(screen.getByRole("button", { name: /send feedback/i }));
    await waitFor(() => expect(mockSubmitFeedback).toHaveBeenCalledTimes(1));
    expect(mockSubmitWithAttachments).not.toHaveBeenCalled();
    expect(mockUploadAttachment).not.toHaveBeenCalled();
  });

  it("keeps file attachment separate from the technical-details switch", async () => {
    renderScreen();
    const technical = screen.getByRole("switch", { name: /include technical details/i });
    expect(technical.getAttribute("aria-checked")).toBe("false");
    const file = new File([new Uint8Array(8)], "separate.png", { type: "image/png" });
    fireEvent.change(screen.getByTestId("feedback-attachment-input"), { target: { files: [file] } });
    // Picking a file is not technical consent, and toggling is not file consent.
    expect(technical.getAttribute("aria-checked")).toBe("false");
    expect(mockUploadAttachment).not.toHaveBeenCalled();
    fireEvent.click(technical);
    expect(technical.getAttribute("aria-checked")).toBe("true");
    expect(await screen.findByText("separate.png")).toBeTruthy();
  });

  it("says what happens to an attached file", () => {
    renderScreen();
    expect(
      screen.getByText(/sent with this feedback and can be opened only by the person reviewing it/i),
    ).toBeTruthy();
  });

  it("never writes a file name or its bytes to diagnostics", async () => {
    const seen: unknown[][] = [];
    const spies = (["log", "warn", "error", "debug", "info"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        seen.push(args);
      }),
    );
    try {
      renderScreen();
      fireEvent.click(screen.getByRole("radio", { name: /something is broken/i }));
      fireEvent.change(screen.getByLabelText(/tell us what happened/i), {
        target: { value: "A private bug note." },
      });
      const file = new File([new Uint8Array([7, 7, 7, 7])], "never-log-me.png", {
        type: "image/png",
      });
      fireEvent.change(screen.getByTestId("feedback-attachment-input"), {
        target: { files: [file] },
      });
      await screen.findByText("never-log-me.png");
      fireEvent.click(screen.getByRole("button", { name: /send feedback/i }));
      await waitFor(() => expect(mockSubmitWithAttachments).toHaveBeenCalledTimes(1));
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    const dumped = JSON.stringify(seen);
    expect(dumped).not.toContain("never-log-me.png");
    expect(dumped).not.toContain("A private bug note.");
  });
});

describe("app rating", () => {
  it("shows the empty state and saves the first rating", async () => {
    mockRateApp.mockResolvedValue({ myScore: 5, average: 5, count: 1 });
    renderScreen();
    expect(await screen.findByText(/no ratings yet/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "5 out of 5" }));
    expect(await screen.findByText(/5\.0 out of 5 from 1 rating/i)).toBeTruthy();
    expect((screen.getByRole("radio", { name: "5 out of 5" }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/rating saved/i)).toBeTruthy();
    expect(screen.getByLabelText(/tell us what happened/i)).toBeTruthy();
  });
  it("renders one five-step radio widget and moves the pill to the chosen score", async () => {
    mockRateApp.mockResolvedValue({ myScore: 4, average: 4, count: 1 });
    const view = renderScreen();
    const group = await screen.findByRole("group", { name: "Rate your experience with Norfold" });
    expect(within(group).getAllByRole("radio")).toHaveLength(5);
    const pill = view.container.querySelector(".fb-feedback-rating-pill") as HTMLElement;
    const track = pill.closest(".fb-feedback-rating-track") as HTMLElement;
    expect(pill.getAttribute("data-empty")).toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: "4 out of 5" }));
    await waitFor(() => expect(pill.getAttribute("data-empty")).toBeNull());
    expect(track.getAttribute("data-selected")).toBe("4");
  });

  it("shows the current score and aggregate, and updates both after editing", async () => {
    mockRatingContext.mockResolvedValue({ myScore: 2, average: 3.5, count: 2 });
    mockRateApp.mockResolvedValue({ myScore: 4, average: 4.5, count: 2 });
    renderScreen();
    expect(await screen.findByText(/3\.5 out of 5 from 2 ratings/i)).toBeTruthy();
    expect((screen.getByRole("radio", { name: "2 out of 5" }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "4 out of 5" }));
    expect(await screen.findByText(/4\.5 out of 5 from 2 ratings/i)).toBeTruthy();
    expect((screen.getByRole("radio", { name: "4 out of 5" }) as HTMLInputElement).checked).toBe(true);
  });
  it("keeps the pending score selected on failure and retries that choice", async () => {
    mockRatingContext.mockResolvedValue({ myScore: 2, average: 2, count: 1 });
    mockRateApp.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ myScore: 3, average: 3, count: 1 });
    renderScreen();
    await screen.findByText(/2\.0 out of 5 from 1 rating/i);
    fireEvent.click(screen.getByRole("radio", { name: "3 out of 5" }));
    expect(await screen.findByText(/could not save your rating/i)).toBeTruthy();
    const selected = screen.getByRole("radio", { name: "3 out of 5" }) as HTMLInputElement;
    expect(selected.checked).toBe(true);
    expect(screen.getByText("Rating not saved yet.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /retry rating/i }));
    expect(mockRateApp).toHaveBeenLastCalledWith(Number(selected.value));
    expect(await screen.findByText(/3\.0 out of 5 from 1 rating/i)).toBeTruthy();
  });
  it("changes selection with arrow navigation without saving or disabling controls", async () => {
    mockRatingContext.mockResolvedValue({ myScore: 1, average: 1, count: 1 });
    renderScreen();
    const first = await screen.findByRole("radio", { name: "1 out of 5" });
    const second = screen.getByRole("radio", { name: "2 out of 5" }) as HTMLInputElement;
    fireEvent.keyDown(first, { key: "ArrowRight" });
    fireEvent.change(second, { target: { checked: true } });
    expect(mockRateApp).not.toHaveBeenCalled();
    expect(second.disabled).toBe(false);
    expect(second.closest("fieldset")?.disabled).toBe(false);
  });
  it("commits a clicked score once", async () => {
    mockRateApp.mockResolvedValue({ myScore: 4, average: 4, count: 1 });
    renderScreen();
    fireEvent.click(await screen.findByRole("radio", { name: "4 out of 5" }));
    expect(mockRateApp).toHaveBeenCalledOnce();
    expect(mockRateApp).toHaveBeenCalledWith(4);
    await screen.findByText("Rating saved. Thank you.");
  });
  it("guards repeated clicks during saving and keeps focus", async () => {
    let finish!: (value: { myScore: number; average: number; count: number }) => void;
    mockRateApp.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    renderScreen();
    const radio = await screen.findByRole("radio", { name: "4 out of 5" });
    radio.focus();
    fireEvent.click(radio);
    fireEvent.click(radio);
    expect(mockRateApp).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(radio);
    expect(radio.closest("fieldset")?.getAttribute("aria-busy")).toBe("true");
    expect((radio as HTMLInputElement).disabled).toBe(false);
    await act(async () => { finish({ myScore: 4, average: 4, count: 1 }); });
  });

  it("shows a cross-client average without replacing the reader's own score", async () => {
    mockRatingContext.mockResolvedValue({ myScore: 2, average: 3.5, count: 2 });
    const view = renderScreen();
    await screen.findByText(/3\.5 out of 5 from 2 ratings/i);
    expect(realtimeMock.join).toHaveBeenCalledTimes(1);
    expect(realtimeMock.handlers.size).toBe(1);

    act(() => {
      for (const handler of realtimeMock.handlers) handler({ average: 4.25, count: 8 });
    });

    expect(screen.getByText(/4\.3 out of 5 from 8 ratings/i)).toBeTruthy();
    // The aggregate is shared; the reader's own choice stays local.
    expect((screen.getByRole("radio", { name: "2 out of 5" }) as HTMLInputElement).checked).toBe(true);

    view.unmount();
    expect(realtimeMock.leave).toHaveBeenCalledTimes(1);
    expect(realtimeMock.handlers.size).toBe(0);
  });

  it("shows the saved aggregate without publishing it itself", async () => {
    mockRateApp.mockResolvedValue({ myScore: 4, average: 4.5, count: 3 });
    renderScreen();
    fireEvent.click(await screen.findByRole("radio", { name: "4 out of 5" }));
    // The server emits the broadcast from the rating row; the screen only reads
    // back what the RPC returned and never sends a topic message of its own.
    expect(await screen.findByText(/4\.5 out of 5 from 3 ratings/i)).toBeTruthy();
    expect(screen.queryByText(/could not save your rating/i)).toBeNull();
  });

  it("drops the previous account's subscription when the viewer changes", async () => {
    const view = renderScreen();
    await screen.findByText(/no ratings yet/i);
    expect(realtimeMock.join).toHaveBeenCalledTimes(1);

    viewer.id = "other";
    view.rerender(<MemoryRouter><FeedbackForm /></MemoryRouter>);

    expect(realtimeMock.leave).toHaveBeenCalledTimes(1);
    expect(realtimeMock.join).toHaveBeenCalledTimes(2);
    expect(realtimeMock.handlers.size).toBe(1);
  });
});
