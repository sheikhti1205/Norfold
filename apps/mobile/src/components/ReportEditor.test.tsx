// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { polyfillRangeGeometry, restoreRangeGeometry } from "../test-utils/jsdomRangeGeometry";
import { focusDescriptionEditor, openSoftKeyboard, restoreSoftKeyboard } from "../test-utils/softKeyboard";

beforeEach(openSoftKeyboard);
beforeEach(polyfillRangeGeometry);
afterEach(restoreRangeGeometry);
afterEach(restoreSoftKeyboard);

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
// The map sheet's internals are covered by MapPickerSheet.test.tsx.
vi.mock("./MapPickerSheet", () => ({ MapPickerSheet: () => null }));

import {
  ReportEditor,
  REPORT_TITLE_PLACEHOLDER,
  keepPublishedPin,
  reportEditorIsDirty,
  reportEditorValuesFromPost,
  validateReportEditorValues,
  type ReportEditorValues,
} from "./ReportEditor";

const post = {
  id: "p1",
  userId: "u1",
  author: { id: "u1", username: "alice" },
  type: "LOST" as const,
  status: "OPEN" as const,
  title: "Scientific calculator",
  description: "A black scientific calculator lost near the science faculty.",
  category: "Electronics" as const,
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
  attachments: [
    {
      id: "a1",
      postId: "p1",
      fileUrl: "https://example.test/photo.jpg",
      mimeType: "image/jpeg",
      fileName: "photo.jpg",
      fileSize: 1024,
      createdAt: "2026-09-29T00:00:00.000Z",
    },
  ],
};

function values(): ReportEditorValues {
  return reportEditorValuesFromPost(post as never);
}

afterEach(cleanup);

