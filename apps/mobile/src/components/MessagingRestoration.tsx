import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useMessaging } from "../services/messaging/useMessaging";
import { BottomSheet } from "./BottomSheet";

/** One app-wide hold: backup imports and background mailbox sync can happen on
 * any screen. The runtime raises the lease when the restore it announces starts
 * and closes it when that work finishes, so the sheet has no lifetime of its
 * own and no thread gate can speak for a thread it is not about. Counts from
 * HEAD are publication work, so never label them as a precise number of
 * recovered bodies or invent a source device. */
export function MessagingRestoration() {
  const chat = useMessaging(), restoration = chat.restoration;
  return restoration
    ? <RestoreDialog source={restoration.source} missing={restoration.missing} />
    : null;
}

function RestoreDialog({ source, missing }: { source: "backup" | "history"; missing: number }) {
  const layer = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const prior = new Map<HTMLElement, boolean>();
    const isolate = () => {
      for (const node of Array.from(document.body.children)) {
        if (!(node instanceof HTMLElement) || node === layer.current || prior.has(node)) continue;
        prior.set(node, node.hasAttribute("inert")); node.setAttribute("inert", "");
      }
    };
    isolate();
    const observer = new MutationObserver(isolate);
    observer.observe(document.body, { childList: true });
    return () => { observer.disconnect(); for (const [node, inert] of prior) if (!inert) node.removeAttribute("inert"); };
  }, []);
  return createPortal(<div ref={layer} data-restore-source={source} data-restore-missing={String(missing)}
    style={{ position: "fixed", inset: 0, zIndex: 1000 }}>
    <BottomSheet open onClose={() => undefined} title="Restoring messages" dismissible={false} height="medium" backdropBlur>
      <p role="status" className="text-sm leading-relaxed text-on-surface-variant">Bringing your saved conversations up to date. This takes a moment.</p>
    </BottomSheet>
  </div>, document.body);
}
