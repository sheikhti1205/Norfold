/**
 * Feedback — the app's own support channel, with the privacy boundary kept in
 * the server and respected here.
 *
 * WHAT THE USER SENDS. A closed category, a message of 1–2000 characters, an
 * explicit opt-in for technical detail, and optionally up to five files picked
 * through their own control. The technical detail is FOUR NAMED SCALARS (app
 * version, platform, screen, device class) — never a log, never a token, never
 * a free-form blob: the submit RPC has no jsonb parameter at all (MC D31).
 * Attachments do not travel inside it either: each file is uploaded to the
 * private feedback bucket under the caller's own prefix, staged by a server RPC
 * that reads the stored object's real size and type, and then linked by id in
 * the same transaction as the submission. The bytes never appear in the draft.
 *
 * WHAT THE USER CAN READ BACK. Only their own submission's STATUS columns
 * (`id, category, status, created_at, updated_at`). The message, the technical
 * context and the moderator's note are outside the server grant, so this
 * service does not ask for them: a select that names an ungranted column is a
 * 42501, and a client that never names it cannot accidentally take the whole
 * row (MC D32).
 *
 * The consumer form (settings leaf, category picker, the opt-in switch) is the
 * safety-UI lane's; this file is the small server-shaped service only.
 */
import { getSupabase } from "./supabaseClient";
import { ApiError } from "./session";

/** The four categories the server accepts. */
export const FEEDBACK_CATEGORIES = ["BUG", "SUGGESTION", "USABILITY", "OTHER"] as const;

export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number];

/** The three statuses the server knows. */
export const FEEDBACK_STATUSES = ["NEW", "REVIEWING", "RESOLVED"] as const;

export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

/** Human labels. A raw database word is never shown to a reader. */
export const FEEDBACK_CATEGORY_LABELS: Readonly<Record<FeedbackCategory, string>> = {
  BUG: "Something is broken",
  SUGGESTION: "An idea",
  USABILITY: "Hard to use",
  OTHER: "Something else",
};

/** What the user is told their report's state is — not an internal queue word. */
export const FEEDBACK_STATUS_LABELS: Readonly<Record<FeedbackStatus, string>> = {
  NEW: "Received",
  REVIEWING: "Being reviewed",
  RESOLVED: "Resolved",
};

/** The server's message bound. The client refuses too long, never truncates. */
export const FEEDBACK_MESSAGE_MAX = 2000;

/** What the form collects. The scalars are optional and never a blob. */
export interface FeedbackDraft {
  category: FeedbackCategory;
  message: string;
  includeTechnicalInfo: boolean;
  appVersion?: string | null;
  platform?: string | null;
  screen?: string | null;
  deviceClass?: string | null;
}

/** One of the caller's own submissions, as far as the server exposes it. */
export interface MyFeedback {
  id: string;
  category: FeedbackCategory;
  status: FeedbackStatus;
  createdAt: string;
  updatedAt: string;
}

/**
 * The server's answer, mapped honestly.
 *
 *   42501  not yours to do / to read (403)
 *   22023  the category, the message or a scalar is outside the bound (400)
 *   28000  no signed-in account (401)
 *   P0001  a rate-limit refusal; the message names it (429)
 */
function feedbackError(message: string, code?: string): ApiError {
  if (code === "42501") return new ApiError(message, 403, code);
  if (code === "22023") return new ApiError(message, 400, code);
  if (code === "28000") return new ApiError(message, 401, code);
  if (code === "P0002") return new ApiError(message, 404, code);
  if (code === "P0001" && message === "FEEDBACK_CHANGED") return new ApiError(message, 409, message);
  if (code === "P0001" || code === "FEEDBACK_LIMIT_REACHED") return new ApiError(message, 429, code);
  return new ApiError(message, 500, code);
}

function isCategory(value: unknown): value is FeedbackCategory {
  return typeof value === "string" && (FEEDBACK_CATEGORIES as readonly string[]).includes(value);
}

function isStatus(value: unknown): value is FeedbackStatus {
  return typeof value === "string" && (FEEDBACK_STATUSES as readonly string[]).includes(value);
}

