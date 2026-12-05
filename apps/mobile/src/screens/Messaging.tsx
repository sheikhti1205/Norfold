import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { motion, type PanInfo } from "framer-motion";
import { Link, Navigate, Outlet, useLocation, useNavigate, useParams } from "react-router";
import { AlertCircle, Archive, ArrowLeft, BellOff, ChevronDown, ChevronUp, Clock3, ExternalLink, FileText, Film, Flag, Forward, ImageOff, Images, Inbox, Info, LogOut, Mail, MapPin, Maximize2, Navigation, PanelLeftClose, PanelLeftOpen, Pin, RefreshCw, Search, Settings2, ShieldBan, Trash2, UserPlus, UserRound, X } from "lucide-react";
import { Button, Dialog, DialogTrigger } from "react-aria-components";
import { Capacitor } from "@capacitor/core";
import type { PostItem } from "@norfold/shared";
import { copyStaticLocation, isUuid } from "../services/messaging/validation";
import { clearConversationDraft, readConversationDraft, writeConversationDraft } from "../services/conversationDrafts";
import { fetchLinkPreview } from "../services/linkPreview";
import { hydratePreviewCache } from "../services/linkPreviewCache";
import { subscribeSafetyChanged } from "../services/safetySignals";
import { onRealtime } from "../services/realtime";
import { useAuth } from "../auth";
import { UserAvatar } from "../components/UserAvatar";
import { ChatIdentity } from "../components/ChatIdentity";
import { PostLink } from "../components/PostNavigation";
import { formatChatDay, timeAgo } from "../utils/dates";
import { openDirectionsInMaps, openInMaps } from "../utils/location";
import { klipyPreviewLabel, messagePreview, searchMessageSnippet } from "../utils/messagePreview";
import { haptic } from "../utils/haptics";
import { convertEmoticons, isEmojiOnly } from "../utils/emoji";
import { isStandalonePreviewBody, firstPreviewableLink } from "../utils/chatPreviewBody";
import { klipyMessageBody, klipyMessageKind, klipyMessageUrl } from "../services/klipy";
import type { KlipyItem } from "../services/klipy";
import {
  chatFileBody, chatFileCaption, chatFilePreview, downloadChatFile, parseChatFileMarker, removeChatFile, uploadChatFile, validateChatFile,
  type ChatFileMeta,
} from "../services/messaging/files";
import { ChatFile, isDocumentChatFile } from "../components/ChatFile";
import { ChatMessageText } from "../components/ChatMessageText";
import { ChatReportPreview } from "../components/ChatReportPreview";
import { isBareKlipyMediaBody, isChatFileMarkerBody, messageCopyActions } from "../utils/messageCopy";
import { messageMatchesSearch, searchNeedle } from "../services/messaging/searchMatch";
import { SplitView, type SplitPaneState } from "../components/SplitView";
import { CHAT_PANE, type PaneBounds } from "../components/panePreference";
import { registerBackInterceptor } from "../components/backNavigation";
import { CHATS_PATH, isChatThreadPath } from "../components/BackButtonHandler";
import { modalLayerCount, useAnyModalLayerOpen } from "../hooks/modalLayers";
import { ChatDetailsLayout } from "../components/ChatDetailsLayout";
import { BlockControl } from "../components/BlockControl";
import { useHoverLabel } from "../components/HoverLabel";
import { PreferenceSwitchRow } from "../components/settings";
import { ActionMenu, type MenuAction, type MenuGroup } from "../components/ActionMenu";
import { LongPressArea } from "../components/LongPressArea";
import { AppBar } from "../components/AppBar";
import { SearchField } from "../components/SearchField";
import { TopUtilities } from "../components/TopUtilities";
import { toggleGlobalSearch, useGlobalSearchOpen } from "../components/globalSearch";
import { MEDIUM_MAX_PX, useContentWidth, useRootFontPx, useViewportWidth } from "../components/responsive";
import { LayeredPopover } from "../components/overlayFoundation";
import { layeredPopoverMaxHeight } from "../components/popoverViewportCap";
import { PeerChatComposer } from "../components/PeerChatComposer";
import { CameraCapture } from "../components/CameraCapture";
import { ChatLocationComposer } from "../components/ChatLocationComposer";
import { BottomSheet } from "../components/BottomSheet";
import { DateSheet } from "../components/DateSheet";
import { InteractiveLocationMap } from "../components/InteractiveLocationMap";
import { AdaptiveTaskSurface, ConfirmDialog } from "../components/AdaptiveTaskSurface";
import { ReportSheet } from "../components/ReportSheet";
import { MediaViewer, type MediaViewerItem } from "../components/MediaViewer";
import { VOICE_WAVEFORM_BARS, VoiceMessagePlayer, VoiceRecordingPanel } from "../components/VoiceNote";
import { useMediaUrl } from "../services/media/privateMedia";
import { announce, announceQuietly } from "../components/LiveRegion";
import { SAVE_FAILED_MESSAGE } from "../services/exportCopy";
import { shouldReduceMotion } from "../components/uiMotion";
import { fetchAccountIdentities, readCachedAccountIdentities } from "../services/accountLabels";
import {
  concealReportPreview, ensureReportPreview, readReportPreview, subscribeReportPreview,
  type ReportPreviewSnapshot,
} from "../services/reportPreviewCache";
import { subscribeShareHandoff, takePendingShareFor } from "../services/shareTarget";
import { useMessaging } from "../services/messaging/useMessaging";
import { BackupPrompt } from "../components/BackupPrompt";
import {
  changeMessagingRelationship, markMessagingConversationRead, readMessagingThreadState, getCachedMessagingThreadState,
  refreshMessaging, retryMessagingMedia, sendMessagingText, sendMessagingLocation, sendMessagingMedia, sendMessagingVoice, clearMessagingConversation, removeMessagingMessage,
  fetchMessagingReceiptView, observeMessagingReceipt, readMessagingMedia, downloadMessagingMedia, recoverMessagingText,
  retryMessagingMessage, setMessagingMuted, pinMessagingMessage, watchMessagingThread,
  readMessagingUnsentHold, readMessagingUnsentHoldIds, purgeMessagingUnsentHold,
  type MessagingRuntimeSnapshot,
} from "../services/messaging/runtime";
import type { MediaAttachment, OutboxEntry, StaticLocation, StoredHumanMessage } from "../services/messaging/history";
import type { ConversationProjection } from "../services/messaging/conversationIndex";
import { prepareMessagingPhoto, type PreparedMessagingPhoto } from "../services/messaging/preparePhoto";
import { saveChatPhoto } from "../services/chatFileExport";
import { buildMediaRuns, splitSmallMediaRuns } from "../services/messaging/mediaRuns";
import {
  classifyClipboardImage, createKeyboardMediaSession, KEYBOARD_MEDIA_REJECTED, readClipboardAnimation,
  type KeyboardMediaSession, type VerifiedKeyboardMedia,
} from "../services/messaging/keyboardMedia";
import { isImageMime, sha256Hex, VOICE_SENTINEL_EDGE, type MediaMetadata, type MediaMime } from "../services/messaging/media";
import {
  browserVoiceDeps, createVoiceRecorder, voiceRecordingSupported,
  type VoiceRecorderPort, type VoiceRecorderState, type VoiceRecording,
} from "../services/messaging/voiceRecorder";
import {
  browserVoicePlaybackPorts, createVoicePlayback, voiceProgressPercent,
  type VoicePlaybackPort, type VoicePlaybackSnapshot,
} from "../services/messaging/voicePlayback";
import { storedVoiceMime, VOICE_MAX_MS } from "../services/messaging/voice";
import { PhotoUnavailableError } from "../services/messaging/mediaTransport";
import { chooseNativeImage, chooseNativeImages, importNativeImageUri, importedImageToFile } from "../services/media/nativeMedia";
import { captureChatWakeFloorsOnResume, reportConversationRead } from "../services/pushRuntime";
import { unreadAfterRead } from "../services/chatNotifications";
import { FOLLOW_PX, JUMP_PX, useTranscriptAnchor } from "../hooks/useTranscriptAnchor";
import { computeChatFilterLayout, type ChatFilterLayout } from "./chatFilterLayout";
import "./Messaging.css";

/**
 * The one failure sentence for a delete-for-me the runtime refused. A single
 * delete and a bulk delete must never describe the same failure differently.
 */
const DELETE_FAILED_COPY = "Could not confirm this change. Check your chat before trying again.";

/**
 * A photo that is the whole message: no caption, quote, report, location or
 * status control. It owns the bubble's padding and fill so the picture sits
 * flush with its rounded edge, while every content or control state keeps the
 * ordinary padded bubble. CSS additionally requires the picture to exist, so a
 * loading, missing or downloadable photo keeps the in-flow status row it needs.
 */
export function isMediaOnlyMessage(message: {
  unsentAt?: number;
  messageType?: string;
  server?: unknown;
  body?: string;
  replyToId?: string;
  contextReportId?: string;
  location?: unknown;
}, attachment: { state: string } | undefined, status: { actionable: boolean }): boolean {
  if (message.unsentAt !== undefined || message.messageType !== "MEDIA" || !message.server) return false;
  if (message.body || message.replyToId || message.contextReportId || message.location) return false;
  // Retry, Remove, Review, Sending and saved-failure states stay in the padded
  // bubble: a control or an honest sentence is never painted over the picture.
  if (status.actionable) return false;
  return !attachment || attachment.state === "READY" || attachment.state === "EVICTED";
}

/**
 * Read state as ticks, not words.
 *
 * One check means the server accepted the message; two means the peer's device
 * has read it. The label carries the meaning for assistive tech, because the
 * glyph alone is not content.
 */
function ReceiptTicks({ read }: { read: boolean }) {
  return <span className={read ? "fb-chat-ticks is-read" : "fb-chat-ticks"} role="img"
    aria-label={read ? "Read" : "Sent"} title={read ? "Read" : "Sent"}>
    <svg viewBox="0 0 21 12" width="19" height="11" aria-hidden="true" focusable="false">
      <path d="M1.4 6.6 4.5 9.7 11.4 2.3" />
      {read && <path d="M8.4 9.7 15.3 2.3" />}
    </svg>
  </span>;
}

/** Live report subject for a report-linked message. Only the id travels with the
 * message; readability is resolved here, so a later-hidden report reads
 * "Report unavailable" instead of showing a stale private snapshot. In a
 * message every state keeps the canonical report route as a link, so a body
 * whose only content was the URL still navigates instead of going dead.
 *
 * The snapshot itself lives in `services/reportPreviewCache`, so leaving the
 * thread and coming back repaints the finished card on the first frame and the
 * revalidation that follows is silent. */
export function ChatReportContext({ reportId, preview = false, safetyKey = "" }: {
  reportId: string;
  preview?: boolean;
  /**
   * The caller's current relationship/concealment state for this conversation.
   * A block in this tab must revoke a loaded preview, not wait for a focus
   * event, so a changed key starts a fresh session instead of keeping a
   * snapshot that was read under the previous authority. It is also part of the
   * cache scope, so the two authorities can never share a snapshot.
   */
  safetyKey?: string;
}) {
  return <ReportContextSession key={`${reportId}:${safetyKey}`} reportId={reportId} preview={preview} safetyKey={safetyKey} />;
}

type ChatReportState =
  | { status: "loading" }
  | { status: "ready"; post: PostItem }
  | { status: "unavailable" };

/**
 * The card state a cached snapshot paints. A chat preview has no shield, so a
 * blocked report is unavailable here — never a title, photo or place — and a
 * failed read of a cold id stays "unavailable" exactly as before. A settled
 * snapshot can only be ready or unavailable, which is what removes the loading
 * flash: there is no path back to `loading` once the cache has settled.
 */
function chatReportState(snapshot: ReportPreviewSnapshot): ChatReportState {
  if (snapshot.status === "ready") {
    return snapshot.post.blockedAuthor === true
      ? { status: "unavailable" }
      : { status: "ready", post: snapshot.post };
  }
  return snapshot.status === "loading" ? { status: "loading" } : { status: "unavailable" };
}

function ReportContextSession({ reportId, preview, safetyKey }: { reportId: string; preview: boolean; safetyKey: string }) {
  // The scope carries the reader, so switching accounts can never serve the
  // previous account's snapshot even for the same report id.
  const { user } = useAuth();
  const scope = `${user?.id ?? "anon"}:${safetyKey}`;
  // Seeded synchronously from memory: a remount (route change, dock <-> full)
  // paints the finished card on the first frame instead of "Loading report…".
  const [state, setState] = useState<ChatReportState>(() => chatReportState(readReportPreview(scope, reportId)));
  useEffect(() => {
    const sync = () => setState(chatReportState(readReportPreview(scope, reportId)));
    // Every trigger below is a SILENT revalidation: the cache republishes only
    // when the rendered fields actually changed, so none of them can blank a
    // ready card. Focus and visibility are owned by the cache itself, which
    // revalidates every live entry once with a 1 s stampede gap.
    const unsubscribe = subscribeReportPreview(scope, reportId, sync);
    void ensureReportPreview(scope, reportId);
    // A block made in this tab (the quick card, a profile) must revoke what is
    // already on screen even when the peer's own projection is unrelated: the
    // subject here may be a third person's report.
    const unsubscribeSafety = subscribeSafetyChanged(() => { void ensureReportPreview(scope, reportId, { force: true }); });
    // The canonical feed channel already carries every report UPDATE/DELETE,
    // including moderation. Do not open one private room per history preview
    // (rooms are shared with detail); invalidate only this report's subject.
    // A DELETE is a fact, so the content goes at once; anything else waits for
    // the payload and repaints only if it differs.
    const offPost = onRealtime("feed:changed", payload => {
      if (payload.postId !== reportId) return;
      if (String(payload.op ?? payload.change ?? "").toUpperCase() === "DELETE") concealReportPreview(scope, reportId);
      void ensureReportPreview(scope, reportId, { force: true });
    });
    return () => { unsubscribe(); unsubscribeSafety(); offPost(); };
  }, [scope, reportId]);
  const firstImageUrl =
    state.status === "ready"
      ? state.post?.attachments?.find((attachment) => attachment.mimeType.startsWith("image/"))?.fileUrl
      : undefined;
  const firstImageSrc = useMediaUrl(firstImageUrl);
  const reportRoute = `/posts/${encodeURIComponent(reportId)}`;
  if (preview && state.status !== "ready") return <span className="fb-chat-row-context">{state.status === "loading" ? "Loading report…" : "Report unavailable"}</span>;
  // Loading and unavailable are still the report: the canonical route stays one
  // reachable link and no title, photo or place is invented before authority
  // resolves.
  if (state.status !== "ready") return <PostLink className="fb-chat-report-preview fb-chat-report-preview-state"
    to={reportRoute} data-chat-report={state.status}>
    <span className="fb-chat-report-preview-media" aria-hidden="true" />
    <span className="fb-chat-report-preview-copy">{state.status === "loading" ? "Loading report…" : "Report unavailable"}</span>
  </PostLink>;
  const post = state.post!;
  if (preview) return <span className="fb-chat-row-context" dir="auto">{post.type === "LOST" ? "Lost" : "Found"} report · {post.title}</span>;
  return <ChatReportPreview post={post} reportId={reportId} coverSrc={firstImageSrc} />;
}

/**
 * One static coordinate set the sender chose to share. No live position.
 *
 * The whole panel is the control: a real button with a 48 px target opens the
 * shared pin in an in-app sheet instead of handing the reader to another site.
 * The sheet is portalled out of the message list, so the transcript's scroll
 * container and swipe transforms cannot clip or reposition it, and the sheet's
 * own focus trap returns focus to this panel on close.
 */
export function ChatLocation({ location }: { location: StaticLocation }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const lat = location.lat.toFixed(5), lng = location.lng.toFixed(5);
  const accuracy = location.accuracy !== null ? Math.max(1, Math.round(location.accuracy)) : null;
  const accuracyLine = accuracy !== null ? `device estimate ${accuracy} m` : null;
  return <>
    <button ref={trigger} type="button" className="fb-chat-location" data-chat-location
      aria-haspopup="dialog" aria-expanded={open}
      aria-label={`Open shared location ${lat}, ${lng}`}
      onClick={() => {
        // Take focus before the sheet mounts so the trap records this panel as
        // the launcher on platforms that do not focus a tapped button.
        trigger.current?.focus({ preventScroll: true });
        setOpen(true);
      }}>
      <MapPin size={17} aria-hidden="true" />
      <span className="fb-chat-location-copy">
        <span>Location shared</span>
        <span className="fb-chat-secondary">{lat}, {lng}{accuracyLine ? ` · ${accuracyLine}` : ""}</span>
      </span>
    </button>
    {createPortal(
      <BottomSheet open={open} onClose={() => setOpen(false)} title="Shared location">
        <div className="fb-chat-location-sheet">
          <InteractiveLocationMap lat={location.lat} lng={location.lng} />
          <p className="fb-chat-location-coords">{lat}, {lng}</p>
          {accuracy !== null && <p className="fb-chat-secondary">Device estimate ±{accuracy} m</p>}
          <div className="fb-chat-location-actions">
            <button type="button" className="fb-surface-button fb-confirm-primary"
              onClick={() => openDirectionsInMaps(location.lat, location.lng)}>
              <Navigation size={17} aria-hidden="true" />Directions
            </button>
            <button type="button" className="fb-surface-button"
              onClick={() => openInMaps(location.lat, location.lng, "")}>
              <ExternalLink size={17} aria-hidden="true" />Open in Maps
            </button>
          </div>
        </div>
      </BottomSheet>,
      document.body,
    )}
  </>;
}

function useLabels(accountId: string, peerIds: string[]) {
  const key = [...new Set(peerIds)].sort().join(",");
  const [labels, setLabels] = useState(() => readCachedAccountIdentities(accountId, peerIds));
  useEffect(() => {
    let cancelled = false;
    setLabels(readCachedAccountIdentities(accountId, key ? key.split(",") : []));
    if (key) void fetchAccountIdentities(accountId, key.split(",")).then((next) => {
      if (!cancelled) setLabels(next);
    }).catch(() => undefined); // Missing labels never imply a deleted account.
    return () => { cancelled = true; };
  }, [accountId, key]);
  return labels;
}

/** Own module so the visual fixture route can render it without the runtime. */
export { ChatIdentity } from "../components/ChatIdentity";

// A media task is another view of ChatPhoto, not another ready-byte cache.
function ignorePhotoReadiness() {}

/**
 * An attachment is a separate record from the message, so a message can render
 * before its media has synced. Keep a short loading window for that race, then
 * say plainly that it did not arrive — an endless "loading…" on a two-hour-old
 * voice note reads as a broken app.
 *
 * The window lives in one object so a test can shrink it and watch it close
 * without waiting two real minutes.
 */
export const attachmentArrivalWindow = { ms: 2 * 60_000 };

/** Rows that keep a first-seen stamp; only a row without its attachment needs one. */
const ATTACHMENT_SEEN_LIMIT = 512;
/**
 * When this device first showed an undelivered attachment row.
 *
 * `createdAt` says how long the sender's message has existed, not how long this
 * device has had a chance to fetch its bytes. Reopening a chat after minutes
 * away would otherwise call a photo unavailable while its download is already
 * in flight. Held outside the component so a virtualized remount cannot restart
 * the wait, and bounded so a long transcript cannot grow it without limit.
 */
const attachmentFirstSeen = new Map<string, number>();
function firstSeenAt(message: StoredHumanMessage): number {
  const key = `${message.id}:${message.createdAt}`;
  const known = attachmentFirstSeen.get(key);
  if (known !== undefined) return known;
  const seen = Date.now();
  if (attachmentFirstSeen.size >= ATTACHMENT_SEEN_LIMIT) {
    const oldest = attachmentFirstSeen.keys().next().value;
    if (oldest !== undefined) attachmentFirstSeen.delete(oldest);
  }
  attachmentFirstSeen.set(key, seen);
  return seen;
}

/** When the loading window closes, or null when there is nothing to wait for:
 *  not an attachment row, or no creation time to measure from. */
function attachmentGraceDue(message: StoredHumanMessage): number | null {
  if (message.messageType !== "MEDIA" && message.messageType !== "VOICE") return null;
  if (message.createdAt === undefined) return null;
  return Math.max(message.createdAt, firstSeenAt(message)) + attachmentArrivalWindow.ms;
}

function missingAttachmentCopy(message: StoredHumanMessage, stale: boolean): string {
  if (message.messageType !== "MEDIA" && message.messageType !== "VOICE") return "Message unavailable";
  const voice = message.messageType === "VOICE";
  // `attachmentGraceDue` is the only evidence that the record is still on its
  // way: this device's arrival window has not closed yet. There the frame is a
  // loading state, so a photo whose download is queued or in flight never reads
  // as an absent one. Past the window — or with no creation time to measure
  // from — the wait is over and the row states only the fact.
  const loading = !stale && attachmentGraceDue(message) !== null;
  if (voice) return stale ? "Voice message unavailable" : loading ? "Voice message loading…" : "Voice message not received yet";
  return stale ? "Photo unavailable" : loading ? "Photo loading…" : "Photo not received yet";
}

/**
 * The end of the loading window is a fact about time, not about props.
 *
 * Deciding it during render meant a row whose message never changed kept saying
 * "loading…" until some unrelated publish happened to re-render it, and never
 * offered the retry. A row that is actually waiting on a missing attachment
 * schedules its own expiry; nothing else holds a timer.
 */
function useAttachmentStale(message: StoredHumanMessage, missing: boolean): boolean {
  const due = missing ? attachmentGraceDue(message) : null;
  const [stale, setStale] = useState(() => due !== null && Date.now() > due);
  useEffect(() => {
    if (due === null) return;
    // A later due date (a server timestamp replacing a local guess) reopens the
    // window instead of inheriting an old verdict.
    const remaining = due - Date.now();
    setStale(remaining <= 0);
    if (remaining <= 0) return;
    const timer = window.setTimeout(() => setStale(true), remaining);
    return () => window.clearTimeout(timer);
  }, [due]);
  return due !== null && stale;
}

/**
 * A reply gesture mirrors the direction the bubble already points: your own
 * bubble travels right-to-left, a received one left-to-right. The threshold is
 * the same 72 px the notification rows use, so a swipe means one thing here.
 */
export const REPLY_SWIPE_PX = 72;

export function replySwipeFor(offsetX: number, own: boolean): boolean {
  return own ? offsetX <= -REPLY_SWIPE_PX : offsetX >= REPLY_SWIPE_PX;
}

/**
 * `yyyy-mm-dd` for one instant on this device's own calendar.
 *
 * The transcript's day dividers compare local year/month/date (`formatChatDay`),
 * so the date jump's bounds and lookups must be built the same way. A UTC ISO
 * slice would name the wrong day for a reader west of Greenwich after 16:00.
 */
export function localDayKey(epochMs: number): string {
  const date = new Date(epochMs);
  return `${date.getFullYear()}-${`${date.getMonth() + 1}`.padStart(2, "0")}-${`${date.getDate()}`.padStart(2, "0")}`;
}

/** The attachment a message may save. A passed boundary is always gone; a
 * served state means the bytes exist here or on the server, and an inbound row
 * with a live boundary can be fetched first. A sent row has no boundary, so
 * `expiresAt === null` never hides it. */
function downloadableAttachment(attachment: MediaAttachment | undefined): MediaAttachment | undefined {
  if (!attachment) return undefined;
  const boundary = attachment.expiresAt;
  if (boundary !== null && boundary !== undefined && boundary <= Date.now()) return undefined;
  if (["READY", "EVICTED", "AWAITING_ACK"].includes(attachment.state)) return attachment;
  if (attachment.direction === "IN" && boundary !== null && boundary !== undefined) return attachment;
  return undefined;
}

/**
 * The relationship facts the screen may *show* while a routine refresh sits
 * between authoritative sets.
 *
 * The runtime publishes `displayProjections`, the last accepted set, retained
 * only so a row, badge, label or header does not disappear for the length of a
 * focus/visibility/online pass. It is never permission: every send, read,
 * receipt, media, block/end/archive/clear gate keeps reading
 * `currentProjections` and `threadSync`.
 *
 * Order of truth:
 * - a non-null accepted set is the freshest relation this account holds, so it
 *   answers first;
 * - then the published display, which only bridges the pass that revoked it;
 * - when the field is absent (fixtures and older snapshots), the previous
 *   behaviour, `current ?? cached`;
 * - when the field is explicitly `null` (offline, error, account switch, and
 *   every relationship or non-mute preference mutation), nothing is shown from
 *   a stale set: a cached CONNECTED projection is NOT a fallback;
 * - a mute toggle is in-place, so it keeps both accepted sets like a routine
 *   refresh and the pane stays live while the server answers.
 */
export function presentationProjection(chat: {
  accountId: string | null;
  currentProjections?: Readonly<Record<string, ConversationProjection>> | null;
  displayProjections?: Readonly<Record<string, ConversationProjection>> | null;
}, accountId: string, conversationId: string, cached?: ConversationProjection | null): ConversationProjection | null {
  if (chat.accountId !== accountId) return null;
  const current = chat.currentProjections?.[conversationId];
  if (current) return current;
  const display = chat.displayProjections;
  if (display === undefined) return cached ?? null;
  if (display === null) return null;
  return display[conversationId] ?? null;
}

/** What a quoted message is called when the quoted row itself has no text. */
export function replyPreview(message: StoredHumanMessage): string {
  if (message.unsentAt !== undefined) return "Message unsent";
  if (message.messageType === "MEDIA") return "Photo";
  if (message.messageType === "VOICE") return "Voice message";
  if (message.messageType === "LOCATION") return "Location";
  // A Klipy message is one bare media URL; prose that merely contains one is
  // still quoted exactly, and the link is never mistaken for the message. The
  // label is the app's canonical preview copy: a new send proves its kind,
  // history that predates the marker says "Sticker/GIF" instead of a guess.
  if (isBareKlipyMediaBody(message.body)) return klipyPreviewLabel(klipyMessageKind(message.body));
  // A file message is a marker in the body; quote its name, never the payload.
  const file = chatFilePreview(message.body);
  if (file) return file;
  // A reserved marker that does not parse (malformed, truncated or a future
  // version) is still opaque: quote its family name rather than its payload.
  if (isChatFileMarkerBody(message.body)) return "File";
  return message.body;
}

/** A grouped album never paints more than the four cells it was designed for. */
const MEDIA_RUN_VISIBLE_LIMIT = 4;

/**
 * What one album of media rows calls itself. The label names only what the run
 * actually holds, so a mixed selection never reads as "3 photos" when one of
 * them is a video.
 */
export function mediaRunLabel(messages: readonly StoredHumanMessage[]): string {
  let photos = 0, videos = 0;
  for (const message of messages) {
    if (message.messageType === "MEDIA") photos += 1;
    else videos += 1;
  }
  const photoCopy = `${photos} photo${photos === 1 ? "" : "s"}`;
  const videoCopy = `${videos} video${videos === 1 ? "" : "s"}`;
  if (photos > 0 && videos > 0) return `${photoCopy} and ${videoCopy}`;
  return photos > 0 ? photoCopy : videoCopy;
}

function RetrySync({ accountId, labelled = false }: { accountId: string; labelled?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const { hoverLabel } = useHoverLabel();
  return <>
    <button className={labelled ? "fb-chat-info-row" : "fb-chat-icon"} type="button" aria-label={labelled ? undefined : "Sync messages"} disabled={busy}
      {...(labelled ? {} : hoverLabel("Sync messages"))}
      onClick={() => {
        setBusy(true); setError(false);
        void refreshMessaging(accountId).catch(() => setError(true)).finally(() => setBusy(false));
      }}><RefreshCw size={19} aria-hidden="true" className={busy ? "fb-chat-refreshing" : ""} />{labelled && <span>Sync messages</span>}</button>
    {error && <span role="status" className="fb-chat-secondary">Could not sync.</span>}
  </>;
}

/**
 * The width/height the shared photo bounds divide by. CSS cannot divide two
 * lengths inside a custom property, so the numeric ratio travels alongside the
 * intrinsic `aspectRatio`; a zero, negative or non-finite pair falls back to a
 * square instead of leaking `NaN` into `calc()`.
 */
function chatPhotoRatio(attachment: { width: number; height: number }): number {
  const ratio = attachment.width / attachment.height;
  // A stored shape is the only geometry a loading cell may reserve. A row with
  // no usable dimensions keeps the classic 4:3 photo box instead of collapsing
  // to its status text and reflowing the moment the bitmap paints.
  return attachment.width > 0 && attachment.height > 0 && Number.isFinite(ratio) ? ratio : 4 / 3;
}

/**
 * Reading and verifying stored bytes is the expensive part, not painting the
 * bitmap. A long thread must not read every attachment on open, so the read
 * starts when the cell approaches the scroller's visible band. Photos and voice
 * notes share this one threshold and mechanism. Without an observer (jsdom),
 * read at once.
 *
 * The observer's root is the transcript scroller, never the viewport: the rows
 * live inside `.fb-chat-messages` (`overflow-y:auto`), which clips them to a
 * zero-area rect before a viewport-root margin can reach them. That is what left
 * rows above the fold at "loading" forever.
 *
 * A row that never intersects still must not sit at "loading" forever, so a
 * bounded deadline read backs the observer up: nearby rows (within
 * NEAR_VIEWPORT_FAR_PX of the visible band) read 1200ms after mount, and a row
 * far outside defers at most NEAR_VIEWPORT_FAR_DEFERRALS times (6000ms each)
 * before reading anyway. The numbers are stated here, at the definition site.
 */
const NEAR_VIEWPORT_MARGIN = "600px 0px";
const NEAR_VIEWPORT_FALLBACK_MS = 1200;
const NEAR_VIEWPORT_FAR_MS = 6000;
const NEAR_VIEWPORT_FAR_PX = 2400;
const NEAR_VIEWPORT_FAR_DEFERRALS = 3;
const NEAR_VIEWPORT_ROOT_FRAMES = 8;

/**
 * At most this many stored-byte reads may be in flight across the whole screen.
 * A bounded fallback can start several rows at once; the queue keeps a long
 * thread from opening every attachment through the same store in one burst. The
 * budget belongs to the media store, not to one row, so the queue lives here.
 *
 * Each caller gets a `cancel`: an unmounted row drops its place in the queue, or
 * frees its in-flight slot immediately if it already started. A read the platform
 * never settles must not wedge the budget for the rest of the thread.
 */
const MEDIA_READ_CONCURRENCY = 4;
let mediaReadsInFlight = 0;
const mediaReadQueue: Array<() => void> = [];
function pumpMediaReads() {
  while (mediaReadsInFlight < MEDIA_READ_CONCURRENCY && mediaReadQueue.length > 0) {
    mediaReadQueue.shift()!();
  }
}
function queueMediaRead<T>(run: () => Promise<T>): { promise: Promise<T>; cancel: () => void } {
  let state: "queued" | "started" | "done" = "queued";
  let resolveOuter!: (value: T) => void;
  let rejectOuter!: (error: unknown) => void;
  const finish = () => {
    if (state !== "started") return;
    state = "done";
    mediaReadsInFlight -= 1;
    pumpMediaReads();
  };
  const promise = new Promise<T>((resolve, reject) => { resolveOuter = resolve; rejectOuter = reject; });
  const start = () => {
    if (state !== "queued") return;
    state = "started";
    mediaReadsInFlight += 1;
    run().then(
      (value) => { if (state === "started") { finish(); resolveOuter(value); } },
      (error) => { if (state === "started") { finish(); rejectOuter(error); } },
    );
  };
  mediaReadQueue.push(start);
  pumpMediaReads();
  return {
    promise,
    cancel: () => {
      if (state === "queued") {
        const index = mediaReadQueue.indexOf(start);
        if (index >= 0) mediaReadQueue.splice(index, 1);
        state = "done";
      } else if (state === "started") {
        // The result can no longer reach a live row; release the slot now.
        finish();
      }
    },
  };
}

/**
 * The nearest ancestor that can actually scroll this row. The transcript is the
 * common case (`.fb-chat-messages`), but the same photo control also lives in
 * the details gallery, whose scroller is a different element. A row inside a
 * clipped scroller cannot be reached by a viewport-root observer, so the root
 * must always be the scroller that owns it.
 */
function nearestScroller(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node && node !== document.body; node = node.parentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}

function useNearViewport<T extends HTMLElement>() {
  const host = useRef<T | null>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    if (near) return;
    const element = host.current;
    if (!element) return;
    const raf = typeof requestAnimationFrame === "function"
      ? requestAnimationFrame : (callback: FrameRequestCallback) => window.setTimeout(() => callback(Date.now()), 16);
    const cancelRaf = typeof cancelAnimationFrame === "function"
      ? cancelAnimationFrame : (handle: number) => window.clearTimeout(handle);
    let observer: IntersectionObserver | null = null;
    let frame = 0;
    let frames = 0;
    let timer = 0;
    let deferrals = 0;
    const readNow = () => setNear(true);
    const transcriptRoot = element.closest(".fb-chat-messages") as HTMLElement | null;
    const resolveRoot = () => transcriptRoot ?? nearestScroller(element);
    const schedule = () => {
      timer = window.setTimeout(() => {
        const scroller = resolveRoot();
        const view = scroller?.getBoundingClientRect();
        const box = element.getBoundingClientRect();
        // Measure how far this row sits outside the scroller's visible band. A
        // row far above or below is deferred a bounded number of times instead
        // of reading every attachment in a long thread at once.
        const distance = view ? Math.max(0, view.top - box.bottom, box.top - view.bottom) : 0;
        if (distance > NEAR_VIEWPORT_FAR_PX && deferrals < NEAR_VIEWPORT_FAR_DEFERRALS) {
          deferrals += 1;
          schedule();
          return;
        }
        readNow();
      }, deferrals === 0 ? NEAR_VIEWPORT_FALLBACK_MS : NEAR_VIEWPORT_FAR_MS);
    };
    const observe = () => {
      const scroller = resolveRoot();
      // The scroller is unresolved until the transcript paints. Retry for a
      // bounded number of frames, then fall back to the deadline read rather
      // than observing the viewport, which would never fire for these rows.
      if (!scroller && frames < NEAR_VIEWPORT_ROOT_FRAMES) {
        frames += 1;
        frame = raf(observe);
        return;
      }
      if (scroller) {
        observer = new IntersectionObserver((entries) => {
          if (entries.some((entry) => entry.isIntersecting)) { readNow(); observer?.disconnect(); }
        }, { root: scroller, rootMargin: NEAR_VIEWPORT_MARGIN });
        observer.observe(element);
      }
      schedule();
    };
    observe();
    return () => {
      if (frame) cancelRaf(frame);
      if (timer) window.clearTimeout(timer);
      observer?.disconnect();
    };
  }, [near]);
  return [host, near] as const;
}

