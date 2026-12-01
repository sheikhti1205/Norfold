import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { FileText, FileWarning } from "lucide-react";
import { useAuth } from "../auth";
import { fetchAccountIdentities, readCachedAccountIdentities } from "../services/accountLabels";
import { isTopModalLayer, popModalLayer, pushModalLayer } from "../hooks/modalLayers";
import { useMessaging } from "../services/messaging/useMessaging";
import type { ConversationSummary } from "../services/messaging/conversationIndex";
import {
  discardShare,
  handOffShare,
  onShareReceived,
  pendingShare,
  shareRefusalText,
  type SharePreview,
} from "../services/shareTarget";
import { BottomSheet } from "./BottomSheet";
import { UserAvatar } from "./UserAvatar";
import "./ShareToSheet.css";

/** The rail is a chooser, not an inbox: the most recent conversations only. */
const MAX_ROWS = 8;

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function summarise(preview: SharePreview): string {
  const files = preview.items.length;
  const bytes = preview.items.reduce((total, item) => total + item.size, 0);
  const base = `${files} ${files === 1 ? "file" : "files"} · ${humanSize(bytes)}`;
  const refused = preview.refused.length;
  return refused > 0 ? `${base} · ${refused} not added` : base;
}

/** Recency order from the one conversation index the app already maintains. */
const byRecency = (left: ConversationSummary, right: ConversationSummary): number =>
  right.updatedAt - left.updatedAt;

const sameConversations = (left: ConversationSummary[], right: ConversationSummary[]): boolean =>
  left === right;

/**
 * The share-sheet hand-off, mounted once at the app root.
 *
 * A cold-start share was staged by native before this bundle existed, so the
 * sheet asks `pendingShare()` once an account is available; a share that
 * arrives while the app is running updates the same state through
 * `shareReceived`. Either way the person sees the exact item list, the items
 * native refused, and the conversations they can send into.
 *
 * The sheet never holds file bytes: confirming only records the destination.
 * The chosen conversation's composer calls `takePendingShareFor` when it
 * mounts, reads the staged bytes there, and attaches them through the existing
 * file lane. Cancel (Escape, backdrop, drag or the Cancel button) discards the
 * token so no staged copy is left behind.
 */
