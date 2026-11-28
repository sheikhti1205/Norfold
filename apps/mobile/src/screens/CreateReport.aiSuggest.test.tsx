// @vitest-environment jsdom
/**
 * §11: the local text/category helper is one "Suggest details" action beside
 * the report's own title and description — there is no second text box and no
 * separate panel. Consumer copy only — no model/provider name and no confidence
 * number reaches the screen. Every chip offers Use this <field> / Keep mine,
 * applying one field keeps the others reviewable, Keep sends nothing,
 * cancellation aborts cleanly with no fallback, stale generations are dropped,
 * unreleased categories downgrade with a notice, and nothing ever publishes
 * without the explicit form submit.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

const {
  publishReportMock,
  suggestFieldsMock,
  suggestCategoryMock,
  fieldComposerMock,
  nlHelperStateMock,
  prewarmNeedleMock,
  photo,
  nativeMedia,
} =
  vi.hoisted(() => ({
    publishReportMock: vi.fn(),
    suggestFieldsMock: vi.fn(),
    suggestCategoryMock: vi.fn(),
    fieldComposerMock: vi.fn(),
    nlHelperStateMock: vi.fn(),
    prewarmNeedleMock: vi.fn(),
    photo: {
      isNativeCameraAvailable: vi.fn(() => false),
      takePhoto: vi.fn(),
      chooseFromGallery: vi.fn(),
      photoToFile: vi.fn(),
      normalizeForUpload: vi.fn(async (file: File) => file),
      toNativeImageUri: vi.fn(),
    },
    nativeMedia: {
      chooseNativeImage: vi.fn(),
      chooseNativeImages: vi.fn(),
      importNativeImageUri: vi.fn(),
    },
  }));

// Report AI is Android-only; these tests exercise that surface.
vi.mock("@capacitor/core", () => {
  // `utils/location` registers the short-link resolver at module scope on
  // Android, so the partial core mock must expose the real export. The editor
  // also subscribes to `FindbackIme`: only the app shell can read IME insets,
  // so this JS double answers "unknown" and leaves the keyboard decision to the
  // real geometry fallback these AI tests never model.
  const shortLinks = { resolve: vi.fn(async ({ url }: { url: string }) => ({ url })) };
  const findbackIme = {
    getImeState: async () => ({ known: false, visible: false }),
    addListener: async () => ({ remove: async () => {} }),
  };
  return {
    Capacitor: { isNativePlatform: () => true, getPlatform: () => "android" },
    registerPlugin: (name: string) =>
      name === "ShortLinkResolver" ? shortLinks : name === "FindbackIme" ? findbackIme : {},
    Plugins: { ShortLinkResolver: shortLinks },
  };
});
vi.mock("react-router", async () => {
  const { createElement } = await import("react");
  return {
    useNavigate: () => vi.fn(),
    Link: ({ to, children }: { to: string; children?: ReactNode }) =>
      createElement("a", { href: to }, children),
  };
});
vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: "u1", username: "tester" } }) }));
vi.mock("../services/posts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/posts")>();
  return { ...actual, publishReport: (...args: unknown[]) => publishReportMock(...args) };
});
vi.mock("../services/photo", () => photo);
vi.mock("../services/media/nativeMedia", () => ({
  chooseNativeImage: nativeMedia.chooseNativeImage,
  chooseNativeImages: nativeMedia.chooseNativeImages,
  importNativeImageUri: nativeMedia.importNativeImageUri,
  // Faithful copy of the production helper (pure): the real module registers
  // the Capacitor plugin at import time, which the web-platform mock lacks.
  importedImageToFile: (item: { fileName?: string; derivative: { bytes: Uint8Array; mimeType: string } }) =>
    new File([item.derivative.bytes.slice()], item.fileName || "photo.jpg", { type: item.derivative.mimeType }),
}));
vi.mock("../services/reportFieldSuggestions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/reportFieldSuggestions")>();
  return { ...actual, suggestReportFields: (...args: unknown[]) => suggestFieldsMock(...args) };
});
vi.mock("../services/liveNarrowTasks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/liveNarrowTasks")>();
  // The device probe is the whole point of these tests: inject the state
  // instead of asking a runtime that does not exist under jsdom. The field
  // composer is the seam where the route's own TIMEOUT receipt is still
  // visible before the op flattens it.
  return {
    ...actual,
    nlHelperState: () => nlHelperStateMock(),
    generateForFieldsLive: (...args: unknown[]) => fieldComposerMock(...args),
  };
});
vi.mock("../services/categorySuggestion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/categorySuggestion")>();
  return { ...actual, suggestCategoryForText: (...args: unknown[]) => suggestCategoryMock(...args) };
});
// The load-only warm-up runs on entry; a real service would construct the
// native runtime seams under jsdom.
vi.mock("../services/ai/applicationAi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/ai/applicationAi")>();
  return {
    ...actual,
    getApplicationAi: () => ({ android: true, prewarmNeedle: prewarmNeedleMock }),
  };
});

import { CreateReport } from "./CreateReport";
import { LocalRouteError } from "../services/liveNarrowTasks";
import type { GenerateFn } from "../services/ai/types";
import { NEEDLE_DESCRIPTOR } from "../services/ai/modelDescriptors";
import { clearDraft, saveDraft } from "../services/reportDraft";
import { clearPhotoStore } from "../services/photoStore";
import { todayInputValue } from "../utils/dates";

const FIELDS_OK = {
  ok: true,
  value: {
    suggestions: [
      { field: "title", suggestedValue: "Black umbrella", source: "extract-report-fields" },
      { field: "description", suggestedValue: "Lost near the market", source: "extract-report-fields" },
      { field: "date", suggestedValue: "yesterday", source: "extract-report-fields" },
    ],
    droppedCategory: false,
    action: { action: "NONE" },
  },
} as const;

/** A second run whose description differs from what the field already holds. */
const FIELDS_SECOND = {
  ...FIELDS_OK,
  value: {
    ...FIELDS_OK.value,
    suggestions: [
      { field: "title", suggestedValue: "Black umbrella", source: "extract-report-fields" },
      { field: "description", suggestedValue: "Lost near the river", source: "extract-report-fields" },
      { field: "date", suggestedValue: "yesterday", source: "extract-report-fields" },
    ],
  },
} as const;

