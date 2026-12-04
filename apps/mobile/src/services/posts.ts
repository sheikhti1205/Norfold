import type {
  Attachment,
  Category,
  CommentItem,
  FeedPage,
  PostItem,
  PostStatus,
  PostType,
  ReactionKind,
  ReactionSummary,
} from "@norfold/shared";
import { assertWritablePostReactionKind, reactionSummaryFromRow } from "./reactions";
import { mapCommentAttachmentRefs } from "./commentAttachments";
import { ApiError } from "./session";
import { refusalStatus } from "../utils/interactionRefusal";
import { getSupabase } from "./supabaseClient";
import { createPost, createPostMulti, type CreatePostInput } from "./postsCreate";
import {
  removeStagedUpload,
  removeStagedUploads,
  uploadAttachments,
  uploadImage,
  uploadPhotos,
  type UploadProgress,
} from "./postsUpload";
import { MAX_REPORT_PHOTOS, PrepareError } from "./media/prepareImages";
import { MAX_REPORT_ATTACHMENTS } from "./reportDocuments";
import { displaySizeOrNull } from "./media/displayDimensions";
import { recordOperation } from "./monitoring/operations";
import { diag } from "./diag";
import { withTimeout } from "./timeout";
import { PublishOutcomeUncertainError, UploadCancelledError } from "./publishOutcome";

export { createPost, createPostMulti } from "./postsCreate";
export type { CreatePostInput, CreatePostMultiInput } from "./postsCreate";
export { removeStagedUpload, removeStagedUploads, uploadDocument, uploadImage, uploadPhotos, uploadAttachments } from "./postsUpload";
export type { StoredUpload, UploadProgress } from "./postsUpload";
export { MAX_REPORT_PHOTOS } from "./media/prepareImages";
export { recordReportView } from "./reportViews";

export interface FeedFilters {
  type?: PostType | "";
  category?: Category | "";
  status?: PostStatus | "";
  q?: string;
  sort?: "newest" | "oldest";
  dateFrom?: string;
  dateTo?: string;
  /** Restrict to one author (used by My Reports pagination). */
  userId?: string;
  /**
   * Nearby scope (UXN-1). All three must be numeric for the nearby RPC to be
   * used; the center is the already-rounded (~100 m) session center and is
   * never written to the URL. Partial values are ignored (normal feed RPC).
   */
  nearLat?: number | null;
  nearLng?: number | null;
  /** Search radius in meters. */
  radiusM?: number | null;
  /**
   * Restrict the read to the caller's own reaction collection (the Liked /
   * Disliked page and its search). Not a feed filter: `fetchMyReactions` reads
   * it, and `fetchFeed` never does, so an ordinary feed read can never be
   * narrowed to a collection it does not own.
   */
  reactions?: "liked" | "disliked" | "both";
}

/**
 * Post reads go straight to Supabase via `norfold_query_posts_client`.
 * The SQL function independently caps the page size at 20; the client asks for
 * one extra row to detect whether another page exists.
 */
const PAGE_LIMIT = 10;
const CLIENT_FEED_RPC = "norfold_query_posts_client";
/**
 * The caller's own reaction collection (Liked / Disliked). It is a separate
 * reader because P11 revoked direct `reactions` SELECT and the feed RPC cannot
 * enumerate a membership set it was never given. Kept beside the feed RPC so
 * both read paths share the same page size and row projection.
 */
export const MY_REACTIONS_RPC = "norfold_query_my_reactions_client";
/**
 * Additive Nearby feed RPC (UXN-1). The normal feed RPC above is untouched;
 * this route is taken only when all three nearby filters are numeric.
 */
export const NEARBY_FEED_RPC = "norfold_query_posts_nearby_client";

/** Relevance-selected open opposite-type pool; display cap stays independent. */
export const MATCH_CANDIDATE_LIMIT = 80;

interface PostCursor {
  createdAt: string;
  id: string;
}

export interface AttachmentRow {
  id: unknown;
  post_id: unknown;
  file_url: unknown;
  mime_type: unknown;
  file_name: unknown;
  file_size: unknown;
  created_at: unknown;
  /**
   * 1-based position from `public.attachments.display_order` (D1 migration).
   * The feed RPCs carry it (W1-A) and rank by it; rows without it keep their
   * relative order. Optional so legacy/detail rows stay valid.
   */
  display_order?: unknown;
  /**
   * Intrinsic dimensions of the stored image, carried by the feed RPCs since
   * migration 20261015154642 (CF-060 M1). Optional: a row published before that
   * migration — or served by an older backend — simply omits them.
   */
  width?: unknown;
  height?: unknown;
}

/**
 * Intrinsic dimensions are a display hint (CF-060 M1), exposed only as a
 * complete pair: a half-known size cannot produce a ratio, so presenting it as
 * one would reserve the wrong space. Absent means "unknown — use the default
 * ratio", which is the only correct reading for media published before
 * migration 20261015154642.
 *
 * The hint rule itself lives in `media/displayDimensions`, shared with the
 * staging writer, so the read path can never accept a value the writer would
 * have refused to store (REVIEW-M1 F4/F5).
 */