function optionalScalar(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** Refuse a draft the server would refuse, before spending a round trip. */
function checkedDraft(draft: FeedbackDraft): { category: FeedbackCategory; message: string } {
  if (!isCategory(draft.category)) {
    throw new ApiError("Choose a feedback category.", 400, "UNKNOWN_CATEGORY");
  }
  const message = draft.message.trim();
  if (message.length < 1) {
    throw new ApiError("Write something before sending feedback.", 400, "EMPTY_MESSAGE");
  }
  if (message.length > FEEDBACK_MESSAGE_MAX) {
    throw new ApiError(`Feedback must be at most ${FEEDBACK_MESSAGE_MAX} characters.`, 400, "MESSAGE_TOO_LONG");
  }
  return { category: draft.category, message };
}

/** The exact seven named scalars the shipped writer takes — never a blob. */
function submitArguments(draft: FeedbackDraft) {
  return {
    p_category: draft.category,
    p_message: draft.message.trim(),
    p_include_technical_info: draft.includeTechnicalInfo,
    p_app_version: optionalScalar(draft.appVersion),
    p_platform: optionalScalar(draft.platform),
    p_screen: optionalScalar(draft.screen),
    p_device_class: optionalScalar(draft.deviceClass),
  };
}

/**
 * Submit feedback and return the row id the server stored.
 *
 * The category and the message are refused HERE as well as on the server: a
 * form that offers a category the server does not know, or sends an empty
 * message, would otherwise spend a round trip to learn what the app already
 * knows.
 */
export async function submitFeedback(draft: FeedbackDraft): Promise<string> {
  checkedDraft(draft);
  const { data, error } = await getSupabase().rpc("norfold_submit_feedback", submitArguments(draft));
  if (error) throw feedbackError(error.message, error.code);
  if (typeof data !== "string" || !data.trim()) {
    throw new ApiError("The server did not confirm the feedback.", 500, "UNEXPECTED_SHAPE");
  }
  return data;
}

// ---------------------------------------------------------------------------
// Attachments (migration 20261204101000).
// ---------------------------------------------------------------------------
// A feedback file is optional and narrow: five files at most, 8 MiB each, and
// only the five types below. The bytes go to a private bucket under the
// caller's own `<uid>/<uuid>.<ext>` folder; the server derives that key from the
// id and the declared MIME and verifies the ACTUAL stored size and type, so this
// client proves bytes and never metadata.

/** The private bucket the app uploads feedback files to. */
export const FEEDBACK_ATTACHMENT_BUCKET = "norfold-feedback-attachments";

/** Server-enforced per-submission ceiling. */
export const FEEDBACK_ATTACHMENT_MAX = 5;

/** The app's existing prepared-upload ceiling; identical to the bucket row. */
export const FEEDBACK_ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024;

/** The narrow type set the bucket and both RPCs accept. */
export const FEEDBACK_ATTACHMENT_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
  "text/plain",
] as const;

export type FeedbackAttachmentMime = (typeof FEEDBACK_ATTACHMENT_MIME_TYPES)[number];

/** A single `accept` string for the picker; exactly the accepted types. */
export const FEEDBACK_ATTACHMENT_ACCEPT = FEEDBACK_ATTACHMENT_MIME_TYPES.join(",");

const FEEDBACK_ATTACHMENT_MIME_SET = new Set<string>(FEEDBACK_ATTACHMENT_MIME_TYPES);

export type FeedbackAttachmentStatus = "ready" | "uploading" | "uploaded" | "failed";

/** One selected file: a draft before it is uploaded, then a staged attachment. */
export interface FeedbackAttachment {
  /** UUIDv4; the server derives the object key from this and the MIME type. */
  id: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  status: FeedbackAttachmentStatus;
  /** Set once the server confirmed the uploaded object. */
  objectKey?: string;
  /** A sentence the form can show for a failed upload. */
  error?: string;
}

/** A UUIDv4 in the exact lowercase shape the server's staging RPC requires. */
function newAttachmentId(): string {
  try {
    const crypto = (globalThis as { crypto?: Crypto }).crypto;
    if (crypto?.randomUUID) return crypto.randomUUID();
    if (crypto?.getRandomValues) {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      bytes[6] = (bytes[6]! & 0x0f) | 0x40;
      bytes[8] = (bytes[8]! & 0x3f) | 0x80;
      const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
    }
  } catch {
    // Fall through to a shape-correct fallback.
  }
  const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, "0");
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-a${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}

