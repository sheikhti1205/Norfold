// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

// The theme -> native bar-icon push is a module-level boot side effect. Mock the
// bridge so this suite can assert the observer contract without Capacitor.
// Vitest clears mock call history before every test (`clearMocks` defaults to
// true), which would erase the boot-time call before the first test runs, so the
// mock also records its arguments in a plain array that clearing cannot touch.
const nativeBars = vi.hoisted(() => {
  const bootCalls: boolean[] = [];
  return {
    bootCalls,
    isImmersiveSupported: vi.fn(() => false),
    syncAppearance: vi.fn(async (darkBackground: boolean) => {
      bootCalls.push(darkBackground);
      return true;
    }),
  };
});
vi.mock("./services/systemBars", () => ({
  isImmersiveSupported: nativeBars.isImmersiveSupported,
  syncAppearance: nativeBars.syncAppearance,
}));

import {
  ACCENT_OPTIONS,
  ACCENT_OWNED_CSS_VARS,
  APPEARANCE_EVENT,
  APPEARANCE_STORAGE_KEY,
  DEFAULT_APPEARANCE,
  PHOTO_QUALITY_HIGH,
  PHOTO_QUALITY_STANDARD,
  RAIL_WIDTH_DEFAULT,
  TEXT_SCALE_OPTIONS,
  applyAppearance,
  currentPhotoQuality,
  effectiveReduceMotion,
  loadAppearance,
  photoQualityFor,
  resolveReduceMotion,
  saveAppearance,
  type AppearanceSettings,
} from "./appearance";