function intrinsicSize(row: AttachmentRow): Partial<{ width: number; height: number }> {
  return displaySizeOrNull(row) ?? {};
}

function displayOrderKey(row: AttachmentRow): number {
  const raw = row.display_order;
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw !== "" ? Number(raw) : NaN;
  return Number.isInteger(n) && (n as number) >= 1 ? (n as number) : Number.MAX_SAFE_INTEGER;
}

/**
 * Map attachment rows into `Attachment[]` honouring `display_order`
 * (explicit ascending order; legacy rows without it keep relative order,
 * tie-broken by created_at then id for determinism). Array position IS the
 * display order — the shared `Attachment` shape is intentionally unchanged.
 */
export function mapAttachments(rows: AttachmentRow[] | null): Attachment[] {
  return (rows ?? [])
    .map((row, index) => ({ row, index }))
    .sort((a, b) =>
      displayOrderKey(a.row) - displayOrderKey(b.row) ||
      String(a.row.created_at ?? "").localeCompare(String(b.row.created_at ?? "")) ||
      String(a.row.id ?? "").localeCompare(String(b.row.id ?? "")) ||
      a.index - b.index,
    )
    .map(({ row: a }) => ({
      id: String(a.id),
      postId: String(a.post_id),
      fileUrl: String(a.file_url),
      mimeType: String(a.mime_type),
      fileName: String(a.file_name),
      fileSize: Number(a.file_size),
      createdAt: String(a.created_at),
      ...intrinsicSize(a),
    }));
}

interface ClientPostRow {
  id: string;
  user_id: string;
  type: string;
  title: string;
  description: string;
  category: string;
  status: string;
  event_date: string;
  latitude: number | null;
  longitude: number | null;
  location_label: string | null;
  youtube_url: string | null;
  created_at: string;
  updated_at: string;
  author_username: string;
  author_email_verified: number | boolean | null;
  author_phone_verified: number | boolean | null;
  author_avatar_url: string | null;
  author_created_at: string;
  like_count: number | null;
  view_count?: number | null;
  dislike_count: number | null;
  rating_avg: number | string | null;
  rating_count: number | null;
  comment_count: number | null;
  attachments: AttachmentRow[] | null;
  total_count: number | null;
  /**
   * Canonical reaction truth from the feed RPCs (W1-A FBX-010). Absent on
   * rows from older backends — callers fall back to likeCount/dislikeCount.
   */
  reaction_counts?: unknown;
  reaction_total?: unknown;
  my_reaction?: unknown;
  /**
   * O5 block bit (CF-060 R10). Optional because the same interface is fed by
   * mocks and by any backend older than the R10 migration.
   */
  blocked_author?: unknown;
}

function decodeCursor(cursor?: string): PostCursor | null {
  if (!cursor) return null;
  try {
    const base64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const parsed = JSON.parse(atob(padded)) as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
      return { createdAt: parsed[0], id: parsed[1] };
    }
  } catch {
    return null;
  }
  return null;
}