export function ShareToSheet() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const accountId = user?.id;
  const conversations = useMessaging((snapshot) => snapshot.conversations, sameConversations);

  const [preview, setPreview] = useState<SharePreview | null>(null);
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const [identities, setIdentities] = useState<ReturnType<typeof readCachedAccountIdentities>>(
    () => new Map(),
  );
  // The token currently on screen. A second share replaces the first, and the
  // replaced token is dropped so an unseen staging tree cannot survive.
  const tokenRef = useRef<string | null>(null);

  const showShare = useCallback((next: SharePreview) => {
    if (tokenRef.current === next.token) return;
    const previous = tokenRef.current;
    tokenRef.current = next.token;
    if (previous) void discardShare(previous);
    setPreview(next);
    setChosen(null);
    setOpen(true);
  }, []);

  // A cold-start share and every later arrival. Re-runs when an account
  // becomes available, because staging survives a signed-out start. The
  // listener is installed before the one pending read, so a share staged
  // between bundle load and this effect cannot be missed: it is either in the
  // pending read or delivered to the listener.
  useEffect(() => {
    if (!accountId) return;
    let alive = true;
    let unsubscribe: (() => void) | null = null;
    void onShareReceived((share) => {
      if (!alive) return;
      showShare(share);
    }).then(async (off) => {
      if (!alive) {
        off();
        return;
      }
      unsubscribe = off;
      const share = await pendingShare();
      if (alive && share) showShare(share);
    });
    return () => {
      alive = false;
      unsubscribe?.();
    };
  }, [accountId, showShare]);

  const peerKey = useMemo(
    () => [...new Set(conversations.map((conversation) => conversation.peerId))].sort().join(","),
    [conversations],
  );

  useEffect(() => {
    if (!accountId || peerKey === "") return;
    const ids = peerKey.split(",");
    setIdentities(readCachedAccountIdentities(accountId, ids));
    let alive = true;
    void fetchAccountIdentities(accountId, ids).then((next) => {
      if (alive) setIdentities(next);
    }).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [accountId, peerKey]);

  const rows = useMemo(
    () => conversations
      .filter((conversation) => {
        const projection = conversation.cachedProjection;
        // A known request or blocked thread cannot take a file, so it is not
        // offered. A conversation with no cached projection yet stays: the
        // thread resolves it on open and the composer takes the hand-off then.
        return !projection || (projection.mode === "CONNECTED" && !projection.ownBlocked);
      })
      .sort(byRecency)
      .slice(0, MAX_ROWS),
    [conversations],
  );

  const cancel = useCallback(() => {
    const token = tokenRef.current;
    tokenRef.current = null;
    // Keep the preview object so the exit animation still paints its content;
    // only `open` decides whether anything is visible.
    setOpen(false);
    setChosen(null);
    if (token) void discardShare(token);
  }, []);

  // Escape must release the staged copy, not only hide the sheet. The sheet
  // primitive's focus trap registers its Escape listener in a passive effect
  // after a further commit, so a share that opens after mount can miss the
  // press; this layer is registered in the same commit that shows the sheet.
  // It yields to whatever is open above it, and `cancel` clears the token
  // before discarding, so a second handler seeing the same Escape releases
  // nothing.
  const layerId = useId();
  useLayoutEffect(() => {
    if (!open) return;
    pushModalLayer(layerId);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing) return;
      if (!isTopModalLayer(layerId)) return;
      event.preventDefault();
      cancel();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      popModalLayer(layerId);
    };
  }, [open, cancel, layerId]);

  const confirm = (): void => {
    if (!preview || !chosen || preview.items.length === 0) return;
    if (!handOffShare(preview.token, chosen)) return;
    tokenRef.current = null;
    setOpen(false);
    setChosen(null);
    navigate(`/chats/${encodeURIComponent(chosen)}`);
  };

  const labelFor = (conversation: ConversationSummary): string => {
    const person = identities.get(conversation.peerId);
    return person?.displayName?.trim() || person?.username || "Conversation";
  };

  const canSend = preview !== null && chosen !== null && preview.items.length > 0;

  return (
    <BottomSheet
      open={open}
      onClose={cancel}
      title="Share to Norfold"
      description={preview ? summarise(preview) : undefined}
      height="large"
    >
      {preview ? (
        <div className="fb-share-sheet">
          <ul className="fb-share-sheet-items" aria-label="Shared items">
            {preview.items.map((item) => (
              <li key={`item-${item.index}`} className="fb-share-sheet-item">
                <FileText size={18} aria-hidden />
                <span className="fb-share-sheet-name">{item.name}</span>
                <span className="fb-share-sheet-size">{humanSize(item.size)}</span>
              </li>
            ))}
            {preview.refused.map((refusal, position) => (
              <li
                key={`refused-${position}`}
                className="fb-share-sheet-item fb-share-sheet-item--refused"
              >
                <FileWarning size={18} aria-hidden />
                <span className="fb-share-sheet-name">{refusal.name || "One item"}</span>
                <span className="fb-share-sheet-size">{shareRefusalText(refusal.reason)}</span>
              </li>
            ))}
          </ul>

          {preview.text ? <p className="fb-share-sheet-caption">{preview.text}</p> : null}

          <h3 className="fb-share-sheet-heading">Send to</h3>
          {rows.length === 0 ? (
            <p className="fb-share-sheet-empty">
              No conversations you can send files to yet.
            </p>
          ) : (
            <ul className="fb-share-sheet-rows">
              {rows.map((conversation) => {
                const label = labelFor(conversation);
                const selected = chosen === conversation.conversationId;
                return (
                  <li key={conversation.conversationId}>
                    <button
                      type="button"
                      className="fb-share-sheet-row"
                      aria-pressed={selected}
                      onClick={() => setChosen(conversation.conversationId)}
                    >
                      <UserAvatar
                        username={label}
                        avatarUrl={identities.get(conversation.peerId)?.avatarUrl ?? null}
                        size={32}
                      />
                      <span className="fb-share-sheet-row-label">{label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="fb-share-sheet-actions">
            <button type="button" className="fb-share-sheet-cancel" onClick={cancel}>
              Cancel
            </button>
            <button
              type="button"
              className="fb-share-sheet-confirm"
              disabled={!canSend}
              onClick={confirm}
            >
              Share here
            </button>
          </div>
        </div>
      ) : null}
    </BottomSheet>
  );
}