/** Let queued microtasks (the startup push and MutationObserver) run. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("style");
  document.documentElement.classList.remove("fb-reduce-motion");
  document.documentElement.classList.remove("dark");
  delete document.documentElement.dataset.reduceMotionOverride;
  delete document.documentElement.dataset.reactionAppearance;
  delete document.documentElement.dataset.immersive;
});

describe("system bar appearance sync", () => {
  it("pushes the resolved theme to the native bars once at startup", async () => {
    await flush();
    // Reads the boot-time log, not the per-test-cleared mock call history.
    expect(nativeBars.bootCalls).toEqual([false]);
  });

  it("pushes a dark class change as true and a light change as false, once each", async () => {
    await flush();
    nativeBars.syncAppearance.mockClear();
    const root = document.documentElement;

    root.classList.add("dark");
    await flush();
    expect(nativeBars.syncAppearance).toHaveBeenCalledTimes(1);
    expect(nativeBars.syncAppearance).toHaveBeenCalledWith(true);

    nativeBars.syncAppearance.mockClear();
    root.classList.remove("dark");
    await flush();
    expect(nativeBars.syncAppearance).toHaveBeenCalledTimes(1);
    expect(nativeBars.syncAppearance).toHaveBeenCalledWith(false);
  });
});

describe("appearance settings module (AI-011 Quick Appearance)", () => {
  it("exposes defaults: Blue, standard scale, system motion, standard photo, automatic navigation, adaptive reactions", () => {
    expect(DEFAULT_APPEARANCE).toEqual({
      accent: "blue",
      accentSource: "preset",
      textScale: "standard",
      reduceMotion: "system",
      highQualityPhoto: false,
      immersive: true,
      navLayout: "auto",
      navLayoutChosen: false,
      topNavInChats: false,
      topNavInChatsChosen: false,
      reactionAppearance: "adaptive",
      railPinned: false,
      railWidth: RAIL_WIDTH_DEFAULT,
    });
  });

  it("loads defaults when nothing is persisted", () => {
    expect(loadAppearance()).toEqual(DEFAULT_APPEARANCE);
  });

  it("defaults immersive mode on and persists an explicit off across a fresh read", () => {
    expect(DEFAULT_APPEARANCE.immersive).toBe(true);
    expect(loadAppearance().immersive).toBe(true);

    saveAppearance({ ...DEFAULT_APPEARANCE, immersive: false });
    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!).immersive).toBe(false);
    expect(loadAppearance().immersive).toBe(false);
  });

  it("resolves a legacy stored object without immersive to on", () => {
    const legacy: Partial<AppearanceSettings> = { ...DEFAULT_APPEARANCE };
    delete legacy.immersive;
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(legacy));
    expect(loadAppearance().immersive).toBe(true);
  });

  it("falls back to defaults on corrupt or partial payloads", () => {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, "{not-json");
    expect(loadAppearance()).toEqual(DEFAULT_APPEARANCE);

    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({ accent: "nope", textScale: "huge", highQualityPhoto: "yes" }),
    );
    const loaded = loadAppearance();
    expect(loaded.accent).toBe(DEFAULT_APPEARANCE.accent);
    expect(loaded.textScale).toBe(DEFAULT_APPEARANCE.textScale);
    expect(loaded.reduceMotion).toBe(DEFAULT_APPEARANCE.reduceMotion);
    expect(loaded.highQualityPhoto).toBe(false);
    expect(loaded.navLayout).toBe("auto");
    // Junk fields alone are not an old device, so every default applies.
    expect(loaded.reactionAppearance).toBe("adaptive");
  });

  it("persists every deliberately chosen navigation layout, including the app-level top header", () => {
    for (const navLayout of ["auto", "top", "bottom", "rail"] as const) {
      // Both real writers (AppearanceSettings, NavigationSetup) record an
      // explicit choice, and only that form round-trips: an unchosen Bottom is
      // the legacy default, which the migration test below deliberately maps to
      // Automatic. Writing the bare DEFAULT spread here would test the
      // migration instead of persistence.
      saveAppearance({ ...DEFAULT_APPEARANCE, navLayout, navLayoutChosen: true });
      expect(loadAppearance()).toMatchObject({ navLayout, navLayoutChosen: true });
    }

    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "drawer" }),
    );
    expect(loadAppearance().navLayout).toBe("auto");
  });

  it("migrates the old unchosen bottom default to Automatic and keeps a deliberate choice", () => {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ navLayout: "bottom", navLayoutChosen: false }));
    expect(loadAppearance()).toMatchObject({ navLayout: "auto", navLayoutChosen: false });

    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ navLayout: "bottom", navLayoutChosen: true }));
    expect(loadAppearance()).toMatchObject({ navLayout: "bottom", navLayoutChosen: true });

    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ navLayout: "side" }));
    expect(loadAppearance()).toMatchObject({ navLayout: "rail", navLayoutChosen: true });
  });

  it("gives a fresh install adaptive reactions and preserves an existing colorful preference", () => {
    expect(loadAppearance().reactionAppearance).toBe("adaptive");

    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ accent: "teal" }));
    expect(loadAppearance().reactionAppearance).toBe("colorful");

    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, reactionAppearance: "monochrome" }));
    expect(loadAppearance().reactionAppearance).toBe("monochrome");

    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ reactionAppearance: "neon" }));
    expect(loadAppearance().reactionAppearance).toBe("adaptive");
  });

  it("round-trips save/load and notifies listeners immediately (no Save button)", () => {
    const onChange = vi.fn();
    window.addEventListener(APPEARANCE_EVENT, onChange);
    try {
      const next: AppearanceSettings = {
        accent: "blue",
        accentSource: "preset",
        textScale: "large",
        reduceMotion: "reduce",
        highQualityPhoto: true,
        immersive: false,
        navLayout: "rail",
        navLayoutChosen: true,
        topNavInChats: false,
        topNavInChatsChosen: true,
        reactionAppearance: "monochrome",
        railPinned: true,
        railWidth: RAIL_WIDTH_DEFAULT,
      };
      saveAppearance(next);
      expect(loadAppearance()).toEqual(next);
      expect(onChange).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(APPEARANCE_EVENT, onChange);
    }
  });

  it("moves a saved legacy rail width to the narrower default, keeping a deliberate width", () => {
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_APPEARANCE, railWidth: 224 }),
    );
    expect(loadAppearance().railWidth).toBe(RAIL_WIDTH_DEFAULT);

    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_APPEARANCE, railWidth: 240 }),
    );
    expect(loadAppearance().railWidth).toBe(240);
  });

  it("offers a curated accent set with unique ids and valid hex swatches", () => {
    expect(ACCENT_OPTIONS.length).toBeGreaterThanOrEqual(4);
    const ids = ACCENT_OPTIONS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const accent of ACCENT_OPTIONS) {
      expect(accent.label.length).toBeGreaterThan(0);
      expect(accent.swatch).toMatch(/^#[0-9a-f]{6}$/i);
      expect(accent.onAccent).toMatch(/^#[0-9a-f]{6}$/i);
    }
  });

  it("offers a text-size scale as ascending root percentages", () => {
    expect(TEXT_SCALE_OPTIONS.length).toBeGreaterThanOrEqual(3);
    const percents = TEXT_SCALE_OPTIONS.map((t) => t.percent);
    expect([...percents].sort((a, b) => a - b)).toEqual(percents);
    expect(percents).toContain(100);
  });

  it("applyAppearance sets accent CSS vars, root scale, and motion markers", () => {
    applyAppearance({
      accent: "blue",
      accentSource: "preset",
      textScale: "large",
      reduceMotion: "reduce",
      highQualityPhoto: false,
      immersive: true,
      navLayout: "bottom",
      navLayoutChosen: false,
      topNavInChats: true,
      topNavInChatsChosen: true,
      reactionAppearance: "adaptive",
      railPinned: false,
      railWidth: RAIL_WIDTH_DEFAULT,
    });
    const root = document.documentElement;
    const swatch = ACCENT_OPTIONS.find((a) => a.id === "blue")!.swatch;
    expect(root.style.getPropertyValue("--fb-primary-light").trim()).toBe(swatch);
    expect(root.style.getPropertyValue("--fb-accent").trim()).toBe("var(--fb-primary)");
    expect(root.style.getPropertyValue("--fb-accent-ink").trim().length).toBeGreaterThan(0);
    const large = TEXT_SCALE_OPTIONS.find((t) => t.id === "large")!.percent;
    expect(root.style.fontSize).toBe(`${large}%`);
    expect(root.dataset.reduceMotionOverride).toBe("reduce");
    expect(root.dataset.reactionAppearance).toBe("adaptive");
    expect(root.classList.contains("fb-reduce-motion")).toBe(true);
  });

  it("applyAppearance clears the reduce-motion marker when motion is full", () => {
    applyAppearance({ ...DEFAULT_APPEARANCE, reduceMotion: "full" });
    expect(document.documentElement.classList.contains("fb-reduce-motion")).toBe(false);
  });

  it("gates the top-inset attribute on native immersion and removes it on the web", () => {
    const root = document.documentElement;

    nativeBars.isImmersiveSupported.mockReturnValueOnce(true);
    applyAppearance({ ...DEFAULT_APPEARANCE, immersive: true });
    expect(root.dataset.immersive).toBe("true");

    nativeBars.isImmersiveSupported.mockReturnValueOnce(true);
    applyAppearance({ ...DEFAULT_APPEARANCE, immersive: false });
    expect(root.dataset.immersive).toBe("false");

    // Web/PWA: no native support reported, so the attribute must be absent and
    // `env()` stays authoritative for a notched browser.
    root.dataset.immersive = "true";
    nativeBars.isImmersiveSupported.mockReturnValueOnce(false);
    applyAppearance({ ...DEFAULT_APPEARANCE, immersive: true });
    expect(root.dataset.immersive).toBeUndefined();
  });

  it("layers the reduce-motion override on top of the OS setting", () => {
    expect(resolveReduceMotion("reduce", false)).toBe(true);
    expect(resolveReduceMotion("reduce", true)).toBe(true);
    expect(resolveReduceMotion("full", true)).toBe(false);
    expect(resolveReduceMotion("full", false)).toBe(false);
    // System defers to the OS.
    expect(resolveReduceMotion("system", true)).toBe(true);
    expect(resolveReduceMotion("system", false)).toBe(false);
  });

  it("effectiveReduceMotion reads the persisted override", () => {
    saveAppearance({ ...DEFAULT_APPEARANCE, reduceMotion: "reduce" });
    expect(effectiveReduceMotion()).toBe(true);
    saveAppearance({ ...DEFAULT_APPEARANCE, reduceMotion: "full" });
    expect(effectiveReduceMotion()).toBe(false);
  });

  it("exposes standard vs high photo quality for the image pipeline to consume", () => {
    expect(PHOTO_QUALITY_STANDARD.jpeg).toBeLessThan(PHOTO_QUALITY_HIGH.jpeg);
    expect(PHOTO_QUALITY_STANDARD.webp).toBeLessThan(PHOTO_QUALITY_HIGH.webp);
    expect(photoQualityFor(false)).toEqual(PHOTO_QUALITY_STANDARD);
    expect(photoQualityFor(true)).toEqual(PHOTO_QUALITY_HIGH);

    saveAppearance({ ...DEFAULT_APPEARANCE, highQualityPhoto: true });
    expect(currentPhotoQuality()).toEqual(PHOTO_QUALITY_HIGH);
    saveAppearance({ ...DEFAULT_APPEARANCE, highQualityPhoto: false });
    expect(currentPhotoQuality()).toEqual(PHOTO_QUALITY_STANDARD);
  });
});

describe("appearance accent scope (W5: accent never recolors semantics)", () => {
  const SEMANTIC_INLINE_VARS = [
    "--fb-status-matched-bg",
    "--fb-status-recovered-bg",
    "--fb-status-closed-bg",
    "--fb-lost-bg",
    "--fb-found-bg",
    "--fb-reaction-love",
    "--fb-reaction-wow",
    "--fb-mention",
    "--fb-fc-brand",
    "--fb-fc-ai",
  ];

  it("declares only principal action/selection vars as accent-owned", () => {
    for (const name of ACCENT_OWNED_CSS_VARS) {
      expect(name).toMatch(/--fb-(primary|on-primary|link|accent)/);
    }
    for (const name of SEMANTIC_INLINE_VARS) {
      expect(ACCENT_OWNED_CSS_VARS as readonly string[]).not.toContain(name);
    }
  });

  it("applyAppearance leaves every semantic inline var unset for all accents", () => {
    for (const accent of ACCENT_OPTIONS) {
      applyAppearance({ ...DEFAULT_APPEARANCE, accent: accent.id });
      const style = document.documentElement.style;
      for (const name of SEMANTIC_INLINE_VARS) {
        expect(style.getPropertyValue(name), `${accent.id} ${name}`).toBe("");
      }
    }
  });

  it("keeps Mono selectable without overriding the Blue fresh default", () => {
    expect(DEFAULT_APPEARANCE.accent).toBe("blue");
    expect(ACCENT_OPTIONS.some((a) => a.id === "mono")).toBe(true);
  });
});
