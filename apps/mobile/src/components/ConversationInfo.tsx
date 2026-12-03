import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { Archive, BellOff, FileText, Film, Flag, Images, LogOut, MapPin, Settings2, ShieldBan, Trash2 } from "lucide-react";
import { useMessaging } from "../services/messaging/useMessaging";
import {
  changeMessagingRelationship, clearMessagingConversation, getCachedMessagingThreadState, readMessagingMedia,
  readMessagingThreadState, setMessagingMuted, type MessagingRuntimeSnapshot, type MessagingThreadState,
} from "../services/messaging/runtime";
import type { MediaAttachment } from "../services/messaging/history";
import { parseChatFileMarker, type ChatFileKind, type ChatFileMeta } from "../services/messaging/files";
import { PreferenceSwitchRow } from "./settings";
import { BlockControl } from "./BlockControl";
import { ReportSheet } from "./ReportSheet";
import { ActionMenu } from "./ActionMenu";
import { AdaptiveTaskSurface } from "./AdaptiveTaskSurface";
import { MediaViewer, type MediaViewerItem } from "./MediaViewer";
import { useWideViewport } from "./responsive";
import { announce } from "./LiveRegion";
import { friendlyError } from "../utils/friendlyErrors";
import { presentationProjection } from "../screens/Messaging";
import "./conversationInfo.css";

/**
 * Conversation-information sections rendered by the canonical `/u/:username`
 * route when — and only when — the caller supplies a conversation id that the
 * signed-in account is actually a participant in and whose other participant is
 * this profile. The profile page performs that revalidation before mounting
 * this component; nothing here trusts a query parameter.
 *
 * The surface is a working page, not a settings card: it takes the page width
 * and splits shared media into Images, Videos and Files. Every action reuses the
 * existing messaging owner — mute, archive/hide, unfriend, clear-for-me, block
 * and report. The two safety actions are inline rows on a viewport with room for
 * them and sit in one overflow control on a phone, so they are always reachable
 * without a permanent full-width row; there is no second management screen and
 * no third pane.
 */
