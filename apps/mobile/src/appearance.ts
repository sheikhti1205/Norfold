/**
 * Quick Appearance settings (AI-011).
 *
 * Single owner for the appearance controls (now rendered by the Settings →
 * Appearance screen; the legacy AppearancePanel was removed):
 * accent color, text scale (root font size), reduce-motion user override,
 * navigation layout, the high-quality-photo flag, and the immersive-mode
 * choice. Everything applies to `document.documentElement` and persists to
 * localStorage immediately — there is no Save step. The native window mode is
 * owned by `NorfoldSystemBars`; this module keeps the Appearance switch value
 * in sync and pushes the resolved theme (the `dark` class) to the native bar
 * icons through a single boot-time observer, so theme changes never need a
 * Settings visit.
 *
 * Layering notes:
 * - The OS reduced-motion preference stays the base signal. `reduceMotion`
 *   `"system"` defers to it; `"reduce"`/`"full"` override it. The effective
 *   flag (`resolveReduceMotion` / `effectiveReduceMotion`) is the single
 *   authority: `uiMotion.shouldReduceMotion()` / `useShouldReduceMotion()`,
 *   the App `MotionConfig` mapping (`motionConfigValueFor`), and the
 *   `fb-reduce-motion` CSS class all consume it, so runtime changes apply
 *   without reload. Imperative animation code must read the uiMotion helpers
 *   (never matchMedia directly). Functional gesture tracking stays enabled
 *   when reduced motion is on — only travel/animation collapses to instant.
 * - `services/image.ts` honors the High Quality Photo flag via
 *   `currentPhotoQuality()` (default encode tier, overridable per call);
 *   `services/media/importImage.ts` takes an explicit `highQuality` input and
 *   starts its adaptive ladder at the high tier while keeping every byte and
 *   dimension cap hard.
 * - Accent pairs are emitted for both light and dark so CSS can select the
 *   active palette without a stale inline color during an OS/theme change.
 *   Lost/Found/Error/Warning/Success remain independent semantic roles.
 * - W5 scope: the accent owns ONLY principal action/selection vars (the
 *   `ACCENT_OWNED_CSS_VARS` list). Semantic states (status chips, reaction
 *   kinds, mention links) bind to the functional palette (`design/
 *   functionalColors.ts` → `--fb-status-*`, `--fb-reaction-*`, `--fb-mention`,
 *   `--fb-fc-*`) and never follow the accent.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ACCENT_OPTIONS, DEFAULT_ACCENT, COLOR_SYSTEM, colorTokensFor, accentTokensFor, type AccentId } from "./design/colorSystem";
import { getSystemColorsSnapshot, subscribeSystemColors, systemColorsSupported } from "./services/systemColors";
import { isImmersiveSupported, syncAppearance } from "./services/systemBars";
export { ACCENT_OPTIONS, accentTokensFor, type AccentId, type AccentOption } from "./design/colorSystem";

export const APPEARANCE_STORAGE_KEY = "norfold.appearance.v1";

/** Window event fired on every save so other tabs/mounts re-apply. */
export const APPEARANCE_EVENT = "norfold:appearance";


/** Accepts old IDs only at the persistence boundary; UI always uses new IDs. */
export function migrateAccent(value: unknown): AccentId {
  if (isAccentId(value)) return value;
  const legacy: Record<string, AccentId> = { ink: "mono", green: "emerald", plum: "violet", clay: "rose",
    amber: "orange", cyan: "teal", lime: "emerald", pink: "rose" };
  return typeof value === "string" && Object.hasOwn(legacy, value)
    ? legacy[value]!
    : DEFAULT_APPEARANCE.accent;
}


/**
 * W5: the ONLY inline CSS vars `applyAppearance` may write for the accent.
 * Semantic/functional vars (`--fb-status-*`, `--fb-reaction-*`,
 * `--fb-mention`, `--fb-fc-*`, `--fb-lost-*`, `--fb-found-*`) are owned by
 * the canonical color-system stylesheet per mode, never by accent application — this keeps the
 * user's arbitrary accent from recoloring semantic states.
 */
export const ACCENT_OWNED_CSS_VARS = [
  "--fb-primary-light",
  "--fb-on-primary-light",
  "--fb-primary-container-light",
  "--fb-on-primary-container-light",
  "--fb-link-light",
  "--fb-primary-dark",
  "--fb-on-primary-dark",
  "--fb-primary-container-dark",
  "--fb-on-primary-container-dark",
  "--fb-link-dark",
  "--fb-accent",
  "--fb-accent-ink",
] as const;

export type TextScaleId = "compact" | "standard" | "large" | "xlarge";

