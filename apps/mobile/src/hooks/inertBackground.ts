import { useLayoutEffect, type RefObject } from "react";

/**
 * Make everything behind a modal overlay inert for as long as it is open.
 *
 * `aria-modal` tells assistive tech that a dialog owns the interaction, but it
 * does not stop a browser or a keyboard from reaching the page underneath; the
 * `inert` attribute does. This is the one owner for the custom sheet primitive
 * (`BottomSheet`), which — unlike React Aria's `ModalOverlay` — has no built-in
 * `ariaHideOutside`. React Aria's own modal surfaces keep their built-in
 * handling; this hook exists so the app's non-React-Aria sheet cannot ship a
 * second, weaker modality model.
 *
 * The walk starts at the sheet's own root and climbs to `body`, inerting every
 * element sibling of each ancestor along the way. That is the same shape React
 * Aria uses: it works whether the sheet is portalled to `body` (its siblings
 * are the app and the other portals) or rendered in the app tree (its siblings
 * are the transcript, composer and header). The sheet's own ancestor chain is
 * never inerted, so the open sheet keeps focus and input.
 *
 * Live-announcer children (`data-live-announcer`) are skipped for parity with
 * React Aria, so an open sheet cannot silence an announcement region that sits
 * beside it.
 *
 * The attribute is reference counted, because nested layers can each own the
 * same background; the page is restored only when the last owner closes, and a
 * background that was already inert is left inert.
 *
 * This is a layout effect on purpose: its cleanup runs before the passive
 * unmount cleanup that returns focus to the launcher, so the launcher is no
 * longer inert at the moment it is focused again.
 */
const owners = new Map<HTMLElement, { count: number; hadInert: boolean }>();

function hide(element: HTMLElement): void {
  const owner = owners.get(element);
  if (owner) {
    owner.count += 1;
    return;
  }
  owners.set(element, { count: 1, hadInert: element.hasAttribute("inert") });
  element.setAttribute("inert", "");
}

function show(element: HTMLElement): void {
  const owner = owners.get(element);
  if (!owner) return;
  owner.count -= 1;
  if (owner.count > 0) return;
  owners.delete(element);
  if (!owner.hadInert) element.removeAttribute("inert");
}

export function useInertBackground(active: boolean, boundary?: RefObject<HTMLElement | null>): void {
  useLayoutEffect(() => {
    if (!active || typeof document === "undefined") return;
    const own = boundary?.current ?? null;
    if (!own) return;
    const hidden: HTMLElement[] = [];
    for (let node: HTMLElement | null = own; node && node !== document.body; node = node.parentElement) {
      const parent: HTMLElement | null = node.parentElement;
      if (!parent) break;
      for (const sibling of Array.from(parent.children)) {
        if (!(sibling instanceof HTMLElement)) continue;
        if (sibling === node || sibling.dataset.liveAnnouncer === "true") continue;
        // Already hidden by another owner (e.g. a collapsed pane) is fine: the
        // reference count keeps it hidden until the last owner restores it.
        hide(sibling);
        hidden.push(sibling);
      }
    }
    return () => {
      for (const element of hidden) show(element);
    };
  }, [active, boundary]);
}
