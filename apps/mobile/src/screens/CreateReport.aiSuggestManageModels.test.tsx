// @vitest-environment jsdom
/**
 * CF-020 MINOR-2: the report form's "Suggest details" failure copy tells a
 * person on a device without the on-device model to "open Manage local tools" —
 * so this screen must offer that control. The compact entry has no second text
 * box; the title and description the person already wrote are the input.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { publishReportMock, suggestFieldsMock, suggestCategoryMock, nlHelperStateMock, prewarmNeedleMock, navigateMock, photo, nativeMedia } =
  vi.hoisted(() => ({
    publishReportMock: vi.fn(),
    suggestFieldsMock: vi.fn(),
    suggestCategoryMock: vi.fn(),
    nlHelperStateMock: vi.fn(),
    prewarmNeedleMock: vi.fn(),
    navigateMock: vi.fn(),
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
// The screen owns its navigation through `useNavigate`, which these tests
// assert against. Everything else stays real so <Link> behaves like the router
// link the product renders instead of a hand-rolled double.
vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  return { ...actual, useNavigate: () => navigateMock };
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
  // instead of asking a runtime that does not exist under jsdom.
  return { ...actual, nlHelperState: () => nlHelperStateMock() };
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
import { clearDraft, loadDraft, saveDraft } from "../services/reportDraft";
import { clearPhotoStore } from "../services/photoStore";
import { todayInputValue } from "../utils/dates";
import { categoryValue, chooseCategory } from "../test-utils/reportCategory";

/** The discard is destructive, so it asks through the canonical dialog. */
function confirmDiscardDraft() {
  const dialog = screen.getByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name: /discard draft/i }));
}

function LocationProbe() {
  const { pathname } = useLocation();
  return <output data-testid="router-location">{pathname}</output>;
}

/** The screen is mounted alone, so <Link> needs the router it normally lives in. */
function renderReport() {
  return render(
    <MemoryRouter initialEntries={["/report"]}>
      <CreateReport />
      <LocationProbe />
    </MemoryRouter>,
  );
}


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

/** A draft that already holds a description, so publish has something to send. */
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

function pickFile(file: File) {
  const input = document.querySelector('input[type="file"]');
  if (!input) throw new Error("file input not found");
  fireEvent.change(input, { target: { files: [file] } });
}

function suggestButton(): HTMLElement {
  return screen.getByRole("button", { name: /^(suggest details|suggesting…)$/i });
}

beforeEach(() => {
  publishReportMock.mockReset();
  suggestFieldsMock.mockReset();
  suggestCategoryMock.mockReset();
  nlHelperStateMock.mockReset();
  prewarmNeedleMock.mockReset();
  prewarmNeedleMock.mockResolvedValue(true);
  navigateMock.mockReset();
  // Default: the helper is installed and works. The device states are their own
  // test below — a failure must say what the device is, not what the text is not.
  nlHelperStateMock.mockResolvedValue("ready");
  suggestFieldsMock.mockImplementation(cancellable(FIELDS_OK));
  suggestCategoryMock.mockImplementation(cancellable(CATEGORY_OK));
  clearDraft();
  clearPhotoStore();
  (URL as unknown as Record<string, unknown>).createObjectURL = vi.fn(() => "blob:preview");
  (URL as unknown as Record<string, unknown>).revokeObjectURL = vi.fn();
  vi.spyOn(window, "confirm").mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  clearDraft();
  clearPhotoStore();
  vi.restoreAllMocks();
});