export interface TextScaleOption {
  id: TextScaleId;
  label: string;
  /** Root font-size percentage applied to `<html>` (1rem scales with it). */
  percent: number;
}

export const TEXT_SCALE_OPTIONS: readonly TextScaleOption[] = [
  { id: "compact", label: "Small", percent: 87.5 },
  { id: "standard", label: "Default", percent: 100 },
  { id: "large", label: "Large", percent: 112.5 },
  { id: "xlarge", label: "Extra large", percent: 125 },
];

/**
 * Reduce-motion override layered on the OS setting:
 * - `"system"` follows `prefers-reduced-motion`,
 * - `"reduce"` forces reduced motion,
 * - `"full"` forces full motion.
 */
export type ReduceMotionOverride = "system" | "reduce" | "full";

export const REDUCE_MOTION_OPTIONS: readonly {
  value: ReduceMotionOverride;
  label: string;
}[] = [
  { value: "system", label: "System" },
  { value: "reduce", label: "Reduce" },
  { value: "full", label: "Full" },
];

/**
 * Reader choice for the primary navigation:
 * Automatic uses the side rail when it fits and Bottom otherwise. The
 * separate Chats preference can move Bottom to the top on chat routes.
 */
export type NavLayout = "auto" | "top" | "bottom" | "rail";

/**
 * How reactions present their semantic color:
 * - `"adaptive"` keeps the row neutral until a reaction is chosen, then shows
 *   its own color,
 * - `"colorful"` keeps every reaction in its semantic color at all times,
 * - `"monochrome"` never uses hue; the filled icon and pressed fill carry state.
 */
export type ReactionAppearance = "adaptive" | "colorful" | "monochrome";

export const REACTION_APPEARANCE_OPTIONS: readonly {
  value: ReactionAppearance;
  label: string;
  description: string;
}[] = [
  { value: "adaptive", label: "Adaptive", description: "Reactions stay neutral until you choose one, then take their own color." },
  { value: "colorful", label: "Colorful", description: "Every reaction keeps its own color all the time." },
  { value: "monochrome", label: "Monochrome", description: "No reaction color. The filled icon and pressed background show what you chose." },
];

export interface AppearanceSettings {
  accent: AccentId;
  accentSource: "preset" | "system";
  textScale: TextScaleId;
  reduceMotion: ReduceMotionOverride;
  highQualityPhoto: boolean;
  /** Hide the Android system bars; native persistence is the boot authority. */
  immersive: boolean;
  navLayout: NavLayout;
  /** Device-local acknowledgement, never an account preference. */
  navLayoutChosen: boolean;
  /**
   * Move Bottom to the top of Chats. Off by default since 2026-12-12: the
   * top bar was the old default and it was not wanted, so a stored value only
   * counts once the reader has actually used the switch. Device-local.
   */
  topNavInChats: boolean;
  /** True once the reader has used the Chats switch; see `topNavInChats`. */
  topNavInChatsChosen: boolean;
  reactionAppearance: ReactionAppearance;
  /**
   * The wide navigation rail, pinned open as a labelled panel instead of the
   * icon column. Local layout habit, not account
   * data, so it lives here beside `navLayout` and never syncs.
   */
  railPinned: boolean;
  /**
   * Width of the pinned rail in CSS pixels. Local layout habit like
   * `railPinned`; never account data.
   */
  railWidth: number;
}

/**
 * Pinned-rail width bounds. The account menu follows the same width.
 *
 * 192px is the narrowest width that still fits the longest destination
 * ("Liked / Disliked") with a 20px glyph and 20px of row padding: 224px left a
 * visible dead strip on every shorter label without buying the name any room.
 * 176px remains usable at the standard text scale, so the reader can tighten
 * past the default; 360px is the comfortable upper bound for long labels and
 * large text.
 */
export const RAIL_WIDTH_MIN = 176;
export const RAIL_WIDTH_MAX = 360;
export const RAIL_WIDTH_DEFAULT = 192;
export const RAIL_WIDTH_STEP = 16;

/**
 * The default before 2026-11-15. A saved width equal to it is treated as "never
 * resized" so the narrower default reaches existing devices; a width the reader
 * deliberately dragged to another value is preserved.
 */
const RAIL_WIDTH_LEGACY_DEFAULT = 224;