/** The extension the server derives for each accepted type, or null. */
function attachmentExtension(mimeType: string): string | null {
  switch (mimeType) {
    case "image/jpeg": return "jpg";
    case "image/png": return "png";
    case "image/webp": return "webp";
    case "application/pdf": return "pdf";
    case "text/plain": return "txt";
    default: return null;
  }
}

/** A file name safe to show and to send: no path, bounded, never empty. */
function safeAttachmentName(name: string): string {
  const base = name.split(/[\\/]/).pop()?.trim() ?? "";
  return (base || "attachment").slice(0, 120);
}

/**
 * Human-readable validation; null when the file may be attached. Mirrors the
 * server's narrow policy so a file the UI offers can never fail the bucket.
 */
export function validateFeedbackAttachment(file: File): string | null {
  const type = (file.type || "").toLowerCase();
  if (!FEEDBACK_ATTACHMENT_MIME_SET.has(type)) {
    return "That file type can't be attached. Choose an image, a PDF or a text file.";
  }
  if (file.size <= 0) return "That file looks empty. Choose another one.";
  if (file.size > FEEDBACK_ATTACHMENT_MAX_BYTES) {
    return "That file is too large to attach (8 MB limit). Choose a smaller one.";
  }
  return null;
}

/** Build a `ready` entry for a picked file. */
export function createFeedbackAttachment(file: File): FeedbackAttachment {
  return {
    id: newAttachmentId(),
    fileName: safeAttachmentName(file.name),
    mimeType: (file.type || "application/octet-stream").toLowerCase(),
    byteSize: file.size,
    status: "ready",
  };
}

/**
 * Upload one staged file and have the server verify it.
 *
 * The object key is DERIVED here exactly as the server derives it, so a
 * successful upload and the staging call cannot disagree about the path. If the
 * staging call refuses (a stale session, a size the object does not have), the
 * bytes just uploaded are best-effort removed so a rejected file does not
 * linger in the bucket.
 */
export async function uploadFeedbackAttachment(
  attachment: FeedbackAttachment,
  file: Blob,
): Promise<string> {
  const extension = attachmentExtension(attachment.mimeType);
  if (!extension) throw new ApiError("That file type can't be attached.", 400, "UNSUPPORTED_TYPE");
  if (attachment.byteSize <= 0 || attachment.byteSize > FEEDBACK_ATTACHMENT_MAX_BYTES) {
    throw new ApiError("That file is too large to attach (8 MB limit).", 400, "TOO_LARGE");
  }
  const supabase = getSupabase();
  const { data: userData, error: userError } = await supabase.auth.getUser();
  const userId = userData?.user?.id;
  if (userError || !userId) throw new ApiError("Not authenticated", 401, "28000");

  const objectKey = `${userId}/${attachment.id}.${extension}`;
  const { error: uploadError } = await supabase.storage
    .from(FEEDBACK_ATTACHMENT_BUCKET)
    .upload(objectKey, file, { contentType: attachment.mimeType, upsert: false });
  if (uploadError) {
    // The id is stable across a retry, so the key is too. If the bytes already
    // landed on an earlier attempt (the app or the session died before the
    // staging RPC, or the best-effort reclaim failed), Storage answers 409
    // "already exists". That is the same file: let the staging RPC verify its
    // actual size and type instead of stranding the user on a false error.
    // storage-js has reported the code as both a number and a string, so both
    // shapes and the message are accepted.
    const status = (uploadError as { statusCode?: number | string; status?: number | string });
    const alreadyExists = status.statusCode === 409 || status.statusCode === "409"
      || status.status === 409 || status.status === "409"
      || /already exists|duplicate|resource already/i.test(uploadError.message ?? "");
    if (!alreadyExists) throw new ApiError(uploadError.message || "Upload failed", 502);
  }

  const { data: staged, error: stageError } = await supabase.rpc("norfold_stage_feedback_attachment", {
    p_attachment_id: attachment.id,
    p_mime_type: attachment.mimeType,
    p_byte_size: attachment.byteSize,
    p_file_name: attachment.fileName,
  });
  if (stageError || staged !== attachment.id) {
    // The bytes exist but the server refused the record: reclaim them now. The
    // 24-hour orphan sweep is the durable fallback if this also fails.
    try { await supabase.storage.from(FEEDBACK_ATTACHMENT_BUCKET).remove([objectKey]); } catch { /* sweep later */ }
    if (stageError) throw feedbackError(stageError.message, stageError.code);
    throw new ApiError("The server did not confirm the attachment.", 500, "UNEXPECTED_SHAPE");
  }
  return objectKey;
}