export function ConversationInfo({ accountId, conversationId, peer }: {
  accountId: string;
  conversationId: string;
  peer: { id: string; username: string; name: string };
}) {
  // Only the fields this card paints. Thread gates and other threads' traffic
  // publish new snapshots constantly; a selector keeps those from rebuilding
  // the page. `currentProjections` stays whole (not pre-indexed by conversation)
  // so a conversation change cannot reuse a slice selected for the old id.
  const chat = useMessaging((snapshot): ConversationView => ({
    accountId: snapshot.accountId,
    status: snapshot.status,
    revision: snapshot.revision,
    localReady: snapshot.localReady,
    currentProjections: snapshot.currentProjections,
    displayProjections: snapshot.displayProjections,
  }), sameConversationView);
  const [thread, setThread] = useState<{ conversationId: string; value: MessagingThreadState } | null>(() => {
    const cached = getCachedMessagingThreadState(accountId, conversationId);
    return cached ? { conversationId, value: cached } : null;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<"end" | "clear" | null>(null);
  const [reporting, setReporting] = useState(false);
  const [blocking, setBlocking] = useState(false);
  const [viewer, setViewer] = useState<{ index: number; items: MediaViewerItem[] } | null>(null);
  const wide = useWideViewport();

  const current = chat.accountId === accountId ? chat.currentProjections?.[conversationId] : undefined;
  const live = chat.accountId === accountId && chat.status === "ready" && Boolean(current);
  // What the rows may *show* across a routine refresh. `current` stays the sole
  // authority for every mutation and for whether this card can act at all.
  const presentation = presentationProjection(chat, accountId, conversationId);
  const canShareLocation = live && current?.mode === "CONNECTED" && !current.ownBlocked;

  // New media and relationship facts arrive through the store subscription
  // above. The runtime refreshes every cached thread before it publishes a
  // revision, so the synchronous cache is the normal path; the durable read is
  // the miss path (first visit, or a frame published ahead of that refresh).
  // This is deliberately not an unconditional async re-read per revision.
  useEffect(() => {
    const cached = getCachedMessagingThreadState(accountId, conversationId);
    if (cached) {
      setThread((previous) => previous?.conversationId === conversationId && previous.value === cached
        ? previous : { conversationId, value: cached });
      return;
    }
    let cancelled = false;
    void readMessagingThreadState(accountId, conversationId).then((state) => {
      if (!cancelled) setThread({ conversationId, value: state });
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [accountId, conversationId, chat.accountId, chat.status, chat.localReady, chat.revision]);

  const activeThread = chat.accountId === accountId && thread?.conversationId === conversationId
    ? thread.value : null;
  const messages = useMemo(() => activeThread?.messages ?? [], [activeThread]);
  const media = useMemo(() => activeThread?.media ?? [], [activeThread]);
  const pendingOutbox = activeThread?.outbox.length ?? 0;

  const galleries = useMemo(() => media.filter((attachment) =>
    attachment.mime.startsWith("image/") && messages.some((message) =>
      message.id === attachment.messageId && message.unsentAt === undefined &&
      (message.messageType === "MEDIA" || message.messageType === undefined))), [media, messages]);
  // Videos and documents travel as file markers inside TEXT bodies, not as
  // MediaAttachment rows; both sections still come from this one thread read.
  // A legacy or partial stored row may carry no body at all: absence is not a
  // marker, so it must not abort the whole gallery pass.
  const sharedFiles = useMemo<Array<{ id: string; meta: ChatFileMeta }>>(() => messages.flatMap((message) => {
    if (message.unsentAt !== undefined) return [];
    const meta = parseChatFileMarker(message.body ?? "");
    return meta ? [{ id: message.id, meta }] : [];
  }), [messages]);
  const videos = useMemo(() => sharedFiles.filter((entry) => entry.meta.kind === "video"), [sharedFiles]);
  const files = useMemo(() => sharedFiles.filter((entry) => entry.meta.kind !== "video"), [sharedFiles]);
  const highest = messages.reduce((maximum, message) => Math.max(maximum, message.server?.sequence ?? 0), 0);

  async function act(work: () => Promise<void>, done: string) {
    if (busy) return;
    setBusy(true); setError(null); setNotice(null);
    try { await work(); setNotice(done); announce(done); }
    catch (cause) { setError(friendlyError(cause).message); }
    finally { setBusy(false); }
  }

  return <section aria-label="Conversation information" className="fb-conversation-info">
    <div className="fb-conversation-shortcuts">
      <Link to="/settings/privacy/messages"><Settings2 size={20} aria-hidden="true" /><span>Message settings</span></Link>
      {/* Presentation keeps the shortcut in place across a routine refresh; the
          link itself never activates without the live CONNECTED authority the
          chat screen will re-check before it opens the location composer. */}
      {presentation?.mode === "CONNECTED" && !presentation.ownBlocked && !presentation.ownDeclined && (
        <Link to={`/chats/${encodeURIComponent(conversationId)}?location=1`}
          aria-disabled={canShareLocation ? undefined : true}
          className={canShareLocation ? undefined : "pointer-events-none opacity-50"}
          onClick={(event) => { if (!canShareLocation) event.preventDefault(); }}>
          <MapPin size={20} aria-hidden="true" /><span>Share location</span>
        </Link>
      )}
    </div>

    {galleries.length > 0 && <section aria-label="Images" className="fb-conversation-media">
      <header><h2><Images size={16} aria-hidden="true" />Images</h2><span>{galleries.length}</span></header>
      <ul className="fb-conversation-media-grid">
        {galleries.slice(0, 9).map((attachment) => <li key={attachment.id}>
          <SharedPhoto accountId={accountId} attachment={attachment} onOpen={(src, width, height) => {
            setViewer({ index: galleries.findIndex((entry) => entry.id === attachment.id), items: [{
              id: attachment.messageId, src, width, height, alt: "Conversation photo",
            }] });
          }} />
        </li>)}
      </ul>
      {galleries.length > 9 && <Link className="fb-surface-button" to={`/chats/${encodeURIComponent(conversationId)}?media=1`}>View all photos</Link>}
    </section>}

    {videos.length > 0 && <section aria-label="Videos" className="fb-conversation-media">
      <header><h2><Film size={16} aria-hidden="true" />Videos</h2><span>{videos.length}</span></header>
      <ul className="fb-conversation-files">
        {videos.map((entry) => <SharedFile key={entry.id} meta={entry.meta} />)}
      </ul>
    </section>}

    {files.length > 0 && <section aria-label="Files" className="fb-conversation-media">
      <header><h2><FileText size={16} aria-hidden="true" />Files</h2><span>{files.length}</span></header>
      <ul className="fb-conversation-files">
        {files.map((entry) => <SharedFile key={entry.id} meta={entry.meta} />)}
      </ul>
    </section>}

    <section aria-label="Conversation actions" className="fb-conversation-actions">
      <header>
        <h2>Conversation</h2>
        {!wide && <ActionMenu label="More conversation actions" items={[
          { id: "report", label: "Report account", icon: <Flag size={18} aria-hidden="true" />, onAction: () => setReporting(true) },
          { id: "block", label: current?.ownBlocked ? "Unblock account" : "Block account",
            destructive: !current?.ownBlocked, icon: <ShieldBan size={18} aria-hidden="true" />, onAction: () => setBlocking(true) },
        ]} />}
      </header>
      {typeof presentation?.ownMuted === "boolean"
        ? <PreferenceSwitchRow title="Mute notifications" icon={BellOff} checked={presentation.ownMuted}
            disabled={busy || !live || typeof current?.ownMuted !== "boolean"}
            onChange={(muted) => void act(() => setMessagingMuted(accountId, conversationId, muted), muted ? "Conversation muted." : "Conversation unmuted.")} />
        : <p className="fb-chat-secondary">Sync to change chat notifications.</p>}
      {presentation && <button type="button" disabled={busy || !live} onClick={() => {
        if (!live || !current) return;
        void act(
          () => changeMessagingRelationship(accountId, conversationId, current.ownHidden ? "unhide" : "hide"),
          current.ownHidden ? "Moved back to your inbox." : current.mode === "CONNECTED" ? "Conversation archived." : "Request hidden.");
      }}>
        <Archive size={20} aria-hidden="true" /><span>{presentation.ownHidden ? "Move to inbox" : presentation.mode === "CONNECTED" ? "Archive conversation" : "Hide request"}</span>
      </button>}
      {presentation?.mode === "CONNECTED" && (confirming === "end"
        ? <InlineConfirm text="Your messages stay here. Either of you can send a new request."
            confirm="Unfriend" busy={busy} confirmDisabled={!live || current?.mode !== "CONNECTED"}
            onCancel={() => setConfirming(null)}
            onConfirm={() => {
              if (!live || current?.mode !== "CONNECTED") return;
              void act(async () => { await changeMessagingRelationship(accountId, conversationId, "end"); setConfirming(null); }, "Removed from friends.");
            }} />
        : <button type="button" disabled={busy || !live} onClick={() => { if (live && current?.mode === "CONNECTED") setConfirming("end"); }}><LogOut size={20} aria-hidden="true" /><span>Unfriend</span></button>)}
      {(confirming === "clear"
        ? <InlineConfirm text="This clears your copy on your devices, not theirs."
            confirm="Clear for me" busy={busy} confirmDisabled={!live}
            onCancel={() => setConfirming(null)}
            onConfirm={() => void act(async () => { await clearMessagingConversation(accountId, conversationId, highest); setConfirming(null); }, "Your copy was cleared.")} />
        : <button type="button" disabled={busy || !live || highest === 0 || pendingOutbox > 0} onClick={() => setConfirming("clear")}>
            <Trash2 size={20} aria-hidden="true" /><span>Clear chat for me</span>
          </button>)}
      {pendingOutbox > 0 && <p className="fb-chat-secondary">Wait for messages still sending before clearing this chat.</p>}
      {wide && <BlockControl className="mt-2" userId={peer.id} name={peer.name} blocked={current?.ownBlocked}
        onChanged={() => undefined} />}
      {wide && <button type="button" onClick={() => setReporting(true)}>
        <Flag size={20} aria-hidden="true" /><span>Report account</span>
      </button>}
    </section>

    {error && <p role="alert" className="fb-chat-error">{error}</p>}
    {notice && <p role="status" className="fb-chat-secondary">{notice}</p>}
    <AdaptiveTaskSurface open={blocking} title={current?.ownBlocked ? "Unblock account" : "Block account"}
      onClose={() => setBlocking(false)} width="compact">
      {blocking && <BlockControl userId={peer.id} name={peer.name} blocked={current?.ownBlocked}
        onChanged={() => undefined} />}
    </AdaptiveTaskSurface>
    <MediaViewer items={viewer?.items ?? []} index={viewer ? 0 : null} onIndexChange={() => undefined} onClose={() => setViewer(null)} />
    <ReportSheet open={reporting} target={{ targetType: "USER", targetId: peer.id }} onClose={() => setReporting(false)} />
  </section>;
}

type ConversationView = Pick<MessagingRuntimeSnapshot,
  "accountId" | "status" | "revision" | "localReady" | "currentProjections" | "displayProjections">;

/** Conservative: a field that differs must report unequal, or the card goes stale. */
function sameConversationView(a: ConversationView, b: ConversationView): boolean {
  return a.accountId === b.accountId && a.status === b.status && a.revision === b.revision
    && a.localReady === b.localReady && a.currentProjections === b.currentProjections
    && a.displayProjections === b.displayProjections;
}

const FILE_KIND_LABELS: Record<ChatFileKind, string> = {
  video: "Video", audio: "Audio", pdf: "PDF", document: "Document", archive: "Archive", file: "File",
};

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function InlineConfirm({ text, confirm, busy, confirmDisabled = false, onCancel, onConfirm }: {
  text: string; confirm: string; busy: boolean; confirmDisabled?: boolean; onCancel: () => void; onConfirm: () => void;
}) {
  return <div className="fb-conversation-confirm" role="group" aria-label={confirm}>
    <p>{text}</p>
    <div>
      <button type="button" onClick={onCancel} disabled={busy}>Cancel</button>
      <button type="button" className="destructive" onClick={onConfirm} disabled={busy || confirmDisabled}>{busy ? "Working…" : confirm}</button>
    </div>
  </div>;
}

/** One shared video or document. The row names the file; it never pretends a
 * play/open control this surface does not own. */
function SharedFile({ meta }: { meta: ChatFileMeta }) {
  const Icon = meta.kind === "video" ? Film : FileText;
  return <li className="fb-conversation-file">
    <Icon size={20} aria-hidden="true" />
    <div>
      <span className="fb-conversation-file-name" title={meta.name}>{meta.name}</span>
      <span className="fb-conversation-file-meta">{FILE_KIND_LABELS[meta.kind]} · {humanSize(meta.byteSize)}</span>
    </div>
  </li>;
}

/** One locally-stored chat photo. Bytes never leave the device for this grid;
 * opening reuses the canonical viewer with the same local object URL. The tile
 * reserves its final square immediately and fills it when the bytes arrive, so
 * a slow read never paints a text placeholder or shifts the grid. */
function SharedPhoto({ accountId, attachment, onOpen }: {
  accountId: string; attachment: MediaAttachment; onOpen: (src: string, width: number, height: number) => void;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let url: string | null = null;
    void readMessagingMedia(accountId, attachment.id).then((bytes) => {
      if (cancelled || !bytes) { if (!cancelled) setFailed(true); return; }
      url = URL.createObjectURL(new Blob([bytes], { type: attachment.mime }));
      setSrc(url);
    }).catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
  }, [accountId, attachment.id, attachment.mime]);
  if (failed) return <div className="fb-conversation-photo-fallback" role="img" aria-label="Photo unavailable">Unavailable</div>;
  if (!src) return <div className="fb-conversation-photo-skeleton" data-testid="photo-skeleton" aria-hidden="true" />;
  return <button type="button" aria-label="View photo" onClick={() => onOpen(src, attachment.width, attachment.height)}>
    <img src={src} alt="" />
  </button>;
}
