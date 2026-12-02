import type { ReactNode, RefObject } from "react";
import { useEffect, useRef } from "react";
import { Link } from "react-router";
import { AnimatePresence, motion } from "framer-motion";
import { ArrowLeft, Search } from "lucide-react";
import { SearchField } from "../components/SearchField";
import { BrandMark } from "../components/BrandMark";
import { NavDrawerButton, useNavDrawer } from "../components/navDrawer";
import { useInlineRail } from "../components/navLayout";
import { useHoverLabel } from "../components/HoverLabel";
import { motionDurations, motionEasings, pressFeedback, scaleInVariants } from "../components/uiMotion";
import "./HomeTopBar.css";

/** Shared swap timing for the one-row state change. */
const swap = { duration: motionDurations.fast, ease: motionEasings.out } as const;

/**
 * Home's app bar: ONE compact row with the essential actions trailing.
 *
 * The row's leading control is the Norfold brand mark itself. Where a rail is
 * available as a drawer (the chosen side rail on a phone) that mark opens the
 * navigation, and it is the only control there: the row shows mark plus
 * wordmark at rest and keeps the mark alone while search owns the field. Where
 * no drawer exists (the bottom-bar layout, a fixture, a test) the same lockup
 * is a link home instead. The rail's own head carries the app mark at every
 * width, and while that column is collapsed the shell paints the app name once,
 * just outside it, anchored to it; with no rail in flow this row is the only
 * brand surface (owner direction 2026-11-18). The screen keeps one visually
 * hidden `h1` so the document still has its heading, and the row's height does
 * not move when search opens.
 *
 * The search field is deliberately not resident. The row holds either the field
 * or just the leading mark and its trailing actions, never the field and the
 * full lockup, so an idle Home spends its vertical space on the feed; the field
 * appears only on an explicit activation and returns focus to its trigger on
 * close. Account identity lives in the profile surface, and a result count was
 * duplicate chrome on every visit.
 *
 * Motion: a crossfade of the same slot at `motionDurations.fast` (150ms) — the
 * app's existing state-acknowledgement token, which matches Material's
 * fast-effects Web conversion. It is intentionally NOT a container transform:
 * Material's published 300/250ms pair belongs to a *linked* SearchBar→SearchView
 * expansion, which this is not. Reduced motion keeps the crossfade and drops
 * the x-offset — the app-root MotionConfig degrades transform travel while
 * keeping opacity, so nothing here needs a second reduced-motion branch. Focus
 * is moved on the state change, never after the animation.
 *
 * Geometry: the closed and open states are both exactly 48px tall, so the state
 * change swaps the row rather than resizing it and the chips row below never
 * moves. The pill's 1px border sits inside that 48px (border-box), leaving a
 * 46px content box that the 48px leading target enters through its -1px block
 * margins. The focus ring is drawn on the pill, not on the input — see
 * `index.css` `.fb-search-field-pill`. The field wrapper carries
 * `fb-home-search-field` so the shell can yield the outside app name while the
 * field occupies the row.
 */
