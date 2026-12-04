// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { MemoryRouter, useLocation } from "react-router";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProfilePreview, clearProfilePreviewCache } from "./ProfilePreview";

const mocks = vi.hoisted(() => ({ fine: true, fetch: vi.fn() }));
const messaging = vi.hoisted(() => ({
  accountId: null as string | null,
  status: "closed" as string,
  currentProjections: null as Record<string, unknown> | null,
  conversations: [] as Array<{ peerId: string; cachedProjection: unknown }>,
}));

vi.mock("./inputCapabilities", () => ({ useFinePointer: () => mocks.fine }));
vi.mock("../services/profile", () => ({ fetchPublicProfile: mocks.fetch }));
// A signed-in reader with no live messaging snapshot: the card must still carry
// the one people action, and it must not invent a relationship.
vi.mock("../auth", () => ({ useOptionalAuth: () => ({ user: { id: "viewer" } }) }));
vi.mock("../services/messaging/useMessaging", () => ({ useMessaging: () => messaging }));

const person = { id: "u1", username: "samira", displayName: "Samira" };
const connected = { conversationId: "chat", peerId: "u1", mode: "CONNECTED", request: "NONE", ownBlocked: false };
const profile = {
  id: "u1", username: "samira", displayName: "Samira", avatarUrl: null,
  emailVerified: true, phoneVerified: false,
  bio: "Keeps an eye on the reading room noticeboard.",
  locationLabel: "Central Library", createdAt: "2026-01-01T00:00:00.000Z",
};

function RouteProbe() {
  const location = useLocation();
  return <output data-testid="route">{location.pathname + location.search}</output>;
}

function mount(activeConversation = false) {
  const view = render(
    <MemoryRouter>
      <ProfilePreview person={person} activeConversation={activeConversation}>
        <a href="/u/samira">Samira</a>
      </ProfilePreview>
      <RouteProbe />
    </MemoryRouter>,
  );
  const trigger = view.container.querySelector(".fb-profile-preview-trigger") as HTMLElement | null;
  return { view, trigger: trigger ?? view.container.firstElementChild as HTMLElement };
}

beforeEach(() => {
  mocks.fine = true;
  mocks.fetch.mockReset();
  mocks.fetch.mockResolvedValue(profile);
  messaging.accountId = null;
  messaging.status = "closed";
  messaging.currentProjections = null;
  messaging.conversations = [];
  clearProfilePreviewCache();
});

afterEach(() => { cleanup(); vi.useRealTimers(); });

it("opens on a tap when the device has no hover", async () => {
  mocks.fine = false;
  mount();
  const identity = screen.getByRole("link", { name: "Samira" });
  // A keyboard activation carries no pointer detail: it keeps the link's direct
  // destination instead of forcing a card step.
  fireEvent.click(identity, { detail: 0 });
  expect(screen.queryByTestId("profile-preview")).toBeNull();
  fireEvent.click(identity, { detail: 1 });
  expect(await screen.findByTestId("profile-preview")).toBeTruthy();
});

// A touch tap must hand focus into the card it opened; otherwise the reader is
// left behind the surface that just appeared in front of them.
it("moves focus into the card on a touch tap", async () => {
  mocks.fine = false;
  mount();
  fireEvent.click(screen.getByRole("link", { name: "Samira" }), { detail: 1 });
  const card = await screen.findByTestId("profile-preview");
  const close = within(card).getByRole("button", { name: "Close profile preview" });
  await waitFor(() => expect(document.activeElement).toBe(close));
  expect(card.contains(document.activeElement)).toBe(true);
});

it("opens on a fine-pointer rest without moving focus", async () => {
  const { trigger } = mount();
  fireEvent.pointerOver(trigger, { pointerType: "mouse" });
  const card = await screen.findByTestId("profile-preview");
  expect(card.contains(document.activeElement)).toBe(false);
});

