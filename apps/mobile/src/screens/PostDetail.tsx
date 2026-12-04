import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useParams } from "react-router";
import { motion } from "framer-motion";
import { CalendarDays, CircleCheck, CornerDownRight, ExternalLink, MapPin, Pencil, Star, X } from "lucide-react";
import type { CommentItem, PostItem, PostStatus, ReactionCounts, ReactionKind, ReactionSummary } from "@norfold/shared";
import { OWNER_SELECTABLE_STATUSES } from "@norfold/shared";
import { useAuth } from "../auth";
import { BackButton } from "../components/BackButton";
import { useHoverLabel } from "../components/HoverLabel";
import { CommentIdentityHeader } from "../components/CommentIdentityHeader";
import { CommentMediaPreview } from "../components/CommentMediaPreview";
import { Button } from "../components/Button";
import { Segmented, statusLabel } from "../components/Segmented";
import { YouTubeEmbed } from "../components/YouTubeEmbed";
import { InteractiveLocationMap } from "../components/InteractiveLocationMap";
import { EmptyState } from "../components/PostCard";
import { CommentSkeleton, DetailSkeleton } from "../components/uiPrimitives";
import { PostIdentityHeader, PostStatusTitle, PostFacts, PostInsightsMetric } from "../components/PostAnatomy";
import { DetailHeroGallery } from "../components/detail/DetailHeroGallery";
import { ReportDocumentsSection } from "../components/ReportDocumentsSection";
import { MediaViewer } from "../components/MediaViewer";
import { MarkdownView } from "../components/MarkdownView";
import "../components/expressiveText.css";
import { PostDescription } from "../components/PostDescription";
import { BlockedByViewerShield } from "../components/BlockedByViewerShield";
import { ReportReferenceCard } from "../components/ReportReferenceCard";
import { ReportPreviewProvider } from "../components/CommentReportPreviews";
import { CommentComposer } from "../components/CommentComposer";
import { ReactionGlyph } from "../components/ReactionGlyph";
import { commentMediaProvenance, parseCommentBody } from "../services/commentBodyMedia";
import { ReportShareButton } from "../components/ReportShareButton";
import { ReportSharingSettings } from "../components/ReportSharingSettings";
import { ReportOverflow } from "../components/ReportOverflow";
import { CommentSafetyMenu } from "../components/CommentSafetyMenu";
import { RecoverySheet } from "../components/RecoverySheet";
import { ConfirmDialog, AdaptiveTaskSurface } from "../components/AdaptiveTaskSurface";
import { PostActionRow } from "../components/PostActionRow";
import { ReportViewerLayout } from "../components/ReportViewerLayout";
import { useViewportWidth } from "../components/responsive";
import { ReportMatches } from "../components/ReportMatches";
import { announce, announceQuietly } from "../components/LiveRegion";
import { listItemVariants, motionDurations, shouldReduceMotion } from "../components/uiMotion";
import { friendlyError } from "../utils/friendlyErrors";
import { isEmojiOnly } from "../utils/emoji";
import { recordLoadTiming } from "../utils/loadTiming";
import { openInMaps } from "../utils/location";
import { formatEventDate } from "../utils/dates";
import {
  addComment,
  deleteComment,
  fetchComments,
  fetchPost,
  fetchSocialState,
  reactToPost,
  updatePostStatus,
  type CommentAttachmentDescriptor,
} from "../services/posts";
import { seedSummaryFromItem } from "../services/feedReactions";
import { recordReportView } from "../services/reportViews";
import {
  applyCountDeltas,
  likeState,
  nextLikeReaction,
  nextReaction,
  reactionCountsFromJson,
  reactionMoveDeltas,
  reactionSummaryFromCounts,
  setCommentReaction,
} from "../services/reactions";
import {
  joinPostRoom,
  leavePostRoom,
  onRealtime,
} from "../services/realtime";

/** Comments shown before "View all N comments" expands the list. */
const COMMENTS_PREVIEW_COUNT = 5;
/** Replies visible per thread before "View N more replies" (W3 inline threads). */
const COMMENT_FIRST_REPLIES = 2;
/** Incremental replies revealed per "View N more replies" tap (W3). */
const COMMENT_REPLIES_INCREMENT = 5;
/** Visual indent cap: deeper logical levels render flat with an @reply target. */
const COMMENT_MAX_VISUAL_DEPTH = 2;

function scrollToSection(id: string, focusOnly = false) {
  const el = document.getElementById(id);
  if (!el) return;
  // Override-aware (not OS-only): the persisted appearance Reduce Motion
  // setting layers on top of prefers-reduced-motion — see shouldReduceMotion.
  const reduced = shouldReduceMotion();
  el.focus({ preventScroll: true });
  if (!focusOnly) el.scrollIntoView?.({ behavior: reduced ? "instant" : "smooth", block: "start" });
}

/**
 * C2 per-comment Like control (§2 — reactions are Like-only).
 *
 * One tap toggles the caller's Like (`LIKE`/null through the real comment RPC),
 * the count is the comment's positive-reaction total, and the thumb is filled
 * for the caller's own Like. There is no tray, no chevron picker and no
 * long-press. Writes go through the parent's `onToggle`; failures revert there
 * and surface through the page's existing inline actionError + announce
 * pattern, so a failed Like is never silent.
 */
function CommentLikeButton({
  comment,
  summary,
  pending,
  onToggle,
}: {
  comment: CommentItem;
  summary: ReactionSummary;
  pending: boolean;
  onToggle: () => void;
}) {
  const state = likeState(summary);
  const label = `${state.mine ? "Liked" : "Like this comment"}, ${state.count} ${state.count === 1 ? "like" : "likes"}`;
  const mainId = `detail-comment-like-${comment.id}`;

  return (
    <button
      type="button"
      id={mainId}
      data-testid={`comment-react-${comment.id}`}
      aria-pressed={state.mine}
      aria-label={label}
      disabled={pending}
      aria-busy={pending}
      onClick={onToggle}
      className={`inline-flex min-h-[48px] min-w-[48px] items-center justify-center gap-1 rounded-full px-1.5 text-xs font-medium ${state.mine ? "text-primary" : "text-on-surface-variant"}`}
    >
      <ReactionGlyph kind="LIKE" mine={state.mine} size={18} />
      <span>{state.mine ? "Liked" : "Like"}</span>
      {state.count > 0 && <span aria-hidden className="tabular-nums">{state.count}</span>}
    </button>
  );
}