export function HomeTopBar({
  expanded,
  query,
  onQueryChange,
  onOpen,
  onClear,
  onClose,
  onFocus,
  onFieldBlur,
  onBlur,
  inputRef,
  utilities,
}: {
  expanded: boolean;
  query: string;
  onQueryChange: (value: string) => void;
  onOpen: (trigger: HTMLButtonElement) => void;
  onClear: () => void;
  onClose: () => void;
  onFocus: () => void;
  /**
   * The *text field* lost focus, which is not the same event as the row losing
   * focus: Close, Clear and Filters live inside the row, so tabbing to them
   * blurs the input while the row keeps focus. Home arms the Android-Back
   * interceptor on this signal, because a typed-but-unfocused query is a
   * browsing filter by then (review HOME-SCROLL-FIXFORWARD-R2 MINOR-1).
   */
  onFieldBlur: () => void;
  onBlur: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
  utilities?: ReactNode;
}) {
  // Closing unmounts the control that held focus, so focus is handed back to the
  // affordance that opened it instead of being dropped on <body> (WCAG 2.4.3).
  // A query restored from the URL mounts already expanded and must not steal
  // focus, so the first paint is never a transition.
  const triggerRef = useRef<HTMLButtonElement>(null);
  const wasExpanded = useRef(expanded);
  // The shell publishes whether an in-flow rail is on screen. That rail's head
  // carries the mark and the shell paints the one app name just outside it, so
  // this row must not paint a second name. With no rail in flow this row is the
  // only brand surface. Where the shell also offers a drawer (the chosen rail on
  // a phone) the mark itself is the navigation trigger; without one (the bottom
  // bar, a fixture, a test) the lockup stays a link home.
  const inlineRail = useInlineRail();
  const navDrawerAvailable = useNavDrawer().available;
  const showBrand = !expanded;
  const { hoverLabel } = useHoverLabel();
  useEffect(() => {
    if (wasExpanded.current && !expanded) triggerRef.current?.focus();
    wasExpanded.current = expanded;
  }, [expanded]);

  return (
    <div
      data-testid="home-search-row"
      className="flex min-h-[48px] items-center gap-1"
      onBlur={(event) => {
        // Close/Clear/Filters are part of the same interaction. Collapsing an
        // empty field on the input's blur moves Filters between pointer-down
        // and pointer-up, and unmounts Close during keyboard navigation.
        // `relatedTarget` is an `EventTarget`, not necessarily a `Node`; a
        // non-Node value must fall through to the blur path rather than throw
        // (review HOME-SCROLL-FIXFORWARD-R2 NIT-3).
        const next = event.relatedTarget;
        if (!(next instanceof Node) || !event.currentTarget.contains(next)) onBlur();
      }}
    >
      {!inlineRail && (navDrawerAvailable
        ? <NavDrawerButton variant="brand" showWordmark={showBrand} />
        : showBrand && (
          <Link to="/" aria-label="Norfold home" className="fb-home-brand fb-home-brand--target">
            <BrandMark size={24} shape="tile" alt="" />
            <span className="fb-home-brand-name">Norfold</span>
          </Link>
        ))}
      {/* One heading is always present. The shell paints the app name while a
          rail is in flow, anchored beside the rail head; this row keeps the
          full lockup only when there is no rail. */}
      <h1 className="sr-only">Norfold</h1>
      <AnimatePresence initial={false} mode="popLayout">
        {expanded ? (
          <motion.div
            key="field"
            initial={{ opacity: 0, x: -6 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -6 }}
            transition={swap}
            // Height parity with the closed row is the point: the pill is a 48px
            // box-border frame (46px of content inside its 1px border), the
            // leading Close is a 48px target whose -1px block margins fit that
            // 46px, and the row stays 48px in both states, so opening search
            // never moves the feed. The focus ring belongs to the pill, see
            // `index.css` `.fb-search-field-pill`.
            className="fb-home-search-field flex min-h-[48px] min-w-0 flex-1"
            data-testid="home-search-field"
          >
            <SearchField
              value={query}
              onChange={onQueryChange}
              ariaLabel="Search posts"
              // Short enough to survive the field's 320dp + Extra-large-text
              // width. The prompt elides as a real element.
              placeholder="Search posts…"
              inputRef={inputRef}
              onClear={onClear}
              inputProps={{ onFocus, onBlur: onFieldBlur }}
              leading={
                <button
                  type="button"
                  data-testid="home-search-close"
                  aria-label="Close search"
                  onClick={onClose}
                  className="fb-search-field-action"
                >
                  {/* An arrow, not a second ✕: "leave the field" and "clear the
                      query" are separate semantics, so they must not look alike.
                      It also matches the Android Back behaviour wired in Home. */}
                  <ArrowLeft size={18} aria-hidden />
                </button>
              }
            />
          </motion.div>
        ) : null}
      </AnimatePresence>
      {/* The 48px hit areas carry their own padding, so the cluster is pulled
          10px toward the edge to align the trailing icon's optical edge with the
          row instead of reading inset-left / padded-right. */}
      <div className="fb-home-search-actions -mr-2.5 ml-auto flex shrink-0 items-center">
        {/* Search leads the utility cluster on every route: Search, then the
            rail's create control, then the bell. Home owns this trigger because
            it opens the app-wide overlay rather than the utility set, so it
            belongs here, before the utilities, instead of trailing them — the
            same control must not move from the third slot on Home to the first
            slot everywhere else. */}
        {/* `popLayout` is load-bearing: the trigger and the field share one flex
            slot. Without it the outgoing trigger keeps its 48px in flow for the
            whole 150ms exit, so the entering pill renders ~48px narrower than it
            settles and snaps wider on the last frame. Popped out, the field owns
            the slot from its first frame. The popped ghost therefore neither
            paints nor accepts pointer events while it is out
            (`.fb-home-search-actions [data-motion-pop-id]` in index.css), so it
            hands the slot over at the first frame instead of crossfading on top
            of a live target. `Home.test` samples a tap through the whole
            transition. */}
        <AnimatePresence initial={false} mode="popLayout">
          {!expanded && (
            <motion.button
              key="home-search-open"
              type="button"
              ref={triggerRef}
              data-testid="home-search-open"
              aria-label="Open search"
              onClick={(event) => onOpen(event.currentTarget)}
              {...hoverLabel("Search")}
              whileTap={pressFeedback.iconButton}
              variants={scaleInVariants}
              initial="hidden"
              animate="visible"
              exit="exit"
              transition={swap}
              className="flex min-h-[48px] min-w-[48px] items-center justify-center rounded-full text-on-surface"
            >
              <Search size={20} aria-hidden />
            </motion.button>
          )}
        </AnimatePresence>
        {/* The trailing actions belong to the idle row, not to the search task:
            search already carries its own Close inside the field. Leaving them
            here while expanded squeezed the field to a few characters at 320px.
            The wrapper itself stays mounted so the trigger's `popLayout` exit
            keeps its slot. */}
        {!expanded && utilities}
      </div>
    </div>
  );
}
