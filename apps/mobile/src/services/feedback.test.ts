import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  FEEDBACK_ATTACHMENT_BUCKET,
  FEEDBACK_ATTACHMENT_MAX,
  FEEDBACK_CATEGORIES,
  FEEDBACK_CATEGORY_LABELS,
  FEEDBACK_MESSAGE_MAX,
  FEEDBACK_STATUSES,
  FEEDBACK_STATUS_LABELS,
  createFeedbackAttachment,
  downloadStaffFeedbackAttachment,
  listMyFeedback,
  listStaffFeedbackAttachments,
  removeFeedbackAttachment,
  submitFeedback,
  submitFeedbackWithAttachments,
  uploadFeedbackAttachment,
  fetchAppRatingContext,
  rateApp,
} from "./feedback";

const { clientMock, orderMock, selectMock, fromMock, storageMock, bucketMock, getUserMock } = vi.hoisted(() => {
  const orderMock = vi.fn();
  const selectMock = vi.fn((_columns: string) => ({ order: orderMock }));
  const fromMock = vi.fn((_table: string) => ({ select: selectMock }));
  const bucketMock = { upload: vi.fn(), remove: vi.fn(), download: vi.fn() };
  const storageMock = { from: vi.fn(() => bucketMock) };
  const getUserMock = vi.fn();
  const clientMock = { rpc: vi.fn(), from: fromMock, storage: storageMock, auth: { getUser: getUserMock } };
  return { clientMock, orderMock, selectMock, fromMock, storageMock, bucketMock, getUserMock };
});

describe("app experience rating", () => {
  it("parses the empty and populated server context", async () => {
    clientMock.rpc.mockResolvedValueOnce({ data: { my_score: null, average: null, count: 0 }, error: null });
    await expect(fetchAppRatingContext()).resolves.toEqual({ myScore: null, average: null, count: 0 });
    clientMock.rpc.mockResolvedValueOnce({ data: { my_score: 4, average: 3.5, count: 2 }, error: null });
    await expect(rateApp(4)).resolves.toEqual({ myScore: 4, average: 3.5, count: 2 });
    expect(lastCall("norfold_rate_app_client")).toEqual({ p_score: 4 });
  });
  it.each([null, [], {}, { my_score: 6, average: 3, count: 2 }, { my_score: null, average: null, count: 1 }, { my_score: null, average: 4, count: 0 }, { my_score: 2, average: "3", count: 2 }])("rejects unexpected response %j", async (data) => {
    clientMock.rpc.mockResolvedValue({ data, error: null });
    await expect(fetchAppRatingContext()).rejects.toMatchObject({ code: "UNEXPECTED_SHAPE" });
  });
  it("rejects invalid scores and server errors", async () => {
    await expect(rateApp(0)).rejects.toMatchObject({ status: 400 });
    expect(clientMock.rpc).not.toHaveBeenCalled();
    clientMock.rpc.mockResolvedValue({ data: null, error: { message: "refused", code: "28000" } });
    await expect(rateApp(3)).rejects.toMatchObject({ status: 401 });
  });
});

vi.mock("./supabaseClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./supabaseClient")>();
  return { ...actual, getSupabase: () => clientMock };
});

beforeEach(() => {
  clientMock.rpc.mockReset();
  fromMock.mockClear();
  selectMock.mockClear();
  orderMock.mockReset();
  storageMock.from.mockClear();
  bucketMock.upload.mockReset();
  bucketMock.remove.mockReset();
  bucketMock.download.mockReset();
  getUserMock.mockReset();
});

function lastCall(name: string): Record<string, unknown> {
  const call = clientMock.rpc.mock.calls.find((entry) => entry[0] === name);
  expect(call, `${name} was called`).toBeTruthy();
  return call![1] as Record<string, unknown>;
}

describe("the feedback vocabulary", () => {
  it("is the four categories the server accepts", () => {
    expect([...FEEDBACK_CATEGORIES]).toEqual(["BUG", "SUGGESTION", "USABILITY", "OTHER"]);
  });

  it("is the three statuses the server accepts", () => {
    expect([...FEEDBACK_STATUSES]).toEqual(["NEW", "REVIEWING", "RESOLVED"]);
  });

  it("labels every value, and never shows the raw database word", () => {
    for (const category of FEEDBACK_CATEGORIES) {
      const label = FEEDBACK_CATEGORY_LABELS[category];
      expect(label, `${category} has a label`).toBeTruthy();
      expect(label).not.toBe(category);
    }
    for (const status of FEEDBACK_STATUSES) {
      const label = FEEDBACK_STATUS_LABELS[status];
      expect(label, `${status} has a label`).toBeTruthy();
      expect(label).not.toBe(status);
    }
  });
});

