import { useId, useState } from "react";
import { motion } from "framer-motion";
import { Film, Search, Smile, Sticker, X } from "lucide-react";
import { EmojiPicker } from "./EmojiPicker";
import { KlipyPicker } from "./KlipyPicker";
import { motionSprings } from "./uiMotion";
import { COMPACT_MAX_PX, useViewportWidth } from "./responsive";
import {
  readExpressionRecents,
  rememberExpression,
  rememberedEmoji,
  rememberedKlipy,
  type ExpressionRecent,
} from "../services/expressionRecents";
import type { KlipyItem, KlipyKind } from "../services/klipy";
import "./EmojiPicker.css";
import "./SegmentedControl.css";

export type ExpressionTab = "emoji" | KlipyKind;

export interface ExpressionPickerProps {
  /** Signed-in reader, hashed into the stable provider customer id. */
  userId?: string | null;
  /** Prefix for the test ids the embedded provider panel renders. */
  testIdPrefix?: string;
  onPickEmoji: (emoji: string) => void;
  onPickKlipy: (item: KlipyItem) => void;
  /** A GIF or sticker is a complete message: picking one closes the panel. */
  onClose: () => void;
  onDismiss?: () => void;
  /**
   * Presentation: a floating popover (default) or a docked pane that sits in
   * the composer's flow and can take the on-screen keyboard's place.
   */
  dock?: "popover" | "ime";
}

/**
 * One picker for emoji, GIFs and stickers.
 *
 * The composer row kept three separate panels open for the same intent, and
 * the reader had to know which control hid which content. Here the three are
 * tabs of one surface, and what this device used last heads the content inside
 * its scroll region, so it never removes height from the grid. Recents are
 * local to the device (`services/expressionRecents`), never synced.
 *
 * The provider panel keeps its own honest states: with no Klipy key the GIF
 * and sticker tabs say so instead of showing invented tiles.
 *
 * The chrome is one 48px row — the tabs, the search toggle and the close
 * control — so the content gets the whole rest of the pane. On a phone the row
 * is pinned at the bottom (pills) and the GIF/sticker search field is always
 * visible at the top of its content; the magnifier still focuses it. On a wide
 * popover the same row moves to the top and its tabs become underlined text
 * labels. The wide card opens with its search pill already visible, as the
 * reference does; the docked pane keeps search closed until the magnifier is
 * pressed, and GIFs and stickers open with the field focused, because there the
 * field is how the tab is used.
 *
 * `dock="ime"` renders the same content as a pane in normal flow: the grid
 * scrolls underneath fixed chrome. The pane owns its height and its resize
 * handle (`ComposerDock`), so nothing here draws a handle of its own.
 * `dock="popover"` keeps the floating layer behaviour, including the close
 * affordances around it.
 */
