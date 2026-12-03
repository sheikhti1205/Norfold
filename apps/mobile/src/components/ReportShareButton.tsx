import { useEffect, useRef, useState } from "react";
import { Share2 } from "lucide-react";
import { ReportShareSheet } from "./ReportShareSheet";
import { useHoverLabel } from "./HoverLabel";

/**
 * The one share control on a report: it opens the app's own compact share
 * sheet instead of the platform's. The sheet offers the people a reader can
 * send the canonical link to, plus Copy link; nothing is sent from here.
 *
 * HONESTY: a capability that is missing is never dressed up as success. When
 * the platform exposes no working clipboard, the sheet shows the link in a
 * selectable field instead of claiming a copy it did not make.
 */
export function ReportShareButton({ postId }: { postId: string; title: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { hoverLabel } = useHoverLabel();

  // A recycled feed card must never leave the previous report's sheet open or
  // its copied link on screen for the next one.
  useEffect(() => {
    setOpen(false);
  }, [postId]);

  return (
    <div className="fb-post-action-share relative" onPointerDown={(event) => event.stopPropagation()}>
      <button
        ref={trigger}
        type="button"
        onClick={() => {
          // Take focus before the sheet mounts so its focus trap records this
          // button as the launcher and returns focus here on close.
          trigger.current?.focus({ preventScroll: true });
          setOpen(true);
        }}
        aria-label="Share report"
        aria-haspopup="dialog"
        aria-expanded={open}
        data-action="share"
        className="fb-report-action"
        {...hoverLabel("Share")}
      >
        <Share2 size={24} aria-hidden />
        <span>Share</span>
      </button>
      {open ? <ReportShareSheet postId={postId} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}
