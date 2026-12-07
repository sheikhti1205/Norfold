/**
 * Per-answer reporting for the optional BYOK chat (NF-FRESH-004).
 *
 * THE TABLE IS NOT READABLE. `ai_answer_reports` carries row level security
 * with no policy and no grant to any client role; every read and every write
 * is a SECURITY DEFINER RPC. The client asks `norfold_report_ai_answer` for a
 * receipt and `norfold_my_ai_reports` for its own statuses.
 *
 * WHAT LEAVES THE DEVICE. A report always carries the answer's SHA-256 digest
 * (computed on the server from the answer the client still has), the provider
 * and model ids when known, and the reason. The answer text is sent only when
 * the person turns on "Include the answer text" in the sheet, and then only as
 * the answer's own bounded prefix. An API key, a prompt or the rest of the
 * conversation is never part of this request - there is no field for one.
 *
 * A receipt is stable: reporting the same answer twice returns the first one.
 */
import { getSupabase } from "./supabaseClient";
import { ApiError } from "./session";
import { REPORT_REASONS, type ReportReason } from "./moderation";

/** The server's own bounds, mirrored so the sheet can refuse early. */
export const AI_ANSWER_EXCERPT_MAX = 1000;
export const AI_ANSWER_DETAIL_MAX = 2000;
/** The longest answer the server will accept a digest of. */
export const AI_ANSWER_MAX = 20000;

export interface ReportAiAnswerInput {
  /** Provider id, or null when a restored turn no longer knows it. */
  providerId: string | null;
  /** Model id, or null when a restored turn no longer knows it. */
  modelId: string | null;
  /** The exact answer text shown to the person. */
  answer: string;
  /** The answer's own prefix, or null when the person did not include it. */
  excerpt: string | null;
  reason: ReportReason;
  detail: string | null;
}

export interface AiAnswerReceipt {
  id: string;
  reason: ReportReason;
  status: "OPEN" | "REVIEWED" | "DISMISSED";
  createdAt: string;
}

/** The bounded prefix of an answer, exactly as shown. Never trimmed. */
export function aiAnswerExcerpt(answer: string): string {
  return answer.slice(0, AI_ANSWER_EXCERPT_MAX);
}

function isReason(value: unknown): value is ReportReason {
  return typeof value === "string" && (REPORT_REASONS as readonly string[]).includes(value);
}

function isStatus(value: unknown): value is AiAnswerReceipt["status"] {
  return value === "OPEN" || value === "REVIEWED" || value === "DISMISSED";
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function aiReportError(message: string, code?: string | null): ApiError {
  if (code === "P0001" && /REPORT_LIMIT_REACHED/.test(message)) {
    return new ApiError("You've sent a lot of reports today. Try again tomorrow.", 429, "REPORT_LIMIT_REACHED");
  }
  if (code === "28000" || code === "42501") {
    return new ApiError("Your session changed. Sign in again, then send the report.", 401, code);
  }
  if (code === "P0002" || code === "22023") {
    return new ApiError("The server could not match that answer. Try again from the response.", 400, code);
  }
  return new ApiError("The report did not reach the server. Try again.", 500, code ?? "UNKNOWN");
}

/** Send one answer report. Resolves with the receipt id. */
export async function reportAiAnswer(
  input: ReportAiAnswerInput,
  signal?: AbortSignal,
): Promise<string> {
  if (!input.answer.trim()) {
    throw new ApiError("Choose the answer you want to report.", 400, "EMPTY_ANSWER");
  }
  if (input.answer.length > AI_ANSWER_MAX) {
    throw new ApiError("That answer is too long to report from here.", 400, "ANSWER_TOO_LONG");
  }
  if (!isReason(input.reason)) {
    throw new ApiError("Choose what is wrong so we know where to look.", 400, "UNKNOWN_REASON");
  }
  const detail = input.detail?.trim() ? input.detail.trim() : null;
  if (detail !== null && detail.length > AI_ANSWER_DETAIL_MAX) {
    throw new ApiError("That note is too long.", 400, "DETAIL_TOO_LONG");
  }
  const excerpt = input.excerpt === null ? null : input.excerpt;
  if (excerpt !== null && (excerpt.length > AI_ANSWER_EXCERPT_MAX || !input.answer.startsWith(excerpt))) {
    throw new ApiError("The included text is not part of that answer.", 400, "EXCERPT_MISMATCH");
  }

  const request = getSupabase().rpc("norfold_report_ai_answer", {
    p_provider_id: input.providerId,
    p_model_id: input.modelId,
    p_answer: input.answer,
    p_excerpt: excerpt,
    p_reason: input.reason,
    p_detail: detail,
  });
  const { data, error } = await (signal ? request.abortSignal(signal) : request);
  if (error) throw aiReportError(error.message, error.code);
  const receiptId = text(data);
  if (!receiptId) throw new ApiError("The server did not return a receipt.", 500, "UNEXPECTED_SHAPE");
  return receiptId;
}

/** The caller's own answer-report receipts, newest first. */
export async function fetchMyAiAnswerReports(): Promise<AiAnswerReceipt[]> {
  const { data, error } = await getSupabase().rpc("norfold_my_ai_reports", {});
  if (error) throw aiReportError(error.message, error.code);
  const rows = Array.isArray(data) ? data.map(asRecord) : [];
  return rows
    .map((record): AiAnswerReceipt | null => {
      if (!record) return null;
      const id = text(record.id);
      const createdAt = text(record.created_at);
      const reason = record.reason;
      const status = record.status;
      if (!id || !createdAt || !isReason(reason) || !isStatus(status)) return null;
      return { id, reason, status, createdAt };
    })
    .filter((row): row is AiAnswerReceipt => row !== null);
}
