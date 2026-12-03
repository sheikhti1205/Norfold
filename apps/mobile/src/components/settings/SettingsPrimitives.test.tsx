// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MemoryRouter } from "react-router";
import { Palette } from "lucide-react";
import { useState } from "react";
import {
  SettingsPage, SettingsGroup, SettingsRow, SettingIconTile, SettingsSearch,
  PreferenceSwitchRow, ThemeCard, AccentSwatch, StatusPill, AdvancedDisclosure,
} from "./index";
import { density } from "../../design/density";
import { SettingsWindowHost } from "../settingsWindowHost";

afterEach(cleanup);

describe("settings foundation semantics", () => {
  it("renders a page heading, grouped rows, and focuses the heading on entry", () => {
    render(<MemoryRouter><SettingsPage title="Settings">
      <SettingsGroup title="Preferences" description="Make Norfold yours">
        <SettingsRow title="Appearance" description="Theme and color" route="/settings/appearance" icon={Palette} iconTone="lavender" value="System" />
      </SettingsGroup>
    </SettingsPage></MemoryRouter>);
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1, name: "Settings" }));
    expect(screen.getByRole("region", { name: "Preferences" })).toBeTruthy();
    const row = screen.getByRole("link", { name: "Appearance" });
    expect(row.getAttribute("href")).toBe("/settings/appearance");
    expect(row.getAttribute("aria-describedby")).toBeTruthy();
    expect(row.querySelectorAll("button,a,input").length).toBe(0);
  });

  it("keeps only a focus target when the window already names the page", () => {
    render(<MemoryRouter><SettingsWindowHost.Provider value>
      <SettingsPage title="Settings">Content</SettingsPage>
    </SettingsWindowHost.Provider></MemoryRouter>);
    // The window chrome is the one visible title and the dialog's accessible
    // name; the page must not add a clipped duplicate heading.
    expect(screen.queryByRole("heading")).toBeNull();
    expect(document.activeElement?.closest(".fb-settings-page")).toBeTruthy();
  });

  it("returns focus to the retained invoker when a settings page unmounts", () => {
    const tree = (open: boolean) => <MemoryRouter><button type="button">Open settings</button>
      {open && <SettingsPage title="Local intelligence">Content</SettingsPage>}
    </MemoryRouter>;
    const view = render(tree(false));
    const invoker = screen.getByRole("button", { name: "Open settings" });
    invoker.focus();
    view.rerender(tree(true));
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Local intelligence" }));
    view.rerender(tree(false));
    expect(document.activeElement).toBe(invoker);
  });

  it("offers a history-aware back control when requested", () => {
    render(<MemoryRouter><SettingsPage title="Appearance" backTo="/settings" backLabel="Back to Settings">Content</SettingsPage></MemoryRouter>);
    expect(screen.getByRole("button", { name: "Back to Settings" })).toBeTruthy();
  });

  it("never paints the global search or a notification bell", () => {
    render(<MemoryRouter><SettingsPage title="Settings">Content</SettingsPage></MemoryRouter>);
    expect(screen.queryByRole("navigation", { name: "App utilities" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Notifications" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Search" })).toBeNull();
  });

  it("disables action and route rows without nesting interactive controls", () => {
    const click = vi.fn();
    render(<MemoryRouter>
      <SettingsRow title="Reset" onClick={click} disabled />
      <SettingsRow title="Unavailable" route="/future" disabled />
      <SettingsRow title="Version" value="0.4" />
    </MemoryRouter>);
    act(() => screen.getByRole("button", { name: "Reset" }).click());
    expect(click).not.toHaveBeenCalled();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText("Unavailable").closest("[aria-disabled]")).toBeTruthy();
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("labels a switch separately from its description and updates its state", () => {
    function Demo() {
      const [checked, onChange] = useState(false);
      return <PreferenceSwitchRow title="High quality photos" description="Uses more storage" checked={checked} onChange={onChange} />;
    }
    render(<Demo />);
    const control = screen.getByRole("switch", { name: "High quality photos" });
    expect(control.getAttribute("aria-checked")).toBe("false");
    expect(document.getElementById(control.getAttribute("aria-describedby")!)?.textContent).toBe("Uses more storage");
    act(() => control.click());
    expect(control.getAttribute("aria-checked")).toBe("true");
    expect(control.querySelectorAll("button,input")).toHaveLength(0);
  });

  it("disables switches", () => {
    const change = vi.fn();
    render(<PreferenceSwitchRow title="Notifications" checked={false} onChange={change} disabled />);
    act(() => screen.getByRole("switch", { name: "Notifications" }).click());
    expect(change).not.toHaveBeenCalled();
  });

  it("uses named native radios for theme cards and accent swatches", () => {
    const theme = vi.fn();
    const accent = vi.fn();
    render(<>
      <fieldset><legend>Theme</legend>
        <ThemeCard name="theme" value="light" checked onChange={theme} />
        <ThemeCard name="theme" value="dark" checked={false} onChange={theme} />
      </fieldset>
      <fieldset><legend>Accent</legend>
        <AccentSwatch name="accent" accent="emerald" checked onChange={accent} />
        <AccentSwatch name="accent" accent="blue" checked={false} onChange={accent} />
      </fieldset>
    </>);
    const dark = screen.getByRole("radio", { name: "Dark" }) as HTMLInputElement;
    expect(dark.tagName).toBe("INPUT");
    expect(dark.name).toBe("theme");
    fireEvent.click(dark);
    expect(theme).toHaveBeenCalledWith("dark");
    fireEvent.click(screen.getByRole("radio", { name: "Blue" }));
    expect(accent).toHaveBeenCalledWith("blue");
    expect(screen.getByRole("radio", { name: "Emerald" }).getAttribute("name")).toBe("accent");
  });

  it("search has a real label, announces count, lists normal links, and clears with focus retained", () => {
    function Demo() {
      const [query, onQueryChange] = useState("");
      return <SettingsSearch query={query} onQueryChange={onQueryChange} results={query ? [{ id: "appearance", title: "Appearance", route: "/settings/appearance" }] : []} />;
    }
    render(<MemoryRouter><Demo /></MemoryRouter>);
    const input = screen.getByRole("searchbox", { name: "Search settings" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "theme" } });
    expect(input.value).toBe("theme");
    expect(screen.getByRole("status").textContent).toContain("1 setting");
    expect(screen.getByRole("link", { name: "Appearance" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("provides a readable empty search result", () => {
    render(<SettingsSearch query="nonexistent" onQueryChange={() => {}} results={[]} />);
    expect(screen.getByRole("status").textContent).toContain("No settings found");
  });

  it("icon tiles are decorative and disclosure/status retain visible words", () => {
    render(<><SettingIconTile icon={Palette} tone="lavender" />
      <StatusPill tone="success">Ready</StatusPill>
      <AdvancedDisclosure title="Technical details"><p>Version 0.4</p></AdvancedDisclosure>
    </>);
    expect(document.querySelector(".fb-setting-icon")?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByText("Ready")).toBeTruthy();
    expect(screen.getByText("Technical details").tagName).toBe("SUMMARY");
  });

  it("pins the category glyph to the shared density icon token", () => {
    render(<SettingIconTile icon={Palette} tone="lavender" />);
    const svg = document.querySelector(".fb-setting-icon svg");
    expect(svg?.getAttribute("width")).toBe(String(density.iconSize));
    expect(svg?.getAttribute("height")).toBe(String(density.iconSize));
    expect(density.iconSize).toBeGreaterThanOrEqual(20);
    expect(density.iconSize).toBeLessThanOrEqual(22);
  });

  it.each(["account", "appearance", "accessibility", "media", "notifications", "ai", "privacy", "help", "about", "blue", "lavender", "teal", "amber", "coral", "violet", "green", "sky"] as const)("ordinary category %s is neutral, not rainbow decoration", (tone) => {
    render(<SettingIconTile icon={Palette} tone={tone} />);
    expect(document.querySelector(".fb-setting-icon")?.getAttribute("data-tone")).toBe("neutral");
  });

  it("uses a destructive semantic glyph only when the row is actually destructive", () => {
    render(<SettingsRow title="Delete account" icon={Palette} destructive onClick={() => {}} />);
    expect(screen.getByRole("button", { name: "Delete account" }).querySelector(".fb-setting-icon")?.getAttribute("data-tone")).toBe("danger");
  });

  it("keeps every row a single native keyboard-focusable target", () => {
    const click = vi.fn();
    render(<MemoryRouter>
      <SettingsRow title="Appearance" route="/settings/appearance" icon={Palette} />
      <SettingsRow title="Reset" onClick={click} />
    </MemoryRouter>);
    const link = screen.getByRole("link", { name: "Appearance" });
    expect(link.tagName).toBe("A");
    expect((link as HTMLAnchorElement).href).toContain("/settings/appearance");
    expect(screen.getByRole("button", { name: "Reset" }).tagName).toBe("BUTTON");
  });
});

describe("theme card preview", () => {
  it("applies the native color scheme to each preview half", () => {
    render(<ThemeCard name="theme" value="system" checked={false} onChange={() => {}} />);
    const halves = [...document.querySelectorAll<HTMLElement>(".fb-theme-window-half")];
    expect(halves).toHaveLength(2);
    for (const half of halves) {
      const style = half.getAttribute("style") ?? "";
      expect(style).toContain("color-scheme:");
      expect(style).toContain("--fb-surface:");
    }
  });
});