/** The export service's failure codes, mapped to the same sentences `ChatFile`
 * shows, so one refused save never grows a second vocabulary. */
function photoSaveFailureCopy(code: string | null): string {
  if (code === "PERMISSION_DENIED") return "Allow storage access to save files.";
  if (code === "NO_HANDLER") return "This device can’t save that file here. Try View instead.";
  if (code === "UNSUPPORTED_VIEW") return "Your browser can’t view this file. Save it and open it with a compatible app.";
  if (code === "INSUFFICIENT_STORAGE") return "There isn't enough free space to save that file.";
  if (code === "NOT_FOUND") return "That file is no longer available.";
  if (code === "BUSY") return "Another file action is still running. Try again in a moment.";
  return SAVE_FAILED_MESSAGE;
}

function photoSaveFailureCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/**
 * Save the conversation photo on screen from the viewer-held bytes lane.
 *
 * Android writes the held bytes straight through the native bridge. The web
 * anchor needs the viewer's own blob URL; the service accepts only a `blob:`
 * URL there and would remain unable to save this photo without one, so this is
 * not a signed-URL path. The bytes are the copy the viewer already decoded;
 * `readMessagingMedia` is only the fallback if that copy is gone.
 *
 * Success announces the destination the service returned, a cancellation stays
 * silent, and any other failure announces `ChatFile`'s mapped sentence before
 * rejecting so the viewer's control can settle and stay usable.
 */
async function saveConversationPhoto(
  accountId: string,
  attachment: MediaAttachment,
  held: ArrayBuffer | undefined,
  objectUrl: string,
): Promise<void> {
  try {
    const bytes = held ?? await readMessagingMedia(accountId, attachment.id);
    if (!bytes) throw new Error("photo bytes unavailable");
    const result = await saveChatPhoto(attachment, { bytes, objectUrl });
    if (result.status === "saved") announce(result.location === "downloads" ? "Saved to Downloads." : "Saved.");
    else if (result.status === "download-started") announce("Download started.");
  } catch (error) {
    const code = photoSaveFailureCode(error);
    if (code === "CANCELLED") return;
    announce(photoSaveFailureCopy(code));
    throw error;
  }
}

function ChatPhoto({ accountId, conversationId, attachment, onOpen, onReady, overflowCount, retryToken = 0 }: {
  accountId: string; conversationId: string; attachment: MediaAttachment;
  onOpen: (id: string, bytes: ArrayBuffer, mime: string) => void;
  onReady: (id: string, content: { bytes: ArrayBuffer; mime: string } | null) => void;
  /** Members an album holds beyond its four cells; only the last cell carries it. */
  overflowCount?: number;
  /** A bump asks every row to read again, even one the gate never opened. */
  retryToken?: number;
}) {
  const [content, setContent] = useState<{ url: string; bytes: ArrayBuffer } | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "missing" | "failed" | "unavailable">("idle");
  const [version, setVersion] = useState(0);
  const [loaded, setLoaded] = useState(false);
  // A repair press is a deliberate request to read now, even before the gate.
  const [forced, setForced] = useState(false);
  // A read that never settles is visible as a stuck skeleton; offer one retry
  // after the far deadline instead of leaving the frame spinning forever.
  const [stalled, setStalled] = useState(false);
  const [host, near] = useNearViewport<HTMLDivElement>();
  const wantsRead = near || forced;
  // A manual "Check again" from the transcript re-arms every row: force the
  // read and let the version bump re-run the effect.
  useEffect(() => { if (retryToken > 0) setForced(true); }, [retryToken]);
  const canDownload = attachment.expiresAt !== null && attachment.expiresAt !== undefined
    && attachment.expiresAt > Date.now()
    && (attachment.direction === "IN" || ["READY", "EVICTED", "AWAITING_ACK"].includes(attachment.state));
  useEffect(() => {
    if (!wantsRead) { setState("idle"); return; }
    let cancelled = false, url: string | null = null;
    setContent(null); setLoaded(false);
    onReady(attachment.id, null);
    if (attachment.state === "EVICTED") { setState(attachment.expiresAt !== null && attachment.expiresAt <= Date.now() ? "unavailable" : "missing"); return; }
    setState("loading");
    const read = queueMediaRead(() => readMessagingMedia(accountId, attachment.id));
    void read.promise.then((bytes) => {
      if (cancelled) return;
      if (!bytes) { setState("missing"); return; }
      const copy = bytes.slice(0);
      url = URL.createObjectURL(new Blob([copy], { type: attachment.mime }));
      setContent({ url, bytes: copy });
      onReady(attachment.id, { bytes: copy, mime: attachment.mime });
    }).catch(() => { if (!cancelled) setState("failed"); });
    return () => { cancelled = true; read.cancel(); onReady(attachment.id, null); if (url) URL.revokeObjectURL(url); };
  }, [wantsRead, accountId, attachment.id, attachment.mime, attachment.state, attachment.expiresAt, version, retryToken, onReady]);
  useEffect(() => {
    if (!wantsRead || state !== "loading" || content) { setStalled(false); return; }
    const timer = window.setTimeout(() => setStalled(true), NEAR_VIEWPORT_FAR_MS);
    return () => window.clearTimeout(timer);
  }, [wantsRead, state, content, version]);
  async function download() {
    setState("loading"); setStalled(false);
    try { await downloadMessagingMedia(accountId, conversationId, attachment.id); setVersion((v) => v + 1); }
    catch (error) { setState(error instanceof PhotoUnavailableError ? "unavailable" : "failed"); }
  }
  function retryLoad() {
    setStalled(false);
    setForced(true);
    setVersion((v) => v + 1);
  }
  const ratio = chatPhotoRatio(attachment);
  // The base control carries one label; the counted album cell names the real
  // hidden total.
  const openLabel = overflowCount && overflowCount > 0 ? `View photo, ${overflowCount} more` : "View photo";
  // "idle" is a row the gate has not requested yet: it must not say "loading"
  // before a read exists. The state is a data attribute so CSS can paint the
  // skeleton without inventing a second visible sentence.
  const photoState = content ? "ready" : wantsRead ? state : "idle";
  return <div ref={host} className="fb-chat-photo" data-photo-state={photoState}
    data-loading={content && !loaded ? "true" : undefined}
    style={{ aspectRatio: String(ratio), "--fb-chat-photo-ratio": ratio } as CSSProperties}>
    {content ? <>
      <button type="button" aria-label={openLabel}
        onClick={() => onOpen(attachment.messageId, content.bytes, attachment.mime)}>
        <img src={content.url} alt="" loading="lazy" decoding="async" onLoad={() => setLoaded(true)} onError={() => { onReady(attachment.id, null); setContent(null); setState("failed"); }}
          data-receipt-message={loaded && attachment.state === "READY" ? attachment.messageId : undefined} />
      </button>
    </> : <div role="status" aria-live="polite">
      {!wantsRead ? <span className="sr-only">Photo not loaded yet</span>
        : state === "failed" ? "Could not load photo."
        : state === "missing" || state === "unavailable" ? "Photo unavailable"
        : <span className="sr-only">Photo loading…</span>}
      {wantsRead && ((stalled && state === "loading") || state === "failed") && <button type="button" onClick={retryLoad}>Retry</button>}
      {canDownload && (state === "missing" || state === "failed") && <button type="button" onClick={() => void download()}>Download again</button>}
    </div>}
  </div>;
}

/** A quoted photo keeps a real preview: the same stored bytes as a small thumb. */
function ChatQuotePhoto({ accountId, attachment }: { accountId: string; attachment: MediaAttachment }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    let created: string | null = null;
    const read = queueMediaRead(() => readMessagingMedia(accountId, attachment.id));
    void read.promise.then((bytes) => {
      if (cancelled || !bytes) return;
      created = URL.createObjectURL(new Blob([bytes.slice(0)], { type: attachment.mime }));
      setUrl(created);
    }).catch(() => undefined);
    return () => { cancelled = true; read.cancel(); if (created) URL.revokeObjectURL(created); };
  }, [accountId, attachment.id, attachment.mime]);
  return url ? <img className="fb-chat-quote-thumb" src={url} alt="" loading="lazy" decoding="async" />
    : <span className="fb-chat-quote-thumb" aria-hidden="true" />;
}

type VoiceWave = { peaks: number[]; durationMs: number };

/**
 * Decoded peaks and length, one entry per attachment for the session. Only a
 * successful decode is cached: a platform without Web Audio, or a container it
 * cannot decode, leaves the bars at their 4px baseline and the row still plays,
 * and a later press may try again. Inventing a silhouette would be a false
 * reading, so nothing is cached in its place.
 */
const voiceWaveCache = new Map<string, VoiceWave>();

/**
 * One max-amplitude value per bar, then normalised to 0–1 across the clip.
 * A silent clip maps to all-zero peaks, which paint as the 4px baseline.
 */
function extractVoicePeaks(channels: Float32Array[], bars: number): number[] {
  const length = channels.reduce((longest, data) => Math.max(longest, data.length), 0);
  if (length === 0) return [];
  const peaks: number[] = [];
  let loudest = 0;
  for (let bar = 0; bar < bars; bar += 1) {
    const start = Math.floor((bar / bars) * length);
    const end = Math.max(start + 1, Math.floor(((bar + 1) / bars) * length));
    let peak = 0;
    for (const data of channels) {
      for (let sample = start; sample < end && sample < data.length; sample += 1) {
        const value = Math.abs(data[sample] ?? 0);
        if (value > peak) peak = value;
      }
    }
    peaks.push(peak);
    if (peak > loudest) loudest = peak;
  }
  return loudest > 0 ? peaks.map((peak) => peak / loudest) : peaks.map(() => 0);
}

/** Decode the already-fetched bytes once. No second read, no guessed peaks. */
async function decodeVoiceWave(key: string, bytes: ArrayBuffer): Promise<VoiceWave | null> {
  const cached = voiceWaveCache.get(key);
  if (cached) return cached;
  const scope = globalThis as unknown as {
    AudioContext?: new () => AudioContext;
    webkitAudioContext?: new () => AudioContext;
  };
  const Context = scope.AudioContext ?? scope.webkitAudioContext;
  if (typeof Context !== "function") return null;
  let context: AudioContext | null = null;
  try {
    context = new Context();
    // decodeAudioData detaches its input; the row keeps the original bytes for
    // playback, so decode from a copy.
    const buffer = await context.decodeAudioData(bytes.slice(0));
    const channels: Float32Array[] = [];
    for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
      channels.push(buffer.getChannelData(channel));
    }
    const peaks = extractVoicePeaks(channels, VOICE_WAVEFORM_BARS);
    const durationMs = Math.round(buffer.duration * 1000);
    if (peaks.length !== VOICE_WAVEFORM_BARS || !(durationMs > 0)) return null;
    const wave = { peaks, durationMs };
    voiceWaveCache.set(key, wave);
    return wave;
  } catch {
    return null;
  } finally {
    // `close()` returns a promise; a rejected close must never surface as an
    // unhandled rejection from a decorative decode.
    try { void context?.close().catch(() => undefined); } catch { /* already closed */ }
  }
}

/**
 * One voice note in the transcript. Bytes come from the same verified store as
 * a photo and never a second fetch; playback is delegated to the single
 * transcript player so starting a second note pauses the first. The waveform
 * and the length come from decoding those bytes on the first play (`--:--`
 * until then), never from a hash or from the stored metadata alone.
 */
function ChatVoice({ accountId, conversationId, attachment, playback, snapshot, status, retryToken = 0 }: {
  accountId: string; conversationId: string; attachment: MediaAttachment;
  playback: VoicePlaybackPort; snapshot: VoicePlaybackSnapshot;
  /** Time and receipt, painted inside the transport row instead of below it. */
  status?: ReactNode;
  /** A bump asks every row to read again, even one the gate never opened. */
  retryToken?: number;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "ready" | "missing" | "failed" | "unavailable">("idle");
  const [version, setVersion] = useState(0);
  const [rate, setRate] = useState(1);
  const [wave, setWave] = useState<VoiceWave | null>(() => voiceWaveCache.get(attachment.id) ?? null);
  // A press that arrives before the gate has read this note is a real request
  // to play: the bytes are read then, and playback starts when they land, so a
  // note below the viewport never costs two taps.
  const [tapped, setTapped] = useState(false);
  const tapWanted = useRef(false);
  const latestRate = useRef(rate);
  latestRate.current = rate;
  const waveRef = useRef<VoiceWave | null>(wave);
  const bytesRef = useRef<ArrayBuffer | null>(null);
  const decodingRef = useRef(false);
  const aliveRef = useRef(true);
  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; }; }, []);
  const [host, near] = useNearViewport<HTMLDivElement>();
  const wantsBytes = near || tapped;
  // A manual "Check again" treats every note as tapped: read it now.
  useEffect(() => { if (retryToken > 0) setTapped(true); }, [retryToken]);
  const durationMs = attachment.durationMs ?? 0;
  const canDownload = attachment.expiresAt !== null && attachment.expiresAt !== undefined
    && attachment.expiresAt > Date.now()
    && (attachment.direction === "IN" || ["READY", "EVICTED", "AWAITING_ACK"].includes(attachment.state));
  // Decode the already-fetched bytes once, on the first play. Nothing is
  // invented before this resolves: the bars stay at the 4px baseline and the
  // clock stays `--:--`. A failed decode leaves both and the row still plays.
  const ensureDecoded = useCallback(async (): Promise<VoiceWave | null> => {
    if (waveRef.current) return waveRef.current;
    const bytes = bytesRef.current;
    if (!bytes || decodingRef.current) return null;
    decodingRef.current = true;
    const decoded = await decodeVoiceWave(attachment.id, bytes);
    decodingRef.current = false;
    if (!aliveRef.current) return null;
    if (decoded) { waveRef.current = decoded; setWave(decoded); }
    return decoded;
  }, [attachment.id]);
  useEffect(() => {
    if (!wantsBytes) { setState("idle"); return; }
    let cancelled = false, made: string | null = null;
    setUrl(null);
    if (attachment.state === "EVICTED") {
      // Nothing is going to autoplay from here, so a press that arrived before
      // the gate was read must not fire on a later version bump.
      tapWanted.current = false;
      setState(attachment.expiresAt !== null && attachment.expiresAt <= Date.now() ? "unavailable" : "missing");
      return;
    }
    setState("loading");
    const read = queueMediaRead(() => readMessagingMedia(accountId, attachment.id));
    void read.promise.then((bytes) => {
      if (cancelled) return;
      if (!bytes) { tapWanted.current = false; setState("missing"); return; }
      // One copy serves playback and decoding; decode resumes from a copy of it.
      const copy = bytes.slice(0);
      bytesRef.current = copy;
      made = URL.createObjectURL(new Blob([copy], { type: attachment.mime }));
      setUrl(made);
      setState("ready");
      if (tapWanted.current) {
        // The press is answered at most once: the load either starts now or has
        // failed, and neither leaves an old press waiting to autoplay later.
        tapWanted.current = false;
        void ensureDecoded();
        if (playback.load(attachment.id, made, waveRef.current?.durationMs ?? durationMs)) {
          playback.setRate(latestRate.current);
          void playback.play();
        }
      }
    }).catch(() => { if (!cancelled) { tapWanted.current = false; setState("failed"); } });
    return () => {
      cancelled = true;
      read.cancel();
      if (made) URL.revokeObjectURL(made);
      setUrl(null);
      bytesRef.current = null;
    };
  }, [wantsBytes, accountId, attachment.id, attachment.mime, attachment.state, attachment.expiresAt, version,
    playback, durationMs, ensureDecoded]);
  async function download() {
    setState("loading");
    try { await downloadMessagingMedia(accountId, conversationId, attachment.id); setVersion((value) => value + 1); }
    catch (error) { setState(error instanceof PhotoUnavailableError ? "unavailable" : "failed"); }
  }
  const playing = snapshot.playingId === attachment.id;
  // The element keeps the note it holds while paused or ended, so the clock
  // below is this bubble's whenever it owns `currentId`. A stranger's playback
  // withholds the clock rather than painting that note's position here.
  const ownsPosition = (snapshot.currentId ?? snapshot.playingId) === attachment.id;
  const position = ownsPosition ? snapshot.positionMs : undefined;
  async function toggle() {
    if (playing) { playback.pause(); return; }
    if (!url) {
      // Nothing has been read yet: this press asks for the bytes and starts the
      // note as soon as they arrive instead of asking the reader to press again.
      tapWanted.current = true;
      setTapped(true);
      return;
    }
    void ensureDecoded();
    if (!playback.load(attachment.id, url, waveRef.current?.durationMs ?? durationMs)) return;
    playback.setRate(rate);
    await playback.play();
  }
  // A seek before this note is the element's current source loads it paused,
  // then jumps. The range stays disabled until the decoded length is known.
  function seek(milliseconds: number) {
    if (!url) return;
    if (playback.snapshot.currentId !== attachment.id) {
      if (!playback.load(attachment.id, url, waveRef.current?.durationMs ?? durationMs)) return;
    }
    playback.seekTo(milliseconds);
  }
  function retry() {
    if (canDownload && (state === "missing" || state === "failed")) { void download(); return; }
    setVersion((value) => value + 1);
  }
  return <div ref={host} data-receipt-message={state === "ready" && attachment.state === "READY" ? attachment.messageId : undefined}>
    {/* The whole bubble is one transport row. A failed read becomes the mark in
        the button slot with the remedy in its accessible name, never a sentence. */}
    <VoiceMessagePlayer
      peaks={wave?.peaks ?? null} playing={playing} state={state}
      durationMs={wave?.durationMs} positionMs={position}
      rate={rate} onRate={() => {
        const next = rate === 1 ? 1.5 : rate === 1.5 ? 2 : 1;
        setRate(next); playback.setRate(next);
      }}
      onToggle={() => void toggle()} onSeek={seek} onRetry={retry} canDownload={canDownload}
      status={status} />
  </div>;
}

/**
 * The composer's voice lifecycle: opening, live timer, review/preview and the
 * one honest failure sentence. The timer subscribes here so a 200 ms tick only
 * repaints this strip, never the transcript behind it.
 */
function VoiceDraft({ recorder, status, recording, notice, url, snapshot, sending, allowed,
  onStop, onResume, onDiscard, onSend, onPreview }: {
  recorder: VoiceRecorderPort; status: VoiceRecorderState["status"]; recording: VoiceRecording | null;
  notice: string | null; url: string | null; snapshot: VoicePlaybackSnapshot; sending: boolean; allowed: boolean;
  onStop: () => void; onResume: () => void; onDiscard: () => void; onSend: () => void; onPreview: () => void;
}) {
  // The capture clock, never the preview clock. It is the recorder's monotonic
  // elapsed time, and it outlives `pausing`: a container flush takes a moment,
  // and flashing the strip back to 0:00 while it lands reads as a lost take.
  // Only a take that ended or failed clears it.
  const [captureElapsed, setCaptureElapsed] = useState(0);
  // The live levels are the take's waveform; the recorder publishes a fresh
  // copy with the same tick as its clock.
  const [capturePeaks, setCapturePeaks] = useState<number[]>([]);
  useEffect(() => {
    if (status === "idle" || status === "error") { setCaptureElapsed(0); setCapturePeaks([]); return; }
    if (recorder.state.status === "recording") {
      setCaptureElapsed(recorder.state.elapsedMs);
      setCapturePeaks(recorder.state.peaks);
    }
    return recorder.subscribe((next) => {
      if (next.status === "recording") {
        setCaptureElapsed(next.elapsedMs);
        setCapturePeaks(next.peaks);
      }
    });
  }, [recorder, status]);
  if (status === "idle") return null;
  if (status === "error") return <div className="fb-chat-voice-draft" role="status">
    <span>{notice ?? "That recording didn’t save. Try again."}</span>
    <button type="button" onClick={onDiscard}>Dismiss</button>
  </div>;
  if (status === "starting") return <div className="fb-chat-voice-draft" role="status">
    <span>Opening microphone…</span>
    <button type="button" onClick={onDiscard}>Cancel</button>
  </div>;
  if (status === "review" && recording) {
    const playing = snapshot.playingId === "voice-draft";
    // The preview clock is this take's only while the element holds it; a
    // stranger's playback withholds it and the panel keeps its own last tick.
    const ownsPosition = (snapshot.currentId ?? snapshot.playingId) === "voice-draft";
    const position = ownsPosition ? Math.min(snapshot.positionMs, recording.durationMs) : undefined;
    // The minute sweep and the ceiling always read the recorded take.
    return <>
      <VoiceRecordingPanel phase="review" playing={playing} positionMs={position}
        durationMs={recording.durationMs} elapsedMs={recording.durationMs}
        percent={voiceProgressPercent(position ?? 0, recording.durationMs)}
        captureElapsedMs={recording.durationMs} captureLimitMs={VOICE_MAX_MS}
        previewReady={!!url} canResume={recorder.canResume} sending={sending} allowed={allowed}
        onPreview={onPreview} onPause={onStop} onResume={onResume} onDiscard={onDiscard} onSend={onSend} />
      {recording.durationMs >= VOICE_MAX_MS && <p className="fb-chat-voice-limit" role="status">
        5-minute limit reached. Send this note, or discard it and record another.
      </p>}
    </>;
  }
  return <VoiceRecordingPanel phase={status === "pausing" ? "pausing" : "recording"}
    peaks={capturePeaks} elapsedMs={captureElapsed} percent={0} playing={false}
    captureElapsedMs={captureElapsed} captureLimitMs={VOICE_MAX_MS}
    sending={sending} allowed={allowed}
    onPreview={onPreview} onPause={onStop} onResume={onResume} onDiscard={onDiscard} onSend={onSend} />;
}

/**
 * The conversation list is a column of names, previews and times, so its
 * comfortable width is a text measure, not a fixed pixel count. `CHAT_PANE`'s
 * track was authored at the 16px root; at a larger text scale the same pixels
 * hold fewer characters, and at a 200% root the 320px default wrapped a
 * five-letter name one glyph per line between the 44px avatar and the time.
 * Scaling the bounds by the root size keeps the character measure the pane was
 * designed for, and `SplitView`'s existing viability sum then falls back to the
 * single routed pane whenever the window cannot hold that measure beside a real
 * thread. At a 16px root every number is unchanged; the collapsed rail scales
 * with the same root as the other three bounds, so one scale governs the whole
 * pane.
 */
export function chatPaneBounds(rootFontPx: number): PaneBounds {
  const scale = Number.isFinite(rootFontPx) && rootFontPx > 0 ? rootFontPx / 16 : 1;
  const scaled = (value: number) => (scale === 1 ? value : Math.round(value * scale));
  return {
    ...CHAT_PANE,
    defaultWidth: scaled(CHAT_PANE.defaultWidth),
    minWidth: scaled(CHAT_PANE.minWidth),
    maxWidth: scaled(CHAT_PANE.maxWidth),
    collapsedWidth: scaled(CHAT_PANE.collapsedWidth),
  };
}

export function Connections() {
  const { user } = useAuth();
  const { conversationId } = useParams();
  // A reader who enlarges text keeps the screen open, so the bounds have to
  // follow the live root size rather than a mount-time snapshot.
  const rootFontPx = useRootFontPx();
  const pane = useMemo(() => chatPaneBounds(rootFontPx), [rootFontPx]);
  // The list app bar owns the app utilities on every layout, including a wide
  // split with a thread open, so the empty detail pane paints no second copy.
  return user ? <SplitView selected={!!conversationId}
    pane={{ ...pane, label: "Resize conversation list" }}
    list={(pane) => <ConnectionsSession key={user.id} accountId={user.id} selectedId={conversationId} pane={pane} />}
    detail={conversationId ? <Outlet /> : <div className="fb-chat-empty">
      <h2>Choose a conversation</h2><p>Open a chat from the list, or start one from People.</p>
    </div>} /> : null;
}

/** Replace, rather than stack a duplicate legacy screen in navigation history. */
export function LegacyChatsRedirect() {
  const { conversationId } = useParams();
  const location = useLocation();
  return <Navigate replace to={{ pathname: conversationId ? `/chats/${encodeURIComponent(conversationId)}` : "/chats", search: location.search, hash: location.hash }} />;
}

/** Collapsed conversation pane: the same people in the same order, as an avatar
 * rail. Every conversation the full list shows stays reachable here; names,
 * previews and counts leave the rail, the count survives in the link's
 * accessible name, and the head's one control — the expand icon, which opens
 * the list — is the only chrome it needs. */