describe("submitting feedback", () => {
  it("sends the named scalars — never a blob and never a message copy", async () => {
    clientMock.rpc.mockResolvedValue({ data: "feedback-1", error: null });

    await expect(
      submitFeedback({
        category: "BUG",
        message: "  the feed flickers when I scroll  ",
        includeTechnicalInfo: true,
        appVersion: " 2.0.0-beta.1 ",
        platform: "android",
        screen: "settings/privacy",
        deviceClass: null,
      }),
    ).resolves.toBe("feedback-1");

    expect(lastCall("norfold_submit_feedback")).toEqual({
      p_category: "BUG",
      p_message: "the feed flickers when I scroll",
      p_include_technical_info: true,
      p_app_version: "2.0.0-beta.1",
      p_platform: "android",
      p_screen: "settings/privacy",
      p_device_class: null,
    });
    // There is no argument a log, a token or a context object could travel in.
    expect(Object.keys(lastCall("norfold_submit_feedback"))).toHaveLength(7);
  });

  it("turns a blank scalar into null instead of an empty string", async () => {
    clientMock.rpc.mockResolvedValue({ data: "feedback-2", error: null });
    await submitFeedback({
      category: "OTHER",
      message: "hello",
      includeTechnicalInfo: false,
      appVersion: "   ",
      platform: "",
    });
    expect(lastCall("norfold_submit_feedback")).toMatchObject({
      p_app_version: null,
      p_platform: null,
      p_screen: null,
      p_device_class: null,
    });
  });

  it("refuses a category the server does not know, without a round trip", async () => {
    await expect(
      submitFeedback({
        category: "PRAISE" as unknown as (typeof FEEDBACK_CATEGORIES)[number],
        message: "nice app",
        includeTechnicalInfo: false,
      }),
    ).rejects.toMatchObject({ status: 400, code: "UNKNOWN_CATEGORY" });
    expect(clientMock.rpc).not.toHaveBeenCalled();
  });

  it("refuses an empty and an over-long message, never truncating one", async () => {
    await expect(
      submitFeedback({ category: "BUG", message: "   ", includeTechnicalInfo: false }),
    ).rejects.toMatchObject({ status: 400, code: "EMPTY_MESSAGE" });

    await expect(
      submitFeedback({
        category: "BUG",
        message: "x".repeat(FEEDBACK_MESSAGE_MAX + 1),
        includeTechnicalInfo: false,
      }),
    ).rejects.toMatchObject({ status: 400, code: "MESSAGE_TOO_LONG" });

    expect(clientMock.rpc).not.toHaveBeenCalled();
  });

  it("does not claim success when the server answered without an id", async () => {
    clientMock.rpc.mockResolvedValue({ data: null, error: null });
    await expect(
      submitFeedback({ category: "BUG", message: "hello", includeTechnicalInfo: false }),
    ).rejects.toMatchObject({ status: 500, code: "UNEXPECTED_SHAPE" });
  });

  it("maps the server's refusals: bad input, a rate limit, a lost session", async () => {
    const cases: Array<[string, number]> = [
      ["22023", 400],
      ["42501", 403],
      ["28000", 401],
      ["P0001", 429],
      ["PGRST202", 500],
    ];
    for (const [code, status] of cases) {
      clientMock.rpc.mockResolvedValue({ data: null, error: { message: "refused", code } });
      await expect(
        submitFeedback({ category: "BUG", message: "hello", includeTechnicalInfo: false }),
      ).rejects.toMatchObject({ status, code });
    }
  });
});