describe("CreateReport suggestion failure — Manage local tools affordance (MINOR-2)", () => {
  const ENGINE_FAILURE = {
    ok: false as const,
    error: { errorClass: "RUNTIME_ERROR", diagnostic: "FIELDS_GENERATION_FAILED" },
  };

  async function failSuggestion(itemText = "Black umbrella lost yesterday.") {
    renderReport();
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), {
      target: { value: itemText },
    });
    fireEvent.click(suggestButton());
  }

  it("offers the single action its copy names, and opens the models screen", async () => {
    suggestFieldsMock.mockImplementation(cancellable(ENGINE_FAILURE));
    suggestCategoryMock.mockImplementation(cancellable(ENGINE_FAILURE));
    nlHelperStateMock.mockResolvedValue("not-set-up");
    await failSuggestion();

    await screen.findByText(/open Manage local tools to install it/i);
    // A destination, not an action: link semantics, the ordinary path the
    // router renders as its href, in-app navigation on a plain click, and the
    // browser's own handling on a modifier click.
    const manage = screen.getByRole("link", { name: "Manage local tools" });
    expect(manage.getAttribute("href")).toBe("/settings/local-intelligence/downloads");
    // Cmd/Ctrl-click must not be intercepted: the browser opens a new tab.
    expect(fireEvent.click(manage, { ctrlKey: true })).toBe(true);
    expect(screen.getByTestId("router-location").textContent).toBe("/report");
    fireEvent.click(manage);
    await waitFor(() =>
      expect(screen.getByTestId("router-location").textContent).toBe("/settings/local-intelligence/downloads"),
    );
  });

  it("keeps the install action inside the message it belongs to", async () => {
    suggestFieldsMock.mockImplementation(cancellable(ENGINE_FAILURE));
    suggestCategoryMock.mockImplementation(cancellable(ENGINE_FAILURE));
    nlHelperStateMock.mockResolvedValue("not-set-up");
    await failSuggestion();

    // The action is part of the failure message a screen reader announces, not a
    // separate control parked next to it.
    const note = await screen.findByTestId("report-suggestion-note-row");
    expect(note.getAttribute("role")).toBe("alert");
    expect(note.textContent).toMatch(/open Manage local tools to install it/i);
    expect(note.contains(screen.getByTestId("report-suggestion-manage-models"))).toBe(true);
  });

  it.each(["ready", "unsupported-device", "unsupported-platform", "unknown"])(
    "shows no install affordance when the device state is %s",
    async (state) => {
      suggestFieldsMock.mockImplementation(cancellable(ENGINE_FAILURE));
      suggestCategoryMock.mockImplementation(cancellable(ENGINE_FAILURE));
      nlHelperStateMock.mockResolvedValue(state);
      await failSuggestion();

      await screen.findByTestId("report-suggestion-note-row");
      expect(screen.queryByTestId("report-suggestion-manage-models")).toBeNull();
      expect(navigateMock).not.toHaveBeenCalled();
    },
  );

  it("does not carry a stale affordance into an unrelated validation error", async () => {
    suggestFieldsMock.mockImplementation(cancellable(ENGINE_FAILURE));
    suggestCategoryMock.mockImplementation(cancellable(ENGINE_FAILURE));
    nlHelperStateMock.mockResolvedValue("not-set-up");
    await failSuggestion();
    await screen.findByTestId("report-suggestion-manage-models");

    // Second press with the form cleared: this failure is about the missing
    // text, not the device, so the install control must not linger.
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "" } });
    fireEvent.click(suggestButton());
    await screen.findByText(/Add a title or a description first/i);
    expect(screen.queryByTestId("report-suggestion-manage-models")).toBeNull();
  });

  it("clears the install action when the suggestion is stopped mid-flight", async () => {
    // Fields settle as a device-state failure; the category op is still running,
    // so the person presses Stop. The abort makes the failure note render first
    // (it re-arms the install action) and then the stop message replaces it.
    // The action belongs to the device note, not to the stop message that
    // overwrote it in the same attempt.
    suggestFieldsMock.mockImplementation(cancellable(ENGINE_FAILURE));
    suggestCategoryMock.mockImplementation(cancellable(undefined));
    nlHelperStateMock.mockResolvedValue("not-set-up");
    await failSuggestion();

    fireEvent.click(await screen.findByRole("button", { name: /^stop$/i }));
    await screen.findByText(/Suggestion stopped\./i);
    expect(screen.queryByTestId("report-suggestion-manage-models")).toBeNull();
  });

  it("keeps the typed title across the install round-trip", async () => {
    // The copy this affordance serves says to open Manage local tools and come
    // back. What the person already wrote must survive that trip, exactly like
    // the draft it belongs to.
    renderReport();
    await screen.findByRole("textbox", { name: "Description" });
    const input = screen.getByLabelText(/what did you lose/i);
    fireEvent.change(input, { target: { value: "Lost umbrella" } });

    await waitFor(() => {
      expect(loadDraft("u1")?.title).toBe("Lost umbrella");
    });

    cleanup();
    renderReport();
    await screen.findByRole("textbox", { name: "Description" });
    expect((screen.getByLabelText(/what did you lose/i) as HTMLInputElement).value).toBe(
      "Lost umbrella",
    );
  });

  it("treats the typed title as draft content, so discard clears it", async () => {
    // The title is draft content: a draft holding nothing else must still be
    // discardable, and the discard must not leave it behind for the next report.
    renderReport();
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), {
      target: { value: "Lost umbrella" },
    });
    await waitFor(() => {
      expect(loadDraft("u1")?.title).toBe("Lost umbrella");
    });

    fireEvent.click(screen.getByRole("button", { name: /discard draft/i }));
    expect(screen.getByRole("alertdialog").textContent).toMatch(/discard this report/i);
    confirmDiscardDraft();
    expect((screen.getByLabelText(/what did you lose/i) as HTMLInputElement).value).toBe("");
    await waitFor(() => {
      expect(loadDraft("u1")?.title ?? "").toBe("");
    });
  });

  it("does not leave the draft behind after the report is published", async () => {
    publishReportMock.mockResolvedValue("p1");
    // This test covers the draft across publish, not field suggestions. Keep
    // suggestion results out of the form: a late result under CI load could
    // rewrite a field after it was filled and make the submit invalid, which is
    // a different scenario.
    suggestFieldsMock.mockImplementation(cancellable(CANCELLED));
    suggestCategoryMock.mockImplementation(cancellable(CANCELLED));
    seedDescription("a black umbrella lost near the market");
    renderReport();
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "Lost umbrella" } });
    await chooseCategory("Electronics");

    pickFile(new File(["abc"], "p.jpg", { type: "image/jpeg" }));
    await screen.findByRole("button", { name: /remove photo/i });
    // The pick queue drains asynchronously and publish awaits it before
    // snapshotting the files, so a loaded worker can settle the form well past
    // Testing Library's default window. Wait for the real enabled state, then
    // give the publish call its own explicit headroom.
    const publishButton = screen.getByRole("button", { name: /publish/i }) as HTMLButtonElement;
    await waitFor(() => expect(publishButton.disabled).toBe(false), { timeout: 15_000 });
    // Publish validates the values in the form, not the ones this test typed
    // into React state. Tiptap mounts after the first paint and the category
    // sheet closes asynchronously, so on a loaded runner a submit can arrive
    // before either holds the value and then fail as "fix the highlighted
    // fields", which is a different scenario from the draft this test owns.
    // Wait for every required value to be visible in the form itself, which
    // also names the field if this ever regresses again.
    await waitFor(() => {
      expect((screen.getByLabelText(/what did you lose/i) as HTMLInputElement).value).toBe("Lost umbrella");
      expect(categoryValue()).toBe("Electronics");
      expect(screen.getByRole("textbox", { name: "Description" }).textContent ?? "")
        .toContain("a black umbrella lost near the market");
    }, { timeout: 15_000 });
    fireEvent.submit(publishButton.closest("form")!);
    await waitFor(() => expect(publishReportMock).toHaveBeenCalled(), { timeout: 15_000 });

    await waitFor(() => {
      expect((screen.getByLabelText(/what did you lose/i) as HTMLInputElement).value).toBe("");
    });
    await waitFor(() => {
      expect(loadDraft("u1")?.title ?? "").toBe("");
    });
  }, 40_000);
});

