import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";
import { Link2 } from "lucide-react";
import { useAuth } from "../auth";
import { fetchAccountIdentities, readCachedAccountIdentities } from "../services/accountLabels";
import { useMessaging } from "../services/messaging/useMessaging";
import type {
  ConversationProjection,
  ConversationSummary,
} from "../services/messaging/conversationIndex";
import { handOffText } from "../services/shareTarget";
import { copyReportLink, reportUrl } from "../utils/shareReport";
import { announce } from "./LiveRegion";
import { BottomSheet } from "./BottomSheet";
import { UserAvatar } from "./UserAvatar";
import "./ReportShareSheet.css";

/** The row is a chooser, not an inbox: the most recent conversations only. */
const MAX_ROWS = 8;

const byRecency = (left: ConversationSummary, right: ConversationSummary): number =>
  right.updatedAt - left.updatedAt;

interface ShareTargets {
  conversations: ConversationSummary[];
  currentProjections: Readonly<Record<string, ConversationProjection>> | null;
}

const sameTargets = (left: ShareTargets, right: ShareTargets): boolean =>
  left.conversations === right.conversations
  && left.currentProjections === right.currentProjections;

/**
 * The in-app share control for one report.
 *
 * A feed or post Share press opens this compact sheet instead of the platform's
 * own sheet. It offers the two things a reader actually needs: send the
 * canonical link to a person they can already message, or copy the link. There
 * is deliberately no "share via other apps" row: this sheet sends a link to a
 * person, and a second launcher would duplicate what the system already offers.
 *
 * Choosing a person never sends anything. It stages the canonical URL for that
 * conversation's composer and opens the conversation, where the link waits as
 * an ordinary draft. The composer claims it once and focuses its field; Send
 * remains the reader's deliberate press.
 */
export function ReportShareSheet({ postId, onClose }: { postId: string; onClose: () => void }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const accountId = user?.id;
  const { conversations, currentProjections } = useMessaging(
    (snapshot) => ({
      conversations: snapshot.conversations,
      currentProjections: snapshot.currentProjections,
    }),
    sameTargets,
  );

  // Only a conversation both people can write in is offered. A known request
  // or blocked thread cannot take the link, so it never appears here. The live
  // projection answers when this pass observed one; the cached copy covers a
  // conversation whose thread has not been re-read yet.
  const rows = useMemo(
    () => conversations
      .filter((conversation) => {
        const projection = currentProjections?.[conversation.conversationId]
          ?? conversation.cachedProjection;
        return projection !== null && projection.mode === "CONNECTED" && !projection.ownBlocked;
      })
      .sort(byRecency)
      .slice(0, MAX_ROWS),
    [conversations, currentProjections],
  );

  const peerIds = useMemo(
    () => [...new Set(rows.map((conversation) => conversation.peerId))],
    [rows],
  );
  const peerKey = useMemo(() => [...peerIds].sort().join(","), [peerIds]);

  // Names come from the same public identity source the chat list uses. The
  // first paint reads the cache, so a known person never flickers through a
  // generic "Conversation" label while the refresh runs.
  const [identities, setIdentities] = useState<ReturnType<typeof readCachedAccountIdentities>>(
    () => (accountId ? readCachedAccountIdentities(accountId, peerIds) : new Map()),
  );
  const [copying, setCopying] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [manualLink, setManualLink] = useState<string | null>(null);
  const fieldId = useId();

  // A copy may settle after the sheet closed or moved to another report. The
  // mount flag keeps its manual link and announcement out of the next surface.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!accountId || peerKey === "") return;
    const ids = peerKey.split(",");
    setIdentities(readCachedAccountIdentities(accountId, ids));
    let alive = true;
    void fetchAccountIdentities(accountId, ids)
      .then((next) => {
        if (alive) setIdentities(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [accountId, peerKey]);

  const labelFor = (conversation: ConversationSummary): { name: string | null; label: string } => {
    const person = identities.get(conversation.peerId);
    const name = person?.displayName?.trim() || person?.username || null;
    return { name, label: name ?? "Conversation" };
  };

  async function copyLink() {
    if (copying) return;
    setCopying(true);
    setError(null);
    setNotice(null);
    try {
      const result = await copyReportLink(postId);
      if (!mounted.current) return;
      if (result.status === "copied") {
        setNotice("Link copied to clipboard.");
        announce("Link copied to clipboard.");
      } else {
        // No working clipboard: show the link itself rather than claiming a
        // copy that did not happen.
        setManualLink(result.url);
        announce("Copying isn't available here. The link is ready to copy.");
      }
    } catch {
      if (!mounted.current) return;
      setError("Couldn't build the link for this report.");
    } finally {
      if (mounted.current) setCopying(false);
    }
  }

  function sendTo(conversationId: string) {
    let link: string;
    try {
      link = reportUrl(postId);
    } catch {
      setError("Couldn't build the link for this report.");
      return;
    }
    if (!handOffText(conversationId, link)) {
      setError("Couldn't start this share.");
      return;
    }
    onClose();
    navigate(`/chats/${encodeURIComponent(conversationId)}`);
  }

  return createPortal(
    <BottomSheet open onClose={onClose} title="Share report" height="medium">
      <div className="fb-report-share">
        <h3 className="fb-report-share-heading">Send to</h3>
        {rows.length === 0 ? (
          <p className="fb-report-share-empty">No conversations you can send to yet.</p>
        ) : (
          <ul className="fb-report-share-people" aria-label="Send to a person">
            {rows.map((conversation) => {
              const { name, label } = labelFor(conversation);
              return (
                <li key={conversation.conversationId} className="fb-report-share-person-item">
                  <button
                    type="button"
                    className="fb-report-share-person"
                    onClick={() => sendTo(conversation.conversationId)}
                  >
                    <UserAvatar
                      username={name}
                      avatarUrl={identities.get(conversation.peerId)?.avatarUrl ?? null}
                      size={44}
                    />
                    <span className="fb-report-share-person-name">{label}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        <div className="fb-report-share-actions">
          <button
            type="button"
            className="fb-report-share-action"
            onClick={() => void copyLink()}
            disabled={copying}
            aria-busy={copying}
          >
            <Link2 size={20} aria-hidden />
            <span>Copy link</span>
          </button>
        </div>

        {manualLink ? (
          <div className="fb-report-share-manual">
            <label htmlFor={fieldId} className="fb-report-share-label">
              Report link
            </label>
            <input
              id={fieldId}
              readOnly
              value={manualLink}
              onFocus={(event) => {
                try {
                  event.currentTarget.select();
                } catch {
                  announce("Automatic selection isn't available. Press and hold the link to select it.");
                }
              }}
              className="fb-report-share-field"
            />
            <p className="fb-report-share-hint">Select the link to copy it.</p>
          </div>
        ) : null}

        {notice ? <p className="fb-report-share-notice">{notice}</p> : null}
        {error ? <p role="alert" className="fb-report-share-error">{error}</p> : null}
      </div>
    </BottomSheet>,
    document.body,
  );
}