export function clampRailWidth(value: number): number {
  if (!Number.isFinite(value)) return RAIL_WIDTH_DEFAULT;
  return Math.min(RAIL_WIDTH_MAX, Math.max(RAIL_WIDTH_MIN, Math.round(value)));
}

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  accent: DEFAULT_ACCENT,
  accentSource: "preset",
  textScale: "standard",
  reduceMotion: "system",
  highQualityPhoto: false,
  // Existing installs have always hidden the bars, so the default is on.
  immersive: true,
  navLayout: "auto",
  navLayoutChosen: false,
  topNavInChats: false,
  topNavInChatsChosen: false,
  reactionAppearance: "adaptive",
  railPinned: false,
  railWidth: RAIL_WIDTH_DEFAULT,
};

function isAccentId(value: unknown): value is AccentId {
  return ACCENT_OPTIONS.some((a) => a.id === value);
}

function isTextScaleId(value: unknown): value is TextScaleId {
  return TEXT_SCALE_OPTIONS.some((t) => t.id === value);
}

function isReduceMotionOverride(value: unknown): value is ReduceMotionOverride {
  return value === "system" || value === "reduce" || value === "full";
}

function isNavLayout(value: unknown): value is NavLayout {
  return value === "auto" || value === "top" || value === "bottom" || value === "rail";
}

function isReactionAppearance(value: unknown): value is ReactionAppearance {
  return value === "adaptive" || value === "colorful" || value === "monochrome";
}

/** Pre-three-way names some devices may still hold. */
function migratedNavLayout(value: unknown): NavLayout | null {
  if (value === "side") return "rail";
  if (value === "bar") return "bottom";
  return isNavLayout(value) ? value : null;
}

/** Pure field-by-field migration; malformed fields never discard valid peers. */
export function migrateAppearance(value: unknown): AppearanceSettings {
  const parsed = value && typeof value === "object" && !Array.isArray(value)
    ? value as Partial<AppearanceSettings>
    : {};
  const storedLayout = migratedNavLayout(parsed.navLayout);
  // A real pre-adaptive store has at least one recognizable preference. An
  // object with only junk fields is corrupt, not an old device.
  const hasStoredPreferences = isAccentId(parsed.accent) || isTextScaleId(parsed.textScale)
    || isReduceMotionOverride(parsed.reduceMotion) || typeof parsed.highQualityPhoto === "boolean"
    || storedLayout !== null || typeof parsed.railWidth === "number"
    || typeof parsed.railPinned === "boolean" || typeof parsed.navLayoutChosen === "boolean";
  // Existing saved layouts remain intentional. New writes carry an explicit
  // false until the reader chooses; unrelated accent edits cannot dismiss setup.
  const navLayoutChosen = typeof parsed.navLayoutChosen === "boolean" ? parsed.navLayoutChosen
    : parsed.navLayoutChosen === undefined && storedLayout !== null;
  // The old unchosen default was the bare bottom bar. With no stored choice it
  // becomes Automatic, and a deliberate Bottom choice is preserved.
  const navLayout: NavLayout = storedLayout === null || (storedLayout === "bottom" && !navLayoutChosen)
    ? DEFAULT_APPEARANCE.navLayout
    : storedLayout;
  // Top navigation in Chats was the old default, so a stored `true` without the
  // marker cannot be told apart from "never touched it". Count it only when the
  // reader used the switch; otherwise the new default (off) applies.
  const topNavInChatsChosen = parsed.topNavInChatsChosen === true;
  const topNavInChats = topNavInChatsChosen && typeof parsed.topNavInChats === "boolean"
    ? parsed.topNavInChats
    : DEFAULT_APPEARANCE.topNavInChats;
  return {
    accent: migrateAccent(parsed.accent),
    accentSource: parsed.accentSource === "system" ? "system" : "preset",
    textScale: isTextScaleId(parsed.textScale) ? parsed.textScale : DEFAULT_APPEARANCE.textScale,
    reduceMotion: isReduceMotionOverride(parsed.reduceMotion) ? parsed.reduceMotion : DEFAULT_APPEARANCE.reduceMotion,
    highQualityPhoto: typeof parsed.highQualityPhoto === "boolean" ? parsed.highQualityPhoto : DEFAULT_APPEARANCE.highQualityPhoto,
    // Old stored objects have no key and must keep today's hidden bars.
    immersive: typeof parsed.immersive === "boolean" ? parsed.immersive : DEFAULT_APPEARANCE.immersive,
    navLayout,
    navLayoutChosen,
    topNavInChats,
    topNavInChatsChosen,
    // Absent means a pre-existing device, which has been seeing the colorful
    // row all along; only a fresh install starts on the adaptive default.
    reactionAppearance: isReactionAppearance(parsed.reactionAppearance) ? parsed.reactionAppearance
      : hasStoredPreferences && parsed.reactionAppearance === undefined ? "colorful" : DEFAULT_APPEARANCE.reactionAppearance,
    railPinned: typeof parsed.railPinned === "boolean" ? parsed.railPinned : DEFAULT_APPEARANCE.railPinned,
    railWidth: typeof parsed.railWidth === "number"
      ? clampRailWidth(parsed.railWidth === RAIL_WIDTH_LEGACY_DEFAULT ? RAIL_WIDTH_DEFAULT : parsed.railWidth)
      : DEFAULT_APPEARANCE.railWidth,
  };
}

