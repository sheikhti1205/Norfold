// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// SettingsPage renders the shared TopUtilities, whose unread-badge owner is
// auth-scoped. This suite exercises appearance options, not sign-in state.
vi.mock("../auth", () => ({
  useAuth: () => ({ user: { id: "test-reader" }, booting: false, bootError: null }),
}));

// The native system-bars bridge belongs to the Android build; these tests own
// its answers so the switch and boot reconciliation can be exercised on jsdom.
vi.mock("../services/systemBars", () => ({
  isImmersiveSupported: vi.fn(() => true),
  readImmersive: vi.fn(async () => null),
  writeImmersive: vi.fn(async (enabled: boolean) => enabled),
  syncAppearance: vi.fn(async (darkBackground: boolean) => darkBackground),
}));

import { AppearanceSettings } from "./AppearanceSettings";
import { ThemeProvider } from "../theme";
import { APPEARANCE_STORAGE_KEY } from "../appearance";
import { isImmersiveSupported, readImmersive, writeImmersive } from "../services/systemBars";
import { IMMERSIVE_MODE_ROW } from "../components/settings";

function renderScreen() {
  return render(
    <MemoryRouter>
      <ThemeProvider>
        <AppearanceSettings />
      </ThemeProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.mocked(isImmersiveSupported).mockReturnValue(true);
  vi.mocked(readImmersive).mockResolvedValue(null);
  vi.mocked(writeImmersive).mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
  const root = document.documentElement;
  root.removeAttribute("style");
  root.className = "";
  for (const key of ["theme", "trueBlack", "accent", "reduceMotionOverride"]) delete root.dataset[key];
});