export function ExpressionPicker({
  userId = null, testIdPrefix = "expression", onPickEmoji, onPickKlipy, onClose, onDismiss,
  dock = "popover",
}: ExpressionPickerProps) {
  // Two presentations, not one compromise: a docked pane is the phone surface
  // at every window width, and only a wide popover becomes the desktop layout.
  // Width comes from the tree's own viewport hook (`./responsive`), so this is
  // the same breakpoint as the rest of the app.
  const viewportWidth = useViewportWidth();
  const docked = dock === "ime";
  const desktop = !docked && viewportWidth >= COMPACT_MAX_PX;
  const [tab, setTab] = useState<ExpressionTab>("emoji");
  // The wide card shows its search pill from the first paint, as the reference
  // does; the docked pane keeps it closed until the magnifier is pressed.
  const [searchOpen, setSearchOpen] = useState(desktop);
  const [recents, setRecents] = useState<ExpressionRecent[]>(readExpressionRecents);
  const testId = (suffix: string) => `${testIdPrefix}-${suffix}`;
  // The tab/tabpanel pair needs stable ids; `useId` keeps two pickers that
  // share a `testIdPrefix` from colliding.
  const baseId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const panelId = `${baseId}-panel`;
  const tabId = (value: ExpressionTab) => `${baseId}-tab-${value}`;
  // The desktop row's pill: one shared-layout id per picker instance.
  const thumbId = `fb-seg-${baseId}`;

  function pickEmoji(glyph: string) {
    setRecents(rememberExpression(rememberedEmoji(glyph)));
    onPickEmoji(glyph);
  }

  function pickKlipy(item: KlipyItem) {
    setRecents(rememberExpression(rememberedKlipy(item)));
    onPickKlipy(item);
    onClose();
  }

  // One surface, three contents: the tab decides what the search field means,
  // and only the emoji grid is useful without one.
  function chooseTab(next: ExpressionTab) {
    setTab(next);
    setSearchOpen(next !== "emoji");
  }

  const tabs: ReadonlyArray<{ id: ExpressionTab; label: string; icon: typeof Smile }> = [
    { id: "emoji", label: "Emoji", icon: Smile },
    { id: "gifs", label: "GIFs", icon: Film },
    { id: "stickers", label: "Stickers", icon: Sticker },
  ];
  const searchLabel = tab === "emoji" ? "Search emoji" : tab === "gifs" ? "Search GIFs" : "Search stickers";

  const recentsNode = recents.length > 0 && (
    <div className="fb-expression-recents" data-testid={testId("recents")}>
      <p className="fb-expression-label">Recent</p>
      <div className="fb-expression-recent-row">
        {recents.map((recent) => recent.type === "emoji" ? (
          <button
            key={recent.key}
            type="button"
            className="fb-expression-recent fb-expression-recent-emoji"
            aria-label={`Recent ${recent.emoji}`}
            onClick={() => pickEmoji(recent.emoji)}
          >
            {recent.emoji}
          </button>
        ) : (
          <button
            key={recent.key}
            type="button"
            className="fb-expression-recent"
            aria-label={`Recent ${recent.item.title}`}
            onClick={() => pickKlipy({
              ...recent.item,
              raw: null,
            })}
          >
            <img src={recent.item.previewUrl} alt="" loading="lazy" />
          </button>
        ))}
      </div>
    </div>
  );

  const content = tab === "emoji" ? (
    <EmojiPicker onPick={pickEmoji} searchOpen={searchOpen} leading={recentsNode} />
  ) : (
    <KlipyPicker
      key={tab}
      userId={userId}
      initialTab={tab}
      showTabs={false}
      testIdPrefix={testIdPrefix}
      searchOpen={searchOpen}
      presentation={docked ? "phone" : "auto"}
      leading={recentsNode}
      onPick={pickKlipy}
      onClose={onClose}
      onDismiss={onDismiss ?? onClose}
    />
  );

  // The whole chrome budget: one 48px row with no second row anywhere. On a
  // phone it is the bottom rail (pills); on a wide popover it moves to the top
  // and becomes the one segmented track.
  const chrome = (
    <div className={desktop ? "fb-expression-head fb-expression-head-top" : "fb-expression-head"}>
      <div
        role="tablist"
        aria-label="Emoji, GIFs and stickers"
        className={desktop ? "fb-expression-tabs fb-expression-tabs-top fb-seg" : "fb-expression-tabs"}
      >
        {tabs.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={docked ? tabId(id) : undefined}
            aria-controls={docked ? panelId : undefined}
            aria-selected={tab === id}
            data-testid={testId(`tab-${id}`)}
            onClick={() => chooseTab(id)}
            className={desktop ? "fb-expression-tab fb-seg-item min-h-[48px]" : "fb-expression-tab min-h-[48px]"}
            style={{ minHeight: 48 }}
          >
            {desktop && tab === id && (
              <motion.span
                layoutId={thumbId}
                className="fb-seg-thumb"
                transition={motionSprings.snappy}
                aria-hidden="true"
              />
            )}
            <Icon size={15} aria-hidden="true" />
            <span className="fb-seg-label">{label}</span>
          </button>
        ))}
      </div>
      <button
        type="button"
        className="fb-expression-search"
        aria-label={searchLabel}
        aria-expanded={searchOpen}
        data-testid={testId("search-toggle")}
        onClick={() => setSearchOpen((value) => !value)}
      >
        <Search size={16} aria-hidden="true" />
      </button>
      <button type="button" className="fb-expression-close" aria-label="Close picker"
        onClick={onDismiss ?? onClose}>
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );

  return (
    <div
      className={docked ? "fb-expression-picker fb-expression-dock" : "fb-expression-picker"}
      data-testid={`${testIdPrefix}-picker`}
      data-dock={dock}
      data-layout={desktop ? "desktop" : "phone"}
      data-search={searchOpen ? "open" : "closed"}
    >
      {desktop && chrome}

      {docked ? (
        <div
          className="fb-expression-tabpanel"
          role="tabpanel"
          id={panelId}
          aria-labelledby={tabId(tab)}
        >
          {content}
        </div>
      ) : content}

      {!desktop && chrome}
    </div>
  );
}