describe("reading my own submissions", () => {
  it("asks only for the five granted columns — never message, context or admin_note", async () => {
    orderMock.mockResolvedValue({ data: [], error: null });

    await expect(listMyFeedback()).resolves.toEqual([]);

    expect(fromMock).toHaveBeenCalledWith("feedback");
    const columns = String(selectMock.mock.calls[0]![0]);
    expect(columns).toBe("id, category, status, created_at, updated_at");
    // The server does not grant these; asking for one would be a 42501 and,
    // worse, would prove the client wanted the text back.
    for (const forbidden of ["message", "technical_context", "admin_note", "user_id", "*"]) {
      expect(columns).not.toContain(forbidden);
    }
    expect(orderMock).toHaveBeenCalledWith("created_at", { ascending: false });
  });

  it("maps the rows the user is shown", async () => {
    orderMock.mockResolvedValue({
      data: [
        {
          id: "feedback-1",
          category: "BUG",
          status: "REVIEWING",
          created_at: "2026-10-22T10:00:00.000Z",
          updated_at: "2026-10-22T11:00:00.000Z",
        },
      ],
      error: null,
    });

    await expect(listMyFeedback()).resolves.toEqual([
      {
        id: "feedback-1",
        category: "BUG",
        status: "REVIEWING",
        createdAt: "2026-10-22T10:00:00.000Z",
        updatedAt: "2026-10-22T11:00:00.000Z",
      },
    ]);
  });

  it("drops a row whose category or status the app cannot label", async () => {
    orderMock.mockResolvedValue({
      data: [
        { id: "a", category: "PRAISE", status: "NEW", created_at: "", updated_at: "" },
        { id: "b", category: "BUG", status: "ARCHIVED", created_at: "", updated_at: "" },
        { id: "c", category: "OTHER", status: "RESOLVED", created_at: "", updated_at: "" },
      ],
      error: null,
    });

    await expect(listMyFeedback()).resolves.toEqual([
      { id: "c", category: "OTHER", status: "RESOLVED", createdAt: "", updatedAt: "" },
    ]);
  });

  it("carries a refusal rather than showing an empty history", async () => {
    orderMock.mockResolvedValue({ data: null, error: { message: "permission denied", code: "42501" } });
    await expect(listMyFeedback()).rejects.toMatchObject({ status: 403, code: "42501" });
  });
});

const at = "2026-12-04T10:00:00Z";

function pngFile(size = 1234): File {
  return new File([new Uint8Array(size)], "shot.png", { type: "image/png" });
}