export function loadAppearance(): AppearanceSettings {
  try {
    const raw = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_APPEARANCE };
    return migrateAppearance(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

export function saveAppearance(settings: AppearanceSettings): void {
  try {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    /* ignore — private-mode storage just means "don't persist" */
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(APPEARANCE_EVENT, { detail: settings }));
  }
}

/** True when the OS prefers reduced motion. Never throws (SSR/jsdom-safe). */
export function osPrefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Layer the user override on top of the OS setting. `osDefault` is injectable
 * so tests don't need matchMedia; callers pass nothing in production.
 */
export function resolveReduceMotion(
  override: ReduceMotionOverride,
  osDefault: boolean = osPrefersReducedMotion(),
): boolean {
  if (override === "reduce") return true;
  if (override === "full") return false;
  return osDefault;
}

/** Effective reduce-motion flag for the currently persisted settings. */
export function effectiveReduceMotion(
  settings: AppearanceSettings = loadAppearance(),
): boolean {
  return resolveReduceMotion(settings.reduceMotion);
}

/**
 * Framer Motion `reducedMotion` prop for the persisted override:
 * - `"reduce"` forces reduced motion → `"always"`,
 * - `"full"` forces full motion → `"never"`,
 * - `"system"` defers to the OS → `"user"`.
 * Pure mapping so the OS×override matrix is unit-testable; App.tsx applies it
 * reactively (no reload) via `useAppearance()`.
 */
export function motionConfigValueFor(
  override: ReduceMotionOverride,
): "always" | "never" | "user" {
  if (override === "reduce") return "always";
  if (override === "full") return "never";
  return "user";
}

/**
 * Apply settings to the document root: accent CSS vars, root font-size
 * scale, and a `fb-reduce-motion` class + `data-reduce-motion-override`
 * marker carrying the effective motion flag.
 */
export function applyAppearance(settings: AppearanceSettings): void {
  if (typeof document === "undefined") return;
  installColorSystem();
  const root = document.documentElement;
  // The top-inset token's mode gate. Only an Android native build hides the
  // system bars; the web/PWA keeps the attribute absent so `env()` still
  // reports the browser's safe area on a notched screen.
  if (isImmersiveSupported()) root.dataset.immersive = settings.immersive ? "true" : "false";
  else delete root.dataset.immersive;
  const accent =
    ACCENT_OPTIONS.find((a) => a.id === settings.accent) ??
    ACCENT_OPTIONS.find((a) => a.id === DEFAULT_APPEARANCE.accent)!;
  const scale =
    TEXT_SCALE_OPTIONS.find((t) => t.id === settings.textScale) ??
    TEXT_SCALE_OPTIONS.find((t) => t.id === DEFAULT_APPEARANCE.textScale)!;
  for (const mode of ["light", "dark"] as const) {
    const tokens = settings.accentSource === "system"
      ? getSystemColorsSnapshot().palette?.[mode] ?? accentTokensFor(DEFAULT_ACCENT, mode)
      : accentTokensFor(accent.id, mode);
    root.style.setProperty(`--fb-primary-${mode}`, tokens.primary);
    root.style.setProperty(`--fb-on-primary-${mode}`, tokens.onPrimary);
    root.style.setProperty(`--fb-primary-container-${mode}`, tokens.primaryContainer);
    root.style.setProperty(`--fb-on-primary-container-${mode}`, tokens.onPrimaryContainer);
    root.style.setProperty(`--fb-link-${mode}`, tokens.link);
  }
  root.style.setProperty("--fb-accent", "var(--fb-primary)");
  root.style.setProperty("--fb-accent-ink", "var(--fb-on-primary)");
  root.dataset.accent = accent.id;
  root.dataset.accentSource = settings.accentSource;
  root.style.fontSize = `${scale.percent}%`;
  root.dataset.reduceMotionOverride = settings.reduceMotion;
  root.dataset.reactionAppearance = settings.reactionAppearance;
  root.classList.toggle("fb-reduce-motion", resolveReduceMotion(settings.reduceMotion));
}

/**
 * Push the resolved theme to the native system-bar icons and keep it in sync.
 *
 * `documentElement.dark` is the app's own resolution (it covers dark and true
 * black), not the OS theme, so a light override on a dark device still asks for
 * dark icons. This module owns documentElement writes and loads at boot, so the
 * observer is installed once here; every later `applyTheme` class change updates
 * the bars without a Settings visit. The first push is queued as a microtask:
 * `theme.tsx` applies the persisted theme after its dependencies evaluate, so a
 * synchronous read would see the pre-bootstrap class. The observer stands down
 * until that push owns the initial value, which keeps startup to exactly one
 * native call while still catching the bootstrap class mutation.
 */
let systemBarAppearanceSyncStarted = false;
let lastDarkBackground: boolean | null = null;

export function startSystemBarAppearanceSync(): void {
  if (systemBarAppearanceSyncStarted) return;
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
  systemBarAppearanceSyncStarted = true;
  const root = document.documentElement;
  const push = (darkBackground: boolean) => {
    lastDarkBackground = darkBackground;
    void syncAppearance(darkBackground);
  };
  const pushCurrent = () => {
    if (lastDarkBackground === null) push(root.classList.contains("dark"));
  };
  if (typeof queueMicrotask === "function") queueMicrotask(pushCurrent);
  else void Promise.resolve().then(pushCurrent);
  const observer = new MutationObserver(() => {
    if (lastDarkBackground === null) return;
    const darkBackground = root.classList.contains("dark");
    if (darkBackground !== lastDarkBackground) push(darkBackground);
  });
  observer.observe(root, { attributes: true, attributeFilter: ["class"] });
}
startSystemBarAppearanceSync();

/** Serialize canonical values once. Runtime classes are resolved ONLY by theme. */
export function colorSystemCss(): string {
  return (["light", "dark", "amoled"] as const).map((mode) => {
    const selector = mode === "light" ? ":root" : `.${mode}`;
    return `${selector} {\n${Object.entries(colorTokensFor(mode)).map(([key, value]) => `  ${key}: ${value};`).join("\n")}\n}`;
  }).join("\n") + `\n:root:not([data-theme]) { --fb-surface: ${COLOR_SYSTEM.neutrals.amoled.surface}; color-scheme: dark; }`;
}

function installColorSystem(): void {
  if (document.getElementById("norfold-color-system")) return;
  const style = document.createElement("style");
  style.id = "norfold-color-system";
  style.textContent = colorSystemCss();
  document.head.append(style);
}

export function useSystemColorsSupported(): boolean {
  return useSyncExternalStore(subscribeSystemColors, systemColorsSupported, () => false);
}

/** Encode qualities mirroring `services/image.ts` (standard) plus a high tier. */
export const PHOTO_QUALITY_STANDARD = { jpeg: 0.82, webp: 0.82 } as const;
export const PHOTO_QUALITY_HIGH = { jpeg: 0.92, webp: 0.92 } as const;

export function photoQualityFor(highQuality: boolean): {
  readonly jpeg: number;
  readonly webp: number;
} {
  return highQuality ? PHOTO_QUALITY_HIGH : PHOTO_QUALITY_STANDARD;
}

/**
 * Quality tier for the currently persisted High Quality Photo flag.
 * `services/image.ts` reads this by default on every normalize; explicit
 * tiers can still be passed per call (tests, special flows).
 */
export function currentPhotoQuality(): {
  readonly jpeg: number;
  readonly webp: number;
} {
  return photoQualityFor(loadAppearance().highQualityPhoto);
}

export interface AppearanceApi {
  settings: AppearanceSettings;
  update: (patch: Partial<AppearanceSettings>) => void;
}

/**
 * Reactive appearance store: applies on mount/change and re-syncs when
 * another hook instance (or tab) saves. Every `update` applies + persists
 * synchronously — callers never Save.
 */
export function useAppearance(): AppearanceApi {
  const [settings, setSettings] = useState<AppearanceSettings>(loadAppearance);
  const current = useRef(settings);

  useEffect(() => {
    applyAppearance(settings);
  }, [settings]);

  useEffect(() => {
    const sync = (event: Event) => {
      if (event instanceof StorageEvent && event.key !== APPEARANCE_STORAGE_KEY && event.key !== null) return;
      const next = event instanceof CustomEvent && event.detail
        ? migrateAppearance(event.detail) : loadAppearance();
      current.current = next;
      setSettings(next);
    };
    window.addEventListener(APPEARANCE_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(APPEARANCE_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const update = useCallback((patch: Partial<AppearanceSettings>) => {
    const next = migrateAppearance({ ...current.current, ...patch });
    current.current = next;
    setSettings(next);
    applyAppearance(next);
    saveAppearance(next);
  }, []);

  return { settings, update };
}