it("opens after a rest and shows the facts, the action and both destinations", async () => {
  const { trigger } = mount();
  fireEvent.pointerOver(trigger, { pointerType: "mouse" });
  expect(screen.queryByTestId("profile-preview")).toBeNull();
  const card = await screen.findByTestId("profile-preview");
  expect(card.getAttribute("role")).toBe("dialog");
  expect(screen.getByTestId("profile-preview-handle").textContent).toBe("@samira");
  await waitFor(() => {
    expect(screen.getByTestId("profile-preview").textContent)
      .toContain("Keeps an eye on the reading room noticeboard.");
    expect(screen.getByTestId("profile-preview").textContent).toContain("Central Library");
    expect(screen.getByTestId("profile-preview").textContent).toContain("Joined January 2026");
  });
  // The avatar and the name are the profile destination; the extra button says
  // so in words.
  expect(within(card).getByRole("link", { name: "Open Samira's profile" }).getAttribute("href")).toBe("/u/samira");
  expect(within(card).getByRole("link", { name: "View full profile" }).getAttribute("href")).toBe("/u/samira");
  expect(within(card).getByRole("button", { name: "Connect Samira" })).toBeTruthy();
  expect(within(card).getByRole("button", { name: "Close profile preview" })).toBeTruthy();
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledWith("samira"));
});

it("keeps the conversation action off a card for the thread already open", async () => {
  messaging.accountId = "viewer";
  messaging.status = "ready";
  messaging.currentProjections = { chat: connected };
  const { trigger } = mount(true);
  fireEvent.pointerOver(trigger, { pointerType: "mouse" });
  const card = await screen.findByTestId("profile-preview");
  expect(within(card).queryByRole("button", { name: "Message Samira" })).toBeNull();
  expect(within(card).queryByRole("button", { name: "Connect Samira" })).toBeNull();
  expect(within(card).getByText("Friends")).toBeTruthy();
  expect(within(card).getByRole("link", { name: "View full profile" }).getAttribute("href")).toBe("/u/samira");
  expect(within(card).getByRole("button", { name: "Close profile preview" })).toBeTruthy();
});

it("offers no Connect to the open peer while the relationship is loading", async () => {
  messaging.accountId = "viewer";
  messaging.status = "opening";
  const { trigger } = mount(true);
  fireEvent.pointerOver(trigger, { pointerType: "mouse" });
  const card = await screen.findByTestId("profile-preview");
  expect(within(card).queryByRole("button", { name: /Connect|Message|Open chat|View request/ })).toBeNull();
  expect(within(card).queryByText("Friends")).toBeNull();
  expect(within(card).getByRole("link", { name: "View full profile" })).toBeTruthy();
});

it("keeps Friends while the live snapshot opens for the open conversation", async () => {
  messaging.accountId = "viewer";
  messaging.status = "opening";
  messaging.conversations = [{ peerId: "u1", cachedProjection: connected }];
  const { trigger } = mount(true);
  fireEvent.pointerOver(trigger, { pointerType: "mouse" });
  const card = await screen.findByTestId("profile-preview");
  expect(within(card).queryByRole("button", { name: "Message Samira" })).toBeNull();
  expect(within(card).getByText("Friends")).toBeTruthy();
});

it("keeps the request note on the open conversation without a second shortcut", async () => {
  messaging.accountId = "viewer";
  messaging.status = "ready";
  messaging.currentProjections = { chat: { ...connected, mode: "REQUEST", request: "INCOMING" } };
  const { trigger } = mount(true);
  fireEvent.pointerOver(trigger, { pointerType: "mouse" });
  const card = await screen.findByTestId("profile-preview");
  expect(within(card).queryByRole("button", { name: "View request Samira" })).toBeNull();
  expect(within(card).getByText("This person asked to message you. Accept or decline in the chat.")).toBeTruthy();
});

it("still offers Message on a discovery card for a friend", async () => {
  messaging.accountId = "viewer";
  messaging.status = "ready";
  messaging.currentProjections = { chat: connected };
  const { trigger } = mount();
  fireEvent.pointerOver(trigger, { pointerType: "mouse" });
  const card = await screen.findByTestId("profile-preview");
  expect(within(card).getByRole("button", { name: "Message Samira" })).toBeTruthy();
});