describe("feedback attachments", () => {
  it("uploads to the caller's own folder and stages the exact derived key", async () => {
    getUserMock.mockResolvedValue({ data: { user: { id: "u1" } }, error: null });
    bucketMock.upload.mockResolvedValue({ data: {}, error: null });
    clientMock.rpc.mockResolvedValue({ data: "whatever", error: null });
    const file = pngFile();
    const attachment = createFeedbackAttachment(file);
    clientMock.rpc.mockResolvedValue({ data: attachment.id, error: null });

    await expect(uploadFeedbackAttachment(attachment, file)).resolves.toBe(`u1/${attachment.id}.png`);

    expect(storageMock.from).toHaveBeenCalledWith(FEEDBACK_ATTACHMENT_BUCKET);
    expect(bucketMock.upload).toHaveBeenCalledWith(`u1/${attachment.id}.png`, file, {
      contentType: "image/png",
      upsert: false,
    });
    expect(lastCall("norfold_stage_feedback_attachment")).toEqual({
      p_attachment_id: attachment.id,
      p_mime_type: "image/png",
      p_byte_size: 1234,
      p_file_name: "shot.png",
    });
  });

  it("refuses an unsupported type and an oversized file before uploading", async () => {
    await expect(uploadFeedbackAttachment(
      { id: "00000000-0000-4000-8000-000000000001", fileName: "a.gif", mimeType: "image/gif", byteSize: 10, status: "ready" },
      pngFile(10),
    )).rejects.toMatchObject({ status: 400, code: "UNSUPPORTED_TYPE" });
    await expect(uploadFeedbackAttachment(
      { id: "00000000-0000-4000-8000-000000000001", fileName: "a.png", mimeType: "image/png", byteSize: 8 * 1024 * 1024 + 1, status: "ready" },
      pngFile(10),
    )).rejects.toMatchObject({ status: 400, code: "TOO_LARGE" });
    expect(bucketMock.upload).not.toHaveBeenCalled();
  });

  it("does not upload bytes for a signed-out caller", async () => {
    getUserMock.mockResolvedValue({ data: null, error: { message: "no session" } });
    const file = pngFile();
    await expect(uploadFeedbackAttachment(createFeedbackAttachment(file), file))
      .rejects.toMatchObject({ status: 401, code: "28000" });
    expect(bucketMock.upload).not.toHaveBeenCalled();
  });

  it("reclaims the uploaded bytes when staging refuses them", async () => {
    getUserMock.mockResolvedValue({ data: { user: { id: "u1" } }, error: null });
    bucketMock.upload.mockResolvedValue({ data: {}, error: null });
    bucketMock.remove.mockResolvedValue({ data: [], error: null });
    clientMock.rpc.mockResolvedValue({ data: null, error: { message: "refused", code: "28000" } });
    const file = pngFile();
    const attachment = createFeedbackAttachment(file);

    await expect(uploadFeedbackAttachment(attachment, file)).rejects.toMatchObject({ status: 401 });
    expect(bucketMock.remove).toHaveBeenCalledWith([`u1/${attachment.id}.png`]);
  });

  it("maps a storage refusal without claiming the file was staged", async () => {
    getUserMock.mockResolvedValue({ data: { user: { id: "u1" } }, error: null });
    bucketMock.upload.mockResolvedValue({ data: null, error: { message: "quota exceeded" } });
    const file = pngFile();
    await expect(uploadFeedbackAttachment(createFeedbackAttachment(file), file))
      .rejects.toMatchObject({ status: 502 });
    expect(clientMock.rpc).not.toHaveBeenCalled();
  });

  it("treats an already-present object as the same retry and still stages it", async () => {
    getUserMock.mockResolvedValue({ data: { user: { id: "u1" } }, error: null });
    bucketMock.upload.mockResolvedValue({
      data: null,
      error: { message: "The resource already exists", statusCode: 409 },
    });
    const file = pngFile();
    const attachment = createFeedbackAttachment(file);
    clientMock.rpc.mockResolvedValue({ data: attachment.id, error: null });

    await expect(uploadFeedbackAttachment(attachment, file)).resolves.toBe(`u1/${attachment.id}.png`);
    expect(lastCall("norfold_stage_feedback_attachment")).toEqual({
      p_attachment_id: attachment.id,
      p_mime_type: "image/png",
      p_byte_size: 1234,
      p_file_name: "shot.png",
    });
    // The bytes were already there; a 409 must not trigger a reclaim.
    expect(bucketMock.remove).not.toHaveBeenCalled();
  });

  it("removes a staged file and its metadata, and only bytes for a draft", async () => {
    bucketMock.remove.mockResolvedValue({ data: [], error: null });
    clientMock.rpc.mockResolvedValue({ data: null, error: null });
    const uploaded = { id: "00000000-0000-4000-8000-000000000001", fileName: "a.png", mimeType: "image/png", byteSize: 10, status: "uploaded" as const, objectKey: "u1/a.png" };
    await removeFeedbackAttachment(uploaded);
    expect(bucketMock.remove).toHaveBeenCalledWith(["u1/a.png"]);
    expect(clientMock.rpc).toHaveBeenCalledWith("norfold_discard_feedback_attachment", { p_attachment_id: uploaded.id });

    clientMock.rpc.mockClear();
    bucketMock.remove.mockClear();
    await removeFeedbackAttachment({ ...uploaded, status: "ready", objectKey: undefined });
    expect(bucketMock.remove).not.toHaveBeenCalled();
    expect(clientMock.rpc).not.toHaveBeenCalled();
  });

  it("submits the seven scalars plus staged ids, never a blob", async () => {
    clientMock.rpc.mockResolvedValue({ data: "feedback-9", error: null });
    await expect(submitFeedbackWithAttachments(
      { category: "BUG", message: " with files ", includeTechnicalInfo: false, platform: "android" },
      ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"],
    )).resolves.toBe("feedback-9");
    expect(lastCall("norfold_submit_feedback_with_attachments")).toEqual({
      p_category: "BUG",
      p_message: "with files",
      p_include_technical_info: false,
      p_app_version: null,
      p_platform: "android",
      p_screen: null,
      p_device_class: null,
      p_attachments: ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"],
    });
  });

  it("refuses too many or duplicate ids before a round trip", async () => {
    const ids = Array.from({ length: FEEDBACK_ATTACHMENT_MAX }, (_, i) => `id-${i}`);
    await expect(submitFeedbackWithAttachments({ category: "BUG", message: "hi", includeTechnicalInfo: false }, [...ids, "extra"]))
      .rejects.toMatchObject({ status: 400, code: "TOO_MANY_ATTACHMENTS" });
    await expect(submitFeedbackWithAttachments({ category: "BUG", message: "hi", includeTechnicalInfo: false }, [ids[0]!, ids[0]!]))
      .rejects.toMatchObject({ status: 400, code: "DUPLICATE_ATTACHMENT" });
    expect(clientMock.rpc).not.toHaveBeenCalled();
  });

  it("maps a submit refusal instead of returning a fake id", async () => {
    clientMock.rpc.mockResolvedValue({ data: null, error: { message: "refused", code: "42501" } });
    await expect(submitFeedbackWithAttachments({ category: "BUG", message: "hi", includeTechnicalInfo: false }, []))
      .rejects.toMatchObject({ status: 403, code: "42501" });
  });

  it("parses only well-formed staff attachment rows", async () => {
    clientMock.rpc.mockResolvedValue({
      data: [
        { id: "att-1", file_name: "shot.png", mime_type: "image/png", byte_size: 1234, storage_path: "u1/att-1.png", created_at: at },
        { id: "att-2", file_name: "bad.gif", mime_type: "image/gif", byte_size: 10, storage_path: "u1/att-2.gif", created_at: at },
        { id: "", file_name: "x.png", mime_type: "image/png", byte_size: 10, storage_path: "u1/x.png", created_at: at },
      ],
      error: null,
    });
    await expect(listStaffFeedbackAttachments("feedback-1")).resolves.toEqual([
      { id: "att-1", fileName: "shot.png", mimeType: "image/png", byteSize: 1234, storagePath: "u1/att-1.png", createdAt: at },
    ]);
    expect(lastCall("norfold_staff_feedback_attachments")).toEqual({ p_feedback_id: "feedback-1" });
  });

  it("reports a non-array or refused staff response as an error", async () => {
    clientMock.rpc.mockResolvedValue({ data: { items: [] }, error: null });
    await expect(listStaffFeedbackAttachments("feedback-1")).rejects.toMatchObject({ status: 500, code: "UNEXPECTED_SHAPE" });
    clientMock.rpc.mockResolvedValue({ data: null, error: { message: "denied", code: "42501" } });
    await expect(listStaffFeedbackAttachments("feedback-1")).rejects.toMatchObject({ status: 403, code: "42501" });
  });

  it("downloads with the caller's session and saves with attachment semantics", async () => {
    const created = vi.fn(() => "blob:attachment");
    const anchor = { href: "", download: "", rel: "", style: {} as Record<string, string>, click: vi.fn(), remove: vi.fn() };
    vi.stubGlobal("URL", { createObjectURL: created, revokeObjectURL: vi.fn() });
    vi.stubGlobal("document", { createElement: () => anchor, body: { appendChild: vi.fn() } });
    try {
      bucketMock.download.mockResolvedValue({ data: new Blob(["bytes"], { type: "image/png" }), error: null });
      await downloadStaffFeedbackAttachment({ id: "att-1", fileName: "shot.png", mimeType: "image/png", byteSize: 1234, storagePath: "u1/att-1.png", createdAt: at });
      expect(storageMock.from).toHaveBeenCalledWith(FEEDBACK_ATTACHMENT_BUCKET);
      expect(bucketMock.download).toHaveBeenCalledWith("u1/att-1.png");
      expect(anchor.download).toBe("shot.png");
      expect(anchor.click).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses an inline render and maps a download refusal", async () => {
    bucketMock.download.mockResolvedValue({ data: new Blob(["bytes"], { type: "image/png" }), error: null });
    await expect(downloadStaffFeedbackAttachment({ id: "att-1", fileName: "shot.png", mimeType: "image/png", byteSize: 1234, storagePath: "u1/att-1.png", createdAt: at }))
      .rejects.toMatchObject({ status: 500, code: "DOWNLOAD_UNAVAILABLE" });

    bucketMock.download.mockResolvedValue({ data: null, error: { message: "gone" } });
    await expect(downloadStaffFeedbackAttachment({ id: "att-1", fileName: "shot.png", mimeType: "image/png", byteSize: 1234, storagePath: "u1/att-1.png", createdAt: at }))
      .rejects.toMatchObject({ status: 502 });
  });
});