function encodeCursor(createdAt: string, id: string): string {
  return btoa(JSON.stringify([createdAt, id]))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * O5 block bit (CF-060 R10). Only a real boolean is accepted: an older backend
 * omits the key, and a stringly-typed value must never be read as `true`.
 * Returns a spreadable fragment so an absent key stays absent (the shield
 * treats absent exactly as `false`, which is the pre-R10 rendering).
 */
function blockedAuthorFromRow(row: { blocked_author?: unknown }): { blockedAuthor?: boolean } {
  return typeof row.blocked_author === "boolean" ? { blockedAuthor: row.blocked_author } : {};
}

/** A feed RPC row carries only public author fields — never email/phone. */
function mapClientPost(row: ClientPostRow): PostItem {
  // RPC truth wins when present (W1-A FBX-010); legacy rows without it stay
  // on likeCount/dislikeCount. reaction_total is advisory — the summary
  // total is derived from the canonical counts so the two can never disagree.
  const reactionSummary = reactionSummaryFromRow({
    reaction_counts: row.reaction_counts,
    my_reaction: row.my_reaction,
  });
  return {
    id: row.id,
    userId: row.user_id,
    author: {
      id: row.user_id,
      username: row.author_username,
      emailVerified: Boolean(row.author_email_verified),
      phoneVerified: Boolean(row.author_phone_verified),
      avatarUrl: row.author_avatar_url ?? null,
      createdAt: row.author_created_at,
    },
    type: row.type as PostType,
    title: row.title,
    description: row.description,
    category: row.category as Category,
    status: row.status as PostStatus,
    eventDate: row.event_date,
    latitude: row.latitude == null ? null : Number(row.latitude),
    longitude: row.longitude == null ? null : Number(row.longitude),
    locationLabel: row.location_label ?? null,
    youtubeUrl: row.youtube_url ?? null,
    attachments: mapAttachments(row.attachments),
    likeCount: Number(row.like_count ?? 0),
    ...(row.view_count == null ? {} : { viewCount: Number(row.view_count) }),
    dislikeCount: Number(row.dislike_count ?? 0),
    ratingAvg: row.rating_avg == null ? null : Math.round(Number(row.rating_avg) * 100) / 100,
    ratingCount: Number(row.rating_count ?? 0),
    commentCount: Number(row.comment_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(reactionSummary ? { reactionSummary } : {}),
    ...blockedAuthorFromRow(row),
  };
}

function feedArgs(
  filters: FeedFilters,
  limit: number,
  cursor: PostCursor | null,
): Record<string, unknown> {
  return {
    p_type: filters.type || null,
    p_category: filters.category || null,
    p_status: filters.status || null,
    p_q: filters.q || null,
    p_date_from: filters.dateFrom || null,
    p_date_to: filters.dateTo || null,
    p_user_id: filters.userId || null,
    p_cursor_created_at: cursor?.createdAt ?? null,
    p_cursor_id: cursor?.id ?? null,
    p_order: filters.sort === "oldest" ? "asc" : "desc",
    p_limit: limit,
  };
}

/** True when the nearby RPC must be used: all three scope values numeric. */
export function isNearbyFeedFilters(filters: FeedFilters): boolean {
  return (
    typeof filters.nearLat === "number" &&
    Number.isFinite(filters.nearLat) &&
    typeof filters.nearLng === "number" &&
    Number.isFinite(filters.nearLng) &&
    typeof filters.radiusM === "number" &&
    Number.isFinite(filters.radiusM) &&
    (filters.radiusM as number) > 0
  );
}

function nearbyArgs(
  filters: FeedFilters,
  limit: number,
  cursor: PostCursor | null,
): Record<string, unknown> {
  return {
    ...feedArgs(filters, limit, cursor),
    p_near_lat: filters.nearLat,
    p_near_lng: filters.nearLng,
    p_radius_m: filters.radiusM,
  };
}

function toFeedPage(rows: ClientPostRow[], pagedTotal: boolean): FeedPage {
  const hasMore = rows.length > PAGE_LIMIT;
  const pageRows = hasMore ? rows.slice(0, PAGE_LIMIT) : rows;
  const items = pageRows.map(mapClientPost);
  const last = pageRows[pageRows.length - 1];
  return {
    items,
    nextCursor: hasMore && last ? encodeCursor(last.created_at, last.id) : null,
    total: pagedTotal ? items.length : rows.length ? Number(rows[0]!.total_count ?? 0) : 0,
  };
}

/** Authenticated feed/search, read directly from Supabase. */
export async function fetchFeed(filters: FeedFilters, cursor?: string): Promise<FeedPage> {
  const nearby = isNearbyFeedFilters(filters);
  const { data, error } = await getSupabase().rpc(
    nearby ? NEARBY_FEED_RPC : CLIENT_FEED_RPC,
    nearby
      ? nearbyArgs(filters, PAGE_LIMIT + 1, decodeCursor(cursor))
      : feedArgs(filters, PAGE_LIMIT + 1, decodeCursor(cursor)),
  );
  if (error) throw new ApiError(error.message, 400);
  return toFeedPage((data ?? []) as ClientPostRow[], false);
}

/**
 * Arguments for the Liked / Disliked reader.
 *
 * Deliberately has no user id: the SQL function reads membership from
 * `auth.uid()` and refuses a caller with no session, so the client cannot ask
 * for another account's collection. `reactions: "both"` is the overlay's
 * combined search of the two sections; the page asks for one side per section.
 */
function myReactionsArgs(
  filters: FeedFilters,
  limit: number,
  cursor: PostCursor | null,
): Record<string, unknown> {
  return {
    p_kind: filters.reactions === "liked" ? "LIKED"
      : filters.reactions === "disliked" ? "DISLIKED"
        : null,
    p_type: filters.type || null,
    p_category: filters.category || null,
    p_status: filters.status || null,
    p_q: filters.q || null,
    p_date_from: filters.dateFrom || null,
    p_date_to: filters.dateTo || null,
    p_cursor_created_at: cursor?.createdAt ?? null,
    p_cursor_id: cursor?.id ?? null,
    p_order: filters.sort === "oldest" ? "asc" : "desc",
    p_limit: limit,
  };
}

/**
 * The caller's own Liked / Disliked collection, read directly from Supabase.
 *
 * The server applies membership (the caller's own reaction rows) BEFORE the
 * filters and pagination, so a match past the first page is a real match rather
 * than an artefact of filtering an arbitrary public page. The returned row is
 * the feed's own projection, so `mapClientPost` (and every existing consumer)
 * reads it unchanged.
 */
export async function fetchMyReactions(
  filters: FeedFilters,
  cursor?: string,
): Promise<FeedPage> {
  const { data, error } = await getSupabase().rpc(
    MY_REACTIONS_RPC,
    myReactionsArgs(filters, PAGE_LIMIT + 1, decodeCursor(cursor)),
  );
  if (error) throw new ApiError(error.message, 400);
  return toFeedPage((data ?? []) as ClientPostRow[], false);
}

/** Single post by id, read directly from Supabase. */
export async function fetchPost(id: string): Promise<PostItem> {
  const { data, error } = await getSupabase().rpc(CLIENT_FEED_RPC, {
    p_post_id: id,
    p_limit: 1,
  });
  if (error) throw new ApiError(error.message, 400);
  const rows = (data ?? []) as ClientPostRow[];
  if (rows.length === 0) throw new ApiError("Post not found", 404);
  return mapClientPost(rows[0]!);
}

export async function updatePostStatus(id: string, status: PostStatus): Promise<PostItem> {
  const { error } = await getSupabase().rpc("norfold_change_post_status_client", {
    p_post_id: id,
    p_status: status,
  });
  if (error) throw new ApiError(error.message, error.code === "42501" ? 403 : 400);
  return fetchPost(id);
}

/**
 * The optional fields the report-update RPC can EMPTY.
 *
 * The RPC merges every incoming value into the stored row, so a null or empty
 * argument means "keep what is stored" and a field could never be emptied.
 * Migration 20261022103000 adds ONE explicit argument — `p_clear_fields` —
 * that NAMES the fields to clear, so the client never has to pretend a
 * no-op was a change.
 *
 * Only the fields that are genuinely optional in the stored schema are
 * listed. `title`, `description`, `category`, `event_date` and `type` are
 * required on every report; the server refuses to clear them (22023) and
 * the client never offers it.
 *
 * The argument itself is sent ONLY when the owner emptied something, so an
 * ordinary edit never names an argument the deployed function does not have.
 */
// 20261023190000 extends the existing explicit-clear contract with youtube_url.
export const CLEARABLE_POST_FIELDS = ["location_label", "latitude", "longitude", "youtube_url"] as const;
export type ClearablePostField = (typeof CLEARABLE_POST_FIELDS)[number];

export interface UpdatePostInput {
  type?: PostType;
  title?: string;
  description?: string;
  category?: Category;
  eventDate?: string;
  latitude?: number | null;
  longitude?: number | null;
  locationLabel?: string | null;
  youtubeUrl?: string | null;
  /**
   * Fields the owner explicitly emptied. Each name is sent to the server as
   * an explicit clear request — it is never inferred from an empty value,
   * so a field the user did not touch keeps its stored value.
   */
  clearFields?: readonly ClearablePostField[];
}

/**
 * Update one of the caller's own reports and return the stored row.
 *
 * The write goes through `norfold_update_post_client`, the ONE update path
 * the backend offers: it validates the MERGED row — the values the row will
 * have once the arguments you send are coalesced with the stored ones — it
 * is scoped to the caller's own post, and it refuses a report the caller
 * does not own. A clear request is expressed through `p_clear_fields` — the
 * array is only sent when the owner actually emptied something, so an
 * ordinary partial update keeps the shipped "null means keep" behaviour.
 *
 * `p_clear_fields` is added to the RPC arguments ONLY when there is
 * something to clear. PostgREST resolves a function by its NAMED arguments,
 * so an argument the deployed function does not have is an error whatever
 * its value is: until migration 20261022103000 is applied, the deployed RPC
 * has ten arguments, and an ordinary edit must not name an eleventh.
 */
export async function updatePost(id: string, input: UpdatePostInput): Promise<PostItem> {
  const clearFields = (input.clearFields ?? []).filter((field): field is ClearablePostField =>
    (CLEARABLE_POST_FIELDS as readonly string[]).includes(field),
  );
  const args: Record<string, unknown> = {
    p_post_id: id,
    p_type: input.type ?? null,
    p_title: input.title ?? null,
    p_description: input.description ?? null,
    p_category: input.category ?? null,
    p_event_date: input.eventDate ?? null,
    p_latitude: input.latitude ?? null,
    p_longitude: input.longitude ?? null,
    p_location_label: input.locationLabel ?? null,
    p_youtube_url: input.youtubeUrl ?? null,
  };
  if (clearFields.length > 0) {
    args.p_clear_fields = [...clearFields];
  }
  const { error } = await getSupabase().rpc("norfold_update_post_client", args);
  if (error) {
    // 42501 is the server's "not your report" refusal; 22023 is a validation
    // refusal. Both are real answers and both are shown as they are.
    // Everything else is NOT an answer about the report: a missing function
    // (PGRST202, before the clear-fields migration is applied) or a
    // transport failure. Those are server troubles, and they must never
    // reach the owner as raw server text.
    // PGRST300 is server misconfiguration, NOT a session failure. Only
    // 301..303 mean a missing/invalid token (PostgREST's documented 401s).
    const authFailure = error.code === "28000" || /^PGRST30[1-3]$/.test(error.code ?? "");
    const status = authFailure ? 401 :
      error.code === "42501" ? 403 : error.code === "22023" ? 400 : 500;
    throw new ApiError(error.message, status, error.code);
  }
  // The write landed. The read-back is a separate call, and it can fail for
  // its own reasons — the report is saved either way, so a failed read-back
  // is never reported as a failed save.
  try {
    return await fetchPost(id);
  } catch {
    throw new ApiError(
      "Your report was saved, but the app could not read it back. Refresh to see it.",
      500,
      "READ_BACK_FAILED",
    );
  }
}

/**
 * Delete one of the caller's own reports.
 *
 * This is IRREVERSIBLE: the server removes the row, and nothing can bring
 * it back. The client therefore never calls it as the first step of a
 * delete — it is called only after the undo window has closed without an
 * undo (see the delayed-delete flow on the My Reports screen).
 */
export async function deletePost(id: string): Promise<void> {
  const { error } = await getSupabase().rpc("norfold_delete_post_client", {
    p_post_id: id,
  });
  if (error) {
    throw new ApiError(error.message, error.code === "42501" ? 403 : 400, error.code);
  }
}

/** A comment RPC row carries only public author fields — never email/phone. */
interface ClientCommentRow {
  id: string;
  post_id: string;
  parent_id: string | null;
  depth: number;
  body: string;
  created_at: string;
  updated_at: string;
  author_id: string;
  author_username: string;
  author_email_verified: number | boolean | null;
  author_phone_verified: number | boolean | null;
  author_avatar_url: string | null;
  author_created_at: string;
  /** Per-kind reaction counts (W3.3); absent on rows from the add RPC. */
  reaction_counts?: unknown;
  /** Caller's own reaction (W3.3); absent on rows from the add RPC. */
  my_reaction?: unknown;
  /** Ordered attachment jsonb; absent on rows from the add RPC. */
  attachments?: unknown;
  /** O5 block bit (CF-060 R10); absent on rows from the add RPC. */
  blocked_author?: unknown;
}

function mapClientComment(row: ClientCommentRow): CommentItem {
  const reactionSummary = reactionSummaryFromRow(row);
  const attachments = mapCommentAttachmentRefs(row.attachments);
  return {
    id: row.id,
    postId: row.post_id,
    parentId: row.parent_id ?? null,
    depth: row.depth ?? 0,
    author: {
      id: row.author_id,
      username: row.author_username,
      emailVerified: Boolean(row.author_email_verified),
      phoneVerified: Boolean(row.author_phone_verified),
      avatarUrl: row.author_avatar_url ?? null,
      createdAt: row.author_created_at,
    },
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(reactionSummary ? { reactionSummary } : {}),
    // Conditional spread, never `attachments: []`: the list path's exact-shape
    // assertion pins a row with no descriptors to no field at all.
    ...(attachments.length ? { attachments } : {}),
    ...blockedAuthorFromRow(row),
  };
}

function socialErrorStatus(code: string | undefined, message = ""): number {
  // The interaction-limit guard's own words, classified before the SQLSTATE table:
  // a zero self-derived limit is a standing fact (403 — the account cannot write at
  // all), while the spent day and the 30 s clock are waits (429). This is the mapper
  // the comment and reaction paths actually use, which is why the split has to live
  // here and not only in trust.ts (delta review R-4).
  const refusal = refusalStatus(message);
  if (refusal !== null) return refusal;
  if (code === "42501") return 403;
  if (code === "P0002") return 404;
  if (code === "28000") return 401;
  return 400;
}

/**
 * Bound for the comment-post RPC (small-RPC family: session restore 12s,
 * profile load 15s). A timeout surfaces as a TIMEOUT error upstream; the
 * composer keeps the text so the user verifies the thread before resending.
 */
export const COMMENT_POST_TIMEOUT_MS = 15_000;

/** Comments for a post, read directly from Supabase. */
export async function fetchComments(postId: string): Promise<CommentItem[]> {
  const { data, error } = await getSupabase().rpc("norfold_list_comments_client", {
    p_post_id: postId,
  });
  if (error) throw new ApiError(error.message, socialErrorStatus(error.code, error.message), error.code);
  return ((data ?? []) as ClientCommentRow[]).map(mapClientComment);
}

/**
 * Ordered attachment descriptor for the atomic comment-create RPC
 * `norfold_add_comment_with_attachments(p_post_id, p_body, p_parent_id,
 * p_attachments)` (migration 20261012020000_comment_attachments_parity).
 * Field names mirror the RPC's descriptor shape exactly: STORAGE picks carry
 * `storage_key` (a caller-owned `<uid>/…` key, never a URL); Klipy picks
 * carry `klipy_slug` (provider identity, never a URL) plus `klipy_kind`;
 * Media descriptors carry an `https://` `remote_url`; report references carry
 * only their target and position, never media/provenance fields (M2).
 * `display_order` is 1-based across both kinds in tray order.
 */
interface CommentMediaAttachmentDescriptor {
  kind: "photo" | "video" | "gif" | "sticker";
  display_order: number;
  storage_key?: string | null;
  klipy_slug?: string | null;
  klipy_kind?: "gifs" | "stickers" | null;
  remote_url: string;
  preview_url?: string | null;
  mime_type?: string | null;
  file_name?: string | null;
  file_size?: number | null;
  width?: number | null;
  height?: number | null;
}

export type CommentAttachmentDescriptor = CommentMediaAttachmentDescriptor | {
  kind: "report";
  display_order: number;
  report_post_id: string;
};

export async function addComment(
  postId: string,
  body: string,
  parentId?: string | null,
  attachments?: readonly CommentAttachmentDescriptor[] | null,
): Promise<CommentItem> {
  // Seam inputs only: operation + status code + attachment count/type.
  // The comment body never crosses the monitoring seam.
  const attachmentCount = attachments?.length ?? 0;
  const kinds = new Set((attachments ?? []).map((attachment) => attachment.kind));
  const attachmentKind =
    kinds.size === 0
      ? "none"
      : kinds.size === 1
        ? ([...kinds][0] ?? "none")
        : "mixed";
  // Atomic path (FB-AUD-02): comment + staged descriptors persist in one
  // transaction. A body-only call sends `[]`, which the RPC treats exactly
  // like the legacy single-row create — so the legacy
  // `norfold_add_comment_client` stays server-side for older clients but
  // this client no longer calls it. Timeout semantics unchanged: a hang
  // fails visibly and the composer keeps the text for manual retry.
  const { data, error } = await withTimeout(
    () =>
      Promise.resolve(
        getSupabase().rpc("norfold_add_comment_with_attachments", {
          p_post_id: postId,
          p_body: body,
          p_parent_id: parentId ?? null,
          p_attachments: attachments ?? [],
        }),
      ),
    COMMENT_POST_TIMEOUT_MS,
    "Comment post timed out",
  );
  if (error) {
    recordOperation({
      name: "social.comment",
      fields: {
        ok: false,
        code: String(socialErrorStatus(error.code, error.message)),
        attachmentCount,
        attachmentKind,
      },
    });
    throw new ApiError(error.message, socialErrorStatus(error.code, error.message), error.code);
  }
  const row = ((data ?? []) as ClientCommentRow[])[0];
  if (!row) {
    recordOperation({
      name: "social.comment",
      fields: { ok: false, code: "400", attachmentCount, attachmentKind },
    });
    throw new ApiError("Comment was not created", 400);
  }
  recordOperation({
    name: "social.comment",
    fields: { ok: true, attachmentCount, attachmentKind },
  });
  return mapClientComment(row);
}

export async function deleteComment(_postId: string, commentId: string): Promise<void> {
  const { error } = await getSupabase().rpc("norfold_delete_comment_client", {
    p_comment_id: commentId,
  });
  if (error) throw new ApiError(error.message, socialErrorStatus(error.code, error.message), error.code);
}

export interface ReactionResult {
  postId: string;
  likeCount: number;
  dislikeCount: number;
  /** Caller's own reaction (raw wire kind, W3.3: any valid kind, not just LIKE/DISLIKE). */
  myReaction: ReactionKind | null;
  /** Per-kind counts from the widened react RPC (W3.3); absent on legacy mocks. */
  reactionCounts?: ReactionSummary;
}

interface ClientReactionRow {
  post_id: string;
  like_count: number | null;
  dislike_count: number | null;
  my_reaction: string | null;
  reaction_counts?: unknown;
}

export async function reactToPost(
  postId: string,
  type: ReactionKind | null,
): Promise<ReactionResult> {
  // Seam inputs only: operation + status code + requested kind token.
  // `type` is the typed request kind (null = removal); no counts or text.
  const kind = type ?? "removed";
  // Posts accept the exclusive Like/Dislike pair; comments remain Like-only.
  // Historical LOVE/HELPFUL/SUPPORT/WOW kinds are rejected, not coerced.
  assertWritablePostReactionKind(type);
  const { data, error } = await getSupabase().rpc("norfold_react_client", {
    p_post_id: postId,
    p_type: type,
  });
  if (error) {
    recordOperation({
      name: "social.reaction",
      fields: { ok: false, code: String(socialErrorStatus(error.code, error.message)), kind },
    });
    throw new ApiError(error.message, socialErrorStatus(error.code, error.message), error.code);
  }
  const row = ((data ?? []) as ClientReactionRow[])[0];
  if (!row) {
    recordOperation({
      name: "social.reaction",
      fields: { ok: false, code: "400", kind },
    });
    throw new ApiError("Reaction was not saved", 400);
  }
  const reactionCounts =
    row.reaction_counts === undefined
      ? undefined
      : reactionSummaryFromRow({ reaction_counts: row.reaction_counts, my_reaction: row.my_reaction });
  recordOperation({ name: "social.reaction", fields: { ok: true, kind } });
  return {
    postId: row.post_id,
    likeCount: Number(row.like_count ?? 0),
    dislikeCount: Number(row.dislike_count ?? 0),
    myReaction: (row.my_reaction as ReactionKind | null) ?? null,
    ...(reactionCounts ? { reactionCounts } : {}),
  };
}

/*
 * There is no client writer for a report rating (D1 / O4): an
 * arbitrary score on a report was never backed by a confirmed relationship,
 * so the app stopped writing one. The server-side `norfold_rate_client` RPC
 * still exists and is frozen by the backend phase; only the client writer is
 * gone. Ratings that already exist stay readable through the post row and
 * `fetchSocialState` (the caller's own historical score).
 */

/** The caller's own reaction/rating for a post (reload hydration). */
export async function fetchSocialState(
  postId: string,
): Promise<{ myReaction: ReactionKind | null; myRating: number | null }> {
  const { data, error } = await getSupabase().rpc("norfold_post_social_state_client", {
    p_post_id: postId,
  });
  if (error) throw new ApiError(error.message, socialErrorStatus(error.code, error.message), error.code);
  const row = ((data ?? []) as { my_reaction: string | null; my_rating: number | null }[])[0];
  // L-CONSOLIDATE: the caller's reaction parses through the ONE row
  // aggregator, so a legacy LIKE hydrates as canonical LOVE (exactly like
  // the feed/detail row mapping) and an unknown wire value fails closed to
  // null instead of leaking through the cast.
  const summary = reactionSummaryFromRow({ my_reaction: row?.my_reaction });
  return {
    myReaction: summary?.myReaction ?? null,
    myRating: row?.my_rating == null ? null : Number(row.my_rating),
  };
}

/** The signed-in user's own posts, read directly from Supabase. */
export async function fetchMyPosts(): Promise<FeedPage> {
  const { data, error } = await getSupabase().auth.getUser();
  if (error || !data.user) throw new ApiError("Not authenticated", 401);
  const res = await getSupabase().rpc(CLIENT_FEED_RPC, {
    p_user_id: data.user.id,
    p_order: "desc",
    p_limit: PAGE_LIMIT + 1,
  });
  if (res.error) throw new ApiError(res.error.message, 400);
  return toFeedPage((res.data ?? []) as ClientPostRow[], true);
}

/**
 * Relevance-selected pool for on-device possible-matches: OPEN
 * opposite-type reports FOR A TARGET REPORT.
 *
 * THE SERVER DOES THE FILTERING. `norfold_match_candidates_v2` reads the
 * target from the visible view — so the client cannot lie about the target's
 * type to widen the pool — and EXCLUDES a candidate whose author the reader
 * is blocked with in its WHERE clause. Nothing about a block is projected
 * back to the client, so there is no client-side exclusion to run here and no
 * block copy on the candidate surface.
 *
 * The limit is the pool the reader keeps; the server clamps it to 1..80 as
 * well, and the client keeps its own cap so an over-long response can never
 * widen the pool.
 */
export async function fetchMatchCandidates(
  targetId: string,
  limit: number = MATCH_CANDIDATE_LIMIT,
): Promise<PostItem[]> {
  const boundedLimit = Number.isFinite(limit)
    ? Math.min(MATCH_CANDIDATE_LIMIT, Math.max(1, Math.floor(limit)))
    : MATCH_CANDIDATE_LIMIT;
  const { data, error } = await getSupabase().rpc("norfold_match_candidates_v2", {
    p_target_id: targetId,
    p_limit: boundedLimit,
  });
  if (error) throw new ApiError(error.message, 400);
  return ((data ?? []) as ClientPostRow[]).slice(0, boundedLimit).map(mapClientPost);
}

/**
 * Cooperative publish cancellation. The caller's lifetime may end (left the
 * screen, account replaced) while staging is still running; nothing is created
 * and the staged objects for this attempt are removed, while the caller's local
 * files and draft stay untouched for a retry.
 */
export async function publishReport(
  input: CreatePostInput,
  photo: File | null,
  traceId?: string,
  /** False once the calling form no longer exists. Checked before the create. */
  isCurrent?: () => boolean,
): Promise<string> {
  if (!photo) return createPost(input, traceId, isCurrent);
  const stored = await uploadImage(photo, traceId);
  if (isCurrent && !isCurrent()) {
    await removeStagedUpload(stored, traceId);
    throw new UploadCancelledError();
  }
  try {
    return await createPost({ ...input, attachmentKey: stored.id }, traceId, isCurrent);
  } catch (err) {
    if (!(err instanceof PublishOutcomeUncertainError)) await removeStagedUpload(stored, traceId);
    throw err;
  }
}

export interface PublishPhotosOptions {
  onProgress?: (progress: UploadProgress) => void;
  traceId?: string;
  /**
   * Publish cancel threaded from the report screen. It now reaches staging
   * (`uploadPhotos` → `uploadImage` → decode and the storage request), so an
   * abort stops waiting for a stalled upload instead of blocking until it
   * resolves, and it still covers the boundary AFTER the final photo stages but
   * BEFORE the create-post RPC runs (the point of no return). Either way an
   * abort cleans exactly this attempt's staged objects and never creates the
   * post row.
   */
  signal?: AbortSignal;
  /**
   * False once the calling form no longer exists. Checked at the pre-create
   * boundary so a completed upload never becomes an irreversible post after the
   * person left.
   */
  isCurrent?: () => boolean;
}

/**
 * Publish a report with 0–5 ordered photos.
 *
 * 0 photos (or a single photo via the legacy `publishReport` wrapper) keeps
 * the old RPC path so legacy readers/clients observe no change; ≥1 photo
 * here stages each image independently in order, then calls the versioned
 * multi-key RPC with the ordered staging ids. The RPC consumes staging rows
 * atomically server-side, so a failed publish can never leave a ghost post
 * (a post row without its images): on failure exactly this attempt's staged
 * objects are removed and the caller's local Files stay untouched for retry.
 */
export async function publishReportWithPhotos(
  input: CreatePostInput,
  photos: readonly File[],
  options: PublishPhotosOptions = {},
): Promise<string> {
  if (photos.length > MAX_REPORT_PHOTOS) {
    throw new PrepareError(
      "REPORT_LIMIT",
      `Reports hold up to ${MAX_REPORT_PHOTOS} photos in a fixed order. ` +
        "The extra photo was not published — remove one first and try again.",
    );
  }
  const isCurrent = () => !options.signal?.aborted && (options.isCurrent?.() ?? true);
  if (photos.length === 0) return createPost(input, options.traceId, isCurrent);
  diag("posts.publish.multi_start", {
    photoCount: photos.length,
  }, { traceId: options.traceId });
  const staged = await uploadPhotos([...photos], {
    onProgress: options.onProgress,
    traceId: options.traceId,
    // Threaded into staging, not just the post-staging gate: a cancel during a
    // stalled upload must stop waiting now, not after the last photo lands.
    signal: options.signal,
  });
  if (options.signal?.aborted || (options.isCurrent && !options.isCurrent())) {
    await removeStagedUploads(staged, options.traceId);
    throw new UploadCancelledError();
  }
  try {
    const postId = await createPostMulti(
      { ...input, attachmentKeys: staged.map((s) => s.id) },
      options.traceId,
      isCurrent,
    );
    diag("posts.publish.multi_success", {
      postId,
      photoCount: staged.length,
    }, { traceId: options.traceId });
    return postId;
  } catch (err) {
    if (!(err instanceof PublishOutcomeUncertainError)) await removeStagedUploads(staged, options.traceId);
    throw err;
  }
}

/**
 * Publish a report with ordered attachments: photos first, then documents.
 *
 * A photo-only form delegates to the existing multi-photo path, so the old
 * behaviour and its diagnostics are untouched. A document-only form (or any
 * form with both kinds) stages through the shared five-attachment budget and
 * binds every staging id in one `norfold_create_post_client_multi` call. The
 * RPC consumes the staging rows atomically; on failure exactly this attempt's
 * objects are removed and the local Files stay for retry.
 */
export async function publishReportWithAttachments(
  input: CreatePostInput,
  photos: readonly File[],
  documents: readonly File[],
  options: PublishPhotosOptions = {},
): Promise<string> {
  if (photos.length + documents.length > MAX_REPORT_ATTACHMENTS) {
    throw new ApiError(`Reports hold up to ${MAX_REPORT_ATTACHMENTS} attachments.`, 400);
  }
  if (documents.length === 0) return publishReportWithPhotos(input, photos, options);

  const isCurrent = () => !options.signal?.aborted && (options.isCurrent?.() ?? true);
  diag("posts.publish.attachments_start", {
    photoCount: photos.length,
    documentCount: documents.length,
  }, { traceId: options.traceId });
  const staged = await uploadAttachments(photos, documents, {
    onProgress: options.onProgress,
    traceId: options.traceId,
    signal: options.signal,
  });
  if (options.signal?.aborted || (options.isCurrent && !options.isCurrent())) {
    await removeStagedUploads(staged, options.traceId);
    throw new UploadCancelledError();
  }
  try {
    const postId = await createPostMulti(
      { ...input, attachmentKeys: staged.map((entry) => entry.id) },
      options.traceId,
      isCurrent,
    );
    diag("posts.publish.attachments_success", {
      postId,
      attachmentCount: staged.length,
    }, { traceId: options.traceId });
    return postId;
  } catch (err) {
    if (!(err instanceof PublishOutcomeUncertainError)) await removeStagedUploads(staged, options.traceId);
    throw err;
  }
}

/**
 * Remove one attachment from the caller's own report.
 *
 * This is the narrow write path for the editor. The server checks ownership,
 * deletes exactly that row, and the existing AFTER DELETE trigger queues the
 * exact storage key for the media-cleanup worker. No public URL or raw storage
 * permission is involved.
 */
export async function removePostAttachment(
  postId: string,
  attachmentId: string,
  traceId?: string,
): Promise<void> {
  const start = Date.now();
  const { error } = await getSupabase().rpc("norfold_remove_post_attachment_client", {
    p_post_id: postId,
    p_attachment_id: attachmentId,
  });
  if (error) {
    diag("posts.attachment.remove.error", {
      rpc: "norfold_remove_post_attachment_client",
      code: error.code,
      message: error.message,
      ms: Date.now() - start,
    }, { traceId });
    const status =
      error.code === "28000" || /^PGRST30[1-3]$/.test(error.code ?? "")
        ? 401
        : error.code === "42501"
          ? 403
          : error.code === "22023"
            ? 400
            : 500;
    throw new ApiError(error.message, status, error.code);
  }
  diag("posts.attachment.remove.success", {
    attachmentId,
    ms: Date.now() - start,
  }, { traceId });
}