export function PostDetail({ contextual = false }: { contextual?: boolean } = {}) {
  const { id = "" } = useParams();
  const recordedViewId = useRef<string | null>(null);
  const { hoverLabel } = useHoverLabel();
  useEffect(() => {
    if (!id || recordedViewId.current === id) return;
    recordedViewId.current = id;
    void recordReportView(id).catch(() => {});
  }, [id]);
  const { hash, search, key: locationKey } = useLocation();
  const navigate = useNavigate();
  const requestedComment = new URLSearchParams(search).get("comment");
  const linkedComment = requestedComment && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestedComment) ? requestedComment : null;
  const replyRequested = new URLSearchParams(search).get("reply") === "1";
  const focusedLink = useRef<string | null>(null);
  const composerAnchorRef = useRef<HTMLDivElement | null>(null);
  const { user } = useAuth();
  const [post, setPost] = useState<PostItem | null>(null);
  const viewerRevealKey = `${user?.id ?? "guest"}:${id}`;
  const [viewerReveal, setViewerReveal] = useState<{ key: string; revealed: boolean }>({ key: viewerRevealKey, revealed: false });
  if (viewerReveal.key !== viewerRevealKey) setViewerReveal({ key: viewerRevealKey, revealed: false });
  const [comments, setComments] = useState<CommentItem[]>([]);
  // W3.3: the caller's reaction is any valid kind (LIKE/DISLIKE-era wire plus
  // canonical LOVE/HELPFUL/SUPPORT/WOW). LIKE reads as LOVE for display.
  const [myReaction, setMyReaction] = useState<ReactionKind | null>(null);
  // The viewer's own report rating is read-only (D1): no new score is written.
  const [myRating, setMyRating] = useState<number | null>(null);
  /**
   * Mention sources (W3.2): unique comment authors on this post rank first,
   * the report owner second, server prefix-search last (inside the
   * autocomplete). No reply-body prefill — parentId stays the reply relation.
   * Above the `if (!post)` guard: hooks must stay unconditional.
   */
  const mentionParticipants = useMemo(() => {
    const seen = new Set<string>();
    const out: { username: string; displayName?: string | null; avatarUrl?: string | null }[] = [];
    for (const c of comments) {
      const key = c.author.username.toLowerCase();
      if (!c.author.username || seen.has(key)) continue;
      seen.add(key);
      out.push({
        username: c.author.username,
        displayName: c.author.displayName ?? null,
        avatarUrl: c.author.avatarUrl ?? null,
      });
    }
    return out;
  }, [comments]);
  // Post shell state: the article renders as soon as the post resolves.
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [postNotFound, setPostNotFound] = useState(false);
  // Independent secondary states: comments/social hydrate on their own and
  // never block the post shell.
  const [commentsLoading, setCommentsLoading] = useState(true);
  const [commentsError, setCommentsError] = useState<string | null>(null);
  // Bumped on every applied list read: the report-preview map is dropped on a
  // refetch, so a resolved preview never outlives the list that produced it.
  const [commentsEpoch, setCommentsEpoch] = useState(0);
  const [socialLoading, setSocialLoading] = useState(true);
  const [socialError, setSocialError] = useState<string | null>(null);
  // Mutation failures stay inline + announce; they never own the page.
  const [actionError, setActionError] = useState<string | null>(null);
  const [recoveryPost, setRecoveryPost] = useState<PostItem | null>(null);
  /**
   * Narrow windows move the conversation out of the report into its own
   * floating surface. The 900px boundary is the same one the report CSS uses,
   * so the DOM and the layout cannot disagree about which composition is live.
   */
  const wideViewport = useViewportWidth() > 900;
  const [commentsOpen, setCommentsOpen] = useState(false);
  // The comment action and a first keystroke both hand the caret to the
  // composer; the signals are counters so repeated requests stay distinct.
  const [composerFocus, setComposerFocus] = useState(0);
  const [composerTyping, setComposerTyping] = useState<{ char: string; nonce: number } | null>(null);
  const composerTypingSeq = useRef(0);

  // This route component is reused for in-place report navigation. A new
  // report (or a new type/owner for the same id) or a new account is a new
  // recovery boundary: close the old sheet and invalidate its pending write.
  useEffect(() => {
    setRecoveryPost(null);
  }, [id, post?.id, post?.type, post?.userId, user?.id]);

  // The comment surface belongs to one report. Replacing the report in place,
  // opening another one, or crossing the split so the conversation is inline
  // again closes it instead of leaving a stale thread over a different report.
  //
  // The report's own first arrival is not a replacement. Its effects run after
  // the report has already painted, when the action row is on screen and
  // tappable, so resetting the surface there closed the very tap that opened it
  // and that tap was gone for good. Only an identity the reader could not have
  // tapped against — another route, another report, another composition —
  // closes it now.
  const surfaceOwner = useRef({ route: id, report: post?.id, split: wideViewport });
  useEffect(() => {
    const previous = surfaceOwner.current;
    surfaceOwner.current = { route: id, report: post?.id, split: wideViewport };
    const replaced = previous.report !== undefined && previous.report !== post?.id;
    if (replaced || previous.route !== id || previous.split !== wideViewport) setCommentsOpen(false);
  }, [id, post?.id, wideViewport]);

  // Typing on an open report belongs to its comment field, never to search:
  // the conversation is already on screen and the reader's intent is to reply.
  // Capture phase, so the shell's type-to-search never sees the key.
  useEffect(() => {
    if (!contextual) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.key === "Process") return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key.length !== 1 || event.key === " ") return;
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      // A menu, picker or true modal owns the next keystroke.
      if (document.querySelector('[role="menu"], [role="listbox"], [aria-modal="true"]')) return;
      const field = document.querySelector<HTMLTextAreaElement>('[data-testid="comment-input"]');
      const hiddenField = !field || field.offsetParent === null;
      // On a phone the conversation is a sheet; the first keystroke opens it
      // and becomes the first character, so the reader never has to find the
      // comment box with the keyboard hidden behind the phone's own panel.
      if (hiddenField && wideViewport) return;
      event.preventDefault();
      event.stopPropagation();
      if (hiddenField) setCommentsOpen(true);
      composerTypingSeq.current += 1;
      setComposerTyping({ char: event.key, nonce: composerTypingSeq.current });
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [contextual, wideViewport]);

  // W3.3 multi-kind reaction UI state. The post summary override holds
  // server-truth counts/total once a write or realtime event delivers them;
  // otherwise the seeded summary (legacy buckets + own canonical kind) is
  // derived at render. Comment overrides are keyed by comment id and take
  // precedence over the fetched CommentItem.reactionSummary.
  const [postCountsOverride, setPostCountsOverride] = useState<{
    postId: string;
    counts: ReactionCounts;
    total: number;
  } | null>(null);
  const [commentSummaries, setCommentSummaries] = useState<Record<string, ReactionSummary>>({});
  const [commentPending, setCommentPending] = useState<Record<string, boolean>>({});

  // Redesign UI state: collapsed description, lazy map/video, comment paging,
  // and the fullscreen lightbox position.
  const [mapOpen, setMapOpen] = useState(false);
  const [videoOpen, setVideoOpen] = useState(false);
  const [commentsExpanded, setCommentsExpanded] = useState(false);
  const [replyTo, setReplyTo] = useState<CommentItem | null>(null);
  // W3 inline threads: per-thread visible-reply counts keyed by comment id.
  // Absent = COMMENT_FIRST_REPLIES (collapsed to the first replies).
  const [threadCounts, setThreadCounts] = useState<Record<string, number>>({});
  // Briefly highlights the jump target of an @reply-to tap (same pattern as
  // the linked-comment highlight below — focus ring, no navigation).
  const [flashComment, setFlashComment] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<number | null>(null);
  const [commentPhoto, setCommentPhoto] = useState<{ id: string; photoId: string; blocked: boolean } | null>(null);

  // Sequence tokens for latest-request-wins mutation sequencing
  const reactionSeq = useRef(0);
  const statusSeq = useRef(0);
  // Mutation identity: this instance is reused across in-place post
  // navigation (the route carries no key) and across account switches, so a
  // late mutation callback must confirm it still owns the viewed post and
  // account before writing state — otherwise it patches the wrong screen.
  const viewedPostIdRef = useRef(id);
  viewedPostIdRef.current = id;
  const viewerIdRef = useRef<string | undefined>(user?.id);
  viewerIdRef.current = user?.id;
  // Sequence guards only protect response application. Synchronous locks
  // also prevent competing server writes before React flushes disabled UI.
  const reactionPendingRef = useRef(false);
  const [reactionPending, setReactionPending] = useState(false);
  // Generation guard: only the current post id / reload may apply results.
  const loadGen = useRef(0);
  // Per-section retry tokens: retries reuse the same generation, so each
  // comments/social request carries its own latest-request-wins sequence.
  const commentsSeq = useRef(0);
  const socialSeq = useRef(0);
  const postPresentRef = useRef(false);
  // Track in-flight mutations to disable owner controls
  const [statusPending, setStatusPending] = useState(false);
  // Destructive owner/moderator actions ask through the canonical dialog.
  // Each pending intent CAPTURES the report and account it was asked about: the
  // contextual modal reuses this component for another report in place, so a
  // bare boolean could confirm a different report than the one on screen.
  const [confirmingClose, setConfirmingClose] = useState<{ postId: string; userId: string } | null>(null);
  const [pendingCommentDelete, setPendingCommentDelete] = useState<{ postId: string; commentId: string } | null>(null);
  // Latest comments for realtime comment-reaction patches (the effect below
  // only depends on [id, load], so it reads through this ref).
  const commentsRef = useRef<CommentItem[]>([]);
  commentsRef.current = comments;
  // Comment deletions the server confirmed. A list refetch can race the write
  // (focus/visibility refresh, realtime invalidation, the post-delete
  // reconcile), and a list that has not observed the delete yet would put the
  // comment back on screen. Retain IDs for this account/post screen lifetime:
  // a clean read does not guarantee later reads are fresh. This assumes deleted
  // comment IDs are not reused or restored; the authorization boundary resets it.
  const deletedComments = useRef<{ postId: string; ids: Set<string> }>({
    postId: "",
    ids: new Set<string>(),
  });

  // A new account/report is a new authorization boundary, not a reload of the
  // old list. Clear private content before paint and fence every outstanding
  // response (including requests that finish during unmount).
  useLayoutEffect(() => {
    ++loadGen.current; ++commentsSeq.current; ++socialSeq.current;
    deletedComments.current = { postId: id, ids: new Set<string>() };
    setComments([]); setReplyTo(null); setCommentSummaries({}); setCommentPending({});
    setCommentsLoading(true); setCommentsError(null);
    setMyReaction(null); setMyRating(null); setPostCountsOverride(null);
    setLightbox(null); setCommentPhoto(null); setPost(null); setLoading(true); postPresentRef.current = false;
    // A pending destructive intent belongs to the report/account it was asked
    // about; a replacement must never inherit an armed confirmation.
    setConfirmingClose(null); setPendingCommentDelete(null);
    return () => { ++loadGen.current; ++commentsSeq.current; ++socialSeq.current; };
  }, [id, user?.id]);

  const loadPost = useCallback(
    async (gen: number) => {
      const startedAt = Date.now();
      try {
        const p = await fetchPost(id);
        recordLoadTiming("post", Date.now() - startedAt);
        if (loadGen.current !== gen) return;
        postPresentRef.current = true;
        setError(null);
        setPostCountsOverride(null);
        setPost(p);
      } catch (err) {
        recordLoadTiming("post", Date.now() - startedAt);
        if (loadGen.current !== gen) return;
        const friendly = friendlyError(err);
        setPostNotFound(friendly.code === "NOT_FOUND");
        setError(friendly.message);
      } finally {
        if (loadGen.current === gen) setLoading(false);
      }
    },
    [id, user?.id],
  );

  const loadComments = useCallback(
    async (gen: number, seq: number) => {
      const startedAt = Date.now();
      try {
        const cs = await fetchComments(id);
        recordLoadTiming("comments", Date.now() - startedAt);
        if (loadGen.current !== gen || commentsSeq.current !== seq) return;
        // Drop rows whose deletion this screen already confirmed, even if a
        // previous response omitted them and this response is older.
        const tracked = deletedComments.current;
        if (tracked.postId !== id) {
          tracked.postId = id;
          tracked.ids.clear();
        }
        const visible = tracked.ids.size ? cs.filter((c) => !tracked.ids.has(c.id)) : cs;
        setCommentsError(null);
        setComments(visible);
        setCommentSummaries({});
        setReplyTo((prev) => prev ? visible.find(c => c.id === prev.id) ?? null : null);
        setCommentsEpoch((n) => n + 1);
      } catch (err) {
        recordLoadTiming("comments", Date.now() - startedAt);
        if (loadGen.current !== gen || commentsSeq.current !== seq) return;
        setCommentsError(friendlyError(err).message);
      } finally {
        if (loadGen.current === gen && commentsSeq.current === seq) setCommentsLoading(false);
      }
    },
    [id, user?.id],
  );

  const loadSocial = useCallback(
    async (gen: number, seq: number) => {
      const startedAt = Date.now();
      try {
        const social = await fetchSocialState(id);
        recordLoadTiming("social", Date.now() - startedAt);
        if (loadGen.current !== gen || socialSeq.current !== seq) return;
        setSocialError(null);
        setMyReaction(social.myReaction);
        setMyRating(social.myRating);
      } catch (err) {
        recordLoadTiming("social", Date.now() - startedAt);
        if (loadGen.current !== gen || socialSeq.current !== seq) return;
        setSocialError(friendlyError(err).message);
      } finally {
        if (loadGen.current === gen && socialSeq.current === seq) setSocialLoading(false);
      }
    },
    [id, user?.id],
  );

  // Start post/comments/social in parallel; each section reconciles on its
  // own generation-guarded resolution so the post never waits on the
  // secondaries. A reload with a visible post keeps it on screen.
  const load = useCallback(async () => {
    const gen = ++loadGen.current;
    const cSeq = ++commentsSeq.current;
    const sSeq = ++socialSeq.current;
    if (!postPresentRef.current) setLoading(true);
    setCommentsLoading(true);
    setSocialLoading(true);
    setError(null);
    setCommentsError(null);
    setSocialError(null);
    void loadPost(gen);
    void loadComments(gen, cSeq);
    void loadSocial(gen, sSeq);
  }, [loadPost, loadComments, loadSocial]);

  const retryComments = useCallback(() => {
    const gen = loadGen.current;
    const seq = ++commentsSeq.current;
    setCommentsLoading(true);
    setCommentsError(null);
    void loadComments(gen, seq);
  }, [loadComments]);

  const reconcileComments = useCallback((conceal = true) => {
    const seq = ++commentsSeq.current;
    if (conceal) {
      // An invalidation names no child by design. Until an authorized list
      // arrives, none of the previous media is verified, so the body/media is
      // dropped from paint. The CHOSEN REPLY TARGET is not discarded here:
      // another account's ordinary activity (a like, a new comment) must never
      // destroy the user's draft context. loadComments re-points it to the
      // refetched row and clears it only when that row is genuinely gone.
      setComments([]); setCommentPhoto(null); commentsRef.current = []; setCommentSummaries({}); setCommentsLoading(true);
    }
    setCommentsError(null);
    return loadComments(loadGen.current, seq);
  }, [loadComments]);

  useEffect(() => {
    const refresh = () => { if (document.visibilityState !== "hidden") void reconcileComments(false); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => { window.removeEventListener("focus", refresh); document.removeEventListener("visibilitychange", refresh); };
  }, [reconcileComments]);

  const retrySocial = useCallback(() => {
    const gen = loadGen.current;
    const seq = ++socialSeq.current;
    setSocialLoading(true);
    setSocialError(null);
    void loadSocial(gen, seq);
  }, [loadSocial]);

  useEffect(() => {
    void load();
  }, [load]);

  // A feed Comments shortcut targets the existing section once the shell is
  // mounted. Retry/social/realtime hydration must not keep stealing focus.
  useEffect(() => {
    if (loading || post?.id !== id) return;
    // The compact composition keeps the conversation in its own surface: a
    // link to the thread opens that surface instead of scrolling to a node
    // that is not in the report.
    if (contextual && !wideViewport && (hash === "#detail-comments" || linkedComment)) {
      setCommentsOpen(true);
      if (!linkedComment) return;
    }
    if (!["#detail-comments", "#detail-activity", "#detail-manage", "#detail-matches"].includes(hash)) return;
    if (linkedComment && commentsLoading) return;
    const focusKey = `${id}:${locationKey}:${hash}:${linkedComment ?? ""}`;
    if (focusedLink.current === focusKey) return;
    const frame = requestAnimationFrame(() => {
      focusedLink.current = focusKey;
      const target = linkedComment && comments.some(c => c.id === linkedComment)
        ? `detail-comment-${linkedComment}` : hash.slice(1);
      scrollToSection(target, contextual && wideViewport && target === "detail-activity");
    });
    return () => cancelAnimationFrame(frame);
  }, [loading, post?.id, id, hash, locationKey, linkedComment, commentsLoading, comments, contextual, wideViewport]);

  // A notification's Reply action opens the report with `reply=1`: put the
  // caret in the comment field once the thread and composer are mounted.
  useEffect(() => {
    if (!replyRequested || loading || !post || commentsLoading) return;
    const focusKey = `${id}:${locationKey}:reply`;
    if (focusedLink.current === focusKey) return;
    const frame = requestAnimationFrame(() => {
      focusedLink.current = focusKey;
      const field = composerAnchorRef.current?.querySelector<HTMLTextAreaElement>('[data-testid="comment-input"]');
      if (!field) return;
      field.focus({ preventScroll: true });
      field.scrollIntoView?.({ block: "center", behavior: "smooth" });
    });
    return () => cancelAnimationFrame(frame);
  }, [replyRequested, loading, post, commentsLoading, id, locationKey]);

  // Live updates while viewing this post (no refresh).
  useEffect(() => {
    joinPostRoom(id);
    const invalidate = (payload: Record<string, unknown>) => {
      if (payload.postId !== undefined && payload.postId !== id) return;
      if (payload.userId !== undefined && payload.userId !== user?.id) return;
      // Only a moderation/deletion/update signal may conceal the list. An
      // INSERT, a reaction and any unknown/missing op are quiet refetches: they
      // keep the visible conversation and the user's chosen reply target.
      const op = String(payload.op ?? "").toUpperCase();
      void reconcileComments(op === "MODERATION" || op === "DELETE" || op === "UPDATE");
    };
    const offs = [
      onRealtime("comment:invalidate", invalidate),
      onRealtime("reaction:invalidate", invalidate),
      onRealtime("reaction:changed", (payload) => {
        const p = payload as {
          postId: string;
          likeCount?: number;
          dislikeCount?: number;
          reactionCounts?: unknown;
          commentId?: string;
        };
        if (p.postId !== id) return;
        // Older servers must not reintroduce child counts/identity into local
        // state. Even this compatibility signal goes through authorized reads.
        if (typeof p.commentId === "string") {
          void reconcileComments(false);
          return;
        }
        setPost((prev) =>
          prev
            ? {
                ...prev,
                likeCount: p.likeCount ?? prev.likeCount,
                dislikeCount: p.dislikeCount ?? prev.dislikeCount,
              }
            : prev,
        );
        if (p.reactionCounts !== undefined) {
          const summary = reactionSummaryFromCounts(reactionCountsFromJson(p.reactionCounts), null);
          setPostCountsOverride({ postId: p.postId, counts: summary.counts, total: summary.total });
        }
      }),
      onRealtime("rating:changed", (payload) => {
        const p = payload as { postId: string; ratingAvg: number | null; ratingCount: number };
        if (p.postId !== id) return;
        setPost((prev) => (prev ? { ...prev, ratingAvg: p.ratingAvg, ratingCount: p.ratingCount } : prev));
      }),
      onRealtime("post:updated", (payload) => {
        const p = payload as { postId: string };
        if (p.postId === id) void load();
      }),
      onRealtime("post:deleted", (payload) => {
        if (payload.postId !== id) return;
        ++loadGen.current; ++commentsSeq.current; ++socialSeq.current;
        postPresentRef.current = false;
        setPost(null); setComments([]); setPostCountsOverride(null);
        setLoading(false); setPostNotFound(true); setError("This post is no longer available.");
      }),
    ];
    return () => {
      leavePostRoom(id);
      offs.forEach((off) => off());
    };
  }, [id, user?.id, load, reconcileComments]);

  // W3 inline threads: ancestor chain of the ?comment= deep link. Derived
  // (not state) so a linked reply inside a collapsed branch auto-expands on
  // the same render that reveals it — no effect ordering with the focus
  // scroll below. parentId stays the true relation; this only forces
  // visibility for the linked chain.
  const linkedAncestors = useMemo(() => {
    const chain = new Set<string>();
    if (!linkedComment) return chain;
    const byId = new Map(comments.map((c) => [c.id, c]));
    let cur = byId.get(linkedComment);
    while (cur?.parentId) {
      if (!byId.has(cur.parentId) || chain.has(cur.parentId)) break;
      chain.add(cur.parentId);
      cur = byId.get(cur.parentId);
    }
    return chain;
  }, [linkedComment, comments]);

  // W3 inline threads: drop per-thread expand counts for comments that are
  // gone (local cascade delete or realtime comment:deleted) so re-added
  // same-id threads render collapsed again. Live threads are untouched
  // (unchanged object identity bails out of a re-render).
  useEffect(() => {
    const live = new Set(comments.map((c) => c.id));
    setThreadCounts((prev) => {
      let pruned: Record<string, number> | null = null;
      for (const key of Object.keys(prev)) {
        if (!live.has(key)) {
          if (!pruned) pruned = { ...prev };
          delete pruned[key];
        }
      }
      return pruned ?? prev;
    });
  }, [comments]);

  /**
   * The composer lives at the END of the thread, so a reply tap has to bring
   * it into view — otherwise the reader taps "Reply" on a comment near the top
   * and the write bar stays off-screen below the fold.
   *
   * Above the `if (!post)` guard: hooks must stay unconditional.
   */
  useEffect(() => {
    if (!replyTo) return;
    const el = composerAnchorRef.current;
    if (!el) return;
    if (typeof el.scrollIntoView !== "function") return;
    const reduced = shouldReduceMotion();
    el.scrollIntoView({ behavior: reduced ? "instant" : "smooth", block: "end" });
  }, [replyTo]);

  // Stable skeleton holds the hero/body shape so resolving content never
  // reflows; the sticky escape bar stays mounted underneath via the shell.
  if (loading) return <DetailSkeleton />;
  if (error && !post) return <EmptyState title={postNotFound ? "Post unavailable" : "Could not load post"} subtitle={error} action={postNotFound ? undefined : { label: "Try again", onPress: () => void load() }} />;
  if (!post) return null;

  const current = post;
  const isOwner = user?.id === current.author.id;
  // The sheet reads the live viewed report when it is still the same report,
  // so a same-id type/owner replacement is visible to its own eligibility
  // check instead of being masked by the snapshot that opened it.
  const recoveryTarget =
    recoveryPost && post && post.id === recoveryPost.id ? post : recoveryPost;

  /**
   * True when a mutation started for `snap` may no longer write: the viewer
   * has navigated to another post or switched accounts since. Pending flags
   * still clear in `finally` — only state writes and error display are gated.
   */
  function isStaleMutation(snap: { postId: string; viewer: string | undefined }): boolean {
    return viewedPostIdRef.current !== snap.postId || viewerIdRef.current !== snap.viewer;
  }

  // The Like control's state (§2): the count is the target's
  // positive-reaction total and "mine" is whether the caller holds one. Server
  // truth wins once a write or realtime event delivers counts; otherwise the
  // detail fetch's own row mapping (`reactionSummaryFromRow`, L-CONSOLIDATE)
  // seeds it, or the legacy like/dislike buckets for older backends. The
  // caller's own reaction always comes from state, never from the row.
  const postSummary: ReactionSummary =
    postCountsOverride !== null && postCountsOverride.postId === current.id
      ? { counts: postCountsOverride.counts, total: postCountsOverride.total, myReaction }
      : current.reactionSummary
        ? { counts: current.reactionSummary.counts, total: current.reactionSummary.total, myReaction }
        : seedSummaryFromItem(current.likeCount, current.dislikeCount, myReaction);
  const postLike = likeState(postSummary);
  const postLikeLabel = `Like, ${postLike.count} ${postLike.count === 1 ? "like" : "likes"}`;
  const postDislikeCount = postSummary.counts.DISLIKE ?? 0;
  const postDislikeLabel = `Dislike, ${postDislikeCount} ${postDislikeCount === 1 ? "dislike" : "dislikes"}`;

  async function applyReaction(next: ReactionKind | null) {
    if (reactionPendingRef.current) return;
    reactionPendingRef.current = true;
    setReactionPending(true);
    const prev = myReaction;
    const snap = { postId: current.id, viewer: user?.id };
    // Optimistic update: the caller's own reaction AND the per-kind counts move
    // with the tap (the Like control's number is derived from those counts), so
    // the number never lags the heart. Server truth replaces both on success.
    const optimisticCounts = applyCountDeltas(postSummary.counts, reactionMoveDeltas(prev, next));
    setMyReaction(next);
    setPostCountsOverride({
      postId: current.id,
      counts: optimisticCounts,
      total: Object.values(optimisticCounts).reduce<number>((sum, n) => sum + (n ?? 0), 0),
    });
    // Increment sequence token - only the latest request's response will be applied
    const seq = ++reactionSeq.current;
    try {
      const res = await reactToPost(current.id, next);
      // Only apply if this is still the latest request for the same post/account
      if (reactionSeq.current === seq && !isStaleMutation(snap)) {
        setPost((prevPost) =>
          prevPost ? { ...prevPost, likeCount: res.likeCount, dislikeCount: res.dislikeCount } : prevPost,
        );
        // The RPC returns server-truth per-kind counts; keep them so the Like
        // control reads exact counts without a refetch.
        const settled = res.reactionCounts ?? seedSummaryFromItem(res.likeCount, res.dislikeCount, res.myReaction);
        setPostCountsOverride({ postId: res.postId, counts: settled.counts, total: settled.total });
        const likes = likeState(settled).count;
        const dislikes = settled.counts.DISLIKE ?? 0;
        announceQuietly(`${likes} ${likes === 1 ? "like" : "likes"}, ${dislikes} ${dislikes === 1 ? "dislike" : "dislikes"}.`);
      }
    } catch (e) {
      // Only rollback if this is still the latest request; failures stay
      // inline and never blow away the page.
      if (reactionSeq.current === seq && !isStaleMutation(snap)) {
        setMyReaction(prev);
        setPostCountsOverride(
          postCountsOverride !== null && postCountsOverride.postId === current.id
            ? postCountsOverride
            : null,
        );
        const message = friendlyError(e).message;
        setActionError(message);
        announce(message);
      }
    } finally {
      reactionPendingRef.current = false;
      setReactionPending(false);
    }
  }

  function toggleLike(target: "LIKE" | "DISLIKE") {
    void applyReaction(nextReaction(myReaction, target));
  }

  /**
   * C3 comment write path: the composer owns text, mentions, emoji, and
   * attachments and hands over a complete body (text + `https://` media
   * lines, never base64) plus the ordered attachment descriptors for the
   * atomic `norfold_add_comment_with_attachments` RPC (FB-AUD-02). The
   * 1000-character backend limit is enforced here too — the composer
   * already blocks over-limit sends, this stays as the defensive second
   * gate. Failures surface inline + announce (never silent). A body-only
   * submit keeps the exact legacy 3-arg addComment call so existing suites
   * observe no change; descriptors travel only when staged.
   */
  async function postCommentBody(body: string, attachments?: readonly CommentAttachmentDescriptor[]) {
    if ((!body.trim() && !attachments?.length) || body.length > 1000) return;
    const snap = { postId: current.id, viewer: user?.id };
    const parentId = replyTo?.id ?? null;
    const tempId = `pending-comment-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const now = new Date().toISOString();
    // Local echo first: the row exists on screen in the same tick. The
    // composer still awaits admission, so a failed write keeps the draft (and
    // the composer's own error copy) while the echo is removed. The server row
    // replaces the echo by id.
    const optimistic: CommentItem = {
      id: tempId,
      postId: current.id,
      parentId,
      depth: replyTo ? (replyTo.depth ?? 0) + 1 : 0,
      author: {
        id: user?.id ?? "",
        username: user?.username ?? "",
        emailVerified: user?.emailVerified === true,
        phoneVerified: user?.phoneVerified === true,
        avatarUrl: user?.avatarUrl ?? null,
        createdAt: user?.createdAt ?? now,
        displayName: user?.displayName ?? null,
      },
      body,
      createdAt: now,
      updatedAt: now,
    };
    setComments((prev) => [...prev, optimistic]);
    try {
      const created = attachments && attachments.length > 0
        ? await addComment(current.id, body, parentId, attachments)
        : await addComment(current.id, body, parentId);
      if (isStaleMutation(snap)) return;
      // A writer's response is not the list/topology/media authority. A
      // concurrent report/hide may have changed eligibility before the write
      // completed.
      setComments((prev) => {
        const next = prev.filter((comment) => comment.id !== tempId);
        return next.some((comment) => comment.id === created.id) ? next : [...next, created];
      });
      void reconcileComments(false);
    } catch (error) {
      if (isStaleMutation(snap)) return;
      setComments((prev) => prev.filter((comment) => comment.id !== tempId));
      // The composer owns the failure copy and keeps the draft; rethrow so it
      // can do that instead of announcing a generic message twice.
      throw error;
    }
  }

  function commentFailed(message: string) {
    setActionError(message);
    announce(message);
  }

  async function onDeleteComment(commentId: string) {
    const snap = { postId: current.id, viewer: user?.id };
    try {
      await deleteComment(current.id, commentId);
      if (isStaleMutation(snap)) return;
      // Deleting a parent cascades server-side; mirror that locally by removing
      // the whole subtree so no orphaned reply is left on screen.
      const doomed = new Set<string>([commentId]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const c of comments) {
          if (c.parentId && doomed.has(c.parentId) && !doomed.has(c.id)) {
            doomed.add(c.id);
            grew = true;
          }
        }
      }
      const tracked = deletedComments.current;
      if (tracked.postId !== current.id) {
        tracked.postId = current.id;
        tracked.ids.clear();
      }
      for (const id of doomed) tracked.ids.add(id);
      setComments((prev) => prev.filter((c) => !doomed.has(c.id)));
      if (replyTo && doomed.has(replyTo.id)) setReplyTo(null);
      void reconcileComments(false);
    } catch (err) {
      if (isStaleMutation(snap)) return;
      const message = friendlyError(err).message;
      setActionError(message);
      announce(message);
    }
  }

  /**
   * Comment reaction state: local overrides win over the fetched
   * CommentItem.reactionSummary (populated by the extended list-RPC mapping);
   * untouched comments fall through to the fetched summary, else empty.
   */
  function commentSummaryFor(c: CommentItem): ReactionSummary {
    return (
      commentSummaries[c.id] ??
      c.reactionSummary ?? reactionSummaryFromCounts({}, null)
    );
  }

  /**
   * Comment Like write path (§2 — Like/null only): optimistic
   * myReaction + per-kind counts over the real comment RPC, full revert +
   * inline announce on failure (same actionError pattern as post reactions —
   * never silent).
   */
  async function writeCommentReaction(c: CommentItem, next: ReactionKind | null) {
    if (commentPending[c.id]) return;
    const prev = commentSummaryFor(c);
    const snap = { postId: current.id, viewer: user?.id };
    const readSeq = commentsSeq.current;
    const optimistic: ReactionSummary = reactionSummaryFromCounts(
      applyCountDeltas(prev.counts, reactionMoveDeltas(prev.myReaction, next)),
      next,
    );
    setCommentPending((p) => ({ ...p, [c.id]: true }));
    setCommentSummaries((p) => ({ ...p, [c.id]: optimistic }));
    try {
      const res = await setCommentReaction(c.id, next);
      if (isStaleMutation(snap) || commentsSeq.current !== readSeq) return;
      setCommentSummaries((p) => ({
        ...p,
        [c.id]: { counts: res.counts, myReaction: res.myReaction, total: res.total },
      }));
    } catch (err) {
      if (isStaleMutation(snap) || commentsSeq.current !== readSeq) return;
      setCommentSummaries((p) => ({ ...p, [c.id]: prev }));
      const message = friendlyError(err).message;
      setActionError(message);
      announce(message);
    } finally {
      setCommentPending((p) => {
        const rest = { ...p };
        delete rest[c.id];
        return rest;
      });
    }
  }

  /** Comment Like tap (§2): a positive row un-likes, else LIKE. */
  function toggleCommentReaction(c: CommentItem) {
    const summary = commentSummaryFor(c);
    void writeCommentReaction(c, nextLikeReaction(summary.myReaction));
  }

  async function onChangeStatus(status: PostStatus) {
    if (status === current.status) return;
    // A recorded recovery is terminal: the server refuses any status change on
    // a report that already has a recovery row, so this says why rather than
    // offering a control that cannot work.
    if (current.status === "RECOVERED") {
      const message = "This report is already recorded as recovered.";
      setActionError(message);
      announce(message);
      return;
    }
    // Closed is terminal for the searcher: ask before writing it.
    if (status === "CLOSED") {
      setConfirmingClose({ postId: current.id, userId: current.userId });
      return;
    }
    await writeStatus(status, current.id);
  }

  async function writeStatus(status: PostStatus, expectedPostId: string) {
    // The caller may have asked about a report that is no longer the one on
    // screen (in-place contextual navigation). Never write to the replacement.
    if (!current || current.id !== expectedPostId) return;
    // Increment sequence token - only the latest request's response will be applied
    const seq = ++statusSeq.current;
    const snap = { postId: current.id, viewer: user?.id };
    setStatusPending(true);
    try {
      const updated = await updatePostStatus(current.id, status);
      // Only apply if this is still the latest request for the same post/account
      if (statusSeq.current === seq && !isStaleMutation(snap)) {
        setPost(updated);
        announce(`Status updated to ${statusLabel(updated.status)}.`);
      }
    } catch (err) {
      // Only show error if this is still the latest request
      if (statusSeq.current === seq && !isStaleMutation(snap)) {
        const message = friendlyError(err).message;
        setActionError(message);
        announce(message);
      }
    } finally {
      if (statusSeq.current === seq) setStatusPending(false);
    }
  }

  const images = post.attachments.filter((a) => a.mimeType.startsWith("image/"));
  const lightboxPhotos = images.map((a, i) => ({ id: a.id, src: a.fileUrl, width: a.width, height: a.height, alt: `Photo ${i + 1} for ${post.title}`, title: post.title }));

  // Owner status control is disabled while any mutation is active
  const ownerControlsDisabled = reactionPending || statusPending || current.status === "MATCHED" || current.status === "RECOVERED";

  // Threaded comments: group replies under their parent. A reply whose parent is
  // not in the current page is treated as a root so it is never hidden.
  // W3 inline threads: replies expand inline per thread (first replies +
  // "View N more replies" / "Hide replies"); visual indent caps at
  // COMMENT_MAX_VISUAL_DEPTH and deeper logical levels render flat with an
  // @reply-to jump target. parentId/depth semantics are untouched.
  const commentsById = new Map<string, CommentItem>();
  for (const c of comments) commentsById.set(c.id, c);
  const photoComment = commentPhoto ? commentsById.get(commentPhoto.id) : undefined;
  const commentPhotos = photoComment && !!photoComment.blockedAuthor === commentPhoto?.blocked
    ? parseCommentBody(photoComment.body).media.flatMap((item, i) => item.kind === "photo"
      ? [{ id: `${photoComment.id}:${i}`, src: item.url, alt: `Attached photo ${i + 1}` }] : []) : [];
  const commentPhotoIndex = commentPhotos.findIndex((item) => item.id === commentPhoto?.photoId);
  const childrenByParent = new Map<string, CommentItem[]>();
  const commentRoots: CommentItem[] = [];
  for (const c of comments) {
    const parentId = c.parentId ?? null;
    if (parentId && commentsById.has(parentId)) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(c);
      childrenByParent.set(parentId, list);
    } else {
      commentRoots.push(c);
    }
  }
  const visibleRoots =
    commentsExpanded || linkedComment || commentRoots.length <= COMMENTS_PREVIEW_COUNT
      ? commentRoots
      : commentRoots.slice(0, COMMENTS_PREVIEW_COUNT);

  /** Visible slice of a thread: linked ancestors force full visibility. */
  function visibleRepliesFor(c: CommentItem): { visible: CommentItem[]; remaining: number } {
    const all = childrenByParent.get(c.id) ?? [];
    const count = linkedAncestors.has(c.id)
      ? all.length
      : (threadCounts[c.id] ?? COMMENT_FIRST_REPLIES);
    const visible = all.slice(0, count);
    return { visible, remaining: all.length - visible.length };
  }

  function showMoreReplies(c: CommentItem) {
    const total = childrenByParent.get(c.id)?.length ?? 0;
    setThreadCounts((prev) => ({
      ...prev,
      [c.id]: Math.min((prev[c.id] ?? COMMENT_FIRST_REPLIES) + COMMENT_REPLIES_INCREMENT, total),
    }));
  }

  function hideReplies(c: CommentItem) {
    setThreadCounts((prev) => ({ ...prev, [c.id]: COMMENT_FIRST_REPLIES }));
  }

  /**
   * @reply-to jump: focuses + highlights the parent comment in place (same
   * reduced-motion policy as section scrolls). Never navigates away.
   */
  function jumpToComment(targetId: string) {
    const el = document.getElementById(`detail-comment-${targetId}`);
    if (!el) return;
    el.focus({ preventScroll: true });
    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: shouldReduceMotion() ? "instant" : "smooth", block: "start" });
    }
    setFlashComment(targetId);
    window.setTimeout(() => {
      setFlashComment((cur) => (cur === targetId ? null : cur));
    }, 1600);
  }

  const renderComment = (c: CommentItem, level = 0): React.ReactNode => {
    const canDelete = c.author.id === user?.id || isOwner;
    // C3 body media: `https://` attachment lines lift out into a gallery;
    // the remaining text keeps the existing markdown path untouched.
    const bodyParts = parseCommentBody(c.body);
    // Only the body's own decoded text decides this. A body that is only emoji
    // is the whole expression, so it reads at the canonical chat size; a
    // caption beside media, or a body attached to a shared report, is not that
    // and keeps the normal reading size.
    const emojiOnly = bodyParts.media.length === 0 && !c.attachments?.length
      && isEmojiOnly(bodyParts.text);
    const children = childrenByParent.get(c.id) ?? [];
    const { visible, remaining } = visibleRepliesFor(c);
    const expandedBeyondDefault = visible.length > COMMENT_FIRST_REPLIES;
    const isReplyTarget = replyTo?.id === c.id;
    const highlighted = linkedComment === c.id || flashComment === c.id;
    // Deeper logical nesting stays real (parentId/replyTo untouched) but
    // renders flat: indented connector only while level < cap, otherwise an
    // @username prefix names the true parent.
    const nestChildren = level < COMMENT_MAX_VISUAL_DEPTH;
    const showTarget = level > COMMENT_MAX_VISUAL_DEPTH;
    const parentName =
      showTarget && c.parentId ? (commentsById.get(c.parentId)?.author.username ?? null) : null;
    const overflow = <CommentSafetyMenu
      key={`${user?.id ?? "guest"}:${c.id}`}
      commentId={c.id} authorId={c.author.id} authorName={c.author.username}
      viewerId={user?.id ?? null} canDelete={canDelete}
      onReported={() => {
        // Conceal only this receipt's row while authorized topology refetches.
        const snap = { postId: current.id, viewer: user?.id };
        setComments(prev => prev.filter(row => row.id !== c.id));
        setReplyTo(prev => prev?.id === c.id ? null : prev);
        void reconcileComments(false);
        requestAnimationFrame(() => {
          if (!isStaleMutation(snap)) document.getElementById("detail-comments")?.focus({ preventScroll: true });
        });
      }}
      onDelete={() => setPendingCommentDelete({ postId: current.id, commentId: c.id })}
    />;
    const threadControls = children.length > 0 && (
      <div className="mt-1 flex flex-wrap items-center gap-2">
        {remaining > 0 && (
          <button
            type="button"
            onClick={() => showMoreReplies(c)}
            aria-expanded={expandedBeyondDefault}
            aria-label={`View ${remaining} more ${remaining === 1 ? "reply" : "replies"} to ${c.author.username}`}
            className="inline-flex min-h-[48px] items-center gap-1 rounded-full px-2 text-xs font-medium text-on-surface-variant underline"
          >
            View {remaining} more {remaining === 1 ? "reply" : "replies"}
          </button>
        )}
        {remaining === 0 && expandedBeyondDefault && (
          <button
            type="button"
            onClick={() => hideReplies(c)}
            aria-expanded="true"
            aria-label={`Hide replies to ${c.author.username}`}
            className="inline-flex min-h-[48px] items-center gap-1 rounded-full px-2 text-xs font-medium text-on-surface-variant underline"
          >
            Hide replies
          </button>
        )}
      </div>
    );
    return (
      <motion.li
        key={c.id}
        id={`detail-comment-${c.id}`}
        tabIndex={-1}
        initial="hidden"
        animate="visible"
        variants={listItemVariants}
        transition={{ duration: motionDurations.fast }}
        data-pending={c.id.startsWith("pending-comment-") || undefined}
        aria-busy={c.id.startsWith("pending-comment-") || undefined}
        className={`scroll-mt-4 focus:outline-2 focus:outline-offset-2 focus:outline-on-surface ${c.id.startsWith("pending-comment-") ? "opacity-70" : ""} ${highlighted ? "rounded-m3-sm bg-surface-container/60" : ""}`}
      >
        {showTarget && parentName && c.parentId && (
          <button
            type="button"
            onClick={() => jumpToComment(c.parentId as string)}
            aria-label={`Jump to parent comment by ${parentName}`}
            className="mb-1 inline-flex min-h-[48px] min-w-[48px] items-center rounded-full text-xs font-semibold text-on-surface-variant underline"
          >
            @{parentName}
          </button>
        )}
        {/* O5 mount (CF-060 R10): this comment's own content only. The child
            reply list, the thread controls and the @parent jump stay outside,
            so an unblocked reply (or a blocked reply's own reveal control) is
            never inert beneath this shield. */}
        <div className="fb-comment-main">
        <BlockedByViewerShield rowId={c.id} blocked={c.blockedAuthor} mode="row"
          className={c.blockedAuthor ? "pe-11" : undefined} contentClassName="flex flex-col">
        <CommentIdentityHeader comment={c} isAuthor={c.author.id === post.userId} overflow={!c.blockedAuthor ? overflow : undefined} />
        <div className={emojiOnly ? "fb-emoji-only mt-0.5" : "mt-0.5 text-sm leading-relaxed"}>
          <MarkdownView text={bodyParts.text || c.body} linkMentions unfurlReports />
        </div>
        {bodyParts.media.length > 0 && (
          <div
            data-testid={`comment-media-${c.id}`}
            className="mt-2 flex flex-wrap gap-1.5"
            aria-label={`Attachments on comment by ${c.author.username}`}
          >
            {bodyParts.media.map((m, i) => {
              // Display order = appearance order: appendBodyMedia emits one
              // media line per attachment in display_order (1..4), and
              // parseCommentBody lifts them back in that same order.
              const provenance = commentMediaProvenance(m.url);
              const sourceLabel = provenance === "klipy" ? "KLIPY" : m.kind === "video" ? "Video" : "Photo";
              return (
                <figure key={`${m.url}-${i}`} className="relative m-0">
                  {m.kind === "video" ? (
                    <CommentMediaPreview media={{ ...m, alt: `Attached video ${i + 1}` }} />
                  ) : (
                    <button type="button" aria-label={`Open attached photo ${i + 1}`}
                      className="block min-w-[48px] rounded-m3-sm focus-visible:outline-2 focus-visible:outline-primary"
                      onClick={() => setCommentPhoto({ id: c.id, photoId: `${c.id}:${i}`, blocked: !!c.blockedAuthor })}>
                    <CommentMediaPreview media={{ ...m, alt: `Attached photo ${i + 1}${provenance === "klipy" ? " via KLIPY" : ""}` }} />
                    </button>
                  )}
                  {provenance && (
                    <figcaption
                      data-testid={`comment-media-source-${c.id}-${i}`}
                      data-provenance={provenance}
                      className="pointer-events-none absolute left-1 top-1 rounded-full bg-black/60 px-1.5 py-0.5 text-[10px] font-semibold text-white"
                    >
                      {sourceLabel}
                    </figcaption>
                  )}
                </figure>
              );
            })}
          </div>
        )}
        {c.attachments && c.attachments.length > 0 && (
          <div
            data-testid={`comment-reports-${c.id}`}
            className="mt-2 flex flex-wrap items-center gap-1.5"
          >
            {c.attachments.map((ref) => (
              <ReportReferenceCard
                key={`${ref.displayOrder}-${ref.reportPostId ?? "unavailable"}`}
                postId={ref.reportPostId}
              />
            ))}
          </div>
        )}
        </BlockedByViewerShield>
        {/* Safety remains reachable without revealing a blocked identity/body.
            Pin it in the same header position, outside the inert subtree. */}
        {c.blockedAuthor && <div className="fb-comment-blocked-actions">{overflow}</div>}
        </div>
        <div className="fb-comment-actions">
          <CommentLikeButton
            comment={c}
            summary={commentSummaryFor(c)}
            pending={commentPending[c.id] ?? false}
            onToggle={() => toggleCommentReaction(c)}
          />
          <button
            type="button"
            onClick={() => setReplyTo(isReplyTarget ? null : c)}
            aria-pressed={isReplyTarget}
            aria-label={`Reply to ${c.author.username}`}
            className="inline-flex min-h-[48px] items-center gap-1 rounded-full px-1.5 text-xs font-medium text-on-surface-variant"
          >
            <CornerDownRight size={13} aria-hidden /> Reply
          </button>
        </div>
        {children.length > 0 && nestChildren && (
          <ul className="mt-2 flex flex-col gap-2 border-l border-outline-variant pl-2">
            {visible.map((ch) => renderComment(ch, level + 1))}
          </ul>
        )}
        {children.length > 0 && !nestChildren && (
          <ul className="mt-2 flex flex-col gap-2">
            {visible.map((ch) => renderComment(ch, level + 1))}
          </ul>
        )}
        {threadControls}
      </motion.li>
    );
  };

  const identityBlock = <PostIdentityHeader post={post} overflow={<ReportOverflow post={post} />} contextReportId={post.id} />;
  const titleBlock = <PostStatusTitle post={post} detail enableSharedMedia titleClassName="text-2xl font-semibold leading-tight tracking-tight" />;
  const descriptionBlock = <PostDescription text={post.description} lines={5} />;
  const mediaBlock = images.length > 0 ? (
        <DetailHeroGallery
          key={post.id}
          postId={post.id}
          title={post.title}
          images={images}
          onOpenLightbox={setLightbox}
        />
  ) : null;
  // Documents render in their own section, never in the hero gallery or the
  // photo lightbox. The component is null when the report has none.
  const documentsBlock = <ReportDocumentsSection key={`${post.id}:docs`} attachments={post.attachments} />;
  const metaBlock = <PostFacts post={post} />;

  const actionsBlock = <div id="detail-activity" tabIndex={-1} className="scroll-mt-4 border-t border-outline-variant pt-1">
      <PostActionRow
          commentCount={comments.length}
          hideComments={contextual && wideViewport}
          slots={{
            onComments: () => {
              if (contextual && !wideViewport) {
                setCommentsOpen(true);
                setComposerFocus((n) => n + 1);
                return;
              }
              scrollToSection("detail-comments");
              setComposerFocus((n) => n + 1);
            },
            reactions: (
              <span className="fb-reaction-pair">
                <button
                  type="button"
                  id="detail-love"
                  data-testid="detail-like"
                  data-action="like"
                  className={`fb-report-action min-h-[48px] gap-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${postLike.mine ? "bg-surface-container text-on-surface" : "text-on-surface-variant"}`}
                  onClick={() => toggleLike("LIKE")}
                  disabled={reactionPending}
                  aria-busy={reactionPending}
                  aria-label={postLikeLabel}
                  aria-pressed={postLike.mine}
                  {...hoverLabel("Like")}
                >
                  <ReactionGlyph kind="LIKE" mine={postLike.mine} size={24} />
                  <span className="tabular-nums">{postLike.count}</span>
                </button>
                <button
                  type="button"
                  data-testid="detail-dislike"
                  data-action="dislike"
                  className={`fb-report-action min-h-[48px] gap-1 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ${myReaction === "DISLIKE" ? "bg-surface-container text-on-surface" : "text-on-surface-variant"}`}
                  onClick={() => toggleLike("DISLIKE")}
                  disabled={reactionPending}
                  aria-busy={reactionPending}
                  aria-label={postDislikeLabel}
                  aria-pressed={myReaction === "DISLIKE"}
                  {...hoverLabel("Dislike")}
                >
                  <ReactionGlyph kind="DISLIKE" mine={myReaction === "DISLIKE"} size={24} />
                  <span className="tabular-nums">{postDislikeCount}</span>
                </button>
              </span>
            ),
            insights: <PostInsightsMetric views={post.viewCount ?? 0} />,
            share: <ReportShareButton postId={post.id} title={post.title} />,
          }}
        />
        </div>;

  const topErrorBlock = error && <p className="mx-4 rounded-m3-sm border border-error px-3 py-2 text-sm text-error">{error}</p>;
  const actionErrorBlock = actionError && (
          <div className="flex items-center justify-between gap-2 rounded-m3-sm border border-error px-3 py-2 text-sm text-error">
            <span role="alert">{actionError}</span>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="min-h-[48px] shrink-0 px-3 font-medium underline"
            >
              Dismiss
            </button>
          </div>
        );
  const feedbackBlock = <>{topErrorBlock}{actionErrorBlock}</>;

  /**
   * The comparison surface opens the report's secondary content: it is the
   * actionable answer to "is this my item", so it sits directly under the
   * facts instead of behind the owner controls, the rating and the overview.
   */
  const matchesBlock = <section id="detail-matches" tabIndex={-1} aria-label="Matches" className="flex scroll-mt-4 flex-col gap-1.5">
    <h2 className="text-base font-semibold">Matches</h2>
    <p className="text-xs text-on-surface-variant">
      Reports of the opposite type with similar details. Review them yourself before reaching out.
    </p>
    <ReportMatches accountId={user?.id ?? null} post={post} onChanged={() => { void loadPost(loadGen.current); }} />
  </section>;

  const extraBlock = <>
        {/* Owner management sits early, right after summary/actions. */}
        {isOwner && (
          <section id="detail-manage" tabIndex={-1} aria-label="Manage report" className="scroll-mt-4 rounded-m3-md bg-surface-container-low p-3">
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
              <p className="text-sm font-medium">Manage report</p>
              {/* The control only offers the statuses an owner may choose, so a
                  server-set one (Recovered) would otherwise be invisible here. */}
              <p className="text-sm text-on-surface-variant">
                Status <strong className="font-medium text-on-surface">{statusLabel(post.status)}</strong>
              </p>
            </div>
            <Segmented<PostStatus>
              ariaLabel="Post status"
              wrapLongLabels
              value={post.status}
              onChange={(s) => void onChangeStatus(s)}
              options={OWNER_SELECTABLE_STATUSES.map((s) => ({ value: s, label: statusLabel(s) }))}
              disabled={ownerControlsDisabled}
            />
            {current.type === "LOST" && (current.status === "OPEN" || current.status === "CLOSED") && (
              <button
                type="button"
                onClick={() => setRecoveryPost(current)}
                disabled={ownerControlsDisabled}
                className="mt-2 flex min-h-[48px] items-center gap-1.5 text-sm font-medium underline disabled:opacity-50 focus:outline-2 focus:outline-offset-2 focus:outline-on-surface"
              >
                <CircleCheck size={16} aria-hidden /> Record recovery…
              </button>
            )}
            {/* The owner's edit entry lives HERE, in the manage card — not in
                the compact four-slot action row, whose like/comment/share/save
                shape is fixed. A native router link: keyboard and
                screen-reader behaviour come from the platform, and the edit
                screen owns its own unsaved-changes guard. */}
            <Link
              to={`/my/${post.id}/edit`}
              data-testid="detail-edit-link"
              className="mt-2 inline-flex min-h-[48px] items-center gap-1.5 rounded-m3-sm text-sm font-medium underline focus:outline-2 focus:outline-offset-2 focus:outline-on-surface"
            >
              <Pencil size={16} aria-hidden /> Edit details
            </Link>
            <ReportSharingSettings key={post.id} postId={post.id} disabled={ownerControlsDisabled} />
          </section>
        )}

        <section aria-label="Community rating" className="flex flex-col gap-2 rounded-m3-lg bg-surface-container-low p-3">
          <h2 className="text-sm font-medium text-on-surface-variant">Community rating</h2>
          <div aria-live="polite">
            {/* Read-only truth (D1): the client no longer writes a rating, so
                the empty-state copy must not invite one either. "Be the first
                to rate" contradicted "Report ratings are read-only." */}
            <p className="sr-only">
              {post.ratingCount === 0
                ? "No community ratings yet."
                : post.ratingAvg != null
                  ? `Community rating: ${post.ratingAvg.toFixed(1)} / 5 from ${post.ratingCount} rating${post.ratingCount === 1 ? "" : "s"}`
                  : `Community rating: average unavailable across ${post.ratingCount} rating${post.ratingCount === 1 ? "" : "s"}`}
            </p>
            <div className="flex flex-wrap items-center gap-2.5" aria-hidden="true">
              {/* No average means no number: an empty placeholder glyph reads as
                  missing data and gives the eye nothing to compare. */}
              {post.ratingCount > 0 && post.ratingAvg != null && (
                <span className="text-2xl font-semibold tabular-nums tracking-tight">{post.ratingAvg.toFixed(1)}</span>
              )}
              <div className="flex gap-0.5">
                {[0, 1, 2, 3, 4].map((i) => (
                  <span key={i} className="relative inline-flex text-on-surface-variant">
                    <Star size={18} />
                    <span className="absolute inset-y-0 left-0 overflow-hidden text-on-surface" style={{ width: `${Math.max(0, Math.min(1, (post.ratingAvg ?? 0) - i)) * 100}%` }}><Star size={18} fill="currentColor" /></span>
                  </span>
                ))}
              </div>
              <p className="text-sm text-on-surface-variant" aria-hidden="true">{post.ratingCount} rating{post.ratingCount === 1 ? "" : "s"}</p>
            </div>
          </div>
          {socialLoading && <p role="status" className="text-sm text-on-surface-variant">Loading reactions…</p>}
          {socialError && (
            <div className="flex items-center justify-between gap-2 rounded-m3-sm border border-error px-3 py-2 text-sm text-error">
              <span>Could not load reactions: {socialError}</span>
              <button type="button" onClick={retrySocial} className="min-h-[48px] shrink-0 px-3 font-medium underline">Retry</button>
            </div>
          )}
          {/* Report ratings are read-only (O4 / D1): the client no
              longer writes an arbitrary score onto a report, because that
              score was never backed by a confirmed relationship. Historical
              ratings stay readable — the community average above and the
              viewer's own legacy score below. */}
          <div className="border-t border-outline-variant pt-2">
            {myRating != null && <p className="text-sm font-medium">Your rating: {myRating} out of 5</p>}
            <p className="text-xs text-on-surface-variant">Report ratings are read-only.</p>
          </div>
        </section>

        {/* Overview: compact lazy heavy sections. */}
        <section data-testid="detail-overview" id="detail-overview" aria-label="Overview" className="flex flex-col gap-2">
          <dl className="grid grid-cols-2 gap-x-3 gap-y-2 rounded-m3-lg border border-outline-variant bg-surface-container-low p-3 text-sm">
            <div>
              <dt className="flex items-center gap-1 text-xs text-on-surface-variant"><CalendarDays size={14} aria-hidden />{post.type === "LOST" ? "Lost on" : "Found on"}</dt>
              <dd className="font-medium">{formatEventDate(post.eventDate)}</dd>
            </div>
            <div className="col-span-2">
              <dt className="flex items-center gap-1 text-xs text-on-surface-variant"><MapPin size={14} aria-hidden />Location</dt>
              <dd className="break-words font-medium">
                {post.locationLabel ?? (post.latitude != null ? "Pinned location" : "Not specified")}
              </dd>
              {(post.latitude != null || post.locationLabel) && (
                <dd className="mt-0.5 flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="text"
                    size="md"
                    onClick={() => void openInMaps(post.latitude, post.longitude, post.locationLabel ?? "")}
                  >
                    <ExternalLink size={14} aria-hidden /> Open in Maps
                  </Button>
                  <Button
                    type="button"
                    variant="text"
                    size="md"
                    onClick={() => setMapOpen((o) => !o)}
                    aria-expanded={mapOpen}
                  >
                    {mapOpen ? "Hide map" : "View map"}
                  </Button>
                </dd>
              )}
            </div>
          </dl>

          {/* Native map mounts only after the disclosure opens. */}
          {mapOpen && (post.latitude != null || post.locationLabel) && (
            <InteractiveLocationMap lat={post.latitude} lng={post.longitude} label={post.locationLabel} />
          )}

          {/* YouTube mounts only after its disclosure opens. */}
          {post.youtubeUrl && (
            <div className="rounded-m3-md border border-outline-variant">
              <button
                type="button"
                onClick={() => setVideoOpen((o) => !o)}
                aria-expanded={videoOpen}
                className="flex min-h-[48px] w-full items-center justify-between px-3 text-sm font-medium"
              >
                Video attached
                <span aria-hidden>{videoOpen ? "▾" : "▸"}</span>
              </button>
              {videoOpen && (
                <div className="px-3 pb-3">
                  <YouTubeEmbed url={post.youtubeUrl} />
                </div>
              )}
            </div>
          )}

        </section>
  </>;
  const composerBlock = <div ref={composerAnchorRef} className={contextual ? "bg-surface pt-2" : "sticky bottom-0 z-10 bg-surface pt-2"}>
    {replyTo ? (
      <div role="status" className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-on-surface-variant">
        <span className="min-w-0 flex-1 basis-[160px] [overflow-wrap:anywhere]">Replying to <span className="font-semibold text-on-surface">@{replyTo.author.username}</span></span>
        <button type="button" onClick={() => setReplyTo(null)} aria-label="Cancel reply" className="inline-flex min-h-[48px] shrink-0 items-center gap-1 rounded-full px-2 font-medium"><X size={13} aria-hidden /> Cancel</button>
      </div>
    ) : null}
    <CommentComposer postId={current.id} replyToUsername={replyTo?.author.username ?? null} currentUser={user} participants={mentionParticipants}
      owner={{ username: current.author.username, displayName: current.author.displayName ?? null, avatarUrl: current.author.avatarUrl ?? null }}
      focusSignal={composerFocus} typingSeed={composerTyping}
      onSubmit={(body, attachments) => postCommentBody(body, attachments)} onError={commentFailed} onSent={() => setReplyTo(null)} />
  </div>;
  const commentsBlock = <section data-testid="detail-comments" id="detail-comments" tabIndex={-1} aria-label="Comments" className="fb-comment-thread flex scroll-mt-4 flex-col gap-3">
          <h2 className="text-base font-semibold">
            Comments <span className="text-on-surface-variant">({comments.length})</span>
          </h2>

          {commentsLoading ? (
            <CommentSkeleton />
          ) : commentsError ? (
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-m3-sm border border-error px-3 py-2 text-sm text-error">
              <span className="min-w-0 break-words">Could not load comments: {commentsError}</span>
              <button
                type="button"
                onClick={retryComments}
                className="min-h-[48px] shrink-0 px-3 font-medium underline"
              >
                Retry
              </button>
            </div>
          ) : (
            <>
              {comments.length === 0 && (
                <p className="text-sm text-on-surface-variant">No comments yet.</p>
              )}
              <ReportPreviewProvider resetKey={`${user?.id ?? "anon"}:${commentsEpoch}`}>
                <ul className="flex flex-col gap-3">
                  {visibleRoots.map((c) => renderComment(c, 0))}
                </ul>
              </ReportPreviewProvider>
              {!commentsExpanded && !linkedComment && commentRoots.length > COMMENTS_PREVIEW_COUNT && (
                <button
                  type="button"
                  onClick={() => setCommentsExpanded(true)}
                  aria-expanded="false"
                  className="min-h-[48px] self-start px-1 text-sm font-medium underline"
                >
                  View all {comments.length} comments
                </button>
              )}
              {commentsExpanded && comments.length > COMMENTS_PREVIEW_COUNT && (
                <button
                  type="button"
                  onClick={() => setCommentsExpanded(false)}
                  aria-expanded="true"
                  className="min-h-[48px] self-start px-1 text-sm font-medium underline"
                >
                  Show fewer comments
                </button>
              )}
            </>
          )}

          {!contextual && composerBlock}
        </section>;

  const viewerRevealed = viewerReveal.key === viewerRevealKey && post.id === id && viewerReveal.revealed;
  const revealViewer = () => setViewerReveal({ key: viewerRevealKey, revealed: true });
  return (
    <div className={contextual ? "flex min-h-0 min-w-0 flex-1 flex-col" : "flex flex-col gap-5"}>
      {!contextual && <header className="flex items-center px-4 pt-3"><BackButton fallbackTo="/" label="Back to feed" /></header>}
      {contextual ? <ReportViewerLayout
        media={mediaBlock} title={titleBlock} identity={identityBlock} description={descriptionBlock} meta={metaBlock}
        matches={matchesBlock}
        reportExtra={<>{documentsBlock}{extraBlock}</>}
        feedback={wideViewport || !commentsOpen ? feedbackBlock : null}
        comments={wideViewport ? commentsBlock : null}
        conversation={wideViewport}
        shield={(content) => <BlockedByViewerShield rowId={post.id} blocked={post.blockedAuthor} revealed={viewerRevealed} onReveal={revealViewer}>{content}</BlockedByViewerShield>}
        actions={<BlockedByViewerShield rowId={post.id} blocked={post.blockedAuthor} revealed={viewerRevealed} onReveal={revealViewer} showWarning={false}>{actionsBlock}</BlockedByViewerShield>}
        composer={composerBlock}
      /> : <>
        {topErrorBlock}
        <article className="flex flex-col gap-4 px-4">
          <BlockedByViewerShield rowId={post.id} blocked={post.blockedAuthor} contentClassName="flex flex-col gap-4">
            <section aria-label="Report summary" className="flex flex-col gap-2">{identityBlock}{titleBlock}{descriptionBlock}</section>
            {mediaBlock}{documentsBlock}{metaBlock}{actionsBlock}{actionErrorBlock}{extraBlock}{matchesBlock}
          </BlockedByViewerShield>
          {commentsBlock}
        </article>
      </>}

      {/* Narrow windows: the conversation is its own floating surface, opened
          from the report's comment action. It keeps the same thread and the
          same composer as the wide split view, not a second implementation. */}
      {contextual && !wideViewport && (
        <AdaptiveTaskSurface open={commentsOpen} onClose={() => setCommentsOpen(false)}
          title="Comments" width="comments" bodyClassName="fb-comments-body">
          {feedbackBlock}
          {commentsBlock}
          <div className="fb-comments-composer">{composerBlock}</div>
        </AdaptiveTaskSurface>
      )}

      <RecoverySheet
        open={recoveryPost !== null}
        post={recoveryTarget}
        scopeKey={`${user?.id ?? "guest"}:${post?.id ?? ""}:${post?.type ?? ""}:${post?.userId ?? ""}`}
        onClose={() => setRecoveryPost(null)}
        onRecovered={(_returnId, recovered) => {
          setPost((prev) => (prev && prev.id === recovered.id ? { ...prev, status: "RECOVERED" } : prev));
          setActionError(null);
        }}
        onRate={() => {
          setRecoveryPost(null);
          navigate("/recovered");
        }}
      />

      {/* Full-image inspection: contain fit, swipe + arrows + keyboard. */}
      <MediaViewer items={commentPhotos} index={commentPhotoIndex >= 0 ? commentPhotoIndex : null}
        onIndexChange={(index) => { if (commentPhoto && commentPhotos[index]) setCommentPhoto({ ...commentPhoto, photoId: commentPhotos[index].id }); }}
        onClose={() => setCommentPhoto(null)} />
      {lightbox !== null && lightboxPhotos.length > 0 && (
        <MediaViewer
          index={Math.min(lightbox, lightboxPhotos.length - 1)}
          items={lightboxPhotos}
          onIndexChange={setLightbox}
          onClose={() => setLightbox(null)}
        />
      )}

      <ConfirmDialog
        open={confirmingClose !== null}
        onClose={() => setConfirmingClose(null)}
        title="Close this report?"
        confirmLabel="Close report"
        cancelLabel="Keep it open"
        destructive
        busy={statusPending}
        onConfirm={() => {
          const intent = confirmingClose;
          setConfirmingClose(null);
          if (!intent || !current || intent.postId !== current.id || intent.userId !== current.userId) return;
          void writeStatus("CLOSED", intent.postId);
        }}
      >
        <p>It will leave the open search. You can reopen it from My Reports.</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={pendingCommentDelete !== null}
        onClose={() => setPendingCommentDelete(null)}
        title="Delete this comment?"
        confirmLabel="Delete comment"
        cancelLabel="Keep comment"
        destructive
        onConfirm={() => {
          const intent = pendingCommentDelete;
          setPendingCommentDelete(null);
          if (!intent || !current || intent.postId !== current.id) return;
          void onDeleteComment(intent.commentId);
        }}
      >
        <p>It is removed for everyone. Replies to it stay.</p>
      </ConfirmDialog>

      <div className="h-4" aria-hidden />
    </div>
  );
}