const CATEGORY_OK = {
  ok: true,
  value: {
    suggestion: { suggestedCategory: "Keys", source: "classify-category" },
    dropped: false,
  },
} as const;

const CANCELLED = { ok: false, error: { errorClass: "CANCELLED", diagnostic: "ABORT_MID_GENERATION" } } as const;

function cancellable<T>(value: T) {
  return (_g: unknown, _t: unknown, _p: unknown, opts?: { signal?: AbortSignal }) =>
    new Promise((resolve) => {
      if (opts?.signal?.aborted) {
        resolve(CANCELLED);
        return;
      }
      opts?.signal?.addEventListener("abort", () => resolve(CANCELLED), { once: true });
      if (value !== undefined) {
        // Resolve on next tick unless aborted first (settle race mirrors the
        // real abort-clean wrappers: abort wins, late output is dropped).
        queueMicrotask(() => {
          if (!opts?.signal?.aborted) resolve(value);
        });
      }
    });
}

beforeEach(() => {
  publishReportMock.mockReset();
  suggestFieldsMock.mockReset();
  suggestCategoryMock.mockReset();
  fieldComposerMock.mockReset();
  nlHelperStateMock.mockReset();
  prewarmNeedleMock.mockReset();
  prewarmNeedleMock.mockResolvedValue(true);
  // Default: the helper is installed and works. The device states are their own
  // test below — a failure must say what the device is, not what the text is not.
  nlHelperStateMock.mockResolvedValue("ready");
  suggestFieldsMock.mockImplementation(cancellable(FIELDS_OK));
  suggestCategoryMock.mockImplementation(cancellable(CATEGORY_OK));
  clearDraft();
  clearPhotoStore();
  (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => "blob:preview");
  (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  clearDraft();
  clearPhotoStore();
  vi.restoreAllMocks();
});

/** The report's own description is the input; there is no second text box. */
function seedDescription(description: string): void {
  saveDraft(
    {
      type: "LOST",
      title: "",
      description,
      category: "",
      eventDate: todayInputValue(),
      location: { label: "", latitude: null, longitude: null },
      youtubeUrl: "",
      photoId: null,
      photoNativeUri: null,
      photoWebPath: null,
      photoFormat: null,
    },
    "u1",
  );
}

function suggestButton(): HTMLElement {
  return screen.getByRole("button", { name: /^(suggest details|suggesting…)$/i });
}

async function requestSuggestions(itemText: string) {
  seedDescription(itemText);
  render(<CreateReport />);
  await screen.findByRole("textbox", { name: "Description" });
  fireEvent.click(suggestButton());
  await screen.findByText("Black umbrella");
}

describe("CreateReport field suggestions from what is written", () => {
  it("shows source-labelled chips and applies one field while keeping others reviewable", async () => {
    await requestSuggestions("Black umbrella lost yesterday near the central market.");
    expect(screen.getByText("Suggested title")).toBeTruthy();
    // The optional category op now runs after the field op settles; its chip
    // arrives in that follow-up.
    expect(await screen.findByText("Suggested category")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Use this title" }));
    expect((screen.getByLabelText(/what did you lose/i) as HTMLInputElement).value).toBe("Black umbrella");
    // Applying one field keeps the others reviewable.
    expect(screen.getByText("Suggested description")).toBeTruthy();
    expect(screen.getByText("Suggested category")).toBeTruthy();
    // Suggestions never publish: the explicit submit path is untouched.
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  it("Keep sends nothing: no setters, no network, no publish", async () => {
    await requestSuggestions("Black umbrella lost yesterday.");
    // The category follow-up is a serial second op: wait for its chip so this
    // test observes the settled single category run, not a mid-flight state.
    await screen.findByText("Suggested category");
    const callsBefore = suggestFieldsMock.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Use this title" }));
    // Keep the description (title chip already resolved away, so the first
    // remaining Keep belongs to the description): its chip resolves with no
    // side effects.
    const keepButtons = screen.getAllByRole("button", { name: "Keep mine" });
    fireEvent.click(keepButtons[0]!);
    expect(screen.queryByText("Suggested description")).toBeNull();
    expect(screen.getByText("Suggested category")).toBeTruthy();
    expect(suggestFieldsMock.mock.calls.length).toBe(callsBefore);
    expect(suggestCategoryMock.mock.calls.length).toBe(1);
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  /**
   * The category card's own Keep is bound to the reviewed `"categorySuggestion"`
   * key. Clicking it must resolve *that* card away while the field chips stay
   * reviewable, and send nothing. A Keep rebound to a binding whose run-time
   * value is another string (`let CAT_KEEP_KEY = "categorySuggestion";
   * CAT_KEEP_KEY = "nope";`) resolves nothing, so the card stays standing and
   * this fails (CF-070 R2 retry-8 F-1/E — the class had no behavioural cover).
   */
  it("the category Keep resolves its own suggestion and sends nothing", async () => {
    await requestSuggestions("Black umbrella lost yesterday near the central market.");
    // The category card arrives after the serial classify op settles.
    expect(await screen.findByText("Suggested category")).toBeTruthy();
    const callsBefore = suggestFieldsMock.mock.calls.length;

    const categoryCard = screen.getByRole("button", { name: "Use this category" }).parentElement;
    expect(categoryCard).not.toBeNull();
    fireEvent.click(within(categoryCard as HTMLElement).getByRole("button", { name: "Keep mine" }));

    await waitFor(() => expect(screen.queryByText("Suggested category")).toBeNull());
    // The field suggestions are untouched by the category Keep, and no
    // suggestion ever sends anything.
    expect(screen.getByText("Suggested title")).toBeTruthy();
    expect(suggestFieldsMock.mock.calls.length).toBe(callsBefore);
    expect(suggestCategoryMock.mock.calls.length).toBe(1);
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  it("a declined replace keeps the suggestion visible instead of resolving it away", async () => {
    render(<CreateReport />);
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "My own title" } });
    fireEvent.click(suggestButton());
    await screen.findByText("Black umbrella");

    // The description field starts empty, so its first suggestion applies
    // silently. The editor text is the observable result: typing into the
    // TipTap surface is not what fills the form state.
    fireEvent.click(screen.getByRole("button", { name: "Use this description" }));
    const descriptionText = () =>
      document.querySelector('[contenteditable="true"]')?.textContent ?? "";
    expect(descriptionText()).toContain("Lost near the market");

    // A second run suggests a different description, so the filled field now
    // holds content that a stray write during the title cancel would destroy,
    // and replacing it must ask through the canonical dialog.
    suggestFieldsMock.mockImplementation(cancellable(FIELDS_SECOND));
    fireEvent.click(suggestButton());
    await screen.findByText("Lost near the river");
    fireEvent.click(screen.getByRole("button", { name: "Use this description" }));
    const replaceDescription = await screen.findByRole("alertdialog", {
      name: "Replace the existing description with this suggestion?",
    });
    fireEvent.click(within(replaceDescription).getByRole("button", { name: "Replace" }));
    expect(descriptionText()).toContain("Lost near the river");

    // The replace question is the app's own alert dialog, never window.confirm.
    fireEvent.click(screen.getByRole("button", { name: "Use this title" }));
    const decline = await screen.findByRole("alertdialog", {
      name: "Replace the existing title with this suggestion?",
    });
    fireEvent.click(within(decline).getByRole("button", { name: "Keep mine" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect((screen.getByLabelText(/what did you lose/i) as HTMLInputElement).value).toBe("My own title");
    expect(screen.getByText("Suggested title")).toBeTruthy();
    // A refusal is a cancel, not a partial apply: the retry-6 K6 class was a
    // title cancel that also wrote an unrelated field, so the description must
    // be exactly what it was.
    expect(descriptionText()).toContain("Lost near the river");

    fireEvent.click(screen.getByRole("button", { name: "Use this title" }));
    const accept = await screen.findByRole("alertdialog", {
      name: "Replace the existing title with this suggestion?",
    });
    fireEvent.click(within(accept).getByRole("button", { name: "Replace" }));
    expect((screen.getByLabelText(/what did you lose/i) as HTMLInputElement).value).toBe("Black umbrella");
  });

  it("drops a stale generation when a newer request supersedes it", async () => {
    let releaseFirst!: (value: unknown) => void;
    const firstGate = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    suggestFieldsMock.mockImplementationOnce(() => firstGate);
    render(<CreateReport />);
    await screen.findByRole("textbox", { name: "Description" });
    const input = screen.getByLabelText(/what did you lose/i);
    fireEvent.change(input, { target: { value: "first text" } });
    fireEvent.click(suggestButton());
    // A newer request supersedes the first before it resolves.
    fireEvent.change(input, { target: { value: "second text" } });
    fireEvent.click(suggestButton());
    await screen.findByText("Black umbrella");
    // The stale first response resolves late with different content: dropped.
    releaseFirst({
      ok: true,
      value: {
        suggestions: [{ field: "title", suggestedValue: "Stale title", source: "extract-report-fields" }],
        droppedCategory: false,
        action: { action: "NONE" },
      },
    });
    await waitFor(() => expect(suggestFieldsMock.mock.calls.length).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText("Stale title")).toBeNull();
    expect(screen.getByText("Black umbrella")).toBeTruthy();
  });

  it("Stop aborts cleanly: cancelled note, no fallback side effects", async () => {
    // Mocks settle to CANCELLED on abort, mirroring the real abort-clean
    // wrappers: the panel renders the cancellation with no retry/fallback.
    suggestFieldsMock.mockImplementation(cancellable(undefined));
    suggestCategoryMock.mockImplementation(cancellable(undefined));
    render(<CreateReport />);
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), {
      target: { value: "Black umbrella lost yesterday." },
    });
    fireEvent.click(suggestButton());
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await screen.findByText("Suggestion stopped.");
    // No retry, no chips, no publish. The category op is serial behind the
    // field op, so stopping while the field op is in flight means it never
    // starts at all.
    expect(suggestFieldsMock.mock.calls.length).toBe(1);
    expect(suggestCategoryMock.mock.calls.length).toBe(0);
    expect(screen.queryByText("Suggested title")).toBeNull();
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  it("downgrades an unreleased category with a notice and no category Apply", async () => {
    suggestFieldsMock.mockImplementation(
      cancellable({
        ok: true,
        value: {
          suggestions: [
            { field: "title", suggestedValue: "Black umbrella", source: "extract-report-fields" },
          ],
          droppedCategory: true,
          action: { action: "NONE" },
        },
      }),
    );
    suggestCategoryMock.mockImplementation(
      cancellable({ ok: true, value: { suggestion: null, dropped: true } }),
    );
    render(<CreateReport />);
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), {
      target: { value: "Black umbrella lost yesterday." },
    });
    fireEvent.click(suggestButton());
    await screen.findByText(/isn't available yet/);
    expect(screen.queryByRole("button", { name: "Use this category" })).toBeNull();
    expect(screen.getByRole("button", { name: "Use this title" })).toBeTruthy();
  });

  it("a free-text date is not applicable: Apply disabled, manual-pick hint, gates intact", async () => {
    await requestSuggestions("Black umbrella lost yesterday.");
    const applyDate = screen.getByRole("button", { name: "Use this date" }) as HTMLButtonElement;
    expect(applyDate.disabled).toBe(true);
    expect(screen.getByText(/pick it in the date field instead/)).toBeTruthy();
  });

  it("parses both suggestion ops with the on-device structured profile, never the prose envelope", async () => {
    // IF-108 / CF-040 S2: `extract-report-fields` and `classify-category` are
    // served by the same tool model as Smart Search, so a prose profile's
    // `[thought]` envelope would truncate tool output and silently drop the
    // whole suggestion set.
    //
    // The expectation is anchored on the descriptor registry that owns
    // `taskRoles` — NOT on the call-site constant — so re-pointing the constant
    // at any other profile (envelope-free or not) fails here.
    expect(NEEDLE_DESCRIPTOR.taskRoles).toEqual(
      expect.arrayContaining(["extract-report-fields", "classify-category"]),
    );
    await requestSuggestions("Black umbrella lost yesterday near the central market.");
    await waitFor(() => expect(suggestCategoryMock).toHaveBeenCalledTimes(1));
    for (const op of [suggestFieldsMock, suggestCategoryMock]) {
      const profile = op.mock.calls[0]![2] as { id: string; thoughtEnvelope?: unknown };
      expect(profile.id).toBe(NEEDLE_DESCRIPTOR.modelId);
      expect(profile.thoughtEnvelope).toBeUndefined();
    }
  });

  it("a fields-op engine failure alone reads as undrafted suggestions and keeps the category suggestion", async () => {
    // The category branch's copy overwrites the fields branch's copy when both
    // ops fail, so only this shape pins the fields-op message.
    suggestFieldsMock.mockImplementation(
      cancellable({
        ok: false,
        error: { errorClass: "RUNTIME_ERROR", diagnostic: "FIELDS_GENERATION_FAILED" },
      }),
    );
    render(<CreateReport />);
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), {
      target: { value: "Black umbrella lost yesterday." },
    });
    fireEvent.click(suggestButton());
    // Deterministic settle: the category op succeeded, so its chip appears.
    await screen.findByText("Suggested category");
    expect(screen.getByText(/Couldn't get a suggestion this time/i)).toBeTruthy();
    expect(screen.queryByText("Suggestion stopped.")).toBeNull();
  });

  it("an engine failure reads as undrafted suggestions, not as a cancellation", async () => {
    const engineFailure = {
      ok: false,
      error: { errorClass: "RUNTIME_ERROR", diagnostic: "CATEGORY_GENERATION_FAILED" },
    };
    suggestFieldsMock.mockImplementation(cancellable(engineFailure));
    suggestCategoryMock.mockImplementation(cancellable(engineFailure));
    render(<CreateReport />);
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), {
      target: { value: "Black umbrella lost yesterday." },
    });
    fireEvent.click(suggestButton());
    await screen.findByText(/Couldn't get a suggestion this time/i);
    expect(screen.queryByText("Suggestion stopped.")).toBeNull();
  });

  it("a failed helper on a device without the model offers the install, never blames the sentence", async () => {
    const engineFailure = {
      ok: false,
      error: { errorClass: "RUNTIME_ERROR", diagnostic: "FIELDS_GENERATION_FAILED" },
    };
    suggestFieldsMock.mockImplementation(cancellable(engineFailure));
    suggestCategoryMock.mockImplementation(cancellable(engineFailure));
    // The helper is not installed on this device: installing is the one action
    // that changes the outcome, so the sentence names it instead of the text.
    nlHelperStateMock.mockResolvedValue("not-set-up");
    render(<CreateReport />);
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), {
      target: { value: "Black umbrella lost yesterday." },
    });
    fireEvent.click(suggestButton());

    await screen.findByText(/open Manage local tools to install it/i);
    expect(screen.queryByText(/keep writing/i)).toBeNull();
  });

  it("a failed category op with field patches present stays silent: no error copy, no category chip", async () => {
    suggestCategoryMock.mockImplementation(
      cancellable({
        ok: false,
        error: { errorClass: "RUNTIME_ERROR", diagnostic: "CATEGORY_GENERATION_FAILED" },
      }),
    );
    await requestSuggestions("Black umbrella lost yesterday near the central market.");
    expect(screen.getByText("Black umbrella")).toBeTruthy();
    expect(screen.queryByText("Suggested category")).toBeNull();
    expect(screen.queryByText(/Couldn't get a suggestion this time/i)).toBeNull();
    expect(screen.queryByText("Suggestion stopped.")).toBeNull();
  });

  it("runs the field extraction first and never starts category before it settles", async () => {
    // One inference lease: ApplicationAiService.route rejects a competing
    // route as busy while the first is still settling. The deferred field
    // route proves the optional category op is not even started early.
    let releaseFields!: (value: unknown) => void;
    suggestFieldsMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFields = resolve;
        }),
    );
    render(<CreateReport />);
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), {
      target: { value: "Black umbrella lost yesterday." },
    });
    fireEvent.click(suggestButton());
    await waitFor(() => expect(suggestFieldsMock).toHaveBeenCalledTimes(1));
    expect(suggestCategoryMock).not.toHaveBeenCalled();

    releaseFields(FIELDS_OK);
    await screen.findByText("Black umbrella");
    await waitFor(() => expect(suggestCategoryMock).toHaveBeenCalledTimes(1));
    expect(suggestFieldsMock.mock.invocationCallOrder[0]).toBeLessThan(
      suggestCategoryMock.mock.invocationCallOrder[0]!,
    );
  });

  it("never starts a second op for a replaced attempt whose field result lands late", async () => {
    let releaseFirst!: (value: unknown) => void;
    suggestFieldsMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirst = resolve;
        }),
    );
    render(<CreateReport />);
    await screen.findByRole("textbox", { name: "Description" });
    const input = screen.getByLabelText(/what did you lose/i);
    fireEvent.change(input, { target: { value: "first text" } });
    fireEvent.click(suggestButton());
    await waitFor(() => expect(suggestFieldsMock).toHaveBeenCalledTimes(1));

    // A newer attempt supersedes the deferred one before it settles.
    fireEvent.change(input, { target: { value: "second text" } });
    fireEvent.click(suggestButton());
    await screen.findByText("Black umbrella");
    await waitFor(() => expect(suggestCategoryMock).toHaveBeenCalledTimes(1));

    // The replaced attempt's late field result is stale: it renders nothing
    // and must not launch the serial category op under the newer attempt.
    releaseFirst({
      ok: true,
      value: {
        suggestions: [
          { field: "title", suggestedValue: "Stale title", source: "extract-report-fields" },
        ],
        droppedCategory: false,
        action: { action: "NONE" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText("Stale title")).toBeNull();
    expect(suggestCategoryMock.mock.calls.length).toBe(1);
  });

  it("skips the optional category after a field-route timeout", async () => {
    // Production contract: `extract-report-fields` collapses every non-abort
    // engine failure into RUNTIME_ERROR, so a route timeout is only still
    // visible as the receipt thrown at the generate seam. A timed-out field
    // route very likely still holds the native lease until it settles, so the
    // category op must not be started into that window.
    fieldComposerMock.mockRejectedValueOnce(
      new LocalRouteError("TIMEOUT", "The runtime exceeded its bound."),
    );
    suggestFieldsMock.mockImplementationOnce(async (generate: GenerateFn) => {
      try {
        await generate("prompt", { maxOutputTokens: 8, temperature: 0 });
      } catch {
        // Mirrors the op: the thrown receipt becomes the same RUNTIME_ERROR
        // every other engine failure produces.
      }
      return {
        ok: false,
        error: { errorClass: "RUNTIME_ERROR", diagnostic: "FIELDS_GENERATION_FAILED" },
      };
    });
    render(<CreateReport />);
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), {
      target: { value: "Black umbrella lost yesterday." },
    });
    fireEvent.click(suggestButton());

    await screen.findByText(/Couldn't get a suggestion this time/i);
    // A follow-up started into the settling lease would only fail busy; give it
    // a full tick to prove it never starts.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fieldComposerMock).toHaveBeenCalledTimes(1);
    expect(suggestCategoryMock).not.toHaveBeenCalled();
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  it("does not ask for a category twice when the field result already assigns one", async () => {
    suggestFieldsMock.mockImplementation(
      cancellable({
        ok: true,
        value: {
          suggestions: [
            { field: "title", suggestedValue: "Black umbrella", source: "extract-report-fields" },
            { field: "category", suggestedValue: "Keys", source: "extract-report-fields" },
          ],
          droppedCategory: false,
          action: { action: "NONE" },
        },
      }),
    );
    render(<CreateReport />);
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), {
      target: { value: "Black umbrella lost yesterday." },
    });
    fireEvent.click(suggestButton());

    // The extraction's own released category is reviewable; the standalone
    // classifier would only repeat it, so it is never started.
    await screen.findByText("Suggested category");
    expect(screen.getByRole("button", { name: "Use this category" })).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("button", { name: /^suggest details$/i })).toBeTruthy());
    expect(suggestCategoryMock).not.toHaveBeenCalled();
    expect(publishReportMock).not.toHaveBeenCalled();
  });

  it("keeps field suggestions reviewable while the optional category is still running", async () => {
    // The category op can be slow; the field patches must not be held back for
    // it. Stop still cancels cleanly and the settled field patches survive.
    suggestCategoryMock.mockImplementation(cancellable(undefined));
    render(<CreateReport />);
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), {
      target: { value: "Black umbrella lost yesterday." },
    });
    fireEvent.click(suggestButton());

    await screen.findByText("Black umbrella");
    expect(screen.getByRole("button", { name: "Use this title" })).toBeTruthy();
    // The category classify is the only thing still in flight.
    await waitFor(() => expect(suggestCategoryMock).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    await screen.findByText("Suggestion stopped.");
    expect(screen.getByText("Suggested title")).toBeTruthy();
    expect(screen.queryByText("Suggested category")).toBeNull();
    expect(publishReportMock).not.toHaveBeenCalled();
  });
});