describe("AppearanceSettings", () => {
  it("renders one heading, three theme options, and eight curated accents as native radios", () => {
    renderScreen();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1, name: "Personalization" })).toBeTruthy();
    for (const name of ["System", "Light", "Dark"]) {
      expect(screen.getByRole("radio", { name: new RegExp(`^${name}`) })).toBeTruthy();
    }
    expect(screen.queryByRole("radio", { name: /^AMOLED/ })).toBeNull();
    for (const name of ["Blue", "Indigo", "Violet", "Emerald", "Teal", "Rose", "Orange", "Mono"]) {
      expect(screen.getByRole("radio", { name })).toBeTruthy();
    }
    for (const name of ["Amber", "Cyan", "Lime", "Pink"]) expect(screen.queryByRole("radio", { name })).toBeNull();
  });

  it("theme selection applies and persists immediately in the stable object format", () => {
    renderScreen();
    act(() => { screen.getByRole("radio", { name: /^Dark/ }).click(); });
    expect(JSON.parse(localStorage.getItem("norfold.theme")!)).toEqual({ theme: "dark", trueBlackDark: false });
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.classList.contains("amoled")).toBe(false);
  });

  it("selecting Dark alone does not force true black", () => {
    renderScreen();
    act(() => { screen.getByRole("radio", { name: /^Dark/ }).click(); });
    expect(screen.getByRole("switch", { name: /true black/i }).getAttribute("aria-checked")).toBe("false");
    expect(document.documentElement.classList.contains("amoled")).toBe(false);
  });

  it("shows the true-black toggle for Dark and System, hides it for Light", () => {
    renderScreen();
    expect(screen.queryByRole("switch", { name: /true black/i })).toBeTruthy();
    act(() => { screen.getByRole("radio", { name: /^Light/ }).click(); });
    expect(screen.queryByRole("switch", { name: /true black/i })).toBeNull();
    act(() => { screen.getByRole("radio", { name: /^Dark/ }).click(); });
    expect(screen.queryByRole("switch", { name: /true black/i })).toBeTruthy();
  });

  it("true-black toggle persists and applies AMOLED while keeping dark", () => {
    localStorage.setItem("norfold.theme", "dark");
    renderScreen();
    act(() => { screen.getByRole("switch", { name: /true black/i }).click(); });
    expect(JSON.parse(localStorage.getItem("norfold.theme")!)).toEqual({ theme: "dark", trueBlackDark: true });
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.classList.contains("amoled")).toBe(true);
  });

  it("accent selection applies and persists immediately with no save step", () => {
    renderScreen();
    act(() => { screen.getByRole("radio", { name: "Violet" }).click(); });
    const stored = JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}");
    expect(stored.accent).toBe("violet");
    expect(document.documentElement.dataset.accent).toBe("violet");
  });

  it("web never offers a pretend wallpaper-color switch", () => {
    renderScreen();
    expect(screen.queryByRole("switch", { name: "System colors" })).toBeNull();
    expect(screen.getByText(/system colors.*android 12/i)).toBeTruthy();
  });

  it("an explicit Navigation setting acknowledges this device choice", () => {
    renderScreen();
    act(() => screen.getByRole("radio", { name: /^Side$/ }).click());
    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!)).toMatchObject({ navLayout: "rail", navLayoutChosen: true });
  });

  it("live preview reflects the current theme and accent selection", () => {
    renderScreen();
    const preview = screen.getByRole("img", { name: /preview/i });
    expect(preview.getAttribute("aria-label")).toMatch(/system/i);
    act(() => { screen.getByRole("radio", { name: /^Dark/ }).click(); });
    act(() => { screen.getByRole("radio", { name: "Teal" }).click(); });
    expect(screen.getByRole("img", { name: /preview/i }).getAttribute("aria-label")).toMatch(/dark/i);
    expect(screen.getByRole("img", { name: /preview/i }).getAttribute("aria-label")).toMatch(/teal/i);
  });

  it("scopes the accent copy: selections only, semantics keep their own meaning", () => {
    renderScreen();
    const group = screen.getByText(/status colors, reactions, and mention links/i);
    expect(group.textContent).toMatch(/never follow the accent/i);
  });

  it("binds the preview Found chip to functional tokens, never the accent container", () => {
    const css = readFileSync("src/screens/AppearanceSettings.css", "utf8");
    const rule = css.slice(css.indexOf(".fb-appearance-preview-chip {")).split("}")[0]!;
    expect(rule).toContain("var(--fb-found-bg)");
    expect(rule).toContain("var(--fb-found-ink)");
    expect(rule).not.toContain("--fb-primary-container");
  });

  it("offers Automatic, Top, Bottom and Side, with Automatic checked by default", () => {
    renderScreen();
    const auto = screen.getByRole("radio", { name: /^Automatic/ });
    const top = screen.getByRole("radio", { name: /^Top$/ });
    const bottom = screen.getByRole("radio", { name: /^Bottom$/ });
    const rail = screen.getByRole("radio", { name: /^Side$/ });
    expect((auto as HTMLInputElement).checked).toBe(true);
    expect((top as HTMLInputElement).checked).toBe(false);
    expect((bottom as HTMLInputElement).checked).toBe(false);
    expect((rail as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText(/opens as a temporary panel/i)).toBeTruthy();
  });

  it("keeps the Chats override separate from the saved Bottom choice", () => {
    const view = renderScreen();
    const toggle = () => screen.getByRole("switch", { name: /use top navigation in chats/i });
    // Off by default since 2026-12-12; the switch is what turns it on.
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    act(() => { toggle().click(); });
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    act(() => { screen.getByRole("radio", { name: /^Bottom$/ }).click(); });
    view.unmount();
    renderScreen();
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect((screen.getByRole("radio", { name: /^Bottom$/ }) as HTMLInputElement).checked).toBe(true);
  });

  it("persists the navigation choice immediately with no save step", () => {
    renderScreen();
    act(() => { screen.getByRole("radio", { name: /^Top$/ }).click(); });
    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}").navLayout).toBe("top");
    expect((screen.getByRole("radio", { name: /^Top$/ }) as HTMLInputElement).checked).toBe(true);

    act(() => { screen.getByRole("radio", { name: /^Side$/ }).click(); });
    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}").navLayout).toBe("rail");
    expect((screen.getByRole("radio", { name: /^Side$/ }) as HTMLInputElement).checked).toBe(true);

    act(() => { screen.getByRole("radio", { name: /^Bottom$/ }).click(); });
    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}").navLayout).toBe("bottom");

    act(() => { screen.getByRole("radio", { name: /^Automatic/ }).click(); });
    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}").navLayout).toBe("auto");
  });

  it("offers three explained reaction appearances and applies the choice", () => {
    renderScreen();
    const adaptive = screen.getByRole("radio", { name: /^Adaptive/ });
    expect((adaptive as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText(/reactions stay neutral until you choose one/i)).toBeTruthy();
    expect(screen.getByText(/every reaction keeps its own color/i)).toBeTruthy();
    expect(screen.getByText(/no reaction color/i)).toBeTruthy();

    act(() => { screen.getByRole("radio", { name: /^Monochrome/ }).click(); });
    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}").reactionAppearance).toBe("monochrome");
    expect(document.documentElement.dataset.reactionAppearance).toBe("monochrome");
    expect(screen.getByRole("img", { name: /preview/i }).getAttribute("aria-label")).toMatch(/monochrome/i);
  });

  it("shows a representative report in the live preview and moves the reaction state with the setting", () => {
    renderScreen();
    const preview = screen.getByRole("img", { name: /preview/i });
    expect(preview.textContent).toContain("Black canvas backpack");
    expect(preview.textContent).toContain("Lost");
    expect(preview.querySelector('[data-kind="like"]')?.getAttribute("data-selected")).toBe("true");
    expect(preview.querySelector('[data-kind="dislike"]')).toBeTruthy();
    expect(preview.getAttribute("data-reaction-appearance")).toBe("adaptive");
    act(() => { screen.getByRole("radio", { name: /^Colorful/ }).click(); });
    expect(screen.getByRole("img", { name: /preview/i }).getAttribute("data-reaction-appearance")).toBe("colorful");
  });

  it("shows a stored rail as selected", () => {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ navLayout: "rail" }));
    renderScreen();
    expect((screen.getByRole("radio", { name: /^Side$/ }) as HTMLInputElement).checked).toBe(true);
  });

  it("renders the immersive switch from the stored value and explains it", () => {
    renderScreen();
    expect(screen.getByRole("switch", { name: /Immersive mode/ }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText(/hide the status and navigation bars so content fills the screen/i)).toBeTruthy();

    cleanup();
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ immersive: false }));
    renderScreen();
    expect(screen.getByRole("switch", { name: /Immersive mode/ }).getAttribute("aria-checked")).toBe("false");
  });

  it("renders the Immersive mode copy from the one shared constant", () => {
    renderScreen();
    const row = screen.getByRole("switch", { name: IMMERSIVE_MODE_ROW.title });
    const describedBy = row.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toBe(IMMERSIVE_MODE_ROW.description);
  });

  it("persists the immersive toggle immediately and calls the bridge with the same boolean", () => {
    renderScreen();
    act(() => { screen.getByRole("switch", { name: /Immersive mode/ }).click(); });

    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}").immersive).toBe(false);
    expect(writeImmersive).toHaveBeenCalledWith(false);
    expect(screen.getByRole("switch", { name: /Immersive mode/ }).getAttribute("aria-checked")).toBe("false");
  });

  it("takes the native value as the boot authority over stale local storage", async () => {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ immersive: true }));
    vi.mocked(readImmersive).mockResolvedValue(false);
    renderScreen();

    await waitFor(() => {
      expect(screen.getByRole("switch", { name: /Immersive mode/ }).getAttribute("aria-checked")).toBe("false");
    });
    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}").immersive).toBe(false);
  });

  it("renders no Immersive control on a desktop build and skips the native read", () => {
    vi.mocked(isImmersiveSupported).mockReturnValue(false);
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ immersive: false }));
    renderScreen();

    expect(readImmersive).not.toHaveBeenCalled();
    // No row, and no empty "Display" group left behind with a heading over it.
    expect(screen.queryByRole("switch", { name: IMMERSIVE_MODE_ROW.title })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Display" })).toBeNull();
    // The stored preference is left untouched; the web has no bars to hide.
    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "{}").immersive).toBe(false);
  });
});