/**
 * Remove a selected or staged file. Never throws: cleanup must not mask the
 * original error. The metadata delete queues the object key, so even a failed
 * Storage removal is retried by the cleanup worker instead of orphaning.
 */
export async function removeFeedbackAttachment(attachment: FeedbackAttachment): Promise<void> {
  const supabase = getSupabase();
  if (attachment.objectKey) {
    try { await supabase.storage.from(FEEDBACK_ATTACHMENT_BUCKET).remove([attachment.objectKey]); } catch { /* queued below */ }
  }
  if (attachment.status === "uploaded") {
    try { await supabase.rpc("norfold_discard_feedback_attachment", { p_attachment_id: attachment.id }); } catch { /* orphan sweep */ }
  }
}

/**
 * Submit feedback with 0–5 staged attachments. Zero ids is the legacy path with
 * a new name; the server calls the shipped writer in the same transaction, so
 * the category, message bound, throttle and technical context are unchanged.
 * A retry after a lost response with the same ids returns the existing row.
 */
export async function submitFeedbackWithAttachments(
  draft: FeedbackDraft,
  attachmentIds: readonly string[],
): Promise<string> {
  checkedDraft(draft);
  if (attachmentIds.length > FEEDBACK_ATTACHMENT_MAX) {
    throw new ApiError(`You can attach up to ${FEEDBACK_ATTACHMENT_MAX} files.`, 400, "TOO_MANY_ATTACHMENTS");
  }
  if (new Set(attachmentIds).size !== attachmentIds.length) {
    throw new ApiError("The same file was attached twice.", 400, "DUPLICATE_ATTACHMENT");
  }
  const { data, error } = await getSupabase().rpc("norfold_submit_feedback_with_attachments", {
    ...submitArguments(draft),
    p_attachments: [...attachmentIds],
  });
  if (error) throw feedbackError(error.message, error.code);
  if (typeof data !== "string" || !data.trim()) {
    throw new ApiError("The server did not confirm the feedback.", 500, "UNEXPECTED_SHAPE");
  }
  return data;
}

/**
 * The caller's own submissions, newest first.
 *
 * The column list is the grant, deliberately: `message`, `technical_context`
 * and `admin_note` are NOT selected because the server does not grant them.
 * Rows whose category or status the app does not know are dropped rather than
 * shown with a raw database word.
 */
export async function listMyFeedback(): Promise<MyFeedback[]> {
  const { data, error } = await getSupabase()
    .from("feedback")
    .select("id, category, status, created_at, updated_at")
    .order("created_at", { ascending: false });
  if (error) throw feedbackError(error.message, error.code);
  return ((data ?? []) as Record<string, unknown>[])
    .map((row) => {
      if (!isCategory(row.category) || !isStatus(row.status)) return null;
      return {
        id: String(row.id ?? ""),
        category: row.category,
        status: row.status,
        createdAt: String(row.created_at ?? ""),
        updatedAt: String(row.updated_at ?? ""),
      } satisfies MyFeedback;
    })
    .filter((row): row is MyFeedback => row !== null && row.id !== "");
}

export interface FeedbackCursor { createdAt: string; id: string }
export interface StaffFeedbackDetail extends MyFeedback {
  message: string;
  adminNote: string | null;
  technicalContext: Partial<Record<"captured_at" | "app_version" | "platform" | "screen" | "device_class", string>> | null;
}

function exactId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim();
}
function feedbackTime(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19);
}
function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
export interface AppRatingContext { myScore: number | null; average: number | null; count: number }