describe("ReportEditor", () => {
  it("renders the create screen's editable media slot where the photos belong", () => {
    render(<ReportEditor values={values()} onChange={() => {}} media={<p>Editable photo intake</p>} />);
    const media = screen.getByText("Editable photo intake");
    const title = screen.getByLabelText(/what did you lose/i);
    // Photos-first: the intake sits above the title.
    expect(media.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The read-only explanation belongs to editing an existing report.
    expect(screen.queryByText(/photos can’t be changed/i)).toBeNull();
  });

  it("renders the details action directly after the description", () => {
    render(<ReportEditor values={values()} onChange={() => {}} afterDescription={<p>Suggest details</p>} />);
    const description = screen.getByTestId("report-description");
    expect(description.nextElementSibling?.textContent).toContain("Suggest details");
  });

  it("makes the real description editor and date trigger read-only while disabled", () => {
    const { container, rerender } = render(<ReportEditor values={values()} onChange={() => {}} disabled />);
    const description = container.querySelector(".tiptap")!;
    expect(description.getAttribute("contenteditable")).toBe("false");
    expect(description.getAttribute("aria-disabled")).toBe("true");
    // A read-only report renders no formatting rail: every slot would be a dead
    // control, and the old Expand action only ever lived inside its More menu.
    expect(screen.queryByRole("toolbar", { name: "Description formatting" })).toBeNull();
    expect(screen.queryByRole("button", { name: /expand description editor/i })).toBeNull();
    const dateTrigger = screen.getByRole("button", { name: /date of event/i }) as HTMLButtonElement;
    expect(dateTrigger.disabled).toBe(true);
    rerender(<ReportEditor values={values()} onChange={() => {}} />);
    expect(description.getAttribute("contenteditable")).toBe("true");
    expect(dateTrigger.disabled).toBe(false);
    // The rail belongs to the focused field; re-enabling alone does not focus.
    focusDescriptionEditor();
    expect(screen.getByRole("toolbar", { name: "Description formatting" })).toBeTruthy();
  });
  it("hydrates the stored report into the fields", () => {
    render(<ReportEditor values={values()} onChange={() => {}} photos={post.attachments} />);
    expect((screen.getByLabelText("What did you lose?") as HTMLInputElement).value).toBe(
      "Scientific calculator",
    );
    expect(screen.getByTestId("category-trigger").textContent).toContain("Electronics");
    expect((screen.getByPlaceholderText("Place, decimal coords, or a Google Maps link") as HTMLInputElement).value).toBe(
      "Dhaka",
    );
  });

  it("reads the title example in full instead of clipping it mid-word", () => {
    render(<ReportEditor values={{ ...values(), title: "" }} onChange={() => {}} />);
    const example = screen.getByText("e.g. Scientific calculator, Science Faculty");
    // 43 characters, 287px at 16px Roboto, inside the field's 330px text box
    // (392px viewport − 32px screen padding − 28px field padding − 2px border).
    // The old 51-character line measured 347px and was cut mid-word.
    expect(example.textContent).toBe("e.g. Scientific calculator, Science Faculty");
    expect(example.textContent).toBe(REPORT_TITLE_PLACEHOLDER);
    expect(example.textContent!.length).toBeLessThanOrEqual(43);
    // A real element, so a future longer example ends in "…" rather than a cut.
    expect(example.closest(".fb-field-placeholder")).toBeTruthy();
  });

  it("puts the placeholder guard on the title field alone", () => {
    render(<ReportEditor values={{ ...values(), title: "" }} onChange={() => {}} />);
    const title = screen.getByLabelText("What did you lose?") as HTMLInputElement;
    // The example replaces the native placeholder rather than doubling it.
    expect(title.hasAttribute("placeholder")).toBe(false);
    const example = screen.getByText(REPORT_TITLE_PLACEHOLDER);
    // It is the field's description, exactly as the native placeholder was.
    expect(title.getAttribute("aria-describedby")).toBe(
      example.closest(".fb-field-placeholder")!.id,
    );
    // The other field in this form keeps its plain native placeholder: the
    // guard is not part of the shared field style.
    const youtube = screen.getByLabelText("YouTube link (optional)") as HTMLInputElement;
    expect(youtube.getAttribute("placeholder")).toBe("https://www.youtube.com/watch?v=…");
    expect(youtube.className).not.toMatch(/fb-field-placeholder|truncate/);
  });

  it("shows the photos read-only, with an honest explanation and no photo controls", () => {
    render(<ReportEditor values={values()} onChange={() => {}} photos={post.attachments} />);
    const note = screen.getByTestId("report-editor-photos-note");
    expect(note.textContent).toMatch(/can't be added, removed or reordered/i);
    // No add/remove/reorder control is offered for a photo.
    expect(screen.queryByRole("button", { name: /remove photo/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /add photo/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /make cover/i })).toBeNull();
  });

  it("reports a patch when a field changes", () => {
    const onChange = vi.fn();
    render(<ReportEditor values={values()} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText("What did you lose?"), { target: { value: "A new title" } });
    expect(onChange).toHaveBeenCalledWith({ title: "A new title" });
  });

  it("inspects existing photos without changing the edit values or their order", async () => {
    const onChange = vi.fn();
    const photos = [post.attachments[0]!, { ...post.attachments[0]!, id: "a2", fileUrl: "https://example.test/back.jpg" }];
    render(<ReportEditor values={values()} onChange={onChange} photos={photos} />);
    fireEvent.click(screen.getByRole("button", { name: /photo 2 of 2/i }));
    await screen.findByRole("dialog", { name: "Photo viewer" });
    expect(screen.getByText("Photo 2 of 2")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next photo" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Previous photo" }));
    await screen.findByText("Photo 1 of 2");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Photo viewer" })).toBeNull());
    expect(onChange).not.toHaveBeenCalled();
    expect(photos.map((photo) => photo.id)).toEqual(["a1", "a2"]);
  });

  it("knows when the values differ from the baseline", () => {
    const baseline = values();
    expect(reportEditorIsDirty(baseline, baseline)).toBe(false);
    expect(reportEditorIsDirty({ ...baseline, title: "Another title" }, baseline)).toBe(true);
    expect(reportEditorIsDirty({ ...baseline, youtubeUrl: "https://youtu.be/dQw4w9WgXcQ" }, baseline)).toBe(true);
    expect(
      reportEditorIsDirty(
        { ...baseline, location: { ...baseline.location, label: "" } },
        baseline,
      ),
    ).toBe(true);
    expect(
      reportEditorIsDirty(
        { ...baseline, location: { ...baseline.location, latitude: 1, longitude: 2 } },
        baseline,
      ),
    ).toBe(true);
  });

  it("shows the stored YouTube link in an editable optional field", () => {
    const onChange = vi.fn();
    render(
      <ReportEditor
        values={reportEditorValuesFromPost({
          ...post,
          youtubeUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        } as never)}
        onChange={onChange}
      />,
    );
    const field = screen.getByLabelText("YouTube link (optional)") as HTMLInputElement;
    expect(field.value).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    fireEvent.change(field, { target: { value: "https://youtu.be/dQw4w9WgXcQ" } });
    expect(onChange).toHaveBeenCalledWith({ youtubeUrl: "https://youtu.be/dQw4w9WgXcQ" });
    expect(screen.getByText(/clear this field to remove/i)).toBeTruthy();
  });

  it("accepts a blank YouTube link and rejects a link that is not YouTube", () => {
    const base = values();
    expect(base.youtubeUrl).toBe("");
    expect(validateReportEditorValues(base)).toEqual({});
    expect(
      validateReportEditorValues({ ...base, youtubeUrl: "https://youtu.be/dQw4w9WgXcQ" }),
    ).toEqual({});
    const errors = validateReportEditorValues({
      ...base,
      youtubeUrl: "https://example.com/watch?v=dQw4w9WgXcQ",
    });
    expect(errors.youtubeUrl).toMatch(/doesn't look like a YouTube link/i);
  });

  it("validates against the server's own bounds", () => {
    const base = values();
    expect(validateReportEditorValues(base)).toEqual({});
    const errors = validateReportEditorValues({
      ...base,
      title: "ab",
      category: "",
      eventDate: "",
    });
    expect(errors.title).toBeTruthy();
    expect(errors.category).toBeTruthy();
    expect(errors.eventDate).toBeTruthy();
  });
});

describe("keepPublishedPin", () => {
  const published = { label: "Dhaka", latitude: 23.81, longitude: 90.41 };

  it("keeps the published pin when the place name is retyped", () => {
    const next = keepPublishedPin(published, {
      label: "Dhaka Cantonment",
      latitude: null,
      longitude: null,
    });
    expect(next).toEqual({
      label: "Dhaka Cantonment",
      latitude: 23.81,
      longitude: 90.41,
    });
  });

  it("lets a newly picked pin win", () => {
    const next = keepPublishedPin(published, {
      label: "Dhaka Cantonment",
      latitude: 23.8,
      longitude: 90.4,
    });
    expect(next.latitude).toBe(23.8);
    expect(next.longitude).toBe(90.4);
  });

  it("removes the pin with the place when the owner clears it", () => {
    const next = keepPublishedPin(published, { label: "", latitude: null, longitude: null });
    expect(next.label).toBe("");
    expect(next.latitude).toBeNull();
    expect(next.longitude).toBeNull();
  });

  it("has no pin to keep when there never was one", () => {
    const next = keepPublishedPin(
      { label: "Dhaka", latitude: null, longitude: null },
      { label: "Dhaka Cantonment", latitude: null, longitude: null },
    );
    expect(next.latitude).toBeNull();
    expect(next.longitude).toBeNull();
  });

  it("keeps a legacy half-pin visible in the draft on a label edit", () => {
    expect(keepPublishedPin(
      { label: "Dhaka", latitude: 23.81, longitude: null },
      { label: "Dhaka Cantonment", latitude: null, longitude: null },
    )).toEqual({ label: "Dhaka Cantonment", latitude: 23.81, longitude: null });
  });
});