it("keeps a long bio partial until See more is pressed", async () => {
  mocks.fetch.mockResolvedValue({
    ...profile,
    bio: "Runs the Saturday repair desk at the community hall, keeps the noticeboard current, and answers questions about the lost property shelf every week without fail.",
  });
  const { trigger } = mount();
  fireEvent.pointerOver(trigger, { pointerType: "mouse" });
  const card = await screen.findByTestId("profile-preview");
  const more = await within(card).findByRole("button", { name: "See more" });
  expect(more.getAttribute("aria-expanded")).toBe("false");
  const bio = card.querySelector(".fb-profile-preview-bio")!;
  expect(bio.getAttribute("data-expanded")).toBeNull();
  fireEvent.click(more);
  expect(within(card).getByRole("button", { name: "Show less" }).getAttribute("aria-expanded")).toBe("true");
  expect(bio.getAttribute("data-expanded")).toBe("true");
});

it("serves the second open from the account cache", async () => {
  const { trigger } = mount();
  fireEvent.pointerOver(trigger, { pointerType: "mouse" });
  const first = await screen.findByTestId("profile-preview");
  // The account is cached when the request settles, so open number two only
  // proves the cache when the first card has actually filled.
  await waitFor(() => expect(first.textContent).toContain("Central Library"));
  fireEvent.pointerOut(trigger, { pointerType: "mouse", relatedTarget: document.body });
  await waitFor(() => expect(screen.queryByTestId("profile-preview")).toBeNull(), { timeout: 1200 });
  fireEvent.pointerOver(trigger, { pointerType: "mouse" });
  await screen.findByTestId("profile-preview");
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
});

it("names a failed load and still offers the profile page", async () => {
  mocks.fetch.mockRejectedValue(new Error("offline"));
  const { trigger } = mount();
  fireEvent.pointerOver(trigger, { pointerType: "mouse" });
  const note = await screen.findByTestId("profile-preview-error");
  expect(note.textContent).toContain("Profile details could not load");
  expect(screen.getByRole("link", { name: "View full profile" })).toBeTruthy();
});

