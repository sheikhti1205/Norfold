import { useEffect, useRef } from "react";
import { BellOff, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useViewportWidth } from "./responsive";
import { useHoverLabel } from "./HoverLabel";
import { useSplitPane } from "./SplitView";
import { UserAvatar } from "./UserAvatar";
import { UserIdentityTrigger } from "./UserIdentityTrigger";
import "./ChatIdentity.css";

/** Below this width the header is one row with a 32px avatar. It is the same
 *  number as the `max-width` in `ChatIdentity.css`; the test pins both. */
const COMPACT_HEADER_MAX_PX = 900;

/**
 * Compact thread heading; the complete name remains available to every user.
 *
 * Avatar and name are ONE direct link to the canonical full-screen profile.
 * When the conversation id is known, the same link carries the conversation
 * context the profile page revalidates before showing anything private. There
 * is no quick-card popover and no dropdown chevron.
 *
 * Lives in its own module (not in the Messaging screen) so the visual fixture
 * route can render the production header without pulling in the messaging
 * runtime.
 *
 * `variant="dock"` is the window's Messenger-style hierarchy: a 40px circular
 * avatar beside ONE copy column that stacks the name and the relationship
 * line. The status line moves inside the identity copy for the dock only, so
 * the 40px avatar and both text lines are a single ~48px row instead of three
 * lines hanging under the avatar. It is a `span` there because the copy sits
 * inside the heading link; the full-page heading keeps its status paragraph
 * below the `h1`. Shape and size stay here because the avatar is part of the
 * identity link; the header chrome is owned by the caller's stylesheet.
 *
 * The conversation-list control is the one piece of pane chrome the header
 * owns: the collapsed list paints nothing at all, so the control that brings
 * it back is painted here, beside the identity, from the split view's state.
 * It renders only inside an adjustable split (never in the dock, the fixture or
 * a one-pane phone layout), and it keeps one identity for assistive tech:
 * "Show conversation list" while hidden, "Hide conversation list" while shown.
 */
export function ChatIdentity({ peerId, name, username = name, avatarUrl, status, muted = false, conversationId, variant }: {
  peerId?: string; name?: string; username?: string; avatarUrl?: string | null; status: string; muted?: boolean;
  conversationId?: string;
  /** `dock` swaps the 44px squircle for the window's 40px circle. */
  variant?: "page" | "dock";
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const paneControl = useRef<HTMLButtonElement>(null);
  const label = name || username || "Conversation";
  const dock = variant === "dock";
  // A landscape phone (873x393) measured a 72px, two-row header: 18% of the
  // screen. Below 900px the identity is one row, so the avatar drops to 32.
  // The width is read unconditionally so the hook order never depends on the
  // variant; only the decision below is dock-scoped.
  const viewportWidth = useViewportWidth();
  const compact = !dock && viewportWidth <= COMPACT_HEADER_MAX_PX;
  const pane = useSplitPane();
  const paneCollapsed = pane?.collapsed;
  const { hoverLabel } = useHoverLabel();
  const paneLabel = paneCollapsed ? "Show conversation list" : "Hide conversation list";
  useEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  // Collapsing takes the list (and any control inside it) out of layout. Focus
  // moves to the header control that reverses the decision instead of falling
  // to the document; the first render never steals it from the heading.
  const settled = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    if (paneCollapsed === undefined) return;
    if (settled.current === undefined) { settled.current = paneCollapsed; return; }
    if (settled.current === paneCollapsed) return;
    settled.current = paneCollapsed;
    paneControl.current?.focus({ preventScroll: true });
  }, [paneCollapsed]);
  const relationship = (
    <>
      {status}
      {muted && (
        <span className="fb-chat-muted" role="img" aria-label="Notifications muted">
          <BellOff size={13} aria-hidden="true" />
          <span aria-hidden="true">Muted</span>
        </span>
      )}
    </>
  );
  const identity = (
    <span className="fb-chat-identity">
      <UserAvatar username={label} avatarUrl={avatarUrl} size={dock ? 40 : compact ? 32 : 44} shape={dock ? "circle" : "squircle"} />
      <span className="fb-chat-identity-copy">
        <span className="fb-chat-identity-name">{label}</span>
        {dock && <span className="fb-chat-secondary">{relationship}</span>}
      </span>
    </span>
  );
  return (
    <>
      <div className="fb-chat-heading">
        <h1 ref={heading} tabIndex={-1}>{username && peerId
          ? <UserIdentityTrigger person={{ id: peerId, username, displayName: name, avatarUrl, contextConversationId: conversationId }} trigger={identity} />
          : identity}
        </h1>
        {!dock && <p className="fb-chat-secondary">{relationship}</p>}
      </div>
      {!dock && pane && <button ref={paneControl} type="button" className="fb-chat-icon"
        aria-label={paneLabel} aria-expanded={!paneCollapsed} aria-controls={pane.listId}
        onClick={pane.toggle} {...hoverLabel(paneLabel)}>
        {paneCollapsed
          ? <PanelLeftOpen size={20} aria-hidden="true" />
          : <PanelLeftClose size={20} aria-hidden="true" />}
      </button>}
    </>
  );
}