describe("CreateReport suggestion lifecycle — round-3 review closures (revision 4)", () => {
  const ENGINE_FAILURE = {
    ok: false as const,
    error: { errorClass: "RUNTIME_ERROR", diagnostic: "FIELDS_GENERATION_FAILED" },
  };

  /** A device probe that stays pending until the test releases it. */
  function deferredProbe() {
    let release: ((state: string) => void) | null = null;
    let started = 0;
    nlHelperStateMock.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          started += 1;
          release = resolve;
        }),
    );
    return {
      get started() {
        return started;
      },
      release(state: string) {
        if (!release) throw new Error("the device probe was never started");
        release(state);
      },
    };
  }

  it("cannot be re-decorated by a suggestion still in flight when the draft is discarded", async () => {
    // The failure path awaits the device probe before it can write its note.
    // A discard inside that window must invalidate the attempt, or the note —
    // and with it, on `not-set-up`, the install link — is written back onto the
    // emptied form (round-3 review MINOR-1).
    suggestFieldsMock.mockImplementation(cancellable(ENGINE_FAILURE));
    suggestCategoryMock.mockImplementation(cancellable(ENGINE_FAILURE));
    const probe = deferredProbe();
    renderReport();
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), {
      target: { value: "Lost umbrella" },
    });
    fireEvent.click(suggestButton());
    await waitFor(() => expect(probe.started).toBe(1));

    // The title alone makes this a draft worth discarding.
    await waitFor(() => {
      expect(loadDraft("u1")?.title).toBe("Lost umbrella");
    });
    fireEvent.click(screen.getByRole("button", { name: /discard draft/i }));
      confirmDiscardDraft();
    expect((screen.getByLabelText(/what did you lose/i) as HTMLInputElement).value).toBe("");

    probe.release("not-set-up");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTestId("report-suggestion-note-row")).toBeNull();
    expect(screen.queryByTestId("report-suggestion-manage-models")).toBeNull();
    // The stale attempt's `finally` cannot clear the flag either, so the discard
    // itself must: the control is a request again, not a stuck one.
    expect(screen.getByRole("button", { name: /^suggest details$/i })).toBeTruthy();
  });

  it("does not let an older attempt's device probe overwrite a later validation error", async () => {
    // A second press while the first attempt is still awaiting the probe: the
    // title is empty, so this attempt fails synchronously and never asks the
    // device — which is exactly why it must invalidate the older attempt by
    // generation (round-3 review NIT-1).
    suggestFieldsMock.mockImplementation(cancellable(ENGINE_FAILURE));
    suggestCategoryMock.mockImplementation(cancellable(ENGINE_FAILURE));
    const probe = deferredProbe();
    renderReport();
    await screen.findByRole("textbox", { name: "Description" });
    const box = screen.getByLabelText(/what did you lose/i);
    fireEvent.change(box, { target: { value: "Lost umbrella" } });
    fireEvent.click(suggestButton());
    await waitFor(() => expect(probe.started).toBe(1));

    fireEvent.change(box, { target: { value: "" } });
    fireEvent.click(suggestButton());
    await screen.findByText(/Add a title or a description first/i);

    probe.release("not-set-up");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.getByText(/Add a title or a description first/i)).toBeTruthy();
    expect(screen.queryByTestId("report-suggestion-manage-models")).toBeNull();
  });

  it("clears the failure note when the draft is discarded", async () => {
    suggestFieldsMock.mockImplementation(cancellable(ENGINE_FAILURE));
    suggestCategoryMock.mockImplementation(cancellable(ENGINE_FAILURE));
    nlHelperStateMock.mockResolvedValue("not-set-up");
    renderReport();
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), {
      target: { value: "Lost umbrella" },
    });
    fireEvent.click(suggestButton());
    await screen.findByTestId("report-suggestion-note-row");

    fireEvent.click(screen.getByRole("button", { name: /discard draft/i }));
      confirmDiscardDraft();
    expect(screen.queryByTestId("report-suggestion-note-row")).toBeNull();
    expect(screen.queryByTestId("report-suggestion-manage-models")).toBeNull();
  });

  it("does not persist a removed helper field as a draft field", async () => {
    // The second text box is gone, so the draft must not grow an
    // `aiSuggestInput` key either: the title and description are the input.
    renderReport();
    await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(screen.getByLabelText(/what did you lose/i), { target: { value: "Lost umbrella" } });
    await waitFor(() => {
      expect(loadDraft("u1")?.title).toBe("Lost umbrella");
    });

    const draft = loadDraft("u1");
    expect(draft).not.toBeNull();
    expect(draft && "aiSuggestInput" in draft).toBe(false);
  });
});