export function ChatRail({ rows, labels, identities, selectedId, onExpand, headingRef, toggleRef }: {
  rows: { conversationId: string; peerId: string; unreadCount: number }[];
  labels: Map<string, string>;
  identities?: ReturnType<typeof readCachedAccountIdentities>;
  selectedId?: string;
  onExpand: () => void;
  headingRef?: RefObject<HTMLHeadingElement | null>;
  toggleRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { hoverLabel } = useHoverLabel();
  return <section className="fb-chat-page fb-chat-rail" aria-label="Chats">
    <header className="fb-chat-header fb-chat-rail-header">
      <h1 ref={headingRef} tabIndex={-1} className="sr-only">Chats</h1>
      <button ref={toggleRef} type="button" className="fb-chat-icon" aria-label="Expand conversation list" onClick={onExpand} {...hoverLabel("Expand conversation list")}>
        <PanelLeftOpen size={20} aria-hidden="true" />
      </button>
    </header>
    <ul className="fb-chat-rail-list">
      {rows.map((row) => {
        const name = labels.get(row.peerId);
        const unread = row.unreadCount;
        const person = identities?.get(row.peerId);
        // One target per person: the link is the whole 48px tile and owns the
        // avatar and the unread dot, so its state paint sits behind the photo
        // instead of covering it. A profile is reached from the conversation
        // header, not from the list.
        return <li key={row.conversationId} className="fb-chat-rail-item">
          <Link to={`/chats/${row.conversationId}`} className="fb-chat-rail-row"
            aria-current={selectedId === row.conversationId ? "page" : undefined}
            aria-label={`Open conversation with ${name || "member"}${unread > 0 ? `, ${unread} unread` : ""}`}
            title={name || "Member"}>
            <span className="fb-chat-rail-identity" aria-hidden="true">
              <UserAvatar username={name} avatarUrl={person?.avatarUrl} size={40} shape="squircle" />
            </span>
            {unread > 0 && <span className="fb-chat-rail-unread" aria-hidden="true" />}
          </Link>
        </li>;
      })}
    </ul>
  </section>;
}

/**
 * The conversation rail paints its rows from the conversation list and the
 * projections behind them. It never reads the active thread's gate or the
 * revision, yet a plain snapshot subscription rebuilt the whole rail for every
 * one of those publications. Selecting only the fields it uses keeps those
 * publications from reaching it; a changed list or projection set still does.
 */
type ChatRailState = Pick<MessagingRuntimeSnapshot,
  "accountId" | "status" | "localReady" | "error" | "conversations" | "currentProjections" | "displayProjections">;

function selectChatRail(snapshot: MessagingRuntimeSnapshot): ChatRailState {
  return {
    accountId: snapshot.accountId, status: snapshot.status, localReady: snapshot.localReady,
    error: snapshot.error, conversations: snapshot.conversations,
    currentProjections: snapshot.currentProjections, displayProjections: snapshot.displayProjections,
  };
}

function sameChatRail(a: ChatRailState, b: ChatRailState): boolean {
  return a.accountId === b.accountId && a.status === b.status && a.localReady === b.localReady
    && a.error === b.error && a.conversations === b.conversations
    && a.currentProjections === b.currentProjections && a.displayProjections === b.displayProjections;
}

/** The four conversation states, in the order the list filter renders them. Only
 *  the pressed option paints its word; the rest are named icon targets. */
const FILTER_OPTIONS = [
  { value: "All", Icon: Inbox },
  { value: "Unread", Icon: Mail },
  { value: "Archived", Icon: Archive },
  { value: "Requests", Icon: UserPlus },
] as const;

/** Empty-list copy per filter. The Requests state names the state itself:
 *  "No requests conversations" was neither grammatical nor scannable. */
const EMPTY_FILTER_HEADING: Record<string, string> = {
  All: "Your conversations start here",
  Unread: "No unread conversations",
  Archived: "No archived conversations",
  Requests: "No requests yet",
};

/**
 * Measure a filter word with the font it paints in, exactly as the demo's
 * offscreen measurer does. Layout stays pure: this is the only DOM read the
 * geometry needs, and the helper only receives the number it returns.
 */
function measureFilterText(text: string, fontSize: string, fontWeight: number, letterSpacing: string): number {
  if (typeof document === "undefined") return 0;
  const span = document.createElement("span");
  span.style.position = "absolute";
  span.style.left = "-10000px";
  span.style.top = "0";
  span.style.visibility = "hidden";
  span.style.whiteSpace = "nowrap";
  span.style.fontFamily = getComputedStyle(document.body).fontFamily;
  span.style.fontSize = fontSize;
  span.style.fontWeight = String(fontWeight);
  span.style.letterSpacing = letterSpacing;
  span.textContent = text;
  document.body.appendChild(span);
  const width = span.getBoundingClientRect().width;
  span.remove();
  return width;
}

function ConnectionsSession({ accountId, selectedId, pane }: {
  accountId: string; selectedId?: string; pane?: SplitPaneState;
}) {
  const chat = useMessaging(selectChatRail, sameChatRail);
  const [filter, setFilter] = useState("All");
  const identities = useLabels(accountId, chat.conversations.map((row) => row.peerId));
  const labels = new Map([...identities].map(([id, person]) => [id, person.displayName || person.username]));
  const { hoverLabel } = useHoverLabel();
  // One backup ticker per open Chat surface; it stops when the last one closes.
  // The badge is presentation: a routine refresh revokes authority for one pass,
  // and a request count must not flicker. Nothing here grants an action.
  const requests = chat.conversations.filter(row => {
    const shown = presentationProjection(chat, accountId, row.conversationId, row.cachedProjection);
    return !!shown && !shown.ownHidden && !shown.ownDeclined
      && shown.mode === "REQUEST" && shown.request === "INCOMING";
  }).length;
  const filterRef = useRef<HTMLDivElement>(null);
  const [filterLayout, setFilterLayout] = useState<ChatFilterLayout | null>(null);
  const [filterInstant, setFilterInstant] = useState(true);
  const animateFilter = useRef(false);
  const applyFilterLayout = useRef<((animate: boolean) => void) | null>(null);
  const activeFilterIndex = FILTER_OPTIONS.findIndex((option) => option.value === filter);
  const filterLabels = useMemo(() => FILTER_OPTIONS.map((option) => option.value), []);
  const filterBadges = useMemo(
    () => FILTER_OPTIONS.map((option) => (option.value === "Requests" ? requests : 0)),
    [requests],
  );
  // Read by the observer without re-registering it on every press.
  const filterState = useRef({ activeIndex: activeFilterIndex, badges: filterBadges });
  filterState.current = { activeIndex: activeFilterIndex, badges: filterBadges };

  // The demo's strip is measured, not guessed: the track width, every tab width
  // and the pill box all come from this container's width, never the viewport.
  useLayoutEffect(() => {
    const element = filterRef.current;
    if (!element) return;
    const apply = (animate: boolean) => {
      // jsdom and a zero-width pane keep the CSS flex fallback: never write
      // inline geometry that the browser has not measured. There is nothing to
      // protect from animating, so drop the instant class here rather than on a
      // later frame that would update state outside the test's act().
      if (typeof ResizeObserver === "undefined") { setFilterLayout(null); setFilterInstant(false); return; }
      const container = element.clientWidth;
      if (!(container > 0)) { setFilterLayout(null); setFilterInstant(false); return; }
      const next = computeChatFilterLayout({
        container,
        activeIndex: filterState.current.activeIndex,
        labels: filterLabels,
        badges: filterState.current.badges,
        measureText: measureFilterText,
      });
      setFilterLayout(next);
      setFilterInstant(!animate || shouldReduceMotion());
    };
    applyFilterLayout.current = apply;
    apply(false);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => apply(false));
    observer.observe(element);
    return () => { observer.disconnect(); applyFilterLayout.current = null; };
  }, [filterLabels, pane?.collapsed]);

  // A press is the one change that travels; a resize, a badge change or a
  // reduced-motion preference lands with the instant class instead.
  useLayoutEffect(() => {
    const animate = animateFilter.current;
    animateFilter.current = false;
    applyFilterLayout.current?.(animate);
  }, [activeFilterIndex, filterBadges]);

  useEffect(() => {
    // Only a measured layout needs the one-frame head start; without one the
    // fallback row has no geometry to animate, so leave it be.
    if (!filterInstant || !filterLayout) return;
    // One frame with transitions off is enough for the browser to accept the
    // measured widths; environments without rAF simply drop the class now.
    if (typeof requestAnimationFrame !== "function") { setFilterInstant(false); return; }
    const frame = requestAnimationFrame(() => setFilterInstant(false));
    return () => { if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame); };
  }, [filterInstant, filterLayout]);

  // A row's hidden/dismissed state is a durable local privacy fact, not a
  // relationship: the accepted view answers while it exists, and an explicit
  // clear may only fall back to this account's own cached hide/dismiss flags.
  // Mode, request, mute and every gate still come from `current` alone.
  const privacy = (shown: ConversationProjection | null, row: (typeof chat.conversations)[number]) => {
    if (shown) return { hidden: shown.ownHidden, declined: shown.ownDeclined };
    const cached = chat.accountId === accountId ? row.cachedProjection : undefined;
    return { hidden: cached?.ownHidden === true, declined: cached?.ownDeclined === true };
  };
  const rows = chat.conversations.filter((row) => {
    // Presentation only; the row's send/read gates are elsewhere and stay live.
    const shown = presentationProjection(chat, accountId, row.conversationId, row.cachedProjection);
    const { hidden, declined } = privacy(shown, row);
    const dismissed = hidden || declined;
    if (filter === "Archived") return dismissed;
    // All stays the clean inbox: a hidden or dismissed chat is reached through
    // Archived, never mixed into the ordinary list.
    if (dismissed) return false;
    if (filter === "Requests") return !!shown && shown.mode === "REQUEST" && shown.request === "INCOMING";
    if (filter === "Unread") return row.unreadCount > 0;
    return true;
  });
  const sidebar = pane?.wide === true;
  // Collapsed, the pane is the rail of the same people, not a second list. Its
  // own head carries the one control that brings the full list back; the thread
  // header no longer paints a duplicate.
  if (pane?.collapsed) {
    return <ChatRail rows={rows} labels={labels} identities={identities} selectedId={selectedId}
      onExpand={pane.toggle} toggleRef={pane.railToggleRef} />;
  }
  return <section className="fb-chat-page" aria-label="Chats">
    <AppBar title="Chats" autoFocus showUtilityCreate={false} actions={<>
      {/* One control per state: this hides the list while it is open, and the
          rail's own head brings it back once it is collapsed. Only the surface
          that can actually collapse offers it: a wide split with a thread
          open. The empty-detail split cannot collapse (the list is the only
          content there), so it shows no control that would do nothing. */}
      {sidebar && pane && selectedId && <button type="button" className="fb-chat-icon" aria-label="Hide conversation list"
        aria-expanded={true} onClick={pane.toggle} {...hoverLabel("Hide conversation list")}>
        <PanelLeftClose size={20} aria-hidden="true" />
      </button>}
    </>} />
    <BackupPrompt sequences={chat.conversations.reduce((total, row) => total + row.lastSequence, 0)} />
    <div ref={filterRef} className="fb-chat-filters" role="group" aria-label="Show conversations">
      <div className={filterLayout?.compact ? "fb-chat-filter-host compact" : "fb-chat-filter-host"}>
        <div
          className={["fb-chat-filter-track", filterLayout ? "measured" : "",
            filterLayout?.compact ? "compact" : "", filterLayout?.icons ? "icons" : "",
            filterInstant ? "instant" : ""].filter(Boolean).join(" ")}
          style={filterLayout ? { width: `${filterLayout.avail}px` } : undefined}>
          {/* One pill carries the thumb and slides between options; the pressed
              item never paints a pseudo-element of its own. */}
          <span className="fb-chat-filter-pill" aria-hidden="true"
            style={filterLayout ? { left: `${filterLayout.pillLeft}px`, width: `${filterLayout.pillWidth}px` } : undefined} />
          {FILTER_OPTIONS.map(({ value, Icon }, index) => {
            const active = filter === value;
            const count = value === "Requests" ? requests : 0;
            const width = filterLayout?.widths[index];
            return <button key={value} type="button" className="fb-chat-filter-item"
              style={width !== undefined ? { width: `${width}px` } : undefined}
              aria-label={value === "Requests" ? `Requests, ${count}` : value}
              aria-pressed={active}
              onClick={() => { if (!active) { animateFilter.current = true; setFilter(value); } }}>
              <span className="fb-chat-filter-icon" aria-hidden="true"><Icon size={20} /></span>
              {/* Every word stays mounted so it can transition open; the button's
                  own aria-label is the accessible name. */}
              <span className="fb-chat-filter-label" aria-hidden="true">{value}</span>
              {count > 0 && <span className="fb-chat-count" aria-hidden="true">{count}</span>}
            </button>;
          })}
        </div>
      </div>
    </div>
    <div className="fb-chat-list">
      <p className="fb-chat-sync" role="status">{chat.status === "opening" && !chat.localReady ? "Opening your chats…"
        : chat.error ?? (chat.status === "offline" ? "You’re offline. Saved chats are still available." : "")}</p>
      {rows.length === 0 && chat.status !== "opening" && <div className="fb-chat-empty">
        <h2>{EMPTY_FILTER_HEADING[filter]}</h2>
        <p>{chat.status === "error" ? "Your chat history could not open. Trying again automatically."
          : "Open someone’s profile to send a message. New people can reply after accepting your request."}</p>
      </div>}
      <ul>
        {rows.map((row) => {
          const name = labels.get(row.peerId);
          // Authority for the report card's concealment; presentation for the
          // row's relationship label. They are never the same variable.
          const view = chat.currentProjections?.[row.conversationId] ?? row.cachedProjection;
          const shown = presentationProjection(chat, accountId, row.conversationId, row.cachedProjection);
          const flags = privacy(shown, row);
          const state = shown?.ownBlocked ? "Blocked by you" : shown?.ownHidden ? (shown.mode === "CONNECTED" ? "Archived" : "Hidden request")
            : shown?.ownDeclined ? "Dismissed" : shown?.mode === "CONNECTED" ? "Friends"
              : shown?.request === "INCOMING" ? "Message request" : shown?.request === "OUTGOING" ? "Request sent"
              : flags.hidden ? "Hidden conversation" : flags.declined ? "Dismissed" : "Conversation";
          const person = identities.get(row.peerId);
          // One hit target: the name and avatar open the conversation, exactly
          // like the rest of the row. The profile lives in the conversation
          // header, where tapping the person is unambiguous.
          return <li key={row.conversationId}>
            <div className="fb-chat-row">
              <UserAvatar className="fb-chat-row-avatar" shape="squircle"
                username={name} avatarUrl={person?.avatarUrl} size={44} />
              <div className="fb-chat-row-copy">
                <span className="fb-chat-row-identity" aria-hidden="true">
                  <strong>{name || person?.username || "Member"}</strong>
                </span>
                <span className="fb-chat-preview">{row.lastMessage ? messagePreview(row.lastMessage) : state}</span>
                {row.lastMessage?.contextReportId && row.lastMessage.unsentAt === undefined && <ChatReportContext reportId={row.lastMessage.contextReportId} safetyKey={view?.ownBlocked ? "blocked" : "clear"} preview />}
              </div>
              <span className="fb-chat-row-meta">
                {row.updatedAt > 0 && <time dateTime={new Date(row.updatedAt).toISOString()}
                  title="Chat updated on this device">{timeAgo(new Date(row.updatedAt).toISOString())}</time>}
                {row.unreadCount > 0 && <span className="fb-chat-unread" aria-label={`${row.unreadCount} unread messages`}>{row.unreadCount}</span>}
              </span>
              <Link to={`/chats/${row.conversationId}`} className="fb-chat-row-open"
                aria-current={selectedId === row.conversationId ? "page" : undefined}
                aria-label={`Open conversation with ${name || "member"}`} />
            </div>
          </li>;
        })}
       </ul>
    </div>
  </section>;
}

/** The most photos one send may stage. Matches the native picker cap so a
 *  selection more than one screen of thumbnails can still be reviewed here. */
const MAX_STAGED_PHOTOS = 10;

/**
 * One picked file, classified by what the platform actually named it. A video
 * keeps the private file lane and is never decoded as a still; a browser that
 * could not name the format at all keeps the canonical photo lane, which sniffs
 * and refuses what it cannot read. Everything else is refused here, before any
 * preparation, so a document never becomes a broken "photo".
 */
function stagedKindOf(file: File): "photo" | "video" | null {
  const type = file.type.toLowerCase();
  if (type.startsWith("video/")) return "video";
  if (type.startsWith("image/") || type === "") return "photo";
  return null;
}

/**
 * Layers that own the next Escape/Back even when focus sits outside them: the
 * canonical modal stack covers dialogs and sheets, and this selector covers the
 * ones that are not registered there (the phone navigation drawer and the
 * floating composer picker layer). A plain `role="dialog"` is deliberately
 * absent: the navigation setup popover stays mounted and must never trap Escape.
 *
 * The docked composer picker (`[data-dock="ime"]`) is deliberately absent too.
 * It is not an overlay: dismissal belongs to the composer, and this selector
 * only stands this screen down and dispatches a body-level synthetic Escape,
 * which cannot reach the pane's own React key handler to close it.
 */
const OPEN_LAYER_SELECTOR = "[aria-modal='true'], [role='menu'], [role='listbox'], .fb-picker-layer";

interface StagedChatPhoto {
  key: string;
  /** `photo` uses the canonical still media lane; `animation` keeps its bytes
   *  for the existing private file lane so frames/alpha are not flattened;
   *  `video` travels that same file lane and gets no invented poster; `file` is
   *  a document or audio file the file lane refused to send, kept here so the
   *  retry the reader is offered resends it. */
  kind?: "photo" | "animation" | "video" | "file";
  source?: File;
  prepared?: PreparedMessagingPhoto;
  /** File bytes for the private file lane (an animation or a video). */
  file?: File;
  animated?: boolean;
  /** The picked file's own name, shown where a video has no preview frame. */
  name?: string;
  width?: number;
  height?: number;
  /** Object URL of the prepared bytes; only present once preparation succeeded. */
  url?: string;
  error?: boolean;
  preparing: boolean;
}

/** One activation the composer admits. Everything it submits is captured at its
 *  own press, so later typing is never read into this message. */
interface PendingSend {
  owner: { accountId: string; conversationId: string };
  /** The recipient this press belongs to, resolved when it was pressed. */
  recipientId: string;
  /** The words already converted, exactly as this press would have sent them. */
  body: string;
  report: string | null;
  replyTargetId: string | undefined;
  revision: number;
  /** Whether this press must accept an incoming request before it leaves. */
  needsAccept: boolean;
  /** The staged batch this press carried; empty for a text-only press. */
  staged: StagedChatPhoto[];
  /** The identity this press would send under. */
  messageId: string;
}

export function MessagingThread() {
  const { user } = useAuth();
  const { conversationId = "" } = useParams();
  return user ? <ThreadSession key={`${user.id}:${conversationId}`} accountId={user.id} conversationId={conversationId} /> : null;
}

/** `route` is the full chat screen; `dock` is the compact floating window. */
export type ThreadSurface = "route" | "dock";

/** Compact ceiling for the dock's conversation-info popover: 24rem / 384px at
   the default root, never half the window. React Aria writes this value inline
   on the open overlay from the layered-popover maxHeight prop; a stylesheet
   max-height cannot outrank it, so the cap rides this prop. */
const INFO_POPOVER_MAX_HEIGHT_PX = 384;

/**
 * Publish identity for the transcript.
 *
 * A publish re-reads the thread and hands back a fresh object for every stored
 * row, including the rows nothing touched. Keeping the object the previous
 * publish already had is what lets a publish cost one changed row instead of
 * every row: the row below refuses a render when its own inputs are unchanged,
 * and a rebuilt object is otherwise indistinguishable from a changed one.
 */
function sameLocation(a: StaticLocation | undefined, b: StaticLocation | undefined): boolean {
  return a === b || (!!a && !!b && a.lat === b.lat && a.lng === b.lng && a.accuracy === b.accuracy);
}

function sameMessage(a: StoredHumanMessage, b: StoredHumanMessage): boolean {
  return a === b || (a.id === b.id && a.conversationId === b.conversationId
    && a.authorId === b.authorId && a.recipientId === b.recipientId && a.body === b.body
    && a.messageType === b.messageType && a.contextReportId === b.contextReportId
    && a.replyToId === b.replyToId && a.createdAt === b.createdAt
    && a.readByPeer === b.readByPeer && a.readLocally === b.readLocally
    && a.receiptObserved === b.receiptObserved && a.unsentAt === b.unsentAt
    && sameLocation(a.location, b.location)
    && a.server?.eventId === b.server?.eventId && a.server?.sequence === b.server?.sequence);
}

function sameMedia(a: MediaAttachment | undefined, b: MediaAttachment | undefined): boolean {
  return a === b || (!!a && !!b && a.id === b.id && a.messageId === b.messageId
    && a.direction === b.direction && a.sha256 === b.sha256 && a.mime === b.mime
    && a.byteSize === b.byteSize && a.width === b.width && a.height === b.height
    && a.durationMs === b.durationMs && a.expiresAt === b.expiresAt && a.state === b.state);
}

function sameOutbox(a: OutboxEntry, b: OutboxEntry): boolean {
  return a === b || (a.messageId === b.messageId && a.status === b.status && a.attempts === b.attempts
    && a.accepted === b.accepted && a.parked === b.parked && a.nextAttemptAt === b.nextAttemptAt
    && a.expectedEpoch === b.expectedEpoch);
}

/** The previous array's unchanged rows, in the new order. The array itself is
 *  returned when every row is already the one it held, so a `useState` update
 *  with no real change commits nothing. */
function stableRows<T>(previous: T[], next: readonly T[], key: (row: T) => string,
  same: (a: T, b: T) => boolean): T[] {
  const known = new Map(previous.map((row) => [key(row), row] as const));
  let unchanged = previous.length === next.length;
  const merged = next.map((row, index) => {
    const before = known.get(key(row));
    if (before === undefined || !same(before, row)) { unchanged = false; return row; }
    if (previous[index] !== before) unchanged = false;
    return before;
  });
  return unchanged ? previous : merged;
}

/**
 * Everything one row can ask the thread to do, resolved against the render that
 * is current when the reader acts.
 *
 * The screen keeps one forwarder per action for the life of the thread, so a
 * row's handler props never change identity just because a closure was rebuilt;
 * the work itself still runs on this render's state, the same way the screen
 * already keeps its Escape, Back and leave owners current.
 */
interface ChatRowActions {
  /** Open the message actions and record this row as the menu target. */
  openMenu: (messageId: string) => void;
  /** Jump to the message this row quotes. */
  showQuoted: (messageId: string) => void;
  /** The one action list the canonical menu renders. */
  messageActions: (
    message: StoredHumanMessage,
    own: boolean,
    pinned: boolean,
    pinSlotsFull: boolean,
  ) => Array<MenuAction | MenuGroup>;
  /** The live report card a message body links to. */
  reportPreview: (reportId: string) => ReactNode;
  openPhoto: (messageId: string, bytes: ArrayBuffer, mime: string) => void;
  rememberPhoto: (attachmentId: string, content: { bytes: ArrayBuffer; mime: string } | null) => void;
  /** Ask for one full media pass for an attachment that never arrived. */
  checkAgain: () => void;
  retryLocalFailed: (message: StoredHumanMessage) => void;
  retryFailedMember: (message: StoredHumanMessage) => void;
  /** Open the resend sheet for a quarantined message. */
  review: (message: StoredHumanMessage) => void;
  /** Delete a quarantined message's local copy (the sheet's Delete for me). */
  reviewRemove: (message: StoredHumanMessage) => void;
  removePending: (message: StoredHumanMessage) => void;
  /** Toggle this row inside the thread's bulk-selection set. */
  toggleSelect: (messageId: string) => void;
}

/** A row that is not a voice note never reads its clock, and must not be
 *  re-rendered by someone else's playback: one constant object, never replaced. */
const IDLE_PLAYBACK: VoicePlaybackSnapshot = { playingId: null, currentId: null, positionMs: 0, durationMs: 0 };

/** The same empty list for every row that has nothing to remove, so the row's
 *  "is anything pending?" input is one identity rather than a new array. */
const NO_REMOVABLE_MEMBERS: readonly string[] = [];

/** The same empty pin list for every thread without pins. A fresh `[]` here
 *  would give the transcript memo a new dependency on every render. */
const NO_PINNED_IDS: readonly string[] = [];

interface ChatTranscriptRowProps {
  accountId: string;
  conversationId: string;
  name: string | undefined;
  message: StoredHumanMessage;
  own: boolean;
  grouped: boolean;
  /** This row is the wide first cell of a stacked album. */
  wideFirst: boolean;
  overflowCount: number;
  rowOverflow: boolean;
  attachment: MediaAttachment | undefined;
  /** The resolved own-delivery mark: at most one of the next three is set, and
   *  a received row resolves none. `statusLabel` is the sr-only meaning of a
   *  failure mark, never visible prose. */
  statusKind: "sending" | "failed" | "review" | "saved" | null;
  statusLabel: string | null;
  statusTicksRead: boolean | null;
  localFailed: boolean;
  reviewMember: boolean;
  failedMember: boolean;
  removableMembers: readonly string[];
  quoted: StoredHumanMessage | undefined;
  quotedAttachment: MediaAttachment | undefined;
  photoAllowed: boolean;
  busy: boolean;
  reportSafetyKey: string;
  flashClass: string;
  showTime: boolean;
  timeAt: number | undefined;
  playback: VoicePlaybackPort;
  voiceSnapshot: VoicePlaybackSnapshot | null;
  /** This message is on the conversation's pin list right now. The open menu
   *  reads it from here, so a remote pin update reaches a menu that is already
   *  showing instead of leaving a stale Pin/Unpin. */
  pinned: boolean;
  /** The conversation already holds every pin it may hold. */
  pinSlotsFull: boolean;
  /** A bump from "Check again": every media row re-arms its own read. */
  mediaRetryToken: number;
  /** The thread is choosing messages for a bulk action. */
  selecting: boolean;
  /** This row is one of the chosen messages. */
  selected: boolean;
  actions: ChatRowActions;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a === b || (a.length === b.length && a.every((id, index) => id === b[index]));
}

function sameQuoted(a: StoredHumanMessage | undefined, b: StoredHumanMessage | undefined): boolean {
  return a === b || (!!a && !!b && sameMessage(a, b));
}

/**
 * Did anything this row paints move? The screen hands it already-resolved
 * values, so the answer is a comparison of the bubble - never of the message,
 * media and outbox arrays a publish rebuilds whether or not they changed.
 */
function sameRowProps(a: ChatTranscriptRowProps, b: ChatTranscriptRowProps): boolean {
  if (a === b) return true;
  return a.actions === b.actions && a.playback === b.playback
    && a.accountId === b.accountId && a.conversationId === b.conversationId
    && a.name === b.name && a.own === b.own && a.grouped === b.grouped
    && a.wideFirst === b.wideFirst && a.overflowCount === b.overflowCount
    && a.rowOverflow === b.rowOverflow && a.photoAllowed === b.photoAllowed
    && a.busy === b.busy && a.reportSafetyKey === b.reportSafetyKey && a.flashClass === b.flashClass
    && a.showTime === b.showTime && a.timeAt === b.timeAt
    && a.statusKind === b.statusKind && a.statusLabel === b.statusLabel
    && a.statusTicksRead === b.statusTicksRead
    && a.localFailed === b.localFailed && a.reviewMember === b.reviewMember
    && a.failedMember === b.failedMember && sameIds(a.removableMembers, b.removableMembers)
    && a.pinned === b.pinned && a.pinSlotsFull === b.pinSlotsFull
    && a.mediaRetryToken === b.mediaRetryToken
    && a.selecting === b.selecting && a.selected === b.selected
    && sameMessage(a.message, b.message) && sameMedia(a.attachment, b.attachment)
    && sameQuoted(a.quoted, b.quoted) && sameMedia(a.quotedAttachment, b.quotedAttachment)
    // Only a voice note follows the transcript's one player.
    && (a.message.messageType !== "VOICE" || a.voiceSnapshot === b.voiceSnapshot);
}

/**
 * One message row.
 *
 * The DOM order, the day chips and the album wrapper belong to the screen; this
 * component owns everything inside one row and repaints only when one of its own
 * inputs moved. The delivery mark and the run flags arrive already resolved,
 * so a publish that changed one message renders one row and touches nothing else.
 */
