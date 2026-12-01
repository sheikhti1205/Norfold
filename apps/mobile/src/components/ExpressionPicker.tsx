import { useId, useState } from "react";
import { Film, Search, Smile, Sticker, X } from "lucide-react";
import { EmojiPicker } from "./EmojiPicker";
import { KlipyPicker } from "./KlipyPicker";
import {
  readExpressionRecents,
  rememberExpression,
  rememberedEmoji,
  rememberedKlipy,
  type ExpressionRecent,
} from "../services/expressionRecents";
import type { KlipyItem, KlipyKind } from "../services/klipy";
import "./EmojiPicker.css";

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
 * The chrome is one 48px row at the bottom of the panel — the tabs, the search
 * toggle and the close control — so the content above it gets the whole rest
 * of the pane. Search is never a row of its own: the magnifier opens a field
 * that paints over the top of the grid. Emoji opens on its grid with search
 * closed; GIFs and stickers open with it up, because there the search field is
 * how the tab is used.
 *
 * `dock="ime"` renders the same content as a pane in normal flow: the search
 * overlay floats, and the grid scrolls underneath. The pane owns its height and
 * its resize handle (`ComposerDock`), so nothing here draws a handle of its
 * own. `dock="popover"` keeps the floating layer behaviour, including the close
 * affordances around it.
 */
export function ExpressionPicker({
  userId = null, testIdPrefix = "expression", onPickEmoji, onPickKlipy, onClose, onDismiss,
  dock = "popover",
}: ExpressionPickerProps) {
  const [tab, setTab] = useState<ExpressionTab>("emoji");
  const [searchOpen, setSearchOpen] = useState(false);
  const [recents, setRecents] = useState<ExpressionRecent[]>(readExpressionRecents);
  const testId = (suffix: string) => `${testIdPrefix}-${suffix}`;
  const docked = dock === "ime";
  // The tab/tabpanel pair needs stable ids; `useId` keeps two pickers that
  // share a `testIdPrefix` from colliding.
  const baseId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const panelId = `${baseId}-panel`;
  const tabId = (value: ExpressionTab) => `${baseId}-tab-${value}`;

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
      leading={recentsNode}
      onPick={pickKlipy}
      onClose={onClose}
      onDismiss={onDismiss ?? onClose}
    />
  );

  return (
    <div
      className={docked ? "fb-expression-picker fb-expression-dock" : "fb-expression-picker"}
      data-testid={`${testIdPrefix}-picker`}
      data-dock={dock}
      data-search={searchOpen ? "open" : "closed"}
    >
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

      {/* The whole chrome budget: one 48px row, bottom-aligned, no second row. */}
      <div className="fb-expression-head">
        <div role="tablist" aria-label="Emoji, GIFs and stickers" className="fb-expression-tabs">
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
              className="fb-expression-tab min-h-[48px]"
              style={{ minHeight: 48 }}
            >
              <Icon size={15} aria-hidden="true" />
              {label}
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
    </div>
  );
}