it("opens on key focus, moves into the card and Escape returns to the link", async () => {
  const { trigger } = mount();
  const identity = screen.getByRole("link", { name: "Samira" });
  identity.focus();
  const card = await screen.findByTestId("profile-preview");
  const close = screen.getByRole("button", { name: "Close profile preview" });
  await waitFor(() => expect(document.activeElement).toBe(close));
  fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
  await waitFor(() => expect(screen.queryByTestId("profile-preview")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(identity));
  // Focus landing back on the link is not a second open.
  expect(screen.queryByTestId("profile-preview")).toBeNull();
  expect(card).toBeTruthy();
  expect(trigger.contains(identity)).toBe(true);
});

it("leaves a row's own keyboard focus alone when the card only layers hover and tap", async () => {
  render(
    <MemoryRouter>
      <ProfilePreview person={person} openOnFocus={false}>
        <a href="/posts/p1">Report row</a>
      </ProfilePreview>
    </MemoryRouter>,
  );
  const row = screen.getByRole("link", { name: "Report row" });
  row.focus();
  expect(screen.queryByTestId("profile-preview")).toBeNull();
  // The pointer path is unchanged: a rest still opens the person card.
  fireEvent.pointerOver(row, { pointerType: "mouse" });
  expect(await screen.findByTestId("profile-preview")).toBeTruthy();
});

it("returns to the identity on Shift+Tab from the card's first control", async () => {
  mount();
  const identity = screen.getByRole("link", { name: "Samira" });
  identity.focus();
  const close = await screen.findByRole("button", { name: "Close profile preview" });
  await waitFor(() => expect(document.activeElement).toBe(close));
  fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
  await waitFor(() => expect(screen.queryByTestId("profile-preview")).toBeNull());
  expect(document.activeElement).toBe(identity);
});

it("closes on the close button and on a press outside the card", async () => {
  const { trigger } = mount();
  fireEvent.pointerOver(trigger, { pointerType: "mouse" });
  const close = await screen.findByRole("button", { name: "Close profile preview" });
  fireEvent.click(close);
  await waitFor(() => expect(screen.queryByTestId("profile-preview")).toBeNull());
  fireEvent.pointerOver(trigger, { pointerType: "mouse" });
  await screen.findByTestId("profile-preview");
  fireEvent.pointerDown(document.body);
  await waitFor(() => expect(screen.queryByTestId("profile-preview")).toBeNull());
});

// The panel portals to the body but stays inside this trigger's React tree, so
// the trigger's capture handler sees taps on the card's own controls. Reading
// one as a trigger tap cancels the destination on a phone.
it("keeps the card's own View full profile working on a touch tap", async () => {
  mocks.fine = false;
  mount();
  fireEvent.click(screen.getByRole("link", { name: "Samira" }), { detail: 1 });
  const card = await screen.findByTestId("profile-preview");
  await waitFor(() => expect(card.contains(document.activeElement)).toBe(true));

  fireEvent.click(within(card).getByRole("link", { name: "View full profile" }), { detail: 1 });

  await waitFor(() => expect(screen.getByTestId("route").textContent).toBe("/u/samira"));
});

it("closes from the card's own Close on a touch tap", async () => {
  mocks.fine = false;
  mount();
  fireEvent.click(screen.getByRole("link", { name: "Samira" }), { detail: 1 });
  const close = await screen.findByRole("button", { name: "Close profile preview" });

  fireEvent.click(close, { detail: 1 });

  await waitFor(() => expect(screen.queryByTestId("profile-preview")).toBeNull());
  expect(screen.getByTestId("route").textContent).toBe("/");
});

// Escape and Close both hand focus back to the identity link. Landing there is
// not a second tap, so the card must stay shut rather than reopen on focus.
it("returns focus to the identity from a touch card's Escape and Close", async () => {
  mocks.fine = false;
  mount();
  const identity = screen.getByRole("link", { name: "Samira" });

  fireEvent.click(identity, { detail: 1 });
  const card = await screen.findByTestId("profile-preview");
  await waitFor(() => expect(card.contains(document.activeElement)).toBe(true));
  fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
  await waitFor(() => expect(screen.queryByTestId("profile-preview")).toBeNull());
  expect(document.activeElement).toBe(identity);
  expect(screen.queryByTestId("profile-preview")).toBeNull();

  fireEvent.click(identity, { detail: 1 });
  const again = await screen.findByTestId("profile-preview");
  fireEvent.click(within(again).getByRole("button", { name: "Close profile preview" }), { detail: 1 });
  await waitFor(() => expect(screen.queryByTestId("profile-preview")).toBeNull());
  expect(document.activeElement).toBe(identity);
  expect(screen.queryByTestId("profile-preview")).toBeNull();
});

// The card is a preview surface, so its controls grow by height only: the bio
// disclosure, the close control and both destinations meet the 48px density
// floor while their type, radii and the card's column layout stay put.
it("keeps every card control at the 48px density floor", () => {
  const css = readFileSync("src/components/ProfilePreview.css", "utf8");
  const rule = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    expect(start).toBeGreaterThan(-1);
    return css.slice(start, css.indexOf("}", start));
  };
  // The label stays at the top of its target: the extra height sits below it.
  const more = rule(".fb-profile-preview-more");
  expect(more).toContain("min-height: 48px");
  expect(more).toContain("font-size: 0.8125rem");
  const close = rule(".fb-profile-preview-close");
  expect(close).toContain("width: 48px");
  expect(close).toContain("height: 48px");
  expect(rule(".fb-profile-preview-actions .fb-peer-chat-primary")).toContain("min-height: 48px");
  expect(rule(".fb-profile-preview-action")).toContain("min-height: 48px");
});