function ChatTranscriptRowView({
  accountId, conversationId, name, message, own, grouped, wideFirst, overflowCount, rowOverflow,
  attachment, statusKind, statusLabel, statusTicksRead, localFailed, reviewMember, failedMember, removableMembers,
  quoted, quotedAttachment, photoAllowed, busy, reportSafetyKey, flashClass, showTime, timeAt,
  playback, voiceSnapshot, pinned, pinSlotsFull, mediaRetryToken, selecting, selected, actions,
}: ChatTranscriptRowProps) {
  // An attachment that never arrives stops saying "loading…" on its own clock,
  // not on whoever publishes next.
  const attachmentStale = useAttachmentStale(message, attachment === undefined);
  // A bare emoji is the message: no bubble fill, no quote, no media.
  const emojiOnly = message.unsentAt === undefined && message.messageType === "TEXT"
    && !attachment && !message.replyToId && !message.contextReportId && !message.location
    && isEmojiOnly(message.body);
  // A Klipy GIF or sticker is the message too: no bubble fill, no
  // padding, no frame around it.
  const klipyOnly = message.unsentAt === undefined && message.messageType === "TEXT"
    && !attachment && !message.replyToId && !message.contextReportId && !message.location
    && isBareKlipyMediaBody(message.body);
  // The kind is read from the same body that was just proven to be one
  // bare provider URL. Pre-marker history answers `unknown`, so the
  // surface never calls an old sticker a GIF.
  const klipyKind = message.unsentAt === undefined && isBareKlipyMediaBody(message.body)
    ? klipyMessageKind(message.body) : null;
  const file = message.unsentAt === undefined ? parseChatFileMarker(message.body) : null;
  // Words and their receipt take the tighter chat inset. Kinds with their own
  // surface (emoji, Klipy, document, photo, video, voice) keep their rules.
  const tightBubble = message.messageType === "TEXT";
  // A bare grouped clip is a compact album tile: it has no caption,
  // quote or report context to keep readable, so it fills a square cell
  // instead of forcing the full-width stacked player.
  const bareVideo = grouped && file?.kind === "video" && !message.replyToId
    && !message.contextReportId && chatFileCaption(message.body).trim() === "";
  // A bare document file is the message itself: only the untouched file
  // row earns the compact surface. A caption, quote, report context or
  // location is real bubble content, and every media kind keeps its own
  // renderer, so all of those retain the ordinary padded bubble.
  const documentOnly = file !== null && isDocumentChatFile(file) && !message.replyToId
    && !message.contextReportId && !message.location && chatFileCaption(message.body) === "";
  // A caption, quote, report, location, failure or control keeps the
  // padded bubble readable; only a bare delivered photo owns the surface.
  const mediaOnly = isMediaOnlyMessage(message, attachment, {
    actionable: !!localFailed || !!reviewMember || !!failedMember || removableMembers.length > 0,
  });
  // In selection mode the whole row is one checkbox. Only a message the server
  // already owns can be deleted for me, so a pending row is never offered and
  // never counted in the selection; its content goes inert rather than opening
  // on tap. The row keeps its own DOM and element identity, so entering or
  // leaving selection mode never remounts a photo, a clip or its player.
  const selectable = selecting && !!message.server;
  const chosen = selectable && selected;
  const preview = messagePreview(message);
  const selectionLabel = `Select ${own ? "your message" : `message from ${name || "this member"}`}: ${preview.length > 80 ? `${preview.slice(0, 80)}…` : preview}`;
  function onSelectKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      actions.toggleSelect(message.id);
      return;
    }
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const boundary = event.key === "Home" ? 0 : event.key === "End" ? -1 : null;
    if (step === 0 && boundary === null) return;
    const list = event.currentTarget.closest("ol[aria-label='Messages']");
    if (!list) return;
    const boxes = Array.from(list.querySelectorAll<HTMLElement>('[role="checkbox"]'));
    const index = boxes.indexOf(event.currentTarget);
    if (index < 0) return;
    const next = boundary === null ? index + step : boundary === -1 ? boxes.length - 1 : boundary;
    if (!boxes[next]) return;
    event.preventDefault();
    boxes[next].focus();
  }
  // One receipt node for the row, painted either in normal flow (text, media)
  // or inside the voice transport row, so a voice note never grows a second
  // line just for its time. Delivery states are one mark, never prose: the
  // label is sr-only and the clock glyph stands for an unsettled send.
  const messageStatus = <span className="fb-chat-message-status">
    {showTime && timeAt ? <time className="fb-chat-time" dateTime={new Date(timeAt).toISOString()}>
      {new Date(timeAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
    </time> : null}
    {klipyKind && <span className="fb-chat-expressive-kind">{klipyPreviewLabel(klipyKind)}</span>}
    {own && <>{statusTicksRead !== null ? <ReceiptTicks read={statusTicksRead} />
      : statusKind === "sending" ? <span className="fb-chat-status-sending">
          <Clock3 size={12} aria-hidden="true" /><span className="sr-only">Sending</span>
        </span>
      : statusKind === "failed" || statusKind === "review" ? <span className="fb-chat-status-failed">
          <AlertCircle size={13} aria-hidden="true" /><span className="sr-only">{statusLabel}</span>
        </span>
      : null}
    {reviewMember ? <>
      {/* Quarantine is its own state: one Retry reopens the resend sheet, and
          Remove deletes the parked local copy. Neither is a transport retry. */}
      <button type="button" disabled={busy} onClick={() => actions.review(message)}>Retry</button>
      <button type="button" disabled={busy} onClick={() => actions.reviewRemove(message)}>Remove</button>
    </> : <>
      {localFailed && <button type="button" onClick={() => actions.retryLocalFailed(message)}>Retry</button>}
      {failedMember && <button type="button" onClick={() => actions.retryFailedMember(message)}>Retry</button>}
      {(localFailed || failedMember) && removableMembers.length > 0
        && <button type="button" aria-label={message.messageType === "VOICE" ? "Remove pending voice message" : "Remove pending photo"} onClick={() => actions.removePending(message)}>Remove</button>}
    </>}</>}
  </span>;
  // A word bubble can carry the passive receipt on its own last line. That is
  // only safe when the row has no remedy (Retry/Remove are 48px targets that
  // stay in their own flow), no emoji/Klipy/file surface of its own, and the
  // mark actually has something to say. A link-only body is included: its
  // receipt rides in the preview row. A bare Klipy body is an image row even
  // when it is a reply — the quote header sits above the image, not above
  // ChatMessageText — so `!klipyKind` (not `!klipyOnly` alone) is what proves
  // the body will actually reach ChatMessageText and consume `trailing`.
  const statusHasContent = (showTime && !!timeAt)
    || (own && (statusTicksRead !== null || statusKind === "sending"
      || statusKind === "failed" || statusKind === "review"))
    || !!klipyKind;
  const inlineStatus = message.unsentAt === undefined && statusHasContent
    && message.messageType === "TEXT" && !emojiOnly && !klipyOnly && !klipyKind && !file
    && !!message.body && !isChatFileMarkerBody(message.body)
    && !localFailed && !reviewMember && !failedMember;
  // The voice player owns its row, so its receipt travels inside it instead of
  // rendering again below the bubble.
  const voiceStatusInline = message.messageType === "VOICE" && !!attachment && photoAllowed;
  return <div data-chat-message={message.id}
    data-chat-selectable={selectable ? "" : undefined}
    role={selectable ? "checkbox" : undefined}
    aria-checked={selectable ? selected : undefined}
    aria-label={selectable ? selectionLabel : undefined}
    tabIndex={selecting ? (selectable ? 0 : -1) : -1}
    onClick={selectable ? () => actions.toggleSelect(message.id) : undefined}
    onKeyDown={selectable ? onSelectKeyDown : undefined}
    className={`fb-chat-line-row${wideFirst ? " fb-chat-line-row-wide" : ""}${rowOverflow ? " fb-chat-run-more" : ""}${selecting ? " fb-chat-line-row-selecting" : ""}${chosen ? " fb-chat-line-row-selected" : ""}${flashClass ? " fb-chat-jump-target" : ""}`}>
    {/* The row's own controls keep their element identity but go inert while
        selection is running: a tap can only reach the row checkbox, never the
        photo viewer, a voice transport or the message menu. */}
    <div className="fb-chat-row-surface" inert={selecting || undefined}>
    {/* The same contextual layer the feed and the report card use: a
        400 ms hold (or right-click / Shift+F10) opens the app's own
        menu anchored to this bubble, never a bottom sheet. */}
    <LongPressArea label={own ? "Options for your message" : "Options for received message"}
      disabled={!message.server} className="fb-chat-message-surface"
      onOpen={() => actions.openMenu(message.id)}>
    {({ open, setOpen }) => <>
    <div data-receipt-message={message.messageType === "TEXT" && message.body && message.unsentAt === undefined ? message.id : undefined}
      className={`fb-chat-message${own ? " fb-chat-message-own" : ""}${tightBubble ? " fb-chat-message-tight" : ""}${message.messageType === "VOICE" && attachment && message.unsentAt === undefined ? " fb-chat-message-voice" : ""}${emojiOnly ? " fb-chat-message-emoji" : ""}${klipyOnly ? " fb-chat-message-klipy" : ""}${mediaOnly ? " fb-chat-message-media" : ""}${bareVideo ? " fb-chat-message-video" : ""}${documentOnly ? " fb-chat-message-document" : ""}${flashClass}`}>
    <span className="sr-only">{own ? "You: " : `${name || "Member"}: `}</span>
    {message.unsentAt === undefined && message.replyToId && <button type="button" className="fb-chat-quote"
      onClick={() => actions.showQuoted(message.replyToId!)}
      aria-label={`Quoted message from ${quoted ? (quoted.authorId === accountId ? "you" : name || "this member") : "an unavailable message"}: ${quoted ? replyPreview(quoted) : "unavailable"}. Show original`}>
      {photoAllowed && quotedAttachment && quotedAttachment.state !== "EVICTED"
        && <ChatQuotePhoto accountId={accountId} attachment={quotedAttachment} />}
      <span className="fb-chat-quote-copy">
        <span className="fb-chat-quote-author">{quoted ? (quoted.authorId === accountId ? "You" : name || "Member") : "Quoted message"}</span>
        <span className="fb-chat-quote-preview" dir="auto">{quoted ? replyPreview(quoted) : "Message unavailable"}</span>
      </span>
    </button>}
    {message.unsentAt !== undefined ? <p>Message unsent</p> : <>
    {message.messageType === "MEDIA" && !attachment && <div className="fb-chat-photo"
      style={{ aspectRatio: String(4 / 3), "--fb-chat-photo-ratio": 4 / 3 } as CSSProperties}>
      <div role="status">{missingAttachmentCopy(message, attachmentStale)}
        {attachmentStale && <button type="button" onClick={() => actions.checkAgain()}>Check again</button>}
      </div>
    </div>}
    {message.messageType === "MEDIA" && attachment && photoAllowed && <ChatPhoto key={attachment.id} accountId={accountId} conversationId={conversationId} attachment={attachment} onOpen={actions.openPhoto} onReady={actions.rememberPhoto} overflowCount={rowOverflow ? overflowCount : undefined} retryToken={mediaRetryToken} />}
    {message.messageType === "MEDIA" && attachment && !photoAllowed && <p>Photos are available when you're friends.</p>}
    {message.messageType === "VOICE" && attachment && photoAllowed && <ChatVoice key={attachment.id} accountId={accountId} conversationId={conversationId} attachment={attachment} playback={playback} snapshot={voiceSnapshot ?? IDLE_PLAYBACK}
      status={showTime || own ? messageStatus : undefined} retryToken={mediaRetryToken} />}
    {message.messageType === "VOICE" && attachment && !photoAllowed && <p>Voice messages are available when you're friends.</p>}
    {message.contextReportId && <ChatReportContext reportId={message.contextReportId} safetyKey={reportSafetyKey} />}
    {message.location && <ChatLocation location={message.location} />}
    {file ? <>
      <ChatFile meta={file} tile={bareVideo} />
      {chatFileCaption(message.body) !== "" && <ChatMessageText body={chatFileCaption(message.body)}
        contextReportId={message.contextReportId} renderReportPreview={actions.reportPreview} />}
    </> : message.body && message.unsentAt === undefined && isBareKlipyMediaBody(message.body)
      ? <img className="fb-chat-klipy" src={klipyMessageUrl(message.body)}
          data-media-kind={klipyKind ?? "unknown"}
          alt={klipyKind === "gif" ? "GIF" : klipyKind === "sticker" ? "Sticker" : "Sticker or GIF"}
          loading="lazy" referrerPolicy="no-referrer" />
      : message.body ? (isChatFileMarkerBody(message.body)
          ? <p dir="auto" className={emojiOnly ? "fb-chat-emoji-only" : undefined}>{message.body}</p>
          : <ChatMessageText body={message.body}
              className={emojiOnly ? "fb-chat-emoji-only" : undefined}
              trailing={inlineStatus ? messageStatus : undefined}
              contextReportId={message.contextReportId} renderReportPreview={actions.reportPreview} />)
      : message.messageType === "LOCATION" ? (!message.location && <p>Location unavailable</p>)
      : !attachment && message.messageType !== "MEDIA" && <p>{missingAttachmentCopy(message, attachmentStale)}</p>}
    {!attachment && !message.body && message.messageType !== "MEDIA" && attachmentStale && <button type="button" onClick={() => {
      // A message whose attachment never arrived is not stuck loading:
      // ask for one full pass before telling the reader it is gone.
      actions.checkAgain();
    }}>Check again</button>}
    {!voiceStatusInline && !inlineStatus && messageStatus}
    </>}
    {message.server && <button type="button" className="fb-chat-message-options"
      aria-label={own ? "Options for your message" : "Options for received message"}
      aria-haspopup="menu" aria-expanded={open}
      onClick={() => { setOpen(true); actions.openMenu(message.id); }}>
      <ChevronDown size={16} aria-hidden="true" />
    </button>}
    </div>
    {message.server && <>
      {/* One menu, anchored with an invisible anchor over the whole
          long-press surface; the visible chevron lives in the bubble's
          own corner and opens this same controlled menu. */}
      <ActionMenu anchor label="Message actions"
        placement={own ? "bottom end" : "bottom start"}
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          // Opening the actions is a deliberate press on a message: the
          // same confirmation the media and reaction gestures give, and
          // the target for whatever the chosen action destroys.
          if (next) actions.openMenu(message.id);
        }}
        items={actions.messageActions(message, own, pinned, pinSlotsFull)} />
    </>}
    </>}
    </LongPressArea>
    </div>
    {rowOverflow && <span className="fb-chat-run-more-badge" aria-hidden="true">+{overflowCount}</span>}
  </div>;
}

const ChatTranscriptRow = memo(ChatTranscriptRowView, sameRowProps);

export function ThreadSession({
  accountId,
  conversationId,
  surface = "route",
  active = true,
  onToggleCompact,
  onClose,
  onExpand,
  onUnsentWorkChange,
}: {
  accountId: string;
  conversationId: string;
  /** "route" keeps every current behaviour, including route-owned Escape/Back. */
  surface?: ThreadSurface;
  /** Dock only. false while minimized, occluded or behind a chat route. */
  active?: boolean;
  /** Dock only: the header toggle. The host collapses when open and restores
   *  when minimized; the component stays mounted either way. */
  onToggleCompact?: () => void;
  /** Dock only: called only after the unsent-work guard is satisfied. */
  onClose?: () => void;
  /** Dock only: called only after the unsent-work guard is satisfied. */
  onExpand?: () => void;
  /** Dock only: the host mirrors this to guard its own picker/close paths. */
  onUnsentWorkChange?: (hasUnsent: boolean) => void;
}) {
  const dock = surface === "dock";
  // The panel is a narrow window on a wide display, so the utilities and the
  // third pane are decided by the thread's own box, never by the viewport.
  const pageRef = useRef<HTMLElement>(null);
  // The once-registered Escape/Back owners read the live activity without
  // re-registering over a child layer that already owns the press.
  const activeRef = useRef(active);
  activeRef.current = active;
  // On the wide split the app utilities live at the top-right of the thread,
  // not in the conversation sidebar. On a phone the list page owns them.
  const viewportWidth = useViewportWidth();
  // The measurement is the thread's own box. Before it lands, assume the wide
  // layout only for the full-screen route: a narrow window must never paint
  // the wide extras first just because the display behind it is wide.
  const wideApp = useContentWidth(pageRef, dock ? 0 : viewportWidth) >= MEDIUM_MAX_PX;
  // When the details pane is open it takes the width the header's app utilities
  // used to own; the pane then renders the same controls for the same thread.
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const chat = useMessaging();
  const { hoverLabel } = useHoverLabel();
  // The compact thread header owns the shared magnifier the same way the app
  // bar does; the overlay it opens is route-scoped to the chat search.
  const searchOpen = useGlobalSearchOpen();
  // The dock's conversation-info popover: anchored a few pixels from its own
  // trigger instead of opening the modal sheet.
  const [infoOpen, setInfoOpen] = useState(false);
  const [viewportHeight, setViewportHeight] = useState(() =>
    typeof window === "undefined" ? 0 : Math.round(window.innerHeight),
  );
  const infoMaxHeight = layeredPopoverMaxHeight(viewportHeight, INFO_POPOVER_MAX_HEIGHT_PX);

  // A hidden or minimized dock never leaves its portalled pop-up behind:
  // the surface closes with the window and the draft stays where it was.
  useEffect(() => {
    if (active) return;
    setInfoOpen(false);
  }, [active]);

  useEffect(() => {
    const onResize = () => setViewportHeight(Math.round(window.innerHeight));
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const [cached] = useState(() => getCachedMessagingThreadState(accountId, conversationId));
  const [renderedRevision, setRenderedRevision] = useState(-1);
  const [threadReadFailed, setThreadReadFailed] = useState(false);
  const [threadReadRetry, setThreadReadRetry] = useState(0);
  const runtimeOpen = chat.accountId === accountId && (chat.localReady || chat.status === "ready" || chat.status === "offline");
  // One active lease, not one mounted component: a minimized or occluded
  // window releases the thread to the route screen instead of starving it.
  useEffect(() => {
    if (!runtimeOpen || !active) return;
    return watchMessagingThread(accountId, conversationId);
  }, [runtimeOpen, active, accountId, conversationId]);
  const threadSync = chat.threadSync?.conversationId === conversationId ? chat.threadSync : null;
  const threadReconciled = !!threadSync && (threadSync.mode === "ready" || threadSync.mode === "soft")
    && (threadSync.appliedRevision === undefined || renderedRevision >= threadSync.appliedRevision);
  // A failed refresh must never stop the reader.
  // `threadLive` gates server authority (mark-read, receipts, media upload);
  // the screen itself stays readable and writable from durable local state.
  const threadLive = threadReconciled && !threadReadFailed;
  // A ready-state failure is one of the runtime's fixed, consumer-safe sentences
  // (sync, send or media). The thread that is reading must see it and can retry;
  // a background media pass never relabels an already saved bubble as failed.
  const runtimeNotice = chat.status === "ready" ? chat.error : null;
  // Kept for the server-side effects below, which must not act on authority the
  // client does not currently hold.
  const threadBlocked = !threadLive;
  const row = chat.conversations.find((entry) => entry.conversationId === conversationId);
  const current = chat.currentProjections?.[conversationId];
  const view = current ?? row?.cachedProjection;
  // Presentation only: the label, mute state and management-row presence may
  // survive a routine pass, while `current`, `threadLive` and `threadBlocked`
  // remain the sole authority for every send, read, receipt and media gate.
  const presentationView = presentationProjection(chat, accountId, conversationId, row?.cachedProjection);
  const photoAllowed = view?.mode === "CONNECTED" && !view.ownBlocked && chat.accountId === accountId;
  // The Android share sheet names this conversation and leaves the staged files
  // for its composer. Two entry points share one claim: the live subscription
  // below (the sheet confirmed while this thread was already mounted) and the
  // effect beside `filesSending` (the hand-off already existed when the thread
  // mounted, or the thread has just become able to accept it).
  // Both production mounts key `ThreadSession` by account and conversation
  // (`MessagingThread`, `ChatDock`), so `shareTaken` means "the mount-time claim
  // already ran"; a later hand-off in the same mount is a new share and must
  // still attach, so the subscription path does not consult it.
  // `takePendingShareFor` clears the handoff pointer before it reads, returns
  // `[]` when nothing is pending, never rejects, and keeps the native bytes when
  // its claim fails, so a failed take shows the reader nothing and does not
  // silently delete the share.
  const sendFilesRef = useRef(sendFiles);
  sendFilesRef.current = sendFiles;
  const takeSharedFiles = useCallback(() => {
    void takePendingShareFor(conversationId).then((files) => {
      // Documents travel the file lane: `stageLocalFiles` only accepts photos
      // and videos and would drop what the share sheet already accepted.
      if (files.length > 0) void sendFilesRef.current(files);
    }).catch(() => undefined);
  }, [conversationId]);
  const shareTaken = useRef(false);
  // A hand-off heard while this thread cannot accept a file, or while a send
  // still holds the composer, stays staged: nothing is consumed until the lane
  // is free, so a share is never read and then silently dropped by the guard
  // inside `sendFiles`.
  const shareWaiting = useRef(false);
  const shareCanSend = useRef(false);
  const shareBusy = useRef(false);
  useEffect(() => subscribeShareHandoff((target) => {
    // Another conversation's hand-off is not this composer's to claim.
    if (target !== conversationId) return;
    if (!shareCanSend.current || admissionLatch.current !== null || shareBusy.current) {
      shareWaiting.current = true;
      return;
    }
    takeSharedFiles();
  }), [conversationId, takeSharedFiles]);
  const labels = useLabels(accountId, row ? [row.peerId] : []);
  const person = row ? labels.get(row.peerId) : undefined;
  const name = person?.displayName || person?.username;
  // Long-press is the phone's way into the message actions; the corner chevron
  // is a pointer/keyboard affordance and is hidden from coarse pointers.
  const [storedMessages, setMessages] = useState<StoredHumanMessage[]>(cached?.messages ?? []);
  const [localEchoes, setLocalEchoes] = useState<Array<{ message: StoredHumanMessage; failed: boolean }>>([]);
  const messages = useMemo(() => {
    const ids = new Set(storedMessages.map(message => message.id));
    return [...storedMessages, ...localEchoes.filter(entry => !ids.has(entry.message.id)).map(entry => entry.message)];
  }, [storedMessages, localEchoes]);
  const [outbox, setOutbox] = useState<OutboxEntry[]>(cached?.outbox ?? []);
  const [media, setMedia] = useState<MediaAttachment[]>(cached?.media ?? []);
  const [loaded, setLoaded] = useState(!!cached);
  // Composer text lives outside this component, so closing the window (which
  // unmounts the session) or leaving the route does not throw away what the
  // reader typed. A press empties the field and the stored draft at admission;
  // a refusal puts the words back into an empty field. Unmount, minimize, close
  // and a conversation switch leave the store untouched.
  const [draft, setDraft] = useState(() => readConversationDraft(accountId, conversationId));
  const draftRevision = useRef(0);
  // The committed field text, for a failure that resolves after later typing.
  // State is too late to read from inside an async catch.
  const draftValue = useRef(draft);
  draftValue.current = draft;
  // Resolve the link while the sender is still writing, so the card is already
  // in the device cache the moment the message paints. The delay means a URL
  // that is only passing through the field never starts a request; the send it
  // belongs to is never blocked, because this is a background warm-up.
  useEffect(() => {
    const target = firstPreviewableLink(draft);
    if (!target) return;
    const timer = window.setTimeout(() => {
      void fetchLinkPreview(target);
    }, 800);
    return () => window.clearTimeout(timer);
  }, [draft]);
  // One local pass per opened thread: copy every link this device already knows
  // into the synchronous cache layer, so scrolling back paints finished cards
  // instead of waiting on storage and then on the service. No network, a bounded
  // batch, and a miss leaves that one card to its own fetch. Older pages that
  // arrive later hydrate as they come, and an account change starts a fresh set.
  const hydratedLinks = useRef<{ account: string; urls: Set<string> }>({ account: accountId, urls: new Set() });
  useEffect(() => {
    if (!loaded) return;
    if (hydratedLinks.current.account !== accountId) {
      hydratedLinks.current = { account: accountId, urls: new Set() };
    }
    const seen = hydratedLinks.current;
    const fresh: string[] = [];
    for (const message of messages) {
      const target = firstPreviewableLink(message.body);
      if (!target || seen.urls.has(target)) continue;
      seen.urls.add(target);
      fresh.push(target);
      if (fresh.length >= 60) break;
    }
    if (fresh.length > 0) void hydratePreviewCache(accountId, fresh);
  }, [accountId, loaded, messages]);
  // One composer clear: the revision fence, the field and the stored draft move
  // together, so a remount never shows words the field already dropped.
  const clearDraft = () => {
    draftRevision.current++;
    setDraft("");
    clearConversationDraft(accountId, conversationId);
  };
  // A failed admission gives the admitted words back, but only into an empty
  // field: typing that arrived while the send was in flight is never clobbered.
  const restoreDraft = (words: string) => {
    if (draftValue.current.trim()) return;
    draftRevision.current++;
    setDraft(words);
    writeConversationDraft(accountId, conversationId, words);
  };
  const textAttempts = useRef(new Map<number, string>());
  const textInFlight = useRef(new Set<number>());
  // One synchronous admission owner for this composer. React state is too late
  // for two activations in the same turn (Enter plus a click, a repeated key, a
  // picker item fired twice), so text, photos, files and stickers share this
  // latch. It is one admission at a time: the field stays editable and newer
  // typing is preserved, but a second activation while this one is uncommitted
  // is ignored, never queued. The value is a per-send token, so an earlier send
  // whose refresh is still settling can never release a later send's admission.
  const admissionLatch = useRef<symbol | null>(null);
  // A report-linked entry carries the subject once; the first send consumes it so
  // a later ordinary message is never silently tagged with the same report.
  const route = useLocation();
  const navigate = useNavigate();
  const routeRef = useRef(route); routeRef.current = route;
  // An ambient page query is never a chat intent for the floating window: the
  // dock starts an ordinary conversation and never adopts or rewrites the page
  // underneath (report links stay a route-only entry).
  const queryReport = dock ? null : new URLSearchParams(route.search).get("report");
  const validReport = isUuid(queryReport) ? queryReport : null;
  const [reportContext, setReportContext] = useState(validReport);
  useEffect(() => { setReportContext(validReport); }, [validReport]);
  // The full-screen conversation-info route links back here with an explicit
  // search/media request; consume it once so closing the sheet does not reopen.
  useEffect(() => {
    if (dock) return;
    const params = new URLSearchParams(route.search);
    const requested = params.get("search") === "1" ? "search"
      : params.get("media") === "1" ? "media"
      : params.get("location") === "1" ? "location" : null;
    if (!requested) return;
    setSheet(requested);
    params.delete("search"); params.delete("media"); params.delete("location");
    navigate({ pathname: route.pathname, search: params.toString() ? `?${params}` : "", hash: route.hash },
      { replace: true, state: route.state });
  }, [route, navigate, dock]);
  function clearReportContext(expected: string | null) {
    const latest = routeRef.current, params = new URLSearchParams(latest.search);
    if (expected !== params.get("report")) return;
    params.delete("report"); setReportContext(null);
    navigate({ pathname: latest.pathname, search: params.toString() ? `?${params}` : "", hash: latest.hash },
      { replace: true, state: latest.state });
  }
  const locationAllowed = !threadBlocked && chat.accountId === accountId && chat.status === "ready"
    && current?.mode === "CONNECTED" && !current.ownBlocked;
  // The affordance follows the relationship, not the pass: a routine refresh
  // must not grey the row out or close a composer the reader already opened.
  // The send itself still requires the reconciled authority above.
  const locationReady = chat.accountId === accountId && chat.status === "ready"
    && current?.mode === "CONNECTED" && !current.ownBlocked;
  const locationAuthority = useRef("");
  locationAuthority.current = JSON.stringify([chat.accountId, chat.status, row?.peerId,
    current?.mode, current?.ownBlocked, current?.revision]);
  // Late preparation results are checked against the authority that existed
  // when they started, not against whatever the view says now.
  const photoAuthority = useRef(photoAllowed);
  photoAuthority.current = photoAllowed;
  // Photos are staged, not selected one at a time: the picker takes a real
  // bulk selection with a review surface, so each pick appends an item and every
  // item is reviewed, removed and sent on its own terms.
  const [photos, setPhotos] = useState<StagedChatPhoto[]>([]);
  // A manual "Check again" bumps this: every media row re-arms its own read
  // instead of only re-running the metadata sync, which does nothing for a row
  // whose bytes are healthy but whose gate never opened.
  const [mediaRetryToken, setMediaRetryToken] = useState(0);
  // The tray is also read from async keyboard/paste completions. A ref keeps
  // the cap and ordering check against the list the reader actually sees.
  const photosRef = useRef<StagedChatPhoto[]>([]);
  photosRef.current = photos;
  // Captured before every await and compared again at tray mutation and send.
  const conversationOwner = useRef({ accountId, conversationId });
  conversationOwner.current = { accountId, conversationId };
  // Per-file admission ids and the caption that first travelled with them
  // survive an uncertain send, so a retry of the same staged animation or video
  // is never a second message and never picks up text typed after the failure.
  const fileAdmissions = useRef(new Map<string, { messageId: string; createdAt: number; caption: string }>());
  // The object a staged file already stored. A refused send keeps it, so the
  // retry in the tray resends those exact bytes instead of asking for a picker
  // grant that may already be gone. Cleared when the item leaves the tray or
  // its message lands.
  const fileUploads = useRef(new Map<string, ChatFileMeta>());
  const [composerFocused, setComposerFocused] = useState(false);
  // A press on the composer is an earlier signal than its focus event, so the
  // native flag can be set while the IME is still opening. It only widens WHEN
  // arrival is advertised; commit still requires the live owner below.
  const [composerIntent, setComposerIntent] = useState(false);
  const keyboardSession = useRef<KeyboardMediaSession | null>(null);
  const [photoSending, setPhotoSending] = useState(false);
  // A reply to an incoming request accepts it first. While that one round trip
  // runs, the composer is read-only so a draft typed during the wait cannot be
  // half-sent by the reply that is already in flight.
  const [requestAccepting, setRequestAccepting] = useState(false);
  const requestAcceptingRef = useRef(false);
  // The relationship epoch whose incoming request this composer already
  // accepted. A later reply skips a round trip the server would refuse as
  // already connected.
  const acceptedRequestEpoch = useRef<string | null>(null);
  const [filesSending, setFilesSending] = useState(false);
  shareCanSend.current = runtimeOpen && !!row && photoAllowed;
  shareBusy.current = photoSending || filesSending;
  // Claim the staged share as soon as this thread can take one. The two send
  // flags are dependencies so a hand-off deferred during an upload is claimed
  // when the lane frees, and `shareTaken` still means "the mount-time claim
  // already ran" — the subscription path is what serves later shares.
  useEffect(() => {
    if (!shareCanSend.current) return;
    if (admissionLatch.current !== null || shareBusy.current) return;
    if (!shareTaken.current) {
      shareTaken.current = true;
      shareWaiting.current = false;
      takeSharedFiles();
      return;
    }
    if (!shareWaiting.current) return;
    shareWaiting.current = false;
    takeSharedFiles();
  }, [runtimeOpen, row, photoAllowed, filesSending, photoSending, takeSharedFiles]);
  const [draftViewer, setDraftViewer] = useState<{ key: string } | null>(null);
  // Voice is a real capability: one recorder and one transcript player per
  // conversation. Nothing opens the microphone until the user taps Voice.
  const [voice] = useState(() => ({
    recorder: createVoiceRecorder(browserVoiceDeps()),
    player: createVoicePlayback(browserVoicePlaybackPorts()),
  }));
  const [voiceStatus, setVoiceStatus] = useState<VoiceRecorderState["status"]>("idle");
  const [voiceRecording, setVoiceRecording] = useState<VoiceRecording | null>(null);
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const [playbackSnapshot, setPlaybackSnapshot] = useState<VoicePlaybackSnapshot>({
    playingId: null, positionMs: 0, durationMs: 0 });
  const [voiceUrl, setVoiceUrl] = useState<string | null>(null);
  // A voice send crosses two different boundaries. Finalizing the container and
  // hashing the bytes are preparation: nothing has left this screen, so leaving
  // still discards the note. From the service call onward the durable outbox
  // owns it, and leaving neither discards nor cancels it.
  const [voiceSendPhase, setVoiceSendPhase] = useState<"idle" | "preparing" | "sending">("idle");
  const voiceSending = voiceSendPhase !== "idle";
  // Set by an explicit discard, so a finalize or hash already in flight cannot
  // reach the service after the reader threw the note away.
  const voiceSendDiscarded = useRef(false);
  const voiceSupported = voiceRecordingSupported();
  const voiceAllowed = photoAllowed && voiceSupported;
  // A leave gesture never drops work the reader has not sent. Typed text is not
  // that work any more: it lives in the session draft store and comes back on
  // the next mount (see `conversationDrafts`), so only staged photos and a
  // recording that has not reached the service ask for an explicit choice. A
  // clean conversation still leaves at once. Escape and Android Back share this
  // one path, and a layer that is already open keeps its own press.
  const [confirmLeave, setConfirmLeave] = useState(false);
  // What the leave question is guarding: the route screen navigates, the dock
  // closes, or the dock opens the full route. One dialog, one canonical guard.
  const [leaveIntent, setLeaveIntent] = useState<"route" | "close" | "expand">("route");
  // Bulk selection is interaction state, never stored data: it holds message ids
  // for the rows on screen and dies with the thread. Only a server-owned message
  // can be deleted for me, so only those rows become checkboxes.
  const [selecting, setSelecting] = useState(false);
  const [selectedMessageIds, setSelectedMessageIds] = useState<ReadonlySet<string>>(() => new Set());
  const [bulkConfirm, setBulkConfirm] = useState(false);
  // The count the open question names, frozen at open: a publish that removes a
  // row mid-flight must not rewrite the sentence under the reader.
  const [bulkTotal, setBulkTotal] = useState(0);
  const selectingRef = useRef(selecting);
  selectingRef.current = selecting;
  const selectionReturnFocus = useRef(false);
  const selectionCancel = useRef<HTMLButtonElement>(null);
  const bulkDeleteButton = useRef<HTMLButtonElement>(null);
  const backToChats = useRef<HTMLAnchorElement>(null);
  const bulkDialogWasOpen = useRef(false);
  const selectedMessages = useMemo(() => messages.filter(
    (message) => selectedMessageIds.has(message.id) && !!message.server), [messages, selectedMessageIds]);
  const selectedCount = selectedMessages.length;
  const exitSelection = useCallback(() => {
    // Cancelling and Escape both hand focus back to Back to chats, because the
    // mode now begins from a message's actions; the layout effect below performs
    // the move once the bar is gone.
    selectionReturnFocus.current = true;
    setSelecting(false);
    setSelectedMessageIds(new Set());
    setBulkConfirm(false);
  }, []);
  const beginSelection = () => {
    setSelectedMessageIds(new Set());
    setSelecting(true);
    haptic("commit");
  };
  // Entering puts focus on the bar's cancel control; leaving returns it to the
  // screen's own back link, because selection is now entered from a message's
  // actions rather than a header control. Focus always lands on a node that
  // still exists instead of a removed row or the document body: the dock paints
  // no back link, so the conversation region is the fallback there.
  useLayoutEffect(() => {
    if (selecting) { selectionCancel.current?.focus({ preventScroll: true }); return; }
    if (!selectionReturnFocus.current) return;
    selectionReturnFocus.current = false;
    (backToChats.current ?? pageRef.current)?.focus({ preventScroll: true });
  }, [selecting]);
  // Closing the bulk confirmation returns focus to the control that opened it,
  // unless the whole mode ended (success) and focus moved to Back to chats.
  useLayoutEffect(() => {
    const wasOpen = bulkDialogWasOpen.current;
    bulkDialogWasOpen.current = bulkConfirm;
    if (wasOpen && !bulkConfirm && selecting) {
      (bulkDeleteButton.current ?? selectionCancel.current)?.focus({ preventScroll: true });
    }
  }, [bulkConfirm, selecting]);
  const voiceActive = voiceStatus === "starting" || voiceStatus === "recording"
    || voiceStatus === "pausing" || voiceStatus === "review";
  // Past admission the note is in the outbox, so leaving does not recall it and
  // "will be discarded" would be a false promise. Preparation is still work
  // this screen can lose. Typed text is kept in the session draft store, so the
  // question never names it: only the staged attachments and the active note
  // below die with the window.
  const voiceAtRisk = voiceActive && voiceSendPhase !== "sending";
  const hasUnsentWork = photos.length > 0 || voiceAtRisk;
  const stagedVideos = photos.some((item) => item.kind === "video");
  const stagedAttachments = stagedVideos
    || photos.some((item) => item.kind === "animation" || item.kind === "file");
  // Only a prepared still or animation has a frame to review; a video has no
  // poster, so the shared viewer counts and pages through the frames that
  // actually exist instead of inventing one.
  const reviewablePhotos = photos.filter((item) => !!item.url && (!!item.prepared || !!item.file));
  const unsentParts = [
    photos.length > 0 ? (stagedAttachments ? "attachments" : "photos") : null,
    voiceAtRisk ? "recording" : null,
  ].filter((part): part is string => part !== null);
  const unsentCopy = unsentParts.length === 1 ? `Your unsent ${unsentParts[0]} will be discarded.`
    : unsentParts.length > 1
      ? `Your unsent ${unsentParts.slice(0, -1).join(", ")} and ${unsentParts[unsentParts.length - 1]} will be discarded.`
      : null;
  // The boundary can move while the question is open: once the note is admitted
  // there is nothing left to discard, so the question goes away rather than
  // standing there with an empty promise.
  useEffect(() => {
    if (confirmLeave && !hasUnsentWork) setConfirmLeave(false);
  }, [confirmLeave, hasUnsentWork]);
  // Refs keep the one registered gesture owner current without re-registering
  // it over a child layer that already owns the press.
  const unsentWork = useRef(hasUnsentWork);
  unsentWork.current = hasUnsentWork;
  // The host mirrors this boolean to refuse its own picker/close paths; the
  // work itself never leaves this component.
  useEffect(() => { onUnsentWorkChange?.(hasUnsentWork); }, [hasUnsentWork, onUnsentWorkChange]);
  const leaveThread = useRef<(intent?: "route" | "close" | "expand") => void>(() => undefined);
  leaveThread.current = (intent = "route") => {
    // Explicit consent releases the microphone here; no gesture does it alone.
    // A note the service already holds is not discarded: it is in the outbox
    // and leaving must not pretend to cancel it.
    if (voiceAtRisk) discardVoice();
    setConfirmLeave(false);
    if (!dock) { navigate(CHATS_PATH, { replace: true }); return; }
    // A clean dock close never writes history or moves the page underneath.
    if (intent === "expand") onExpand?.(); else onClose?.();
  };
  const requestLeave = useRef<(intent?: "route" | "close" | "expand") => void>(() => undefined);
  requestLeave.current = (intent = "route") => {
    if (unsentWork.current) { setLeaveIntent(intent); setConfirmLeave(true); return; }
    leaveThread.current(intent);
  };
  // Set while a press is handed to an open layer's own Escape handling, so the
  // same key cannot also leave the conversation.
  const delegatedPress = useRef(false);
  const closeOpenLayer = () => {
    delegatedPress.current = true;
    try {
      // Dispatched inside the document so the layer's own capture/bubble
      // listener (document, window or a picker trigger) is the one that runs.
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    } finally { delegatedPress.current = false; }
  };
  const closeLayer = useRef(closeOpenLayer);
  closeLayer.current = closeOpenLayer;
  // Escape leaves a conversation for the canonical chat list once every open
  // layer has had the press. A composing field, a repeated key or a modifier is
  // never a leave gesture. The route screen owns the gesture only on its own
  // route (a legacy/redirect mount is not a chat screen); the dock owns it
  // whenever it is the active surface, whatever page it floats over.
  useEffect(() => {
    const leaveOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing
        || event.keyCode === 229 || event.repeat || event.ctrlKey || event.altKey
        || event.metaKey || event.shiftKey) return;
      if (dock ? !activeRef.current : !isChatThreadPath(routeRef.current.pathname)) return;
      if (delegatedPress.current) return;
      // A layer owns this press even when focus sits outside it: the canonical
      // modal stack, or an open dialog/menu/picker (the phone navigation drawer
      // is one). Leaving underneath it would be the same key acting twice.
      if (modalLayerCount() > 0 || document.querySelector(OPEN_LAYER_SELECTOR)) return;
      event.preventDefault();
      // Selection mode is the innermost mode of the thread: Escape cancels it
      // before the same press can also leave the conversation.
      if (selectingRef.current) { exitSelection(); return; }
      requestLeave.current("close");
    };
    window.addEventListener("keydown", leaveOnEscape);
    return () => window.removeEventListener("keydown", leaveOnEscape);
  }, [dock, exitSelection]);
  // Android Back asks the same question, but only after every open layer has
  // had its own press: layers register when they open, so the topmost wins. A
  // layer with no Back handler of its own is closed through its Escape path.
  useEffect(() => registerBackInterceptor(() => {
    if (dock ? !activeRef.current : !isChatThreadPath(routeRef.current.pathname)) return false;
    if (modalLayerCount() > 0 || document.querySelector(OPEN_LAYER_SELECTOR)) {
      closeLayer.current();
      return true;
    }
    if (selectingRef.current) { exitSelection(); return true; }
    requestLeave.current("close");
    return true;
  }), [dock, exitSelection]);
  const [viewer, setViewer] = useState<{ id: string; items: MediaViewerItem[] } | null>(null);
  const readyPhotos = useRef(new Map<string, { bytes: ArrayBuffer; mime: string }>());
  const rememberPhoto = useCallback((id: string, content: { bytes: ArrayBuffer; mime: string } | null) => {
    if (content) readyPhotos.current.set(id, content); else readyPhotos.current.delete(id);
  }, []);
  const viewerUrls = useRef(new Set<string>());
  // The viewer's newest open wins: a slower earlier read must not replace the
  // photo the reader just tapped, and an unmounted thread must not allocate.
  const viewerGeneration = useRef(0);
  const stagedUrls = useRef(new Set<string>());
  // Per-photo admission: ids belong to the durable draft owner and must survive
  // an uncertain admission, so a retry of one photo is the same photo.
  const photoAdmissions = useRef(new Map<string, { metadata: MediaMetadata; caption: string; createdAt: number }>());
  // True between opening the native picker and its result: render state must
  // not cancel a selection the platform is still holding.
  const picking = useRef(false);
  const admission = useRef<{ metadata: MediaMetadata; caption: string; messageType?: "MEDIA" | "VOICE" } | null>(null);
  // A failed photo/voice admission keeps its ids for an identical retry, but the
  // composer must let that retry be sent without letting the attachment change.
  const [admissionFailed, setAdmissionFailed] = useState(false);
  const photoInput = useRef<HTMLInputElement>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // A mute toggle is an in-place preference: only its own switch waits for the
  // server. It never raises the page-wide `busy`, so the conversation info does
  // not grey out and re-paint while the request runs (owner 2026-12-05).
  const [muting, setMuting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sendStatus, setSendStatus] = useState<string | null>(null);
  const [sheet, setSheet] = useState<"actions" | "search" | "media" | "location" | "end" | "delete" | "unsend" | "clear" | "review" | "forward" | null>(null);
  const [dateJumpOpen, setDateJumpOpen] = useState(false);
  // The day the picker opens on. A divider names its own day; the search
  // sheet's Jump to date has none and keeps the newest day. Cleared on close so
  // the next opener never inherits someone else's day.
  const [dateJumpFocus, setDateJumpFocus] = useState<string | undefined>(undefined);
  const [showJump, setShowJump] = useState(false);
  useLayoutEffect(() => { if (!locationAllowed) setSheet(previous => previous === "location" ? null : previous); }, [locationAllowed]);
  // Forwarding offers the other conversations in the same snapshot. The open
  // thread is never a destination: it is the source, and forwarding into it
  // would be an invisible duplicate. Names and avatars come from the same
  // identity cache the list uses, and are fetched only while the sheet is open.
  const forwardTargets = useMemo(
    () => chat.conversations.filter((entry) => entry.conversationId !== conversationId),
    [chat.conversations, conversationId]);
  const forwardLabels = useLabels(accountId, sheet === "forward" ? forwardTargets.map((entry) => entry.peerId) : []);
  const [messageQuery, setMessageQuery] = useState("");
  const [jumpTo, setJumpTo] = useState<string | null>(null);
  // A date jump begins while the picker is still animating out. Its focus trap
  // would hand focus back to the day button after the scroll, so that one jump
  // waits for every modal layer to clear. Other jumps start at once: their
  // launcher is gone with the sheet, so nothing can steal the row's focus.
  const jumpAfterSheet = useRef(false);
  // Two alternating keyframes restart the same transient ring when the same
  // quote is tapped twice; the state clears when the ring has finished.
  const [flash, setFlash] = useState<{ id: string; nonce: number } | null>(null);
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  // The message a new send answers. It stays until that send is admitted, so a
  // failed send keeps the context instead of silently dropping the quote.
  const [replyTo, setReplyTo] = useState<{ id: string; label: string; preview: string } | null>(null);
  const [reportTarget, setReportTarget] = useState<"account" | "message" | null>(null);
  // The hidden copy of an unsent message. Ids enable the report action; the body
  // is fetched only when the report sheet is actually opened.
  const [heldMessageIds, setHeldMessageIds] = useState<ReadonlySet<string>>(() => new Set());
  const [reportHold, setReportHold] = useState<{ messageId: string; body: string } | null>(null);
  // A hidden window must not leave its own sheets, viewers or confirms
  // portalled above a page it no longer owns. Only presentation state is
  // cleared: the draft, staged media and an open recording stay exactly where
  // they were, and nothing is sent.
  useEffect(() => {
    if (active) return;
    setSheet(null);
    setInfoOpen(false);
    setViewer(null);
    setDraftViewer(null);
    setCameraOpen(false);
    setConfirmLeave(false);
    setReportTarget(null);
    setReportHold(null);
    setSelectedMessageId(null);
    setSelecting(false);
    setSelectedMessageIds(new Set());
    setBulkConfirm(false);
  }, [active]);
  // A row menu is the one transient this component cannot unmount: its open
  // state lives inside each LongPressArea, and its panel is a body portal that
  // would float over whatever page the reader moved to. Hiding the window
  // closes it through the same canonical layer bridge every layer answers, one
  // press per layer so an open submenu unwinds first. `selectedMessageId` is
  // set only when this thread opened a menu, so another surface's stays alone.
  const menuOpen = useRef(false);
  menuOpen.current = selectedMessageId !== null;
  useEffect(() => {
    if (active || !menuOpen.current) return;
    let frame = 0;
    let presses = 0;
    const closeTopMenu = () => {
      if (!document.querySelector(".fb-action-menu")) return;
      closeLayer.current();
      if (++presses < 3) frame = window.requestAnimationFrame(closeTopMenu);
    };
    closeTopMenu();
    return () => { if (frame) window.cancelAnimationFrame(frame); };
  }, [active]);
  const [docVisible, setDocVisible] = useState(() => document.visibilityState === "visible");
  // "Showing" folds the document and this surface together, so a minimized,
  // occluded or behind-a-route window never reads, inserts or observes. Live
  // receipts additionally pause under any modal layer the reader is in.
  const visible = docVisible && active;
  const modalLayerOpen = useAnyModalLayerOpen();
  const receiptsActive = visible && !modalLayerOpen;
  // Live contexts authorize NEW observations only. Historical Read facts are
  // durable and never disappear just because consent/context/connection changes.
  const receiptAuthority = current ? JSON.stringify([accountId, conversationId, current.peerId,
    current.epoch, current.mode, current.requestEpoch, current.ownBlocked]) : null;
  const [readIds, setReadIds] = useState<Set<string>>(() => new Set());
  const confirmedReads = useRef(new Set<string>());
  const confirmedObservations = useRef(new Set<string>());
  const composer = useRef<HTMLTextAreaElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  // One owner for follow intent and the visible message: message commits,
  // media reflow, resize and visibility resume all restore this point. The id
  // list keeps its identity across unrelated renders so typing a draft never
  // rebuilds the anchor key.
  const messageIds = useMemo(() => messages.map((message) => message.id), [messages]);
  const transcript = useTranscriptAnchor({
    container: scroll,
    conversationKey: `${accountId}:${conversationId}`,
    messageIds,
    enabled: loaded,
    onDistance: (distance) => setShowJump(distance > JUMP_PX),
  });
  // The transcript's own calendar span, in the local days its dividers name.
  // Bounds are derived from the messages on screen, never from the clock, so a
  // reader can reach an old or future-dated thread.
  const chatDayRange = useMemo(() => {
    let oldest: number | undefined;
    let newest: number | undefined;
    for (const message of messages) {
      if (message.createdAt === undefined) continue;
      if (oldest === undefined || message.createdAt < oldest) oldest = message.createdAt;
      if (newest === undefined || message.createdAt > newest) newest = message.createdAt;
    }
    if (oldest === undefined || newest === undefined) return null;
    return { min: localDayKey(oldest), max: localDayKey(newest) };
  }, [messages]);
  /** Scroll and focus the first message on or after one local day. A thread
   * whose chosen day has no row lands on its last message instead of nowhere. */
  const jumpToDay = (day: string) => {
    const target = messages.find((message) => message.createdAt !== undefined
      && localDayKey(message.createdAt) >= day) ?? messages[messages.length - 1];
    if (!target) return;
    transcript.suspend();
    setJumpTo(target.id);
    setSheet(null);
  };
  /** One calendar entry for the divider and the search sheet. A single-day
   * thread has nothing to choose, so it jumps straight to that day. A divider
   * opens the picker on the day it names; an opener with no day keeps the
   * newest one. */
  const openDateJump = (day?: string) => {
    if (!chatDayRange) return;
    if (chatDayRange.min === chatDayRange.max) { jumpToDay(chatDayRange.min); return; }
    setDateJumpFocus(day && day !== "" ? day : chatDayRange.max);
    setSheet(null);
    setDateJumpOpen(true);
  };
  const closeDateJump = () => {
    setDateJumpOpen(false);
    setDateJumpFocus(undefined);
  };
  const chooseDateJump = (iso: string) => {
    jumpAfterSheet.current = true;
    closeDateJump();
    jumpToDay(iso);
  };
  const lastMarked = useRef(0);
  // A capture started when the app resumes, kept across the render that follows
  // so the read it must precede can wait for it.
  const resumeCapture = useRef<{ key: string; promise: Promise<void> } | null>(null);
  // The conversation whose entry capture has been armed. It is a ref, not state,
  // because arming must not render. The key changes with the conversation, so a
  // reused instance arms the next thread instead of inheriting this one.
  const entryCapture = useRef<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      viewerGeneration.current++;
      for (const url of viewerUrls.current) URL.revokeObjectURL(url);
      viewerUrls.current.clear();
      for (const url of stagedUrls.current) URL.revokeObjectURL(url);
      stagedUrls.current.clear();
      // A refused document or video keeps its stored object only while this
      // tray can retry it. Leaving the screen removes that surface, so release
      // every kept object instead of stranding bytes no message can name.
      for (const meta of fileUploads.current.values()) void removeChatFile(meta.key);
      fileUploads.current.clear();
    };
  }, []);
  // A late result may only touch the thread it was submitted to. The session is
  // keyed by account and conversation, so another thread normally remounts;
  // this fence keeps a reused instance from writing the previous thread's
  // draft, notice, reply or report context into the new one.
  const ownsThread = (owner: { accountId: string; conversationId: string }) =>
    alive.current && conversationOwner.current.accountId === owner.accountId
    && conversationOwner.current.conversationId === owner.conversationId;
  useLayoutEffect(() => {
    if (photoAllowed) return;
    // A native picker that is still open must survive the projection refresh
    // that runs when the app returns to the foreground: cancelling here made a
    // perfectly good selection vanish with no strip and no error. A staged
    // photo that never finished preparing is disclosed instead of sent.
    setPhotos((list) => {
      let changed = false;
      const next = list.map((item) => {
        if (item.prepared || item.error || !item.preparing) return item;
        changed = true;
        return { ...item, preparing: false, error: true };
      });
      return changed ? next : list;
    });
  }, [photoAllowed]);
  // The recorder's 200 ms tick must not repaint the transcript: the parent
  // keeps only lifecycle facts, and the timestamping strip subscribes itself.
  useEffect(() => voice.recorder.subscribe((next) => {
    setVoiceStatus(next.status);
    if (next.status === "review") { setVoiceRecording(next.recording); setVoiceNotice(null); }
    else if (next.status === "error") { setVoiceRecording(null); setVoiceNotice(next.message); }
    else if (next.status === "idle") { setVoiceRecording(null); setVoiceNotice(null); }
  }), [voice]);
  useEffect(() => voice.player.subscribe(setPlaybackSnapshot), [voice]);
  useEffect(() => {
    if (voiceStatus !== "review" || !voiceRecording) { setVoiceUrl(null); return; }
    const url = URL.createObjectURL(voiceRecording.blob);
    setVoiceUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [voiceStatus, voiceRecording]);
  // Leaving the app, closing the tab or unmounting never leaves a hot mic.
  useEffect(() => {
    const release = () => {
      if (document.visibilityState !== "hidden") return;
      // Leaving the tab closes the microphone AND tells the view, so a return
      // does not show a recording that no longer exists.
      voice.recorder.discard();
    };
    document.addEventListener("visibilitychange", release);
    window.addEventListener("pagehide", release);
    return () => {
      document.removeEventListener("visibilitychange", release);
      window.removeEventListener("pagehide", release);
      voice.recorder.teardown();
      voice.player.teardown();
    };
  }, [voice]);
  useLayoutEffect(() => {
    if (voiceAllowed) return;
    // discard() emits idle; teardown() is silent, which left a "Recording"
    // strip on screen for a recorder that no longer existed.
    voice.recorder.discard(); voice.player.pause();
  }, [voiceAllowed, voice]);
  const viewerItems = photoAllowed ? viewer?.items.filter((item) => messages.some((message) => message.id === item.id && message.unsentAt === undefined)
    && media.some((attachment) => attachment.messageId === item.id)) ?? [] : [];
  const activeViewer = viewer && viewerItems.some((item) => item.id === viewer.id) ? viewer : null;
  // The staged tray reuses the same inspection surface as the feed: swipe,
  // thumbnails, zoom and counter, over the photos about to be sent.
  const draftViewerItems: MediaViewerItem[] = photos.flatMap((item) => item.url
    ? [{ id: item.key, src: item.url, width: item.width ?? item.prepared?.width ?? null,
        height: item.height ?? item.prepared?.height ?? null,
        alt: item.kind === "animation" ? "Attachment to send" : "Photo to send" }]
    : []);
  const draftViewerIndex = draftViewer ? draftViewerItems.findIndex((item) => item.id === draftViewer.key) : -1;
  useLayoutEffect(() => {
    if (draftViewer && draftViewerIndex < 0) setDraftViewer(null);
  }, [draftViewer, draftViewerIndex]);
  useLayoutEffect(() => {
    if (viewer) {
      const retained = new Set(activeViewer ? viewerItems.map((item) => item.src) : []);
      for (const url of viewerUrls.current) if (!retained.has(url)) { URL.revokeObjectURL(url); viewerUrls.current.delete(url); }
      if (!activeViewer) setViewer(null);
    }
  }, [viewer, activeViewer, viewerItems]);
  function startReply(message: StoredHumanMessage) {
    if (message.unsentAt !== undefined) return;
    setReplyTo({ id: message.id, label: message.authorId === accountId ? "You" : name || "Member",
      preview: replyPreview(message) });
    haptic("commit");
    composer.current?.focus();
  }
  async function openPhoto(id: string, bytes: ArrayBuffer, mime: string) {
    if (!photoAllowed) return;
    const generation = ++viewerGeneration.current;
    setDraftViewer(null);
    // The viewer pages through every live photo in the conversation. Photos outside the lazy-read
    // margin are read here, on the explicit open, so the counter names the
    // real sequence instead of only the cells that happened to be on screen.
    const scope = messages.filter((message) => message.unsentAt === undefined && message.messageType === "MEDIA")
      .map((message) => message.id);
    const resolved = await Promise.all(scope.map(async (messageId) => {
      const message = messages.find((entry) => entry.id === messageId);
      if (!message || message.unsentAt !== undefined) return null;
      const attachment = media.find((entry) => entry.messageId === messageId);
      if (!attachment) return null;
      let available = readyPhotos.current.get(attachment.id);
      if (!available && messageId === id) available = { bytes, mime };
      if (!available && attachment.state !== "EVICTED") {
        const stored = await readMessagingMedia(accountId, attachment.id).catch(() => null);
        if (stored) {
          const copy = stored.slice(0);
          available = { bytes: copy, mime: attachment.mime };
          readyPhotos.current.set(attachment.id, available);
        }
      }
      return available ? { messageId, available, attachment } : null;
    }));
    // A newer tap or an unmounted thread invalidates this run before it can
    // allocate URLs or replace the viewer the reader is now looking at.
    if (generation !== viewerGeneration.current || !alive.current) return;
    const items: MediaViewerItem[] = resolved.flatMap((entry) => {
      if (!entry) return [];
      const src = URL.createObjectURL(new Blob([entry.available.bytes.slice(0)], { type: entry.available.mime }));
      viewerUrls.current.add(src);
      // Only a still photo with the durable record the export service reads may
      // save: the staged tray never reaches this path, and voice records keep
      // their own controls. Without this record no Download control appears.
      const savable = isImageMime(entry.attachment.mime) && entry.attachment.byteSize > 0;
      return [{ id: entry.messageId, src, width: entry.attachment.width, height: entry.attachment.height, alt: "Conversation photo",
        onSave: savable ? () => saveConversationPhoto(accountId, entry.attachment, entry.available.bytes, src) : undefined }];
    });
    setViewer({ id, items });
  }
  function closePhoto() {
    setViewer(null);
    for (const url of viewerUrls.current) URL.revokeObjectURL(url);
    viewerUrls.current.clear();
  }
  /** Reserve a review slot before importing, so a bulk pick keeps its order
   *  even when one photo imports faster than the next. */
  function reserveStaged(count: number): StagedChatPhoto[] {
    const slots = Array.from({ length: count }, () => ({
      key: `staged-${crypto.randomUUID()}`, preparing: true,
    }));
    setPhotos((list) => [...list, ...slots]);
    return slots;
  }
  function releaseStagedUrl(item: StagedChatPhoto) {
    if (!item.url) return;
    URL.revokeObjectURL(item.url);
    stagedUrls.current.delete(item.url);
  }
  function removeStaged(key: string) {
    if (photoSending) return;
    // Release outside the state updater: an updater may be invoked speculatively
    // and must stay pure. Revoking from inside it could drop the blob URL of a
    // tile that is still staged (the blank-tile defect), and React calls it
    // twice in StrictMode.
    const item = photosRef.current.find((entry) => entry.key === key);
    if (item) releaseStagedUrl(item);
    photoAdmissions.current.delete(key);
    fileAdmissions.current.delete(key);
    setPhotos((list) => list.filter((entry) => entry.key !== key));
    // Removing the row removes the only thing that could resend its object:
    // release the stored bytes instead of leaving an object no message names.
    const stored = fileUploads.current.get(key);
    if (stored) { fileUploads.current.delete(key); void removeChatFile(stored.key); }
    setAdmissionFailed(false);
    setError(null);
  }
  async function prepareStaged(slot: StagedChatPhoto, source: File) {
    try {
      const prepared = await prepareMessagingPhoto(source);
      if (!alive.current) return;
      // Preparation that completes after the connection no longer allows
      // photos must not resurrect a draft it already disclosed as failed.
      if (!photoAuthority.current) {
        setPhotos((list) => list.map((item) => item.key === slot.key ? { ...item, source, preparing: false, error: true } : item));
        return;
      }
      const url = URL.createObjectURL(new Blob([prepared.bytes.slice(0)], { type: prepared.mime }));
      stagedUrls.current.add(url);
      setPhotos((list) => list.map((item) => item.key === slot.key ? { ...item, source, prepared, url, preparing: false, error: false } : item));
    } catch {
      // One unreadable photo fails alone and keeps its place in the tray.
      if (alive.current) setPhotos((list) => list.map((item) => item.key === slot.key ? { ...item, source, preparing: false, error: true } : item));
    }
  }
  async function retryStaged(item: StagedChatPhoto) {
    if (!item.source) { removeStaged(item.key); return; }
    photoAdmissions.current.delete(item.key);
    fileAdmissions.current.delete(item.key);
    setPhotos((list) => list.map((entry) => entry.key === item.key ? { ...entry, preparing: true, error: false } : entry));
    await stageImage(item, item.source);
  }
  /**
   * One picked image. An animated container (GIF, APNG, animated WebP) keeps its
   * frames on the existing private file lane instead of being flattened into a
   * still; every other image goes through the canonical photo codec unchanged.
   * Only a container that can animate costs the extra header read.
   */
  async function stageImage(slot: StagedChatPhoto, source: File) {
    const declared = source.type.toLowerCase();
    const animatable = declared === "" || declared === "image/gif"
      || declared === "image/png" || declared === "image/apng" || declared === "image/webp";
    const kind = animatable ? await classifyClipboardImage(source).catch(() => null) : null;
    if (kind !== "animation") { await prepareStaged(slot, source); return; }
    // The file lane carries those frames verbatim, so its ceiling applies before
    // the first byte is read: an oversized animation says why instead of being
    // quietly flattened into one frame.
    const problem = validateChatFile(source);
    const markFailed = () => {
      if (!alive.current) return;
      setPhotos((items) => items.map((entry) => entry.key === slot.key
        ? { ...entry, source, preparing: false, error: true } : entry));
    };
    if (problem) { if (alive.current) setError(problem); markFailed(); return; }
    try {
      // Sanitized so comments and metadata never travel, with frames, delays,
      // loop count and transparency intact.
      // APNG is sniffed as PNG, so the verifier's MIME check needs that type.
      const readable = declared === "image/apng"
        ? new File([source], source.name, { type: "image/png" })
        : source;
      const media = await readClipboardAnimation(readable);
      if (!alive.current || !photoAuthority.current) return;
      const extension = media.mime === "image/webp" ? "webp" : media.mime === "image/png" ? "png" : "gif";
      const bytes = media.bytes.slice();
      const file = new File([bytes], source.name || `norfold-sticker.${extension}`, { type: media.mime });
      const url = URL.createObjectURL(new Blob([bytes], { type: media.mime }));
      stagedUrls.current.add(url);
      setPhotos((list) => list.map((entry) => entry.key === slot.key ? {
        ...entry, kind: "animation", source, file, url, animated: true,
        width: media.width, height: media.height, preparing: false, error: false,
      } : entry));
    } catch {
      if (alive.current) setError(KEYBOARD_MEDIA_REJECTED);
      markFailed();
    }
  }
  /**
   * One admission path for keyboard/provider arrivals and pasted animations.
   * The bytes are verified and sanitized before they reach the tray; nothing
   * is uploaded or sent here, and a completion from a previous owner is
   * discarded instead of staged.
   */
  async function stageKeyboardMedia(media: VerifiedKeyboardMedia): Promise<void> {
    const owner = { ...conversationOwner.current };
    if (!alive.current || !photoAuthority.current) return;
    if (photosRef.current.length >= MAX_STAGED_PHOTOS) {
      setError(`You can send up to ${MAX_STAGED_PHOTOS} attachments at once.`);
      return;
    }
    const key = `staged-${crypto.randomUUID()}`;
    const mime = media.mime;
    try {
      if (media.kind === "still") {
        // Stills go to the canonical photo lane; every GIF is an animation.
        if (mime !== "image/jpeg" && mime !== "image/png" && mime !== "image/webp") return;
        const bytes = media.bytes.slice();
        const buffer = bytes.buffer as ArrayBuffer;
        const sha256 = await sha256Hex(buffer);
        if (!alive.current || !photoAuthority.current
          || conversationOwner.current.accountId !== owner.accountId
          || conversationOwner.current.conversationId !== owner.conversationId) return;
        const prepared: PreparedMessagingPhoto = {
          bytes: buffer, sha256, mime, byteSize: buffer.byteLength,
          width: media.width, height: media.height,
        };
        const url = URL.createObjectURL(new Blob([buffer], { type: mime }));
        stagedUrls.current.add(url);
        setPhotos((list) => {
          if (list.length >= MAX_STAGED_PHOTOS) { URL.revokeObjectURL(url); stagedUrls.current.delete(url); return list; }
          return [...list, { key, kind: "photo", prepared, url, preparing: false, width: media.width, height: media.height }];
        });
        return;
      }
      const extension = mime === "image/webp" ? "webp" : mime === "image/png" ? "png" : "gif";
      const copy = media.bytes.slice();
      const buffer = copy.buffer as ArrayBuffer;
      const file = new File([buffer], `norfold-sticker.${extension}`, { type: mime });
      const url = URL.createObjectURL(new Blob([buffer], { type: mime }));
      stagedUrls.current.add(url);
      setPhotos((list) => {
        if (list.length >= MAX_STAGED_PHOTOS) { URL.revokeObjectURL(url); stagedUrls.current.delete(url); return list; }
        return [...list, { key, kind: "animation", file, url, animated: true, width: media.width, height: media.height, preparing: false }];
      });
    } catch {
      if (alive.current) setError("That image couldn't be added. Try another one.");
    }
  }
  /** Image-only DOM paste: the same gates and owners as a keyboard arrival. */
  async function stagePastedImages(files: File[]): Promise<void> {
    if (!runtimeOpen || !row) return;
    if (!photoAllowed) { setError("Photos are available when you're friends."); return; }
    if (photoSending || filesSending || admissionFailed || requestAccepting || voiceSending) {
      setError("Wait for the current send to finish before adding an image.");
      return;
    }
    // One staging lane, not two: a pasted image and one picked through the file
    // input must produce the same review tile (72px, decoded <img>) from the
    // same code, so the paste path delegates instead of repeating the loop.
    await stageLocalFiles(files);
  }
  async function choosePhoto(source: "photos" | "camera") {
    if (Capacitor.getPlatform() !== "android") {
      // A camera capture is a real camera on the web too. The old `capture`
      // file input was a gallery dialog on desktop, which is exactly what the
      // owner rejected; the shared camera surface opens the device instead.
      if (source === "camera") setCameraOpen(true);
      else photoInput.current?.click();
      return;
    }
    picking.current = true;
    try {
      if (source === "camera") {
        // The canonical native capture path, never the gallery relabelled.
        const imported = await chooseNativeImage({ source: "camera" });
        if (!imported) return;
        const [slot] = reserveStaged(1);
        if (!slot) return;
        await prepareStaged(slot, importedImageToFile(imported));
        return;
      }
      // null is a real cancel; an empty array is a picker that returned no
      // grant, which must be visible rather than silently doing nothing.
      const uris = await chooseNativeImages({ source: "photos", limit: MAX_STAGED_PHOTOS });
      if (!uris) return;
      if (uris.length === 0) { setError("That photo could not be read. Try a different one."); return; }
      const room = Math.max(0, MAX_STAGED_PHOTOS - photos.length);
      const accepted = uris.slice(0, room);
      if (accepted.length === 0) { setError(`You can send up to ${MAX_STAGED_PHOTOS} photos at once.`); return; }
      const slots = reserveStaged(accepted.length);
      // Import one at a time: the canonical intake already bounds and strips
      // each derivative, and a serial pass keeps the tray in picker order.
      for (const [index, uri] of accepted.entries()) {
        const slot = slots[index];
        if (!slot) continue;
        try {
          const imported = await importNativeImageUri(uri);
          if (alive.current) await prepareStaged(slot, importedImageToFile(imported));
        } catch {
          if (alive.current) setPhotos((list) => list.map((item) => item.key === slot.key ? { ...item, preparing: false, error: true } : item));
        }
      }
      if (accepted.length < uris.length) setError(`Only ${MAX_STAGED_PHOTOS} photos can be reviewed at once. The first ${accepted.length} were added.`);
    } catch { setError("Could not open that photo. Please try again."); }
    finally { picking.current = false; }
  }
  /**
   * A video joins the same review tray but keeps its own bytes: the private
   * file lane carries it unchanged, and no poster frame is invented for it.
   * The slot names the file instead of pretending to be a photo.
   */
  function stageVideo(slot: StagedChatPhoto, file: File) {
    setPhotos((list) => list.map((entry) => entry.key === slot.key
      ? { ...entry, kind: "video", file, name: file.name, preparing: false, error: false }
      : entry));
  }
  /**
   * A file whose bytes were stored but whose message was refused. Its row, its
   * message identity and the caption it first carried stay in the review tray,
   * and the stored object rides with them, so Send retries the same message
   * instead of sending a second one from a picker the device may have closed.
   * Returns whether the row was kept: a full tray has no row to retry from, so
   * the caller releases the object instead of stranding it.
   */
  function stageFailedFile(file: File, meta: ChatFileMeta, messageId: string, createdAt: number, caption: string): boolean {
    if (photosRef.current.length >= MAX_STAGED_PHOTOS) return false;
    const key = `staged-${crypto.randomUUID()}`;
    fileUploads.current.set(key, meta);
    fileAdmissions.current.set(key, { messageId, createdAt, caption });
    setPhotos((list) => [...list, { key, kind: "file", file, name: file.name, preparing: false }]);
    return true;
  }
  /**
   * A document picked from the attach menu joins the same review tray as a
   * photo, Messenger-style: the chip sits in the composer with its own name and
   * remove badge, and nothing is uploaded until Send. An X therefore leaves no
   * stored object behind, and a caption typed beside it rides the message it
   * actually sends.
   */
  function stageDocuments(files: File[]) {
    if (!runtimeOpen || !row) return;
    if (view?.mode !== "CONNECTED" || view.ownBlocked) { setError("Files send once you're friends."); return; }
    if (photoSending || filesSending || admissionFailed || requestAccepting || voiceSending) {
      setError("Wait for the current send to finish before adding an attachment.");
      return;
    }
    // The tray the reader sees, not a render-time snapshot: one cap covers a
    // paste, a pick and a share arriving together.
    const room = Math.max(0, MAX_STAGED_PHOTOS - photosRef.current.length);
    if (room === 0) { setError(`You can send up to ${MAX_STAGED_PHOTOS} attachments at once.`); return; }
    const accepted: File[] = [];
    let refusal: string | null = null;
    for (const file of files.slice(0, room)) {
      // A refused file never takes a slot: the tray only holds items Send can
      // actually carry.
      const problem = validateChatFile(file);
      if (problem) { refusal ??= problem; continue; }
      accepted.push(file);
    }
    if (refusal) setError(refusal);
    if (accepted.length === 0) {
      if (files.length > 0 && !refusal) setError(`You can send up to ${MAX_STAGED_PHOTOS} attachments at once.`);
      return;
    }
    setPhotos((list) => [...list, ...accepted.map((file) => ({
      key: `staged-${crypto.randomUUID()}`,
      // A clip keeps the film glyph; everything else is named as the document
      // it is. Both travel the same private file lane.
      kind: stagedKindOf(file) === "video" ? "video" as const : "file" as const,
      file, name: file.name, preparing: false,
    }))]);
  }
  /**
   * Web/browser pick: one selection may mix photos and videos. A still goes
   * through the canonical codec and its retry identity; a video skips decoding
   * and is staged with the same admission rules the tray already applies.
   */
  async function stageLocalFiles(files: File[]) {
    // A picker or camera can resolve after the conversation changed, or while
    // another send owns the composer. Without the same canonical gates the
    // paste path uses, a request or blocked thread would still accept items
    // that Send can never take, leaving an unsendable tray.
    if (!runtimeOpen || !row) return;
    if (!photoAllowed) { setError("Photos and videos are available when you're friends."); return; }
    if (photoSending || filesSending || admissionFailed || requestAccepting || voiceSending) {
      setError("Wait for the current send to finish before adding an attachment.");
      return;
    }
    const owner = { ...conversationOwner.current };
    const usable = files.filter((file) => stagedKindOf(file) !== null);
    if (usable.length < files.length) setError("Only photos and videos can be added here.");
    // The tray the reader sees, not a render-time snapshot: a paste and a pick
    // arriving together must still respect one cap.
    const room = Math.max(0, MAX_STAGED_PHOTOS - photosRef.current.length);
    // A clip travels the file lane, so it must pass that lane's gate before it
    // takes a review slot: a slot holding a file that can never be sent would
    // fail on Send with no way back except removing it by hand.
    const accepted: File[] = [];
    let refusal: string | null = null;
    for (const file of usable.slice(0, room)) {
      const problem = stagedKindOf(file) === "video" ? validateChatFile(file) : null;
      if (problem) { refusal ??= problem; continue; }
      accepted.push(file);
    }
    if (refusal) setError(refusal);
    if (accepted.length === 0) {
      if (usable.length > 0 && !refusal) setError(`You can send up to ${MAX_STAGED_PHOTOS} attachments at once.`);
      return;
    }
    const slots = reserveStaged(accepted.length);
    for (const [index, file] of accepted.entries()) {
      const slot = slots[index];
      if (!slot) continue;
      // A still preparation yields, so the rest of the selection must be
      // checked against the owner that started it before staging anything.
      if (!alive.current || conversationOwner.current.accountId !== owner.accountId
        || conversationOwner.current.conversationId !== owner.conversationId) return;
      if (stagedKindOf(file) === "video") stageVideo(slot, file);
      else await stageImage(slot, file);
    }
    if (!refusal && accepted.length < usable.length) setError(`Only ${MAX_STAGED_PHOTOS} attachments can be reviewed at once. The first ${accepted.length} were added.`);
  }
  useEffect(() => {
    const update = () => setDocVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  // Keyboard/provider insertion is advertised only while this composer is the
  // live, writable target of a connected conversation. `composerIntent` is the
  // press-before-focus prearm: it widens admission earlier in the same
  // interaction, never the send authority. The same session owns pasted
  // animations, so both arrivals share one admission path.
  const keyboardMediaEligible = photoAllowed && runtimeOpen && visible
    && (composerFocused || composerIntent)
    && !voiceActive && !requestAccepting && !photoSending && !filesSending && !voiceSending && !admissionFailed;
  // Layout order matters: the session must exist before the advertisement
  // effect below, or an already-focused composer would never advertise on its
  // first frame (the sync would find no session and nothing changes until the
  // reader blurs and refocuses).
  useLayoutEffect(() => {
    const session = createKeyboardMediaSession({
      onMedia: (media) => stageKeyboardMedia(media),
      onRejected: (message) => { if (alive.current) setError(message); },
    });
    keyboardSession.current = session;
    return () => { session.destroy(); keyboardSession.current = null; };
  }, []);
  useLayoutEffect(() => {
    keyboardSession.current?.sync(keyboardMediaEligible ? { accountId, conversationId } : null);
  }, [keyboardMediaEligible, accountId, conversationId]);
  useEffect(() => {
    if (chat.accountId !== accountId || (chat.status === "opening" && !chat.localReady) || chat.status === "closed") return;
    let cancelled = false;
    void readMessagingThreadState(accountId, conversationId).then((state) => {
      if (cancelled) return;
      setMessages(previous => stableRows(previous, state.messages, (message) => message.id, sameMessage));
      setOutbox(previous => stableRows(previous, state.outbox, (entry) => entry.messageId, sameOutbox));
      setMedia(previous => stableRows(previous, state.media, (attachment) => attachment.id, sameMedia));
      setLoaded(true);
      const ids = new Set(state.messages.map(message => message.id));
      // The same array when nothing was echoed back: a publish is not a reason
      // to hand the transcript a new list it then has to diff.
      setLocalEchoes(previous => {
        const next = previous.filter(entry => !ids.has(entry.message.id));
        return next.length === previous.length ? previous : next;
      });
      setRenderedRevision(chat.revision); setThreadReadFailed(false);
    }).catch(() => { if (!cancelled) setThreadReadFailed(true); });
    void readMessagingUnsentHoldIds(accountId, conversationId).then((ids) => {
      if (!cancelled) setHeldMessageIds(new Set(ids));
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [accountId, conversationId, chat.accountId, chat.status, chat.localReady, chat.revision, threadReadRetry]);
  /**
   * The messages a person report may carry: accepted, sent by this peer, not
   * unsent, and newest first. A local pending row has no server position and a
   * body-less TEXT row has no evidence left, so neither is offered.
   */
  const personEvidence = useMemo(() => {
    const peerId = row?.peerId;
    if (!peerId) return [];
    return messages
      .filter((message) => message.authorId === peerId && message.server !== undefined && message.unsentAt === undefined)
      .slice()
      .reverse()
      .map((message) => {
        const messageType = message.messageType === "MEDIA" || message.messageType === "VOICE"
          || message.messageType === "LOCATION" ? message.messageType : "TEXT" as const;
        return { id: message.id, messageType, body: message.body,
          ...(message.createdAt !== undefined ? { createdAt: message.createdAt } : {}) };
      })
      .filter((message) => message.messageType !== "TEXT" || message.body.trim() !== "");
  }, [messages, row?.peerId]);
  // Do not draw a dead chip for a message this device cannot see.
  const pinnedIds = view?.pinnedMessageIds ?? NO_PINNED_IDS;
  const pinnedRows = pinnedIds.flatMap((id) => {
    const message = messages.find(entry => entry.id === id);
    return message && message.unsentAt === undefined ? [{ id, message }] : [];
  });
  useEffect(() => {
    // A date jump waits until every modal layer is gone, not only this screen's
    // own sheet: the picker animates out, and its focus trap would wrestle
    // focus back from the row after the scroll. The jump lands once the sheet
    // has actually left, so the message keeps the ring and the keyboard.
    if (sheet || (jumpAfterSheet.current && modalLayerOpen) || !jumpTo) return;
    jumpAfterSheet.current = false;
    const targetId = jumpTo;
    const frame = requestAnimationFrame(() => {
      const target = Array.from(scroll.current?.querySelectorAll<HTMLElement>("[data-chat-message]") ?? [])
        .find(element => element.dataset.chatMessage === targetId);
      // An album paints at most four cells, so a reply, pin or search hit on a
      // hidden fifth member has no row to land on. The album still lists every
      // member id, so the jump lands on the album itself instead of a row that
      // was never rendered.
      const album = target ? null : Array.from(scroll.current?.querySelectorAll<HTMLElement>("[data-chat-run-members]") ?? [])
        .find(element => (element.dataset.chatRunMembers ?? "").split(" ").includes(targetId));
      const destination = target ?? album;
      // A long smooth travel spends the whole ring before the original is even
      // on screen. Snap when the target is more than a viewport away and keep
      // the travel only for the short, legible case.
      const box = destination?.getBoundingClientRect();
      const viewport = scroll.current?.getBoundingClientRect();
      const travel = box && viewport && !shouldReduceMotion()
        ? Math.abs((box.top + box.bottom) / 2 - (viewport.top + viewport.bottom) / 2) : Infinity;
      const snap = shouldReduceMotion() || travel > (viewport?.height ?? 0);
      destination?.scrollIntoView?.({ block: "center", inline: "nearest", behavior: snap ? "auto" : "smooth" });
      destination?.focus({ preventScroll: true });
      // A ring, not a second screen: the original is already here, it only has
      // to be findable after a long scroll. Only a real row rings; the album is
      // the honest fallback and must not flash a member it does not paint.
      if (target) setFlash(previous => ({ id: targetId, nonce: (previous?.nonce ?? 0) + 1 }));
      setJumpTo(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [sheet, jumpTo, modalLayerOpen]);
  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(null), 1600);
    return () => window.clearTimeout(timer);
  }, [flash]);
  const highest = messages.reduce((maximum, message) => Math.max(maximum, message.server?.sequence ?? 0), 0);
  useEffect(() => {
    const area = scroll.current;
    if (!area || !loaded || threadBlocked) return;
    const captureKey = `${accountId}:${conversationId}`;
    // Resuming is the last moment a wake received while the app was suspended
    // can be measured from the state before the read it triggers. Capture its
    // position here; checkRead holds that read until the capture resolves, so a
    // read can never anchor the wake past the advance it needs. Entering the
    // thread is the same moment for a wake already listed - the read that opens
    // it runs before the report can look - so the entry below arms this too, and
    // the return value says whether these conditions allowed it to.
    const beginResumeCapture = () => {
      if (document.visibilityState !== "visible" || !activeRef.current) return false;
      resumeCapture.current = {
        key: captureKey,
        promise: captureChatWakeFloorsOnResume(accountId, conversationId),
      };
      return true;
    };
    const checkRead = () => {
      const distance = area.scrollHeight - area.scrollTop - area.clientHeight;
      // Follow comes from the transcript hook, so a reader who scrolled up
      // is never marked read just because new content arrived. `receiptsActive`
      // also refuses a hidden/minimized window, whose zero measured distance
      // would otherwise read as "at the bottom" on a visibilitychange.
      if (!receiptsActive || !transcript.following.current
        || distance >= FOLLOW_PX || highest <= lastMarked.current) return;
      lastMarked.current = highest;
      // The committed read-through: the exact sequence this session asks the
      // account layer to persist. It is used to judge whether anything is still
      // unread after the commit - never compared against a notification or a
      // clock.
      const throughSequence = highest;
      const pending = resumeCapture.current;
      resumeCapture.current = null;
      const captured = pending && pending.key === captureKey ? pending.promise : Promise.resolve();
      void captured.then(async () => {
        if (document.visibilityState !== "visible" || !activeRef.current) { lastMarked.current = 0; return; }
        await markMessagingConversationRead(accountId, conversationId, throughSequence);
        // The device list is snapshotted inside this report *before* the unread
        // state is read, so the snapshot is older than the evidence: a wake
        // posted while the read is being judged is not in it and cannot be
        // cancelled by this read. Only a conversation with nothing left unread
        // after the commit clears. The route and the dock read through this one
        // session, so both surfaces reach the same decision from the same state.
        void reportConversationRead(accountId, conversationId, async () => {
          const state = await readMessagingThreadState(accountId, conversationId);
          return unreadAfterRead(state.messages, accountId, throughSequence);
        });
      }).catch(() => { lastMarked.current = 0; });
    };
    // Entering is the other moment a wake can be measured before this reader's
    // read: the account layer commits that read before the report that follows
    // it looks, so a position taken inside the report is already the read's own
    // and can never prove the advance. Arm the same capture here, before the
    // first checkRead, and let checkRead hold the read on it exactly as a resume
    // does. One arm per conversation: `highest` moves on every arrival while
    // this conversation stays open, and re-arming would only repeat native
    // round trips for positions captureChatWakeFloors keeps first-observation-
    // wins anyway. The guard records an arm that actually happened, so a mount
    // while the app is hidden or this surface is inactive still arms when this
    // effect next runs with the reader able to read.
    if (entryCapture.current !== captureKey && beginResumeCapture()) entryCapture.current = captureKey;
    checkRead();
    area.addEventListener("scroll", checkRead, { passive: true });
    document.addEventListener("visibilitychange", beginResumeCapture);
    document.addEventListener("visibilitychange", checkRead);
    return () => {
      area.removeEventListener("scroll", checkRead);
      document.removeEventListener("visibilitychange", beginResumeCapture);
      document.removeEventListener("visibilitychange", checkRead);
    };
  }, [accountId, conversationId, highest, loaded, threadBlocked, receiptsActive]);

  // This is live, disposable receipt authority, never the stored unread cursor.
  // A fetched context precedes a fresh geometric observation of an inbound bubble.
  useLayoutEffect(() => {
    const area = scroll.current;
    const projections = chat.currentProjections;
    if (threadBlocked || !area || !loaded || !receiptsActive || sheet !== null || reportTarget || viewer || chat.accountId !== accountId || chat.status !== "ready"
      || !projections || !receiptAuthority || current?.mode !== "CONNECTED" || current.ownBlocked) return;
    const controller = new AbortController();
    let context: string | null = null;
    let lastObserved: string | null = null;
    let requestedKey: string | null = null;
    let wantedIds: string[] = [];
    let version = 0;
    let running = false;
    let frame = 0;
    const lookup = async () => {
      if (running || controller.signal.aborted) return;
      running = true;
      try {
        while (!controller.signal.aborted) {
          const ticket = version;
          const ids = wantedIds;
          const batches = ids.length ? Array.from({ length: Math.ceil(ids.length / 100) }, (_, i) => ids.slice(i * 100, (i + 1) * 100)) : [[]];
          let batchContext: string | null | undefined;
          const readIds = new Set<string>();
          let mismatched = false;
          for (const batch of batches) {
            const result = await fetchMessagingReceiptView(accountId, conversationId, batch, controller.signal);
            if (controller.signal.aborted || ticket !== version || document.visibilityState !== "visible") break;
            if (batchContext === undefined) {
              batchContext = result.context;
              if (context !== batchContext) { context = null; lastObserved = null; }
            }
            else if (batchContext !== result.context) { mismatched = true; break; }
            for (const id of result.readIds) readIds.add(id);
          }
          if (controller.signal.aborted || document.visibilityState !== "visible") return;
          if (ticket !== version) continue;
          if (mismatched || batchContext === undefined) {
            context = null;
            lastObserved = null;
            requestedKey = null;
            return;
          }
          if (context !== batchContext) lastObserved = null;
          context = batchContext;
          let addedRead = false;
          for (const id of readIds) {
            if (!confirmedReads.current.has(id)) addedRead = true;
            confirmedReads.current.add(id);
          }
          if (addedRead) setReadIds(new Set(confirmedReads.current));
          checkVisible();
          if (ticket !== version) continue;
          return;
        }
      } catch {
        // A failed lookup is not evidence that the peer unread a message. It
        // cannot authorize observation, but does not erase same-context knowledge.
        if (!controller.signal.aborted) { context = null; lastObserved = null; requestedKey = null; }
      } finally { running = false; }
    };
    const checkVisible = () => {
      if (controller.signal.aborted || document.visibilityState !== "visible") return;
      const container = area.getBoundingClientRect();
      const candidates = messages.filter((message) => message.server && message.unsentAt === undefined && message.messageType);
      const visibleOwn: string[] = [];
      const bubbles = new Map(Array.from(area.querySelectorAll<HTMLElement>("[data-receipt-message]"),
        (element) => [element.dataset.receiptMessage, element] as const));
      let boundary: StoredHumanMessage | undefined;
      for (const message of candidates) {
        const ownUnread = message.authorId === accountId
          && !message.readByPeer && !confirmedReads.current.has(message.id);
        const unobservedInbound = message.authorId !== accountId
          && !message.receiptObserved && !confirmedObservations.current.has(message.id)
          && (!boundary || message.server!.sequence > boundary.server!.sequence);
        // Only a message that can change the answer earns a layout read. The
        // old order measured every bubble on every scroll frame, which is the
        // gesture that felt laggy.
        if (!ownUnread && !unobservedInbound) continue;
        const bubble = bubbles.get(message.id);
        if (!bubble) continue;
        const bounds = bubble.getBoundingClientRect();
        if (bounds.bottom <= Math.max(container.top, 0) || bounds.top >= Math.min(container.bottom, window.innerHeight)
          || bounds.right <= Math.max(container.left, 0) || bounds.left >= Math.min(container.right, window.innerWidth)) continue;
        if (ownUnread) visibleOwn.push(message.id);
        else boundary = message;
      }
      if (!visibleOwn.length && !boundary) return;
      const key = JSON.stringify(visibleOwn);
      if (key !== requestedKey) {
        requestedKey = key;
        wantedIds = visibleOwn;
        version += 1;
        void lookup();
      }
      if (!context || !boundary || lastObserved === boundary.id) return;
      const id = boundary.id;
      lastObserved = id;
      void observeMessagingReceipt(accountId, conversationId, context, id, controller.signal)
        .then((accepted) => {
          if (accepted) {
            for (const message of messages) {
              if (message.recipientId === accountId && message.server && message.server.sequence <= boundary!.server!.sequence) {
                confirmedObservations.current.add(message.id);
              }
            }
          } else if (lastObserved === id) lastObserved = null;
        })
        .catch(() => { if (lastObserved === id) lastObserved = null; });
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(() => { frame = 0; checkVisible(); });
    };
    area.addEventListener("scroll", schedule, { passive: true });
    // A loaded READY photo becomes eligible without waiting for another scroll.
    // Capture non-bubbling image loads; the next frame sees React's loaded DOM.
    area.addEventListener("load", schedule, true);
    window.addEventListener("resize", schedule);
    schedule();
    return () => {
      controller.abort();
      if (frame) window.cancelAnimationFrame(frame);
      area.removeEventListener("scroll", schedule);
      area.removeEventListener("load", schedule, true);
      window.removeEventListener("resize", schedule);
    };
  }, [accountId, conversationId, chat.accountId, chat.status, chat.currentProjections, current, receiptAuthority, loaded, messages, receiptsActive, sheet, reportTarget, viewer, threadBlocked]);

  async function setMuted(muted: boolean) {
    if (muting || chat.status !== "ready" || typeof current?.ownMuted !== "boolean") return;
    setMuting(true); setError(null);
    try {
      await setMessagingMuted(accountId, conversationId, muted);
    } catch { if (alive.current) setError("Your notifications change could not be saved. Try again."); }
    finally { if (alive.current) setMuting(false); }
  }
  /** Pins are conversation-wide; the server owns the three-item limit. */
  async function setPinned(message: StoredHumanMessage, pinned: boolean) {
    if (busy || current?.mode !== "CONNECTED") return;
    setBusy(true); setError(null);
    try {
      await pinMessagingMessage(accountId, conversationId, message.id, pinned);
      if (alive.current) announce(pinned ? "Message pinned." : "Message unpinned.");
    } catch {
      if (alive.current) setError(pinned
        ? "This message could not be pinned. Try again."
        : "This message could not be unpinned. Try again.");
    } finally { if (alive.current) setBusy(false); }
  }
  /**
   * The menu's toggle reads the live pin list when it is pressed, so a remote
   * update between the render that drew the label and the press cannot invert
   * the action.
   */
  function togglePinned(message: StoredHumanMessage) {
    void setPinned(message, !(view?.pinnedMessageIds ?? []).includes(message.id));
  }
  async function relationship(action: "accept" | "end" | "hide" | "unhide" | "decline") {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      await changeMessagingRelationship(accountId, conversationId, action);
      if (alive.current) { setSheet(null); announce("Conversation refreshed."); }
    } catch { if (alive.current) setError("That change could not be saved. Try again."); }
    finally { if (alive.current) setBusy(false); }
  }
  /** One explicit, user-initiated static share. Never tracked, never automatic,
   * and never available before the connection exists. */
  async function shareLocation(location: StaticLocation) {
    if (!row || !locationAllowed || !alive.current) throw new Error("Conversation unavailable");
    await sendMessagingLocation(accountId, conversationId, row.peerId, copyStaticLocation(location));
    if (alive.current) transcript.followLatest();
  }
  /** A discarded note is gone: a later note must not reuse its attachment id. */
  function discardVoice() {
    if (admission.current?.messageType === "VOICE") admission.current = null;
    // A finalize or hash still in flight must not reach the service after the
    // reader threw the note away.
    voiceSendDiscarded.current = true;
    voice.recorder.discard();
  }
  function toggleVoiceCapture() {
    if (!voiceAllowed || voiceSending) return;
    if (voiceStatus === "recording") { voice.recorder.pause(); return; }
    if (voiceStatus === "starting" || voiceStatus === "pausing" || voiceStatus === "review") return;
    if (admission.current?.messageType === "VOICE") admission.current = null;
    void voice.recorder.start();
  }
  function resumeVoice() {
    if (!voiceAllowed || voiceSending || admissionFailed) return;
    voice.player.pause();
    voice.recorder.resume();
  }
  async function previewVoice() {
    if (voiceStatus !== "review" || !voiceRecording || !voiceUrl) return;
    if (playbackSnapshot.playingId === "voice-draft") { voice.player.pause(); return; }
    if (!voice.player.load("voice-draft", voiceUrl, voiceRecording.durationMs)) return;
    await voice.player.play();
  }
  /**
   * The recording is consumed only after the durable outbox admits it: a failed
   * send leaves the preview and its exact attachment identity in place, so the
   * retry is the same note rather than a re-recorded one.
   */
  async function sendVoice() {
    // Send works during the take as well as from review:
    // one press stops what has been recorded so far and sends it.
    if (!row || !voiceAllowed || voiceSending) return;
    if (voiceStatus !== "review" && voiceStatus !== "recording" && voiceStatus !== "pausing") return;
    voiceSendDiscarded.current = false;
    setVoiceSendPhase("preparing"); setError(null);
    try {
      const recording = await voice.recorder.stopAndFinalize();
      if (!recording || !alive.current || voiceSendDiscarded.current) return;
      const mime = storedVoiceMime(recording.mime);
      if (mime !== "audio/webm" && mime !== "audio/mp4") throw new Error("Unsupported voice container");
      const bytes = await recording.blob.arrayBuffer();
      const attempt = admission.current?.messageType === "VOICE" ? admission.current : {
        messageType: "VOICE" as const,
        caption: "",
        metadata: {
          id: crypto.randomUUID(), messageId: crypto.randomUUID(), direction: "OUT" as const,
          sha256: await sha256Hex(bytes), mime: mime as MediaMime, byteSize: bytes.byteLength,
          width: VOICE_SENTINEL_EDGE, height: VOICE_SENTINEL_EDGE, durationMs: recording.durationMs,
          expiresAt: null,
        },
      };
      admission.current = attempt;
      // Preparation ends here. A discard, or an unmounted thread, during the
      // finalize, the container read or the hash must not become a service
      // call, so the boundary is checked immediately before the one call that
      // hands the note to the durable outbox.
      if (!alive.current || voiceSendDiscarded.current) return;
      setVoiceSendPhase("sending");
      await sendMessagingVoice(accountId, conversationId, row.peerId, attempt.metadata, bytes, replyTo?.id);
      if (!alive.current) return;
      transcript.followLatest();
      admission.current = null;
      setAdmissionFailed(false);
      setReplyTo(null);
      voice.player.pause();
      voice.recorder.take();
      announceQuietly("Voice message sent.");
    } catch {
      // The ids stay for an identical retry, but the composer must not stay
      // locked: that is the same rule the photo path already follows.
      if (alive.current) { setAdmissionFailed(true); setError("That voice message could not be saved. Try sending it again."); }
    } finally { if (alive.current) setVoiceSendPhase("idle"); }
  }
  /**
   * Normal conversation is not a form submission: the durable outbox admits the
   * message, the draft clears, and the next message can start immediately. Only
   * authority/destructive actions take `busy`.
   */
  async function admitText(message: StoredHumanMessage, onAdmitted?: () => void, createdAt?: number) {
    // Once the durable boundary reported, nothing later may relabel the row as
    // an admission failure: the outbox owns it and retrying would duplicate it.
    let admitted = false;
    const settle = onAdmitted === undefined ? undefined : () => { admitted = true; onAdmitted(); };
    setLocalEchoes(previous => {
      const entry = { message, failed: false };
      return previous.some(item => item.message.id === message.id)
        ? previous.map(item => item.message.id === message.id ? entry : item)
        : [...previous, entry];
    });
    transcript.followLatest();
    try {
      // Ordinary sends keep the runtime's own commit instant and the exact
      // argument list; only a split link needs to place itself after a batch.
      if (createdAt === undefined) {
        return await sendMessagingText(accountId, conversationId, message.recipientId, message.body,
          message.contextReportId, message.replyToId, message.id, settle);
      }
      return await sendMessagingText(accountId, conversationId, message.recipientId, message.body,
        message.contextReportId, message.replyToId, message.id, settle, createdAt);
    } catch (error) {
      if (admitted) return message.id;
      if (alive.current) setLocalEchoes(previous => previous.map(item =>
        item.message.id === message.id ? { ...item, failed: true } : item));
      throw error;
    }
  }

  /**
   * A reply is also how the recipient accepts a message request. Accept through
   * the canonical relationship action, wait for its refresh, and only then let
   * the message leave. A failed accept leaves the draft in place and says why.
   */
  async function acceptIncomingRequestForReply(): Promise<boolean> {
    if (view?.mode !== "REQUEST" || view.request !== "INCOMING") return true;
    // This epoch's request is already accepted: a later reply must send, not
    // accept the same request a second time.
    const acceptKey = `${accountId}:${conversationId}:${view.epoch ?? ""}`;
    if (acceptedRequestEpoch.current === acceptKey) return true;
    // A second Enter while the first accept is still in flight must not send a
    // second accept: the server would reject the already-connected second one
    // and paint an error over a message that actually went out.
    if (requestAcceptingRef.current) return false;
    const owner = { ...conversationOwner.current };
    requestAcceptingRef.current = true;
    setRequestAccepting(true);
    setSendStatus("Accepting this request…");
    try {
      await changeMessagingRelationship(accountId, conversationId, "accept");
      acceptedRequestEpoch.current = acceptKey;
      return true;
    } catch {
      if (ownsThread(owner)) setError("That request could not be accepted. Try again.");
      return false;
    } finally {
      requestAcceptingRef.current = false;
      if (alive.current) { setRequestAccepting(false); setSendStatus(null); }
    }
  }

  async function send() {
    if (!runtimeOpen || !row) return;
    // Every staged item must be ready. Stills travel the photo lane; animations
    // keep their frames through the existing private file lane.
    const ready = photos.filter((item) => !!item.prepared || !!item.file);
    if (photos.length > 0 && ready.length !== photos.length) return;
    if (photos.length > 0 && (view?.mode !== "CONNECTED" || view.ownBlocked)) return;
    if (photos.length === 0 && !draft.trim()) return;
    // Captured now, before any admission yields: these words, this reply, this
    // report context and this revision belong to this press. A later activation
    // never reads the field into this message.
    const entry: PendingSend = {
      owner: { ...conversationOwner.current },
      recipientId: row.peerId,
      body: convertEmoticons(draft),
      report: reportContext,
      replyTargetId: replyTo?.id,
      revision: draftRevision.current,
      needsAccept: view?.mode === "REQUEST" && view.request === "INCOMING",
      staged: photos.length > 0 ? [...photos] : [],
      messageId: crypto.randomUUID(),
    };
    if (entry.staged.length > 0) {
      // A staged batch is one composition of those exact items and carries its
      // own sending phases; re-running it would send them twice. It keeps
      // refusing while another admission owns the composer instead of queueing.
      if (admissionLatch.current || photoSending || filesSending) return;
      // Starting a send clears the previous notice; an ignored press does not.
      setError(null); setSendStatus(null);
      await admitSend(entry);
      return;
    }
    // One composition is one message. A text activation that arrives while the
    // previous one is still uncommitted is ignored, never queued: queuing a
    // differing body is what turned one typed string into 59 rows. Whatever the
    // reader typed since stays in the field for a later deliberate press.
    if (admissionLatch.current) return;
    // Starting a send clears the previous notice; an ignored press does not.
    setError(null); setSendStatus(null);
    // The words leave the field at admission, not at the durable boundary. A
    // burst in one turn is stopped by the latch above; an activation in a later
    // turn finds an empty field and the `!draft.trim()` guard, so it cannot
    // become a second copy of words that are already on their way.
    clearDraft();
    await admitSend(entry);
  }

  /**
   * One durable admission. The composer admits one send at a time: typing stays
   * editable, and the next deliberate press begins after this one is durable
   * (its callback) or settles; never in parallel with an uncommitted one.
   */
  async function admitSend(entry: PendingSend) {
    const latch = Symbol("send");
    admissionLatch.current = latch;
    const owner = entry.owner;
    const submittedReport = entry.report;
    const replyTargetId = entry.replyTargetId;
    const body = entry.body;
    const sendingRevision = entry.revision;
    const stillOwner = () => ownsThread(owner);
    // The lane, the items and their readiness are those of the press.
    const staged = entry.staged;
    const ready = staged.filter((item) => !!item.prepared || !!item.file);
    // Only the invocation that added the revision may release it.
    let ownedTextRevision: number | null = null;
    const releaseAdmission = () => {
      // The revision stops being in flight on the same boundary the admission
      // leaves, so a later deliberate press may claim its own words.
      if (ownedTextRevision !== null) { textInFlight.current.delete(ownedTextRevision); ownedTextRevision = null; }
      if (admissionLatch.current === latch) admissionLatch.current = null;
    };
    try {
      // Only an incoming request needs the accept round trip. Every other send
      // stays synchronous up to admission.
      if (entry.needsAccept && !(await acceptIncomingRequestForReply())) {
        // The reply never left. The field was emptied at admission, so give the
        // words back unless the reader has typed something newer.
        if (ready.length === 0 && stillOwner()) restoreDraft(body);
        return;
      }
      if (ready.length === 0 && textInFlight.current.has(sendingRevision)) return;
      if (ready.length === 0) { textInFlight.current.add(sendingRevision); ownedTextRevision = sendingRevision; }
      if (ready.length === 0) {
        // A press reuses an unsettled attempt only for the same revision; the
        // field is emptied at admission, so a later press has its own identity.
        const messageId = textAttempts.current.get(sendingRevision) ?? entry.messageId;
        textAttempts.current.set(sendingRevision, messageId);
        // The field already left at admission. This clear is the fallback for a
        // callback-less caller whose words were never claimed above: it keeps a
        // slow or failed refresh from leaving a sent draft looking unsent.
        const result = await admitText({ id: messageId, conversationId, authorId: accountId, recipientId: entry.recipientId,
          body, messageType: "TEXT", createdAt: Date.now(),
          ...(submittedReport ? { contextReportId: submittedReport } : {}), ...(replyTargetId ? { replyToId: replyTargetId } : {}) }, () => {
          if (!stillOwner()) return;
          // Only clear what this draft owned: typing that arrived while it was
          // in flight is newer intent and must survive. The admission clear
          // already moved the revision, so this is normally a no-op.
          if (draftRevision.current === sendingRevision) clearDraft();
          if (submittedReport) clearReportContext(submittedReport);
          setReplyTo(previous => previous?.id === replyTargetId ? null : previous);
          // The message is durable and its draft is settled: the next deliberate
          // send may begin while this view refresh finishes.
          releaseAdmission();
        });
        textAttempts.current.delete(sendingRevision);
        if (stillOwner()) {
          transcript.followLatest();
          // Also settle here when the caller returned without an admission
          // callback: the resolved result still proves the row committed.
          if (draftRevision.current === sendingRevision) clearDraft();
          if (submittedReport) clearReportContext(submittedReport);
          setReplyTo(previous => previous?.id === replyTargetId ? null : previous);
          setAdmissionFailed(false);
          if (typeof result !== "string" && result.viewStale) setSendStatus("Message saved to send. The view may be out of date.");
        }
      } else {
        setPhotoSending(true);
        // Each item is its own message, so a failed one leaves the rest of the
        // stack intact. The caption rides the first message that actually
        // leaves, whichever lane carries it. A retry keeps the instant (and,
        // for an animation, the message id) of the admission that already left;
        // every new item in the batch is stamped with this press. A refused row
        // left in the tray must never backdate attachments sent after it.
        const batchCreatedAt = Date.now();
        // A bare preview link is its own message, not a caption for the first
        // photo: the batch stays captionless and the link follows as text.
        const splitPreviewLink = isStandalonePreviewBody(body);
        let consumed = false;
        for (const item of staged) {
          const admissionKey = item.key;
          const caption = consumed || splitPreviewLink ? "" : body;
          // The caption this item actually carries. A retry reuses the caption
          // its first attempt stored, so text typed after the failure is not
          // silently dropped by the success that clears the field below.
          let sentCaption = "";
          if (item.prepared) {
            const { bytes, ...info } = item.prepared;
            const attempt = photoAdmissions.current.get(admissionKey) ?? { caption,
              // Keep the send instant across retries.
              createdAt: batchCreatedAt,
              metadata: { ...info, durationMs: null,
                id: crypto.randomUUID(), messageId: crypto.randomUUID(), direction: "OUT" as const, expiresAt: null } };
            photoAdmissions.current.set(admissionKey, attempt);
            sentCaption = attempt.caption;
            await sendMessagingMedia(accountId, conversationId, entry.recipientId, sentCaption, attempt.metadata, bytes, replyTargetId, attempt.createdAt);
            photoAdmissions.current.delete(admissionKey);
          } else if (item.file) {
            const problem = validateChatFile(item.file);
            if (problem) throw new Error(problem);
            // The file lane keeps its own message id, the batch's composition
            // instant and the caption it first carried, so a refused animation
            // or video retries the same message inside the same media run
            // instead of starting a new one at the retry time.
            const fileAdmission = fileAdmissions.current.get(admissionKey) ?? {
              messageId: crypto.randomUUID(), createdAt: batchCreatedAt, caption,
            };
            fileAdmissions.current.set(admissionKey, fileAdmission);
            sentCaption = fileAdmission.caption;
            // A refusal keeps the object it already stored: the retry resends
            // these bytes instead of re-uploading a file the picker may no
            // longer reach.
            const meta = fileUploads.current.get(admissionKey)
              ?? await uploadChatFile(item.file, { userId: accountId, conversationId });
            fileUploads.current.set(admissionKey, meta);
            try {
              await sendMessagingText(accountId, conversationId, entry.recipientId,
                chatFileBody(meta, sentCaption), undefined, replyTargetId, fileAdmission.messageId, undefined, fileAdmission.createdAt);
            } catch (error) {
              // The kept object only has a retry surface while this screen still
              // owns the tray. Without one, keep the old guarantee: release the
              // bytes instead of leaving an object no message can name.
              if (!alive.current || !stillOwner()) {
                fileUploads.current.delete(admissionKey);
                void removeChatFile(meta.key);
              }
              throw error;
            }
            fileUploads.current.delete(admissionKey);
            fileAdmissions.current.delete(admissionKey);
          } else {
            // The readiness guard above makes this unreachable; never send a
            // half-prepared item.
            throw new Error("Attachment not ready");
          }
          // Clear only the text this message carried. A retry that sends the
          // caption from its first attempt must leave a newer edit in place for
          // the reader to send as its own message.
          if (!consumed && stillOwner()) {
            consumed = true;
            transcript.followLatest();
            // A split link leaves after the batch; only then does the draft clear.
            if (!splitPreviewLink && sentCaption === body && draftRevision.current === sendingRevision) {
              clearDraft();
            }
            setReplyTo(null);
          }
          if (stillOwner()) {
            // The ledger entry is gone once this item's message is admitted, so
            // its staged tile can be released — outside the updater, which must
            // stay pure.
            const removed = photosRef.current.find((entry) => entry.key === admissionKey);
            if (removed) releaseStagedUrl(removed);
            setPhotos((list) => list.filter((entry) => entry.key !== admissionKey));
          }
        }
        // The batch is complete. A standalone preview body now leaves as the
        // text message it is, with a fresh instant so it sorts after the media
        // and ends the run. Only that admission clears the draft.
        if (splitPreviewLink && stillOwner()) {
          const linkRevision = sendingRevision;
          textInFlight.current.add(linkRevision);
          ownedTextRevision = linkRevision;
          const messageId = textAttempts.current.get(linkRevision) ?? crypto.randomUUID();
          textAttempts.current.set(linkRevision, messageId);
          const linkCreatedAt = Math.max(Date.now(), batchCreatedAt + 1);
          try {
            await admitText({ id: messageId, conversationId, authorId: accountId, recipientId: entry.recipientId,
              body, messageType: "TEXT", createdAt: linkCreatedAt }, () => {
              // Clear on the durable boundary, but keep the latch: the next send
              // may begin only once this split admission has fully settled.
              if (!stillOwner()) return;
              if (draftRevision.current === sendingRevision) clearDraft();
            }, linkCreatedAt);
            textAttempts.current.delete(linkRevision);
            if (stillOwner()) {
              transcript.followLatest();
              if (draftRevision.current === sendingRevision) clearDraft();
              setAdmissionFailed(false);
            }
          } catch {
            // The media already left; keep the draft and the stored id so the
            // same link can retry instead of re-merging into the next media.
            if (stillOwner()) {
              setError("Your attachments were sent, but the link was not. Tap Send to try again.");
            }
          }
        }
        if (stillOwner()) { transcript.followLatest(); setAdmissionFailed(false); }
      }
    } catch {
      if (stillOwner()) {
        if (staged.length > 0) {
          setAdmissionFailed(true);
          setError(stagedAttachments
            ? "Those attachments could not all be saved. The unsent ones are still here."
            : "Those photos could not all be saved. The unsent ones are still here.");
        }
        else {
          // The field was emptied when this press was admitted. Give the words
          // back only if nothing newer is there: typing that arrived while the
          // send was in flight is the reader's intent and is never clobbered.
          // A non-empty field is left alone; the failed bubble already carries
          // its Retry affordance in the transcript.
          restoreDraft(body);
          setError("Your message was not sent. Tap Retry on it.");
        }
      }
    } finally {
      releaseAdmission();
      // Releasing a busy flag is always safe and is never a write into the new
      // thread's intent: not releasing it would leave a reused composer wedged.
      if (alive.current) setPhotoSending(false);
    }
  }
  /**
   * A Klipy sticker or GIF travels as the message body: the provider URL is
   * the media, and the transcript renders an allowlisted Klipy URL as the
   * picture rather than as text. No bytes are copied into Storage, so a
   * sticker costs no upload and keeps its animation; the chat media lane only
   * accepts still JPEG/PNG/WebP.
   */
  function sendKlipy(item: KlipyItem) {
    if (!runtimeOpen || !row || admissionLatch.current) return;
    // A sticker is a complete message: a doubled provider pick is a doubled
    // admission unless the composer refuses the second one synchronously.
    const latch = Symbol("sticker");
    admissionLatch.current = latch;
    const releaseAdmission = () => {
      if (admissionLatch.current !== latch) return;
      admissionLatch.current = null;
    };
    const replyTargetId = replyTo?.id;
    setError(null); setSendStatus(null);
    void (async () => {
      try {
        if (view?.mode === "REQUEST" && view.request === "INCOMING"
          && !(await acceptIncomingRequestForReply())) return;
        await admitText({ id: crypto.randomUUID(), conversationId, authorId: accountId, recipientId: row.peerId,
          body: klipyMessageBody(item), messageType: "TEXT", createdAt: Date.now(), ...(replyTargetId ? { replyToId: replyTargetId } : {}) },
          releaseAdmission);
        if (!alive.current) return;
        transcript.followLatest();
        setReplyTo(previous => previous?.id === replyTargetId ? null : previous);
        setAdmissionFailed(false);
      } catch {
        if (alive.current) setError("Your sticker was not sent. Try again.");
      } finally {
        releaseAdmission();
      }
    })();
  }

  /**
   * A document, video, audio file or archive. Uploaded to the private file
   * bucket first, then sent as a text message carrying the marker. A refused
   * send keeps the object it uploaded and hands the file to the review tray, so
   * the retry the reader is offered resends those bytes instead of asking for a
   * picker grant that may already be gone.
   */
  async function sendFiles(picked: File[]) {
    if (!runtimeOpen || !row || admissionLatch.current || filesSending || photoSending) return;
    if (view?.mode !== "CONNECTED" || view.ownBlocked) {
      setError("Files send once you're friends.");
      return;
    }
    // The whole picked batch keeps the composer until it settles: a text send
    // interleaved with the remaining files would race the shared caption.
    const latch = Symbol("files");
    admissionLatch.current = latch;
    const releaseAdmission = () => {
      if (admissionLatch.current !== latch) return;
      admissionLatch.current = null;
    };
    const sendingRevision = draftRevision.current;
    const replyTargetId = replyTo?.id;
    // One pick is one composition: every file it carries is stamped with the
    // same instant, taken before the first upload yields.
    const batchCreatedAt = Date.now();
    // A bare preview link is its own message, not a caption for the file. The
    // caption is the exact string the admission compares the draft against, so
    // a successful retry clears a draft whose trailing whitespace survives
    // conversion; the wire body trims it in `chatFileBody`.
    const body = convertEmoticons(draft);
    const splitPreviewLink = isStandalonePreviewBody(body);
    let caption = splitPreviewLink ? "" : body;
    let leaving = false;
    let stagedFailure = false;
    let ownedLinkRevision: number | null = null;
    setError(null); setSendStatus(null); setFilesSending(true);
    try {
      for (const file of picked) {
        const problem = validateChatFile(file);
        if (problem) { setError(problem); continue; }
        // A deliberate pick is a new message, and its identity is fixed before
        // the upload so a retry inside this pass can never duplicate it.
        const messageId = crypto.randomUUID();
        const meta = await uploadChatFile(file, { userId: accountId, conversationId });
        try {
          await sendMessagingText(accountId, conversationId, row.peerId, chatFileBody(meta, caption),
            undefined, replyTargetId, messageId, undefined, batchCreatedAt);
        } catch (error) {
          // The bytes are already stored. Keep them, and keep the file, its
          // message identity and the caption it first carried in the tray: the
          // retry resends this object as the same message. With no screen left
          // to retry from, or no free tray slot to hold it, keep the old
          // guarantee instead: no orphan object.
          const kept = alive.current && stageFailedFile(file, meta, messageId, batchCreatedAt, caption);
          if (!kept) void removeChatFile(meta.key);
          stagedFailure = kept;
          throw error;
        }
        leaving = true;
        caption = "";
      }
      if (leaving && alive.current) {
        if (splitPreviewLink) {
          // The files left without the link caption; send that link now as its
          // own message, after the batch and with a stable retry identity.
          const linkRevision = sendingRevision;
          textInFlight.current.add(linkRevision);
          ownedLinkRevision = linkRevision;
          const messageId = textAttempts.current.get(linkRevision) ?? crypto.randomUUID();
          textAttempts.current.set(linkRevision, messageId);
          const linkCreatedAt = Math.max(Date.now(), batchCreatedAt + 1);
          try {
            await admitText({ id: messageId, conversationId, authorId: accountId, recipientId: row.peerId,
              body, messageType: "TEXT", createdAt: linkCreatedAt }, () => {
              // Clear on the durable boundary; the latch stays held until the
              // split admission settles, so files and text cannot interleave.
              if (!alive.current) return;
              if (draftRevision.current === sendingRevision) clearDraft();
            }, linkCreatedAt);
            textAttempts.current.delete(linkRevision);
            if (alive.current) {
              transcript.followLatest();
              if (draftRevision.current === sendingRevision) clearDraft();
              setAdmissionFailed(false);
            }
          } catch {
            if (alive.current) {
              setError("Your attachments were sent, but the link was not. Tap Send to try again.");
            }
          }
        } else {
          transcript.followLatest();
          if (draftRevision.current === sendingRevision) clearDraft();
          setAdmissionFailed(false);
        }
        setReplyTo(previous => previous?.id === replyTargetId ? null : previous);
      }
    } catch {
      if (alive.current) setError(stagedFailure
        ? "That file was not sent. Tap Send to try again."
        : "That file was not sent. Try again.");
    } finally {
      if (ownedLinkRevision !== null) textInFlight.current.delete(ownedLinkRevision);
      releaseAdmission();
      if (alive.current) setFilesSending(false);
    }
  }

  /**
   * Open the report sheet for one message. An unsent message has no body in the
   * transcript, so its hidden retained copy is read here — the single place the
   * body is allowed to leave the hold.
   */
  async function openMessageReport(message: StoredHumanMessage): Promise<void> {
    if (message.unsentAt === undefined) { setReportHold(null); setReportTarget("message"); return; }
    try {
      const hold = await readMessagingUnsentHold(accountId, message.id);
      if (!alive.current) return;
      if (!hold) { setError("That message can no longer be reported."); return; }
      setReportHold({ messageId: message.id, body: hold.body });
      setReportTarget("message");
    } catch {
      if (alive.current) setError("That message could not be opened for reporting.");
    }
  }
  /** One honest clipboard boundary for every copy action: a missing, throwing
   *  or refusing clipboard reports failure and never announces a copy that did
   *  not happen. The call stays inside the user gesture. */
  function copyToClipboard(value: string, done: string, failure: string) {
    const clipboard: Clipboard | undefined = navigator.clipboard;
    if (!clipboard || typeof clipboard.writeText !== "function") { setError(failure); return; }
    try {
      void clipboard.writeText(value).then(() => announce(done), () => setError(failure));
    } catch {
      setError(failure);
    }
  }
  /**
   * The actions that annotate one message. This is the same `ActionMenu` the
   * feed and the report card use, so keyboard, collision placement, dismissal
   * and styling are the app's existing ones rather than a second implementation.
   */
  function messageActions(
    message: StoredHumanMessage,
    own: boolean,
    pinned: boolean,
    pinSlotsFull: boolean,
  ): Array<MenuAction | MenuGroup> {
    const items: Array<MenuAction | MenuGroup> = [];
    // The pointer gesture is a swipe; the menu is the keyboard and desktop path
    // to the same reply, so the capability is never gesture-only.
    if (message.unsentAt === undefined) {
      items.push({ id: "reply", label: "Reply", onAction: () => startReply(message) });
    }
    // Copy follows what the message actually shows (R19-1): visible prose, each
    // safe link, and the report context's canonical public URL. A bare URL is
    // never copied as "text", a serialized marker never escapes, and an unsent
    // body exposes nothing.
    for (const action of messageCopyActions(message)) {
      if (action.kind === "text") {
        items.push({ id: action.id, label: action.label,
          onAction: () => copyToClipboard(action.text, "Message copied.", "Could not copy this message.") });
      } else if (action.kind === "link") {
        items.push({ id: action.id, label: action.label,
          onAction: () => copyToClipboard(action.url, "Link copied.", "Could not copy this link.") });
      } else {
        items.push({ id: action.id, label: action.label, items: action.links.map((link) => ({
          id: link.id, label: link.url,
          onAction: () => copyToClipboard(link.url, "Link copied.", "Could not copy this link."),
        })) });
      }
    }
    // Forward and Select reuse the selection set the bulk bar already owns;
    // forwarding opens the one existing destination sheet. Save hands the bytes
    // this device can read to the export service; an inbound row with a live
    // boundary may be synced once first. It never invents a second fetch path.
    if (message.server && message.unsentAt === undefined) {
      items.push({ id: "forward", label: "Forward", onAction: () => {
        setError(null);
        setSelectedMessageIds(new Set([message.id]));
        setSheet("forward");
      } });
    }
    if (message.server) {
      items.push({ id: "select", label: "Select", onAction: () => {
        beginSelection();
        setSelectedMessageIds(new Set([message.id]));
      } });
    }
    const savable = message.unsentAt === undefined
      ? downloadableAttachment(mediaByMessage.get(message.id)) : undefined;
    if (savable) {
      items.push({ id: "save", label: "Save to device", onAction: () => { void (async () => {
        try {
          let bytes = await readMessagingMedia(accountId, savable.id);
          // Only an inbound row with a live boundary can still be fetched; an
          // outbound row's bytes live in this device's store, not the server.
          if (!bytes && savable.direction === "IN" && savable.expiresAt !== null
            && savable.expiresAt !== undefined && savable.expiresAt > Date.now()) {
            await downloadMessagingMedia(accountId, conversationId, savable.id);
            bytes = await readMessagingMedia(accountId, savable.id);
          }
          if (!bytes) { announce(photoSaveFailureCopy("NOT_FOUND")); return; }
          const objectUrl = URL.createObjectURL(new Blob([bytes], { type: savable.mime }));
          try {
            const result = await saveChatPhoto(savable, { bytes, objectUrl });
            if (result.status === "saved") announce(result.location === "downloads" ? "Saved to Downloads." : "Saved.");
            else if (result.status === "download-started") announce("Download started.");
          } finally {
            URL.revokeObjectURL(objectUrl);
          }
        } catch (error) {
          const code = photoSaveFailureCode(error);
          if (code !== "CANCELLED") announce(photoSaveFailureCopy(code));
        }
      })(); } });
    }
    // Connected conversations share one pin list (max three). An unsent message
    // is never pinnable; the server also drops its pin when it is unsent. The
    // pin facts arrive from the row's own props, so a menu that is already open
    // follows a remote pin update instead of repeating an outdated action.
    if (message.unsentAt === undefined && message.server && view?.mode === "CONNECTED") {
      items.push({ id: "pin", label: pinned ? "Unpin" : "Pin",
        disabled: busy || (!pinned && pinSlotsFull),
        onAction: () => togglePinned(message) });
    }
    if (own && message.unsentAt === undefined) {
      items.push({ id: "unsend", label: "Unsend", destructive: true, disabled: busy || !view,
        onAction: () => setSheet("unsend") });
    }
    items.push({ id: "delete", label: "Delete for me", destructive: true, disabled: busy || !view,
      onAction: () => setSheet("delete") });
    if (!own && (message.unsentAt === undefined || heldMessageIds.has(message.id))) {
      items.push({ id: "report", label: "Report message", destructive: true, disabled: busy || !view || !row,
        onAction: () => { void openMessageReport(message); } });
    }
    return items;
  }

  /**
   * A report link inside a message body reuses the one live context card, with
   * the current block authority, instead of a second owner of report data.
   */
  const reportPreview = (reportId: string) => <ChatReportContext reportId={reportId}
    safetyKey={view?.ownBlocked ? "blocked" : "clear"} />;

  // The row is a memo boundary, so its handlers keep one identity for the life
  // of the thread while still acting on this render's state: one bag of current
  // implementations, one set of stable forwarders. A keystroke, a publish or a
  // playback tick no longer hands every row a new callback.
  const rowImpl = useRef<ChatRowActions | null>(null);
  const rowActions = useRef<ChatRowActions | null>(null);
  rowImpl.current = {
    openMenu: (messageId) => { setSelectedMessageId(messageId); haptic("commit"); },
    showQuoted: (messageId) => { transcript.suspend(); setJumpTo(messageId); },
    messageActions,
    reportPreview,
    openPhoto: (messageId, bytes, mime) => { void openPhoto(messageId, bytes, mime); },
    rememberPhoto,
    checkAgain: () => {
      // Re-arm every media row's own read, then ask for one metadata pass. The
      // bytes are usually already stored; a row stuck behind the gate needs its
      // own read restarted, not another sync.
      setMediaRetryToken((token) => token + 1);
      void retryMessagingMedia(accountId).catch(() => setError("Could not check for this attachment. Try again."));
    },
    retryLocalFailed: (message) => {
      void admitText(message).then(() => {
        if (!alive.current) return;
        const revision = [...textAttempts.current].find(([, id]) => id === message.id)?.[0];
        if (revision !== undefined) textAttempts.current.delete(revision);
        // The field was emptied when the message was first admitted, and the
        // refusal gave its words back. Once the retry is durable they are sent,
        // so they must not linger as a second unsent copy. Any other text is
        // newer typing and stays.
        if (draftValue.current === message.body) clearDraft();
        if (message.contextReportId) clearReportContext(message.contextReportId);
        setReplyTo(previous => previous?.id === message.replyToId ? null : previous);
        setError(null);
      }).catch(() => setError("Could not retry. Try again."));
    },
    retryFailedMember: (message) => {
      // A refused send keeps its original boundary; re-flushing it can only
      // fail again. The message-level retry rebinds that boundary because a
      // human asked for it, then flushes. A failed upload on an already
      // accepted message has no boundary to move.
      const failedPending = outbox.find((entry) => entry.messageId === message.id);
      const retry = !message.server && failedPending?.status === "FAILED"
        ? retryMessagingMessage(accountId, conversationId, message.id)
        : refreshMessaging(accountId);
      void retry.catch(() => setError("Could not retry. Try again."));
    },
    review: (message) => { setSelectedMessageId(message.id); setSheet("review"); },
    reviewRemove: (message) => {
      // The row's Remove is the same local-copy deletion the resend sheet
      // offers; it only applies to a message still parked in quarantine.
      if (!outbox.some((entry) => entry.messageId === message.id && entry.status === "NEEDS_REVIEW")) return;
      void (async () => {
        try {
          await removeMessagingMessage(accountId, conversationId, message.id, false);
          announce("Your copy was removed.");
        } catch { setError(DELETE_FAILED_COPY); }
      })();
    },
    removePending: (message) => {
      void (async () => {
        try { await removeMessagingMessage(accountId, conversationId, message.id, false); }
        catch {
          setError(DELETE_FAILED_COPY);
          void refreshMessaging(accountId).catch(() => undefined);
        }
      })();
    },
    toggleSelect: (messageId) => {
      setSelectedMessageIds((previous) => {
        const next = new Set(previous);
        if (next.has(messageId)) next.delete(messageId); else next.add(messageId);
        return next;
      });
      haptic("commit");
    },
  };
  if (rowActions.current === null) {
    const latest = () => rowImpl.current!;
    rowActions.current = {
      openMenu: (messageId) => latest().openMenu(messageId),
      showQuoted: (messageId) => latest().showQuoted(messageId),
      messageActions: (message, own, pinned, pinSlotsFull) =>
        latest().messageActions(message, own, pinned, pinSlotsFull),
      reportPreview: (reportId) => latest().reportPreview(reportId),
      openPhoto: (messageId, bytes, mime) => latest().openPhoto(messageId, bytes, mime),
      rememberPhoto: (attachmentId, content) => latest().rememberPhoto(attachmentId, content),
      checkAgain: () => latest().checkAgain(),
      retryLocalFailed: (message) => latest().retryLocalFailed(message),
      retryFailedMember: (message) => latest().retryFailedMember(message),
      review: (message) => latest().review(message),
      reviewRemove: (message) => latest().reviewRemove(message),
      removePending: (message) => latest().removePending(message),
      toggleSelect: (messageId) => latest().toggleSelect(messageId),
    };
  }
  const rowActionHandlers = rowActions.current!;

  const selectedMessage = messages.find((message) => message.id === selectedMessageId);
  const selectedNeedsReview = selectedMessage?.authorId === accountId && !selectedMessage.server
    && selectedMessage.unsentAt === undefined
    && outbox.some((entry) => entry.messageId === selectedMessageId && entry.status === "NEEDS_REVIEW");
  async function reviewMessage(action: "send" | "delete") {
    if (busy || !selectedNeedsReview || !selectedMessage) return;
    setBusy(true); setError(null);
    try {
      if (action === "send") await recoverMessagingText(accountId, conversationId, selectedMessage.id);
      else await removeMessagingMessage(accountId, conversationId, selectedMessage.id, false);
      if (alive.current) { setSheet(null); setSelectedMessageId(null); if (action === "delete") announce("Your copy was removed."); }
    } catch { if (alive.current) setError(DELETE_FAILED_COPY); }
    finally { if (alive.current) setBusy(false); }
  }
  async function erase(action: "delete" | "unsend" | "clear") {
    if (busy || !current) return;
    if (action !== "clear" && !selectedMessage?.server) return;
    if (action === "unsend" && (selectedMessage?.authorId !== accountId || selectedMessage.unsentAt !== undefined)) return;
    setBusy(true); setError(null);
    try {
      if (action === "clear") await clearMessagingConversation(accountId, conversationId, highest);
      else if (selectedMessage) await removeMessagingMessage(accountId, conversationId, selectedMessage.id, action === "unsend");
      if (alive.current) { setSheet(null); setSelectedMessageId(null); announce(action === "unsend" ? "Message unsent." : "Your chat was updated."); }
    } catch {
      if (alive.current) setError(DELETE_FAILED_COPY);
    } finally { if (alive.current) setBusy(false); }
  }
  /**
   * Delete every chosen message for me through the same runtime call the one
   * message dialog uses. Each delete is its own request: one refusal never
   * cancels the rest, and the refused rows stay chosen so the honest partial
   * result can be retried.
   */
  async function deleteSelected() {
    if (busy || selectedMessages.length === 0) return;
    const targets = selectedMessages.map((message) => message.id);
    setBusy(true); setError(null);
    const failed: string[] = [];
    for (const messageId of targets) {
      try { await removeMessagingMessage(accountId, conversationId, messageId, false); }
      catch { failed.push(messageId); }
    }
    if (!alive.current) return;
    setBusy(false);
    setBulkConfirm(false);
    if (failed.length === 0) {
      // The mode has done its job; focus returns to Back to chats.
      selectionReturnFocus.current = true;
      setSelecting(false);
      setSelectedMessageIds(new Set());
      announce("Your chat was updated.");
      return;
    }
    // A publish already dropped the rows that did delete; the survivors keep
    // their selection and the count, and the sentence names both halves.
    setSelectedMessageIds(new Set(failed));
    const deleted = targets.length - failed.length;
    const survivorCopy = failed.length === 1
      ? "1 message couldn't be deleted." : `${failed.length} messages couldn't be deleted.`;
    setError(deleted === 0
      ? `${survivorCopy} ${DELETE_FAILED_COPY}`
      : `${deleted} deleted · ${survivorCopy} ${DELETE_FAILED_COPY}`);
  }
  // Replying to a request is the recipient's
  // decision, so the composer is available while it is incoming. The send path
  // accepts first; declining or hiding it still keeps it closed.
  const incomingOpen = view?.mode === "REQUEST" && view.request === "INCOMING"
    && !view.ownDeclined && !view.ownHidden;
  const canCompose = !!row && !view?.ownBlocked
    && (view?.mode === "CONNECTED" || incomingOpen || (view?.mode === "REQUEST" && view.request !== "INCOMING"));
  // One row is looked up many times per render - once as a run member, again as
  // a quoted reply, again from the media sheet - and the row used to repeat that
  // scan for every member of every run, so a long thread was quadratic in its own
  // length on every keystroke and every playback tick. These maps are built once
  // per stored change, and each lookup is first-wins exactly like the `find` it
  // replaces.
  const mediaByMessage = useMemo(() => {
    const map = new Map<string, MediaAttachment>();
    for (const item of media) if (!map.has(item.messageId)) map.set(item.messageId, item);
    return map;
  }, [media]);
  const outboxByMessage = useMemo(() => {
    const map = new Map<string, OutboxEntry>();
    for (const entry of outbox) if (!map.has(entry.messageId)) map.set(entry.messageId, entry);
    return map;
  }, [outbox]);
  /**
   * Forward the chosen messages into one other conversation through the same
   * send primitives the composer uses.
   *
   * Each message is a new message in the destination, never a copy of the
   * source row: it gets a fresh id, no reply or report context (those ids belong
   * to the source conversation and the send path validates them), and a new
   * attachment record whose bytes are the originals. A chosen row whose local
   * bytes or file object are gone is skipped instead of being sent as an empty
   * or partial bubble, and one refusal never cancels its siblings. The rows that
   * did not travel keep their selection so the honest result can be retried.
   *
   * Sends are awaited in transcript order, oldest first, so the destination
   * reads like the source instead of a shuffled batch.
   */
  async function forwardSelected(destinationId: string, destinationPeerId: string) {
    if (busy || selectedMessages.length === 0) return;
    setBusy(true); setError(null);
    let forwarded = 0;
    const skipped: Array<{ id: string; reason: "unavailable" | "failed" }> = [];
    for (const message of selectedMessages) {
      // A row the server does not own, or one its author already unsent, has
      // nothing this device may put in another conversation.
      if (!message.server || message.unsentAt !== undefined) {
        skipped.push({ id: message.id, reason: "unavailable" });
        continue;
      }
      // A file body carries a Storage key owned by the original upload. Sending
      // that key again would point another conversation at the first one's
      // object, so the bytes are read back and uploaded under the destination.
      const file = parseChatFileMarker(message.body);
      if (file) {
        const blob = await downloadChatFile(file.key).catch(() => null);
        if (!blob) { skipped.push({ id: message.id, reason: "unavailable" }); continue; }
        try {
          const uploaded = await uploadChatFile(new File([blob], file.name, { type: file.mime }),
            { userId: accountId, conversationId: destinationId });
          await sendMessagingText(accountId, destinationId, destinationPeerId,
            chatFileBody(uploaded, chatFileCaption(message.body)), undefined, undefined, crypto.randomUUID());
          forwarded++;
        } catch { skipped.push({ id: message.id, reason: "failed" }); }
        continue;
      }
      if (message.messageType === "LOCATION") {
        if (!message.location) { skipped.push({ id: message.id, reason: "unavailable" }); continue; }
        try {
          await sendMessagingLocation(accountId, destinationId, destinationPeerId, copyStaticLocation(message.location));
          forwarded++;
        } catch { skipped.push({ id: message.id, reason: "failed" }); }
        continue;
      }
      if (message.messageType === "MEDIA" || message.messageType === "VOICE") {
        const attachment = mediaByMessage.get(message.id);
        if (!attachment) { skipped.push({ id: message.id, reason: "unavailable" }); continue; }
        // The viewer may already hold the decoded bytes; the local store is the
        // fallback. A null read means the bytes are gone, not that a retry will
        // find them, so the row is skipped rather than sent as an empty photo.
        let bytes = readyPhotos.current.get(attachment.id)?.bytes;
        if (!bytes) { try { bytes = await readMessagingMedia(accountId, attachment.id) ?? undefined; } catch { bytes = undefined; } }
        if (!bytes) { skipped.push({ id: message.id, reason: "unavailable" }); continue; }
        const messageId = crypto.randomUUID();
        const metadata: MediaMetadata = {
          id: crypto.randomUUID(), messageId, direction: "OUT",
          sha256: attachment.sha256, mime: attachment.mime, byteSize: attachment.byteSize,
          width: attachment.width, height: attachment.height, durationMs: attachment.durationMs,
          expiresAt: null,
        };
        try {
          if (message.messageType === "VOICE") await sendMessagingVoice(accountId, destinationId, destinationPeerId, metadata, bytes);
          else await sendMessagingMedia(accountId, destinationId, destinationPeerId, message.body, metadata, bytes);
          forwarded++;
        } catch { skipped.push({ id: message.id, reason: "failed" }); }
        continue;
      }
      // Plain text, including a legacy row with no classification: an empty body
      // is not a message and is never forwarded as one.
      if (!message.body.trim()) { skipped.push({ id: message.id, reason: "unavailable" }); continue; }
      try {
        await sendMessagingText(accountId, destinationId, destinationPeerId, message.body,
          undefined, undefined, crypto.randomUUID());
        forwarded++;
      } catch { skipped.push({ id: message.id, reason: "failed" }); }
    }
    if (!alive.current) return;
    setBusy(false);
    if (skipped.length === 0) {
      // Nothing is left to choose, so the mode ends and focus returns to Back to
      // chats, exactly as a clean delete does.
      selectionReturnFocus.current = true;
      setSelecting(false);
      setSelectedMessageIds(new Set());
      setSheet(null);
      announce(`${forwarded} ${forwarded === 1 ? "message" : "messages"} forwarded.`);
      return;
    }
    // Keep the sheet open and name both halves: the survivors are still chosen,
    // and the reader can pick another conversation or retry the same one.
    setSelectedMessageIds(new Set(skipped.map((entry) => entry.id)));
    const reason = skipped.some((entry) => entry.reason === "unavailable")
      ? "It is no longer saved on this device." : "The chat could not accept it.";
    setError(`${forwarded} forwarded · ${skipped.length} ${skipped.length === 1 ? "message skipped" : "messages skipped"}. ${reason}`);
  }
  const messagesById = useMemo(() => {
    const map = new Map<string, StoredHumanMessage>();
    for (const message of messages) if (!map.has(message.id)) map.set(message.id, message);
    return map;
  }, [messages]);
  // A chosen id that is no longer in the thread cannot be deleted again, so it
  // stops being counted the moment the publish drops it.
  useEffect(() => {
    if (!selecting) return;
    setSelectedMessageIds((previous) => {
      if (![...previous].some((id) => !messagesById.has(id))) return previous;
      const next = new Set<string>();
      for (const id of previous) if (messagesById.has(id)) next.add(id);
      return next;
    });
  }, [messagesById, selecting]);
  const storedMessageIds = useMemo(() => new Set(storedMessages.map((message) => message.id)), [storedMessages]);
  const failedEchoIds = useMemo(() => new Set(localEchoes.filter((entry) => entry.failed)
    .map((entry) => entry.message.id)), [localEchoes]);
  const reviewIds = useMemo(() => new Set(outbox.filter((entry) => entry.status === "NEEDS_REVIEW")
    .map((entry) => entry.messageId)), [outbox]);
  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const searchTerm = searchNeedle(messageQuery);
  // The loaded transcript is the scope: a file message matches on its decoded
  // display filename too, exactly as the shared search does, so filename-only
  // matches are reachable without widening the search beyond this thread.
  const searchMatches = useMemo(() => searchTerm
    ? messages.filter(message => message.unsentAt === undefined && messageMatchesSearch(message.body, searchTerm))
    : [], [messages, searchTerm]);
  const gallery = useMemo(() => photoAllowed
    ? messages.filter(message => message.messageType === "MEDIA" && message.unsentAt === undefined)
      .flatMap(message => { const attachment = mediaByMessage.get(message.id); return attachment ? [attachment] : []; })
    : [], [messages, mediaByMessage, photoAllowed]);
  const confirming = sheet === "end" || sheet === "delete" || sheet === "unsend" || sheet === "clear";
  // One ordered partition of the transcript: a lone message is its own row, and
  // consecutive photos/videos inside the rolling window form one bound media
  // run. The window is the only grouping key the stored rows carry; it is not
  // proof of a real picker batch, so two quick separate sends can share a run.
  const mediaRuns = useMemo(() => buildMediaRuns(messages, media), [messages, media]);
  // Display rule: a run below the album size stays
  // separate - each item is its own message row with its own bubble, time,
  // receipt, swipe and menu - and only four or more collapse into the album.
  const renderRuns = useMemo(() => splitSmallMediaRuns(mediaRuns, MEDIA_RUN_VISIBLE_LIMIT), [mediaRuns]);
  const messageIndexes = useMemo(() => {
    const map = new Map<string, number>();
    for (const [index, message] of messages.entries()) if (!map.has(message.id)) map.set(message.id, index);
    return map;
  }, [messages]);
  // Everything the transcript paints, derived once per stored change instead of
  // once per render: a keystroke, a playback tick or an unrelated publication now
  // rebuilds elements only. The transcript stays keyed by the first member, so
  // the same row element is reused when this list is recomputed for a real
  // change, exactly as before.
  const transcriptRuns = useMemo(() => renderRuns.map((run) => {
    const first = run.messages[0]!;
    const grouped = run.kind === "group";
    const firstIndex = messageIndexes.get(first.id) ?? 0;
    // One day chip per calendar day keeps a long thread readable without making
    // every bubble carry a date. A run never spans a local day, so its first
    // message is the only member that can open one.
    const day = first.createdAt ? formatChatDay(first.createdAt) : "";
    // The divider's own local day, in the same `yyyy-mm-dd` the date jump
    // compares: pressing it opens the picker on this day, not the newest one.
    const dayKey = first.createdAt ? localDayKey(first.createdAt) : "";
    const before = firstIndex > 0 ? messages[firstIndex - 1] : undefined;
    const opensDay = !!day && day !== (before?.createdAt ? formatChatDay(before.createdAt) : "");
    // A grouped album paints at most four members. The album's own label and the
    // durable run keep the true total; the extra members stay in the transcript
    // (and the viewer) and are counted on the last cell.
    const visibleMembers = grouped ? run.messages.slice(0, MEDIA_RUN_VISIBLE_LIMIT) : run.messages;
    const overflowCount = grouped ? run.messages.length - visibleMembers.length : 0;
    // A grouped album always paints its four visible cells, so it stays a plain
    // 2x2 grid and never opens with a wide cell. An album that carries anything
    // wider than a picture stacks in one column: a caption, quote or report card
    // needs it to stay readable and attached to its own item. A bare grouped clip
    // is the exception: it renders as a compact album tile, so it neither needs
    // nor forces the full width.
    const stacked = grouped && visibleMembers.some((message) => {
      const marker = parseChatFileMarker(message.body);
      if (marker?.kind === "video") {
        const bareVideo = !message.replyToId && !message.contextReportId
          && chatFileCaption(message.body).trim() === "";
        return !bareVideo;
      }
      const caption = marker ? chatFileCaption(message.body) : message.body;
      return caption.trim() !== "" || !!message.replyToId || !!message.contextReportId;
    });
    const wideFirst = grouped && !stacked && visibleMembers.length % 2 === 1;
    const ownRun = first.authorId === accountId;
    const lastTime = run.messages[run.messages.length - 1]!;
    return {
      key: first.id, first, grouped, day, dayKey, opensDay, overflowCount, wideFirst, ownRun,
      ariaLabel: grouped ? mediaRunLabel(run.messages) : undefined,
      runMemberIds: grouped ? run.messages.map((message) => message.id).join(" ") : undefined,
      className: grouped ? `fb-chat-run${stacked ? " fb-chat-run-stack" : ""}${ownRun ? " fb-chat-run-own" : ""}`
        : ownRun ? "fb-chat-line fb-chat-line-own" : "fb-chat-line",
      members: visibleMembers.map((message, member) => {
        const own = message.authorId === accountId;
        const attachment = mediaByMessage.get(message.id);
        const statusPending = outboxByMessage.get(message.id);
        const localFailed = !storedMessageIds.has(message.id) && failedEchoIds.has(message.id);
        const reviewMember = reviewIds.has(message.id);
        const failedMember = attachment?.state === "FAILED"
          || (!message.server && statusPending?.status === "FAILED");
        // Remove is a real action only after a send has failed. A row still in
        // flight has no cancel control in the bubble; the delivery mark and
        // Retry appear once the failure is a fact.
        const removableMembers = (message.messageType === "MEDIA" || message.messageType === "VOICE")
          && !!attachment && !message.server && (localFailed || failedMember)
          ? [message.id] : NO_REMOVABLE_MEMBERS;
        // The own delivery mark is resolved here, once, so the row only paints
        // it. It is the same chain it always was: the first fact that is true
        // wins. Ticks are a read state; a clock mark is an unsettled send; a
        // failure mark carries its meaning only in the sr-only label. A
        // received row never resolves this, so a peer's row must not wake up
        // because a read receipt moved.
        let statusKind: "sending" | "failed" | "review" | "saved" | null = null;
        let statusLabel: string | null = null;
        let statusTicksRead: boolean | null = null;
        if (own) {
          if (localFailed) { statusKind = "failed"; statusLabel = "Not sent"; }
          // A quarantined row is a failure mark too: the alert glyph carries
          // its meaning only in the sr-only label, never as visible prose.
          else if (reviewMember) { statusKind = "review"; statusLabel = "Delivery unconfirmed"; }
          else if (failedMember) {
            // The mark is an alert glyph, so its sr-only meaning must name the
            // failure. A saved copy is the silent case above, never this one.
            statusKind = "failed";
            statusLabel = message.messageType === "VOICE" ? "Voice not sent"
              : message.messageType === "MEDIA" ? "Photo not sent" : "Message not sent";
          }
          else if (message.messageType === "MEDIA" && !attachment) {
            statusKind = "failed"; statusLabel = "Photo not sent";
          }
          else if (message.messageType === "VOICE" && !attachment) {
            statusKind = "failed"; statusLabel = "Voice not sent";
          }
          else if (attachment && !["READY", "EVICTED"].includes(attachment.state)) {
            statusKind = attachment.state === "FAILED" ? "failed" : "sending";
            if (attachment.state === "FAILED") {
              statusLabel = message.messageType === "VOICE" ? "Voice not sent" : "Photo not sent";
            }
          }
          else if (message.server) statusTicksRead = !!(message.readByPeer || readIds.has(message.id));
          // The server accepted this id; only its echo is outstanding, so one
          // tick is already true and an unsettled mark would be a lie.
          else if (statusPending?.accepted) statusTicksRead = false;
          // A stored row with no outbox entry and no server row is a settled
          // local copy (a state-change write or snapshot import wrote it
          // without a server id). The echo path deletes the outbox row
          // atomically, so a sending mark here would outlive the only entry
          // that could ever finish it.
          else if (!statusPending && storedMessageIds.has(message.id)) statusKind = "saved";
          else statusKind = statusPending?.status === "FAILED" ? "saved" : "sending";
        }
        const quoted = message.replyToId ? messagesById.get(message.replyToId) : undefined;
        const quotedAttachment = quoted?.messageType === "MEDIA" && quoted.unsentAt === undefined
          ? mediaByMessage.get(quoted.id) : undefined;
        const lastVisible = member === visibleMembers.length - 1;
        return { index: member, message, own, attachment, statusKind, statusLabel, statusTicksRead, localFailed,
          reviewMember, failedMember, removableMembers, quoted, quotedAttachment, lastVisible,
          showTime: !grouped || lastVisible, timeAt: (grouped ? lastTime : message).createdAt,
          rowOverflow: lastVisible && overflowCount > 0, pinned: pinnedSet.has(message.id) };
      }),
    };
  }), [renderRuns, messageIndexes, messages, accountId, mediaByMessage, outboxByMessage,
    storedMessageIds, failedEchoIds, reviewIds, pinnedSet, readIds]);
  const confirmationTitle = sheet === "end" ? "Unfriend?" : sheet === "unsend" ? "Unsend message?" : sheet === "clear" ? "Clear chat for me?" : "Delete for me?";
  // One action list, rendered in the wide third pane and in the compact sheet.
  // The labelled Sync row is the product's only manual retry: no app bar and no
  // utilities heading carries one, so this row is the single control per surface.
  const conversationInfo = () => <div className="fb-chat-sheet">
    {person?.username && <Link className="fb-chat-info-row" to={`/u/${encodeURIComponent(person.username)}?conversation=${encodeURIComponent(conversationId)}`}><UserRound size={20} aria-hidden="true" /><span>View profile</span></Link>}
    <button type="button" className="fb-chat-info-row" onClick={() => setSheet("search")}><Search size={20} aria-hidden="true" /><span>Search chat</span></button>
    <button type="button" className="fb-chat-info-row" onClick={() => setSheet("media")}><Images size={20} aria-hidden="true" /><span>Media</span></button>
    {presentationView?.mode === "CONNECTED" && !presentationView.ownBlocked && !presentationView.ownDeclined
      && <button type="button" className="fb-chat-info-row" disabled={!locationReady}
        onClick={() => { if (locationReady) setSheet("location"); }}><MapPin size={20} aria-hidden="true" /><span>Share location</span></button>}
    <hr className="fb-chat-info-divider" />
    {typeof presentationView?.ownMuted === "boolean" ? <PreferenceSwitchRow className="fb-chat-mute" title="Mute notifications" icon={BellOff}
      checked={presentationView.ownMuted} disabled={muting || chat.status !== "ready" || typeof current?.ownMuted !== "boolean"}
      onChange={muted => void setMuted(muted)} /> : <PreferenceSwitchRow className="fb-chat-mute" title="Mute notifications" icon={BellOff}
      description="Available once this chat loads." checked={false} disabled onChange={() => undefined} />}
    <RetrySync accountId={accountId} labelled />
    <Link className="fb-chat-info-row" to="/settings/privacy/messages"><Settings2 size={20} aria-hidden="true" /><span>Message settings</span></Link>
    <hr className="fb-chat-info-divider" />
    {presentationView && <button type="button" className="fb-chat-info-row" disabled={busy || !current}
      onClick={() => { if (!current) return; void relationship(current.ownHidden ? "unhide" : "hide"); }}>
      <Archive size={20} aria-hidden="true" /><span>{presentationView.ownHidden ? "Move to inbox" : presentationView.mode === "CONNECTED" ? "Archive" : "Hide request"}</span></button>}
    {presentationView?.mode === "CONNECTED" && <button type="button" className="fb-chat-info-row" disabled={busy || !current}
      onClick={() => { if (current?.mode === "CONNECTED") setSheet("end"); }}><LogOut size={20} aria-hidden="true" /><span>Unfriend</span></button>}
    <button type="button" className="fb-chat-info-row" disabled={busy || !current || highest === 0 || outbox.length > 0} onClick={() => setSheet("clear")}><Trash2 size={20} aria-hidden="true" /><span>Clear chat for me</span></button>
    {outbox.length > 0 && <p className="fb-chat-secondary">Wait for messages still sending before clearing this chat.</p>}
    <hr className="fb-chat-info-divider" />
    {row && <div className="fb-chat-info-block"><ShieldBan size={20} aria-hidden="true" /><BlockControl userId={row.peerId} name={name || "this account"} blocked={current?.ownBlocked}
      onChanged={() => { void refreshMessaging(accountId).catch(() => undefined); }} /></div>}
    {row && <button type="button" className="fb-chat-info-row" onClick={() => { setSheet(null); setReportTarget("account"); }}><Flag size={20} aria-hidden="true" /><span>Report account</span></button>}
  </div>;
  return <ChatDetailsLayout details={conversationInfo()} onCompactOpen={() => setSheet("actions")}
    utilities={<TopUtilities showCreate={false} />} onExpandedChange={setDetailsExpanded}
    identity={<><UserAvatar username={name || person?.username} avatarUrl={person?.avatarUrl} size={72} shape="squircle" />
      <strong dir="auto">{name || "Conversation"}</strong><span className="fb-chat-secondary">{!presentationView ? "Saved chat" : presentationView.mode === "CONNECTED" ? "Friends" : "Message request"}</span></>}>
    {detailsToggle => <section ref={pageRef} className="fb-chat-page" aria-label="Conversation" data-surface={surface} tabIndex={-1}>
    <header className="fb-chat-header">
      {!dock && <Link ref={backToChats} to={CHATS_PATH} className="fb-chat-icon" aria-label="Back to chats"
        onClick={(event) => { if (unsentWork.current) { event.preventDefault(); requestLeave.current("route"); } }}
        {...hoverLabel("Back to chats")}><ArrowLeft size={22} aria-hidden="true" /></Link>}
      <ChatIdentity peerId={row?.peerId} name={name} username={person?.username} avatarUrl={person?.avatarUrl} muted={presentationView?.ownMuted === true}
        conversationId={conversationId} variant={surface === "dock" ? "dock" : undefined}
        status={!presentationView ? "Saved chat" : presentationView.mode === "CONNECTED" ? "Friends" : "Message request"} />
      {/* The compact header carries the shared magnifier beside the identity,
          before the conversation options. The dock keeps its fixed four-control
          row, and a wide thread already paints the utilities cluster. The
          details pane only takes over while it is expanded, so it owns the one
          copy then even in the narrow band where the workspace is wide enough
          for the pane but the page is not wide enough for the header cluster. */}
      {!dock && !wideApp && !detailsExpanded && <button type="button" className="fb-chat-icon" aria-label="Search"
        aria-expanded={searchOpen} onClick={(event) => toggleGlobalSearch(event.currentTarget)}
        {...hoverLabel("Search")}>
        <Search size={20} aria-hidden="true" />
      </button>}
      {/* Bulk selection is entered from a message's own actions. The dock keeps
          its fixed four-control header, and entering the mode replaces this
          header row with the selection bar. */}
      {dock && !wideApp ? (
        <DialogTrigger isOpen={infoOpen} onOpenChange={setInfoOpen}>
          <Button aria-label="Conversation options" className="fb-chat-icon" {...hoverLabel("Conversation options")}>
            <Info size={21} aria-hidden="true" />
          </Button>
          {/* Anchored a few pixels from its own trigger instead of the modal
              sheet: same conversation-info content, same roles and order,
              closed by Escape or an outside press with focus back on the
              trigger, all owned by React Aria. */}
          <LayeredPopover isNonModal placement="bottom end" offset={4} maxHeight={infoMaxHeight} className="fb-chat-info-popover">
            <Dialog aria-label="Conversation info" className="fb-chat-info-dialog">
              <div className="fb-chat-info-scroll">{conversationInfo()}</div>
            </Dialog>
          </LayeredPopover>
        </DialogTrigger>
      ) : detailsToggle}
      {/* The dock reuses the canonical header and adds window controls; it never
          renders the back link, because that would navigate the page beneath. */}
      {dock && <>
        <button type="button" className="fb-chat-icon" aria-label={active ? "Collapse chat" : "Expand chat"}
          aria-expanded={active} onClick={() => onToggleCompact?.()}>
          {active ? <ChevronDown size={20} aria-hidden="true" /> : <ChevronUp size={20} aria-hidden="true" />}
        </button>
        <button type="button" className="fb-chat-icon" aria-label="Open full chat"
          onClick={() => requestLeave.current("expand")}><Maximize2 size={20} aria-hidden="true" /></button>
        <button type="button" className="fb-chat-icon" aria-label="Close chat"
          onClick={() => requestLeave.current("close")}><X size={20} aria-hidden="true" /></button>
      </>}
      {/* The app utilities are the thread header's while it owns the width.
          Once the details pane opens they move there (same controls, one
          copy); the compact header keeps only back, identity and collapse. */}
      {wideApp && !detailsExpanded && <TopUtilities showCreate={false} />}
    </header>
    {/* The selection bar is the mode's only header treatment: it replaces the
        entry control, names the count and owns the destructive action. It stays
        in the page flow (no fixed offset, no inset of its own) so the shell's
        current top-inset owner keeps that job. */}
    {selecting && <div className="fb-chat-selectbar" role="group" aria-label="Message selection">
      <button ref={selectionCancel} type="button" className="fb-chat-icon" aria-label="Cancel selection"
        onClick={exitSelection} {...hoverLabel("Cancel selection")}><X size={20} aria-hidden="true" /></button>
      <p className="fb-chat-selectbar-count" role="status" aria-live="polite">{selectedCount} selected</p>
      <button type="button" className="fb-chat-icon" aria-label="Forward selected messages"
        disabled={busy || selectedCount === 0}
        onClick={() => { setError(null); setSheet("forward"); }}
        {...hoverLabel("Forward")}><Forward size={20} aria-hidden="true" /></button>
      <button ref={bulkDeleteButton} type="button" className="fb-chat-selectbar-delete"
        aria-label="Delete selected messages" disabled={busy || selectedCount === 0}
        onClick={() => { setError(null); setBulkTotal(selectedCount); setBulkConfirm(true); }}>Delete</button>
    </div>}
    {/* Pinned messages: one compact row directly under the header. Tapping a
        chip uses the same jump as a reply quote — scroll, focus and ring. */}
    {!selecting && pinnedRows.length > 0 && <div className="fb-chat-pins" role="region" aria-label="Pinned messages">
      {pinnedRows.map(({ id, message }) => {
        const author = message.authorId === accountId ? "You" : name || "Member";
        const preview = replyPreview(message);
        return <button key={id} type="button" className="fb-chat-pin"
          onClick={() => { transcript.suspend(); setJumpTo(id); }}
          aria-label={`Pinned message from ${author}: ${preview}. Show message`}>
          <Pin size={14} aria-hidden="true" />
          <span className="fb-chat-pin-author">{author}</span>
          <span className="fb-chat-pin-preview" dir="auto">{preview}</span>
        </button>;
      })}
    </div>}
    {/* A failed refresh is a status, not a lock.
        The transcript keeps its saved messages and the composer keeps working;
        the runtime retries on its own and this stays a single quiet line. */}
    {/* A device that is more than ten messages
        behind holds the screen — blurred, non-dismissible — while the missing
        messages are restored from the account, then releases on its own. */}
    {(threadReadFailed || threadSync?.mode === "error" || runtimeNotice) && <div className="fb-chat-statusline" role="status">
      <RefreshCw size={15} aria-hidden="true" />
      <span>{runtimeNotice ?? "Showing your saved messages. New changes will load when you reconnect."}</span>
      <button type="button" onClick={() => {
        setThreadReadRetry(value => value + 1); void refreshMessaging(accountId).catch(() => undefined);
      }}>Try again</button>
    </div>}
    {/* The latest control gets its own row between the scroller and composer. */}
    <div className="fb-chat-viewport">
    <div className="fb-chat-messages" ref={scroll}>
      <p className="fb-chat-sync" role="status">{sendStatus ?? (chat.status === "offline" ? "Messages are saved here and will send when you reconnect." : "")}</p>
      {!loaded && <p role="status" className="fb-chat-secondary">Opening messages…</p>}
      {loaded && messages.length === 0 && view?.mode === "CONNECTED"
        && <p className="fb-chat-empty">You’re connected. Say hello.</p>}
      {view?.mode === "REQUEST" && <div className="fb-chat-request">
        <p>{view.request === "INCOMING" ? "Wants to message you. Reply or accept below — photos and read receipts stay off until then."
          : view.request === "OUTGOING" ? "Request sent. They see your message once they accept — you can add more text meanwhile."
            : "Send a message to ask to connect. Photos, voice and files unlock once they accept."}</p>
        {view.request === "INCOMING" && <div className="fb-chat-actions">
          <button type="button" disabled={busy || !current || view.ownBlocked} onClick={() => void relationship("accept")}>Accept</button>
          <button type="button" disabled={busy || !current} onClick={() => void relationship("decline")}>Decline</button>
        </div>}
      </div>}
      <ol className="fb-chat-transcript" aria-label="Messages">
        {transcriptRuns.map((item) => <Fragment key={item.key}>
            {item.opensDay && <li className="fb-chat-day">
              {/* The divider row is the chooser: the whole 48px row is the
                  target, and its label names the real action (a date picker,
                  not a direct jump). The chip inside keeps the compact paint. */}
              <button type="button" className="fb-chat-day-button"
                aria-haspopup="dialog"
                aria-label={`Choose a date (${item.day})`}
                onClick={() => openDateJump(item.dayKey)}>
                <span className="fb-chat-day-chip">{item.day}</span>
              </button>
            </li>}
            {/* Four or more consecutive media inside one rolling window is one
                bounded album; a lone message, or a run of one to three, is the
                ordinary line. The album stays a
                native list item with a name, so its members are never wrapped
                in a second node. The row inside keeps the same element in both
                shapes, so gaining a fourth photo never remounts the first
                picture, its player or its scroll anchor. The swipe is a
                single-message gesture: inside an album the long-press and the
                corner menu carry the same actions. */}
            <motion.li aria-label={item.ariaLabel} data-chat-run-members={item.runMemberIds}
              tabIndex={item.grouped ? -1 : undefined}
              drag={!selecting && !item.grouped && canCompose && item.first.unsentAt === undefined ? "x" : false}
              dragDirectionLock dragConstraints={{ left: 0, right: 0 }} dragElastic={0.18}
              onDragEnd={(_event, info: PanInfo) => {
                if (selecting || item.grouped || item.first.unsentAt !== undefined || !canCompose) return;
                if (replySwipeFor(info.offset.x, item.ownRun)) startReply(item.first);
              }}
              className={item.className}>
            {item.members.map((member) => <ChatTranscriptRow key={member.message.id} accountId={accountId} conversationId={conversationId}
            name={name} message={member.message} own={member.own} grouped={item.grouped}
            wideFirst={item.wideFirst && member.index === 0} overflowCount={item.overflowCount} rowOverflow={member.rowOverflow}
            attachment={member.attachment} statusKind={member.statusKind} statusLabel={member.statusLabel} statusTicksRead={member.statusTicksRead}
            localFailed={member.localFailed} reviewMember={member.reviewMember} failedMember={member.failedMember}
            removableMembers={member.removableMembers} quoted={member.quoted} quotedAttachment={member.quotedAttachment}
            photoAllowed={photoAllowed} busy={busy} reportSafetyKey={view?.ownBlocked ? "blocked" : "clear"}
            flashClass={flash?.id === member.message.id ? ` fb-chat-flash-${flash.nonce % 2 ? "a" : "b"}` : ""}
            showTime={member.showTime} timeAt={member.timeAt} playback={voice.player}
            voiceSnapshot={member.message.messageType === "VOICE" && member.attachment ? playbackSnapshot : null}
            pinned={member.pinned}
            pinSlotsFull={pinnedIds.length >= 3}
            mediaRetryToken={mediaRetryToken}
            selecting={selecting} selected={selectedMessageIds.has(member.message.id)}
            actions={rowActionHandlers} />)}
            </motion.li>
          </Fragment>)}
      </ol>
      {view?.ownBlocked && <p className="fb-chat-secondary">You’ve blocked this account. Manage blocked accounts in Privacy settings.</p>}
    </div>
    {showJump && <div className="fb-chat-jump-row"><button type="button" className="fb-chat-jump" aria-label="Jump to latest message" onClick={() => {
      const area = scroll.current;
      if (area) area.scrollTo({ top: area.scrollHeight, behavior: shouldReduceMotion() ? "auto" : "smooth" });
      transcript.followLatest();
      setShowJump(false);
    }} {...hoverLabel("Jump to latest")}><ChevronDown size={20} aria-hidden="true" /></button></div>}
    </div>
    {error && !sheet && !bulkConfirm && <p className="fb-chat-error" role="alert">{error}</p>}
    <VoiceDraft recorder={voice.recorder} status={voiceStatus} recording={voiceRecording} notice={voiceNotice}
      url={voiceUrl} snapshot={playbackSnapshot} sending={voiceSending} allowed={voiceAllowed}
      onStop={toggleVoiceCapture} onResume={resumeVoice} onDiscard={discardVoice} onSend={() => void sendVoice()}
      onPreview={() => void previewVoice()} />
    {canCompose && (voiceStatus === "idle" || voiceStatus === "error") && <>
        {view?.mode === "CONNECTED" && <>
          <input ref={photoInput} type="file" accept="image/*,video/*" multiple aria-label="Photo file input" hidden onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []); event.currentTarget.value = "";
            if (files.length > 0 && Capacitor.getPlatform() !== "android") void stageLocalFiles(files);
          }} />
        </>}
      <PeerChatComposer value={draft} onChange={value => { draftRevision.current++; setDraft(value); writeConversationDraft(accountId, conversationId, value); }} onSend={() => void send()} inputRef={composer}
        busy={false} locked={!runtimeOpen || requestAccepting || photoSending || voiceSending} attachmentsLocked={photoSending || admissionFailed}
        canSend={runtimeOpen && !requestAccepting && (photos.length > 0 ? photoAllowed && photos.every(item => !!item.prepared || !!item.file) : !!draft.trim())}
        photoAllowed={view?.mode === "CONNECTED"}
        onCamera={() => void choosePhoto("camera")} onPhotos={() => void choosePhoto("photos")}
        onFiles={(files, kind) => void (kind === "video" ? stageLocalFiles(files) : stageDocuments(files))} fileSending={filesSending}
        onLocation={locationAllowed ? () => setSheet("location") : undefined}
        voiceAvailable={voiceAllowed} onVoice={toggleVoiceCapture}
        onPickKlipy={sendKlipy} userId={accountId}
        onPasteImages={view?.mode === "CONNECTED" ? (files) => void stagePastedImages(files) : undefined}
        onFocusChange={setComposerFocused}
        onKeyboardIntentChange={setComposerIntent}
        context={<>
          {replyTo && <div className="fb-chat-reply-chip" role="status" data-chat-reply-to={replyTo.id}>
            <span className="fb-chat-reply-copy">
              <span className="fb-chat-reply-author">{replyTo.label}</span>
              <span className="fb-chat-reply-preview" dir="auto">{replyTo.preview}</span>
            </span>
            <button type="button" aria-label="Cancel reply" onClick={() => setReplyTo(null)} {...hoverLabel("Cancel reply")}>
              <X size={16} aria-hidden="true" />
            </button>
          </div>}
          {reportContext && <p className="fb-chat-context-banner" role="status">
            Your next text message will show which report you’re asking about.
            <button type="button" onClick={() => clearReportContext(reportContext)}>Don’t attach</button>
          </p>}
          {photos.length > 0 && <div className="fb-chat-photo-draft" role="group"
            aria-label={`${photos.length} ${stagedAttachments ? "attachment" : "photo"}${photos.length === 1 ? "" : "s"} to send`}>
            <ul className="fb-chat-photo-strip">
              {photos.map((item, index) => {
                const reviewIndex = reviewablePhotos.findIndex((entry) => entry.key === item.key);
                return <li key={item.key} className="fb-chat-photo-slot" data-kind={item.kind}>
                {item.kind === "video" || item.kind === "file"
                  ? <span className="fb-chat-photo-open fb-chat-photo-video">
                      {item.kind === "video" ? <Film size={20} aria-hidden="true" /> : <FileText size={20} aria-hidden="true" />}
                      <span className="fb-chat-photo-video-name">{item.name || (item.kind === "video" ? "Video" : "File")}</span>
                    </span>
                  : item.url && (item.prepared || item.file)
                  ? (photoAllowed
                      ? <button type="button" className="fb-chat-photo-open" aria-label={`Review photo ${reviewIndex + 1} of ${reviewablePhotos.length}`}
                          onClick={() => { setViewer(null); setDraftViewer({ key: item.key }); }}>
                          <img src={item.url} alt="" />
                        </button>
                      : <span className="fb-chat-photo-open"><img src={item.url} alt="" /></span>)
                  : <span className="fb-chat-photo-open fb-chat-photo-pending" role="status">
                      {item.error ? <ImageOff size={20} aria-hidden="true" /> : <span className="fb-chat-photo-spinner" aria-hidden="true" />}
                      <span className="sr-only">{item.error ? "Could not prepare photo" : "Preparing photo"}</span>
                    </span>}
                <button type="button" className="fb-chat-photo-remove" aria-label={`Remove ${stagedAttachments ? "attachment" : "photo"} ${index + 1}`}
                  disabled={photoSending} onClick={() => removeStaged(item.key)}
                  {...hoverLabel(stagedAttachments ? "Remove attachment" : "Remove photo")}><X size={14} aria-hidden="true" /></button>
              </li>;
              })}
            </ul>
            <div className="fb-chat-photo-options">
              <p role="status" className="fb-chat-secondary">
                {!photoAllowed ? `${stagedAttachments ? "Attachments" : "Photos"} are available when you're friends.`
                  : photoSending ? `Sending ${stagedAttachments ? "attachments" : "photos"}…`
                  : photos.some(item => item.preparing) ? "Preparing attachments…"
                  : photos.some(item => item.error) ? "Some attachments could not be prepared. Retry or remove them."
                  : `${photos.length} ${stagedAttachments ? "attachment" : "photo"}${photos.length === 1 ? "" : "s"} ready. ${reviewablePhotos.length === 0 ? "Tap Send to share."
                    : stagedVideos ? "Tap a photo to review." : "Tap one to review."}`}
              </p>
              {photoAllowed && photos.some(item => item.error) && <button type="button" disabled={photoSending}
                onClick={() => { for (const item of photos) if (item.error) void retryStaged(item); }}>Retry</button>}
              <button type="button" disabled={photoSending}
                onClick={() => { for (const item of photos) removeStaged(item.key); }}>Remove all</button>
            </div>
          </div>}
        </>} />
    </>}
    {sheet === "location" && locationReady && <ChatLocationComposer key={locationAuthority.current}
      onClose={() => setSheet(null)} onSend={shareLocation} />}
    <CameraCapture open={cameraOpen} onClose={() => setCameraOpen(false)}
      onCapture={(file) => void stageLocalFiles([file])}
      onChoosePhoto={() => photoInput.current?.click()} />
    <MediaViewer items={viewerItems} index={activeViewer ? viewerItems.findIndex((item) => item.id === activeViewer.id) : null}
      onIndexChange={(index) => { if (viewer && viewerItems[index]) setViewer({ ...viewer, id: viewerItems[index].id }); }} onClose={closePhoto} />
    <MediaViewer items={draftViewerItems} index={draftViewerIndex < 0 ? null : draftViewerIndex}
      onIndexChange={(index) => { const item = draftViewerItems[index]; if (item) setDraftViewer({ key: item.id }); }}
      onClose={() => setDraftViewer(null)} />
    <ConfirmDialog open={confirming} onClose={() => setSheet(null)} title={confirmationTitle} busy={busy}
      confirmLabel={sheet === "end" ? "Unfriend" : sheet === "unsend" ? "Unsend" : sheet === "clear" ? "Clear for me" : "Delete for me"}
      cancelLabel="Cancel"
      confirmDisabled={!current || (sheet === "end" ? current.mode !== "CONNECTED" : sheet === "clear" ? highest === 0 || outbox.length > 0
        : !selectedMessage?.server || (sheet === "unsend" && (selectedMessage.authorId !== accountId || selectedMessage.unsentAt !== undefined)))}
      onConfirm={() => { if (sheet === "end") void relationship("end"); else if (sheet === "delete" || sheet === "unsend" || sheet === "clear") void erase(sheet); }}>
      <p>{sheet === "end" ? "Your messages stay here. Either of you can send a new request."
        : sheet === "unsend" ? "Replace this message with ‘Message unsent’ for everyone. Each device that received it keeps a hidden copy for up to 24 hours so it can still be reported, then deletes it."
          : sheet === "clear" ? "This clears your copy on your devices, not theirs." : "Remove this message from your devices, not the other person’s chat."}</p>
      {error && <p className="fb-chat-error" role="alert">{error}</p>}
    </ConfirmDialog>
    {/* One question for the whole selection. Cancel is the default action, and
        the destructive label names the exact operation: delete for me. */}
    <ConfirmDialog open={bulkConfirm} onClose={() => { if (!busy) setBulkConfirm(false); }}
      title={bulkTotal === 1 ? "Delete 1 message?" : `Delete ${bulkTotal} messages?`}
      confirmLabel="Delete for me" cancelLabel="Cancel" busy={busy} confirmDisabled={selectedCount === 0}
      onConfirm={() => void deleteSelected()}>
      <p>{bulkTotal === 1 ? "Remove this message from your devices, not the other person’s chat."
        : `Remove these ${bulkTotal} messages from your devices, not the other person’s chat.`}</p>
      {error && <p className="fb-chat-error" role="alert">{error}</p>}
    </ConfirmDialog>
    <ConfirmDialog open={confirmLeave} onClose={() => setConfirmLeave(false)} title="Leave this chat?"
      confirmLabel="Leave chat" cancelLabel="Stay" onConfirm={() => leaveThread.current(leaveIntent)}>
      {unsentCopy && <p>{unsentCopy}</p>}
    </ConfirmDialog>
    <AdaptiveTaskSurface open={sheet !== null && sheet !== "location" && !confirming} onClose={() => setSheet(null)} busy={busy}
      width={sheet === "actions" || sheet === "search" ? "compact" : "standard"}
      bodyClassName={sheet === "actions" ? "fb-chat-info-scroll" : undefined}
      title={sheet === "search" ? "Search chat" : sheet === "media" ? "Conversation media" : sheet === "review" ? "Resend message" : sheet === "forward" ? "Forward messages" : "Conversation info"}>
      {sheet === "actions" ? conversationInfo() : sheet === "search" ? <div className="fb-chat-search-task">
        <SearchField className="fb-chat-sheet-search" value={messageQuery} onChange={setMessageQuery} ariaLabel="Search messages"
          placeholder="Search messages" onClear={() => setMessageQuery("")} />
        <p role="status" className="fb-chat-secondary">{!searchTerm ? "Search this conversation." : `${searchMatches.length} ${searchMatches.length === 1 ? "message" : "messages"} found${searchMatches.length > 100 ? ". Showing the first 100." : ""}`}</p>
        {chatDayRange && <button type="button" className="fb-chat-search-jump" onClick={() => openDateJump()}>Jump to date</button>}
        <ul className="fb-chat-search-results">{searchMatches.slice(0, 100).map(message => <li key={message.id}>
          <button type="button" onClick={() => { transcript.suspend(); setJumpTo(message.id); setSheet(null); }}><span className="fb-chat-secondary">{message.authorId === accountId ? "You" : name || "Member"}</span><span dir="auto">{searchMessageSnippet(message)}</span></button>
        </li>)}</ul>
      </div> : sheet === "media" ? !photoAllowed ? <p>Photos are available when you're friends.</p> : gallery.length === 0 ? <p>No photos in this conversation yet.</p> : <ul className="fb-chat-gallery" aria-label="Conversation photos">
        {gallery.map(attachment => <li key={attachment.id}><ChatPhoto accountId={accountId} conversationId={conversationId} attachment={attachment} onOpen={openPhoto} onReady={ignorePhotoReadiness} /></li>)}
      </ul> : sheet === "review" ? <div className="fb-chat-sheet">
        <p>We couldn’t confirm this older message. Send the text shown here only, or remove your copy. This won’t recall anything already delivered.</p>
        <p className="fb-chat-review-copy" dir="auto">{selectedMessage?.body || "No saved text. To send a photo, attach it again as a new message."}</p>
        <div className="fb-chat-actions">
          <button type="button" disabled={busy || !selectedNeedsReview || !selectedMessage?.body.trim() || !canCompose} onClick={() => void reviewMessage("send")}>Retry</button>
          <button type="button" disabled={busy || !selectedNeedsReview} onClick={() => void reviewMessage("delete")}>Delete for me</button>
        </div>
      </div> : sheet === "forward" ? <div className="fb-chat-sheet">
        {forwardTargets.length === 0 ? <p className="fb-chat-secondary">No other conversation to forward to.</p>
          : forwardTargets.map((target) => {
            const label = forwardLabels.get(target.peerId);
            const targetName = label?.displayName || label?.username || "Member";
            return <button key={target.conversationId} type="button" className="fb-chat-info-row"
              disabled={busy} aria-label={`Forward to ${targetName}`}
              onClick={() => void forwardSelected(target.conversationId, target.peerId)}>
              <UserAvatar username={label?.displayName || label?.username} avatarUrl={label?.avatarUrl} size={36} />
              <span dir="auto">{targetName}</span>
              {target.cachedProjection?.mode === "REQUEST" && <span className="fb-chat-secondary">Request</span>}
            </button>;
          })}
      </div> : null}
      {error && <p className="fb-chat-error" role="alert">{error}</p>}
    </AdaptiveTaskSurface>
    {/* The sheet is portalled for the same reason the shared-location sheet is:
        the chat workspace is a size container, so a fixed sheet rendered inside
        it would be positioned by that pane instead of the viewport. */}
    {createPortal(<DateSheet open={dateJumpOpen} onClose={closeDateJump}
      onConfirm={chooseDateJump}
      minValue={chatDayRange?.min} maxValue={chatDayRange?.max}
      initialFocus={dateJumpFocus ?? chatDayRange?.max}
      shortcuts="range" oldestLabel="Oldest" latestLabel="Latest"
      title="Jump to date" />, document.body)}
    <ReportSheet open={reportTarget !== null} target={reportTarget === "account" && row
      ? { targetType: "USER", targetId: row.peerId, conversationId, evidence: personEvidence }
      : reportTarget === "message" && selectedMessage
        ? selectedMessage.unsentAt === undefined
          ? { targetType: "MESSAGE", targetId: selectedMessage.id, accountId, body: selectedMessage.body }
          : reportHold && reportHold.messageId === selectedMessage.id
            ? { targetType: "MESSAGE", targetId: selectedMessage.id, accountId, body: reportHold.body }
            : null
        : null}
      onReported={() => {
        if (selectedMessage?.unsentAt === undefined || reportHold?.messageId !== selectedMessage.id) return;
        const messageId = reportHold.messageId;
        setHeldMessageIds((previous) => {
          const next = new Set(previous); next.delete(messageId); return next;
        });
        void purgeMessagingUnsentHold(accountId, messageId).catch(() => undefined);
      }}
      onClose={() => { setReportTarget(null); setReportHold(null); }} />
  </section>}
  </ChatDetailsLayout>;
}