function parseAppRating(value: unknown): AppRatingContext {
  const row = record(value);
  const score = row?.my_score;
  const average = row?.average;
  const count = row?.count;
  if (!row || (score !== null && (typeof score !== "number" || !Number.isInteger(score) || score < 1 || score > 5))
    || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0
    || (count === 0 ? average !== null || score !== null : typeof average !== "number" || !Number.isFinite(average) || average < 1 || average > 5)) {
    throw new ApiError("The server did not return a rating.", 500, "UNEXPECTED_SHAPE");
  }
  return { myScore: score as number | null, average: average as number | null, count };
}

export async function fetchAppRatingContext(): Promise<AppRatingContext> {
  const { data, error } = await getSupabase().rpc("norfold_app_rating_context");
  if (error) throw feedbackError(error.message, error.code);
  return parseAppRating(data);
}

export async function rateApp(score: number): Promise<AppRatingContext> {
  if (!Number.isInteger(score) || score < 1 || score > 5) throw new ApiError("Choose a score from 1 to 5.", 400, "INVALID_SCORE");
  const { data, error } = await getSupabase().rpc("norfold_rate_app_client", { p_score: score });
  if (error) throw feedbackError(error.message, error.code);
  return parseAppRating(data);
}
function feedbackShapeError(): ApiError { return new ApiError("The server did not return feedback to review.", 500, "UNEXPECTED_SHAPE"); }
function staffFeedbackSummary(value: unknown): MyFeedback | null {
  const row = record(value);
  if (!row || !exactId(row.id) || !isCategory(row.category) || !isStatus(row.status) || !feedbackTime(row.created_at) || !feedbackTime(row.updated_at)) return null;
  return { id: row.id, category: row.category, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at };
}

/** Default pending queue; raw keyset continuation never depends on client filtering. */
export async function listStaffFeedback(options: { status?: FeedbackStatus; limit?: number; before?: FeedbackCursor } = {}): Promise<{ items: MyFeedback[]; nextCursor: FeedbackCursor | null }> {
  if ((options.status && !isStatus(options.status)) || (options.before && (!exactId(options.before.id) || !feedbackTime(options.before.createdAt)))) throw new ApiError("Choose a valid feedback page.", 400, "INVALID_CURSOR");
  const limit = options.limit ?? 25;
  const { data, error } = await getSupabase().rpc("norfold_staff_feedback", {
    p_status: options.status ?? null, p_limit: Number.isFinite(limit) ? Math.min(100, Math.max(1, Math.floor(limit))) : 25,
    p_before_created_at: options.before?.createdAt ?? null, p_before_id: options.before?.id ?? null,
  });
  if (error) throw feedbackError(error.message, error.code);
  const envelope = record(data);
  if (!envelope || !Array.isArray(envelope.items)) throw feedbackShapeError();
  const cursor = record(envelope.next_cursor);
  if (envelope.next_cursor !== null && (!cursor || !exactId(cursor.id) || !feedbackTime(cursor.created_at))) throw feedbackShapeError();
  return { items: envelope.items.flatMap(value => { const row = staffFeedbackSummary(value); return row ? [row] : []; }),
    nextCursor: cursor ? { id: cursor.id as string, createdAt: cursor.created_at as string } : null };
}

export async function fetchStaffFeedback(id: string): Promise<StaffFeedbackDetail> {
  if (!exactId(id)) throw new ApiError("Choose feedback to review.", 400, "MISSING_TARGET");
  const { data, error } = await getSupabase().rpc("norfold_staff_feedback_detail", { p_feedback_id: id });
  if (error) throw feedbackError(error.message, error.code);
  const row = record(data);
  const summary = staffFeedbackSummary(row);
  if (!row || !summary || summary.id !== id || typeof row.message !== "string" || row.message.length < 1 || row.message.length > 2000
    || (row.admin_note !== null && (typeof row.admin_note !== "string" || row.admin_note.length > 2000))) throw feedbackShapeError();
  let technicalContext: StaffFeedbackDetail["technicalContext"] = null;
  if (row.technical_context !== null) {
    const context = record(row.technical_context);
    if (!context) throw feedbackShapeError();
    technicalContext = {};
    for (const key of ["captured_at", "app_version", "platform", "screen", "device_class"] as const) {
      if (typeof context[key] === "string" && context[key].length <= 80) technicalContext[key] = context[key];
    }
  }
  return { ...summary, message: row.message, adminNote: row.admin_note as string | null, technicalContext };
}

/** One attachment linked to a submission, as staff may download it. */
export interface StaffFeedbackAttachment {
  id: string;
  fileName: string;
  mimeType: FeedbackAttachmentMime;
  byteSize: number;
  /** Authoritative Storage key: an authenticated download, never a public URL. */
  storagePath: string;
  createdAt: string;
}

function staffAttachment(value: unknown): StaffFeedbackAttachment | null {
  const row = record(value);
  if (!row || !exactId(row.id) || !exactId(row.storage_path)
    || typeof row.file_name !== "string" || row.file_name.length < 1 || row.file_name.length > 120
    || typeof row.mime_type !== "string" || !FEEDBACK_ATTACHMENT_MIME_SET.has(row.mime_type)
    || typeof row.byte_size !== "number" || !Number.isSafeInteger(row.byte_size)
    || row.byte_size < 1 || row.byte_size > FEEDBACK_ATTACHMENT_MAX_BYTES
    || !feedbackTime(row.created_at)) return null;
  return {
    id: row.id,
    fileName: row.file_name,
    mimeType: row.mime_type as FeedbackAttachmentMime,
    byteSize: row.byte_size,
    storagePath: row.storage_path,
    createdAt: row.created_at,
  };
}

/**
 * The bounded attachment list for one feedback row, under the EXISTING
 * `feedback_read` capability. An ordinary account gets a 403 from the server;
 * this reader never opens the metadata table directly.
 */
export async function listStaffFeedbackAttachments(feedbackId: string): Promise<StaffFeedbackAttachment[]> {
  if (!exactId(feedbackId)) throw new ApiError("Choose feedback to review.", 400, "MISSING_TARGET");
  const { data, error } = await getSupabase().rpc("norfold_staff_feedback_attachments", { p_feedback_id: feedbackId });
  if (error) throw feedbackError(error.message, error.code);
  if (!Array.isArray(data)) throw feedbackShapeError();
  return data.flatMap((value) => {
    const row = staffAttachment(value);
    return row ? [row] : [];
  });
}

/** Save a blob under its original name; never an inline HTML/PDF render. */
function saveBlobAsAttachment(blob: Blob, fileName: string): void {
  const createUrl = typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
    ? URL.createObjectURL.bind(URL)
    : null;
  if (typeof document === "undefined" || !createUrl) {
    throw new ApiError("Downloads are not available on this device.", 500, "DOWNLOAD_UNAVAILABLE");
  }
  const url = createUrl(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    anchor.rel = "noopener";
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    globalThis.setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

/**
 * Download one attached file with the caller's own session and save it with
 * attachment semantics. The bucket is private; there is no public object URL and
 * no inline render, so a maliciously shaped document cannot execute in the app.
 */
export async function downloadStaffFeedbackAttachment(attachment: StaffFeedbackAttachment): Promise<void> {
  if (!exactId(attachment.storagePath)) throw new ApiError("Choose a file to download.", 400, "MISSING_TARGET");
  const { data, error } = await getSupabase()
    .storage.from(FEEDBACK_ATTACHMENT_BUCKET)
    .download(attachment.storagePath);
  if (error || !data) throw new ApiError(error?.message || "Could not download that file.", 502);
  saveBlobAsAttachment(data, attachment.fileName);
}

/** One conflict-fenced transition; all capability/row checks stay server-side. */
export async function reviewFeedback(id: string, status: FeedbackStatus, expectedStatus: FeedbackStatus, note?: string): Promise<void> {
  const adminNote = optionalScalar(note);
  if (!exactId(id) || !isStatus(status) || !isStatus(expectedStatus) || (adminNote?.length ?? 0) > 2000) throw new ApiError("Choose feedback and a valid review status.", 400, "INVALID_REVIEW");
  const { error } = await getSupabase().rpc("norfold_review_feedback", {
    p_feedback_id: id, p_status: status, p_expected_status: expectedStatus, p_admin_note: adminNote,
  });
  if (error) throw feedbackError(error.message, error.code);
}
