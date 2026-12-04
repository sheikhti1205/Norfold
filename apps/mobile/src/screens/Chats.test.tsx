// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import type { MessagingRuntimeSnapshot } from "../services/messaging/runtime";
const state = vi.hoisted(() => ({ chat: null as unknown as MessagingRuntimeSnapshot }));
vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: "viewer" } }) }));
vi.mock("../services/messaging/useMessaging", () => ({ useMessaging: () => state.chat }));
vi.mock("../services/accountLabels", () => ({ readCachedAccountIdentities: () => new Map(), fetchAccountIdentities: async () => new Map([
  ["peer", { id: "peer", username: "river", displayName: "River Jones" }],
  ["requester", { id: "requester", username: "robin", displayName: "Robin Lane" }],
  ["archived", { id: "archived", username: "rowan", displayName: "Rowan Lee" }],
]) }));
vi.mock("../services/people", async original => ({ ...await original<typeof import("../services/people")>(), searchPeople: async () => ({ items: [], nextCursor: null }) }));
vi.mock("../services/posts", () => ({ fetchPost: async () => ({ id:"report", title:"Blue wallet", type:"FOUND" }) }));
vi.mock("../services/messaging/runtime", () => ({
  getCachedMessagingThreadState: () => null,
  watchMessagingThread: () => () => undefined,
  readMessagingThreadState: async () => ({ messages: [], media: [], outbox: [] }),
  fetchMessagingReceiptView: async () => ({ context: "authority", readIds: [] }),
  observeMessagingReceipt: async () => false,
  markMessagingConversationRead: async () => {},
  refreshMessaging: async () => {},
  searchMessagingHistory: async () => [],
  sendMessagingText: vi.fn(), sendMessagingMedia: vi.fn(), sendMessagingVoice: vi.fn(),
  sendMessagingLocation: vi.fn(), clearMessagingConversation: async () => {},
  removeMessagingMessage: vi.fn(), changeMessagingRelationship: vi.fn(),
  readMessagingMedia: vi.fn(), downloadMessagingMedia: vi.fn(),
  recoverMessagingText: vi.fn(), retryMessagingMessage: vi.fn(),
  retryMessagingMedia: vi.fn(), setMessagingMuted: vi.fn(), pinMessagingMessage: vi.fn(),
  readMessagingUnsentHoldIds: async () => [],
  readMessagingUnsentHold: async () => null,
  purgeMessagingUnsentHold: async () => undefined,
}));
// The chat list mounts the optional BackupPrompt. These cases are list and
// filter contracts, not backup integration, so keep the real Drive grant, key,
// upload ticker and runtime lease out of the render; `null` is the honest
// "no prompt" answer and matches every sibling chat suite.
vi.mock("../services/messaging/backupRuntime", () => ({
  driveBackup: () => ({ promptDecision: () => null }),
  startDriveBackup: () => () => undefined,
  clearDriveBackup: () => undefined,
}));
import { Connections, LegacyChatsRedirect, replyPreview, replySwipeFor, ThreadSession } from "./Messaging";
import { GlobalSearchOverlay } from "../components/GlobalSearchOverlay";
import { resetGlobalSearch } from "../components/globalSearch";
import { RouteTransition } from "../components/RouteTransition";
function Location() { return <p data-testid="location">{useLocation().pathname}</p>; }
function app() { return <MemoryRouter initialEntries={["/chats"]}><Routes><Route element={<RouteTransition />}>
  <Route path="/chats" element={<Connections />}><Route path=":conversationId" element={<><Location/><a href="#unused">Thread body</a></>} /></Route>
</Route></Routes></MemoryRouter>; }
function thread() { return <MemoryRouter initialEntries={["/chats/chat"]}>
  <ThreadSession accountId="viewer" conversationId="chat" />
  <GlobalSearchOverlay />
</MemoryRouter>; }
beforeEach(() => {
  const views = [
    { conversationId:"chat",peerId:"peer", mode:"CONNECTED" as const,request:"NONE" as const,ownHidden:false },
    { conversationId:"request",peerId:"requester",mode:"REQUEST" as const,request:"INCOMING" as const,ownHidden:false },
    { conversationId:"archive",peerId:"archived",mode:"CONNECTED" as const,request:"NONE" as const,ownHidden:true },
  ].map(v=>({...v,requestEpoch:null,ownBlocked:false,ownDeclined:false,revision:1}));
  state.chat={accountId:"viewer",status:"ready",revision:1,error:null,threadSync:null,currentProjections:Object.fromEntries(views.map(v=>[v.conversationId,v])),conversations:views.map(v=>({conversationId:v.conversationId,peerId:v.peerId,cachedProjection:v,lastMessage:null,lastSequence:0,unreadCount:v.conversationId==="request"?2:0,pendingCount:0,updatedAt:0,projectionObservedAt:0}))};
  Object.defineProperty(window,"innerWidth",{value:1200,configurable:true});
});
afterEach(() => {
  cleanup();
  resetGlobalSearch();
});
it("uses canonical thread links and keeps the list app bar's magnifier across navigation", async () => {
  render(app());
  const link=await screen.findByRole("link",{name:"Open conversation with River Jones"});expect(link.getAttribute("href")).toBe("/chats/chat");
  // The app bar's shared magnifier is the list's one search entry; the inline
  // "Search people or chats" field is gone.
  const chats=screen.getByRole("region",{name:"Chats"});
  const search=within(chats).getByRole("button",{name:"Search"});
  expect(document.querySelector(".fb-chat-page [data-search-field]")).toBeNull();
  fireEvent.click(link);
  await waitFor(()=>expect(screen.getByTestId("location").textContent).toBe("/chats/chat"));
  // The list pane (and its magnifier) survives the navigation, and the detail
  // pane adds no second identical control.
  expect(screen.getAllByRole("button",{name:"Search"})).toHaveLength(1);
  expect(screen.getByRole("button",{name:"Search"})).toBe(search);
  expect(screen.getAllByTestId("route-transition")).toHaveLength(1);
});
it("opens the shared chat-scoped search from the conversation header", async () => {
  Object.defineProperty(window,"innerWidth",{value:390,configurable:true});
  render(thread());
  const conversation=await screen.findByRole("region",{name:"Conversation"});
  const search=within(conversation).getByRole("button",{name:"Search"});
  expect(search.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(search);
  const overlay=await screen.findByRole("search",{name:"Search chats"});
  expect(within(overlay).getByRole("searchbox",{name:"Search chats"})).toBeTruthy();
  await waitFor(()=>expect(search.getAttribute("aria-expanded")).toBe("true"));
});
it("names each empty filter state instead of interpolating its label", async () => {
  state.chat={...state.chat,conversations:[],currentProjections:{}};
  render(app());
  await screen.findByRole("button",{name:"Requests, 0"});
  expect(screen.getByRole("heading",{name:"Your conversations start here"})).toBeTruthy();
  fireEvent.click(screen.getByRole("button",{name:"Requests, 0"}));
  expect(screen.getByRole("heading",{name:"No requests yet"})).toBeTruthy();
  fireEvent.click(screen.getByRole("button",{name:"Unread"}));
  expect(screen.getByRole("heading",{name:"No unread conversations"})).toBeTruthy();
  fireEvent.click(screen.getByRole("button",{name:"Archived"}));
  expect(screen.getByRole("heading",{name:"No archived conversations"})).toBeTruthy();
});
it("counts visible incoming requests and separates archived/unread filters", async () => {
  render(app());await screen.findByRole("link",{name:"Open conversation with River Jones"});
  // One full-width four-state row. Every word stays mounted so it can
  // transition open, but the CSS collapses the unpressed ones; the button's
  // own aria-label remains the accessible name.
  expect(document.querySelector(".fb-chat-filters .fb-seg")).toBeNull();
  // One pill inside the track and all four words mounted; only the pressed
  // word is painted, which the CSS contract pins.
  expect(document.querySelectorAll(".fb-chat-filters .fb-chat-filter-pill")).toHaveLength(1);
  expect(document.querySelectorAll(".fb-chat-filters .fb-chat-filter-label")).toHaveLength(4);
  const all=screen.getByRole("button",{name:"All"});
  const unread=screen.getByRole("button",{name:"Unread"});
  const archived=screen.getByRole("button",{name:"Archived"});
  const requestsTab=screen.getByRole("button",{name:"Requests, 1"});
  expect(all.getAttribute("aria-pressed")).toBe("true");
  expect(within(all).getByText("All").getAttribute("aria-hidden")).toBe("true");
  expect(within(requestsTab).getByText("Requests").getAttribute("aria-hidden")).toBe("true");
  fireEvent.click(requestsTab);
  expect(requestsTab.getAttribute("aria-pressed")).toBe("true");
  expect(all.getAttribute("aria-pressed")).toBe("false");
  expect(within(requestsTab).getByText("Requests")).toBeTruthy();
  expect(within(all).getByText("All")).toBeTruthy();
  expect(screen.getByRole("link",{name:"Open conversation with Robin Lane"})).toBeTruthy();expect(screen.queryByRole("link",{name:"Open conversation with River Jones"})).toBeNull();
  fireEvent.click(archived);
  expect(screen.getByRole("link",{name:"Open conversation with Rowan Lee"})).toBeTruthy();expect(screen.queryByRole("link",{name:"Open conversation with Robin Lane"})).toBeNull();
  // Unread lists only rows that still hold unread messages (River has none).
  fireEvent.click(unread);
  expect(screen.queryByRole("link",{name:"Open conversation with River Jones"})).toBeNull();
});
it("reaches a hidden conversation through the Archived filter so it can be moved back", async () => {
  render(app());await screen.findByRole("link",{name:"Open conversation with River Jones"});
  // All stays the clean inbox: a hidden chat is reached through Archived.
  expect(screen.queryByRole("link",{name:"Open conversation with Rowan Lee"})).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"Archived"}));
  expect(await screen.findByRole("link",{name:"Open conversation with Rowan Lee"})).toBeTruthy();
});
it("mirrors the bubble direction for the reply swipe and names a quoted attachment", () => {
  // Your own bubble answers right-to-left; a received one left-to-right.
  expect(replySwipeFor(-71, true)).toBe(false);
  expect(replySwipeFor(-72, true)).toBe(true);
  expect(replySwipeFor(72, true)).toBe(false);
  expect(replySwipeFor(72, false)).toBe(true);
  expect(replySwipeFor(-72, false)).toBe(false);
  const base = { id: "message", conversationId: "chat", authorId: "peer", recipientId: "viewer", body: "" };
  expect(replyPreview({ ...base, messageType: "VOICE" })).toBe("Voice message");
  expect(replyPreview({ ...base, messageType: "MEDIA" })).toBe("Photo");
  expect(replyPreview({ ...base, messageType: "LOCATION" })).toBe("Location");
  expect(replyPreview({ ...base, body: "Kept text" })).toBe("Kept text");
  // A GIF/sticker is a bare provider URL; never quote the link. A body that
  // proves no kind is named for what it is - sticker or GIF - not guessed.
  expect(replyPreview({ ...base, body: "https://static.klipy.com/ii/abc/def/item.gif" })).toBe("Sticker/GIF");
  expect(replyPreview({ ...base, body: "https://media.klipy.com/s.webp#norfold-media=sticker" })).toBe("Sticker");
  expect(replyPreview({ ...base, body: "Gone", unsentAt: 1 })).toBe("Message unsent");
});
it.each(["/connections", "/connections/chat"])("replaces legacy %s with the canonical destination and preserves query/hash", async path => {
  function Probe(){const location=useLocation();return <p data-testid="redirect">{location.pathname+location.search+location.hash}</p>;}
  render(<MemoryRouter initialEntries={[`${path}?from=push#message`]}><Routes>
    <Route path="/connections" element={<LegacyChatsRedirect/>}/><Route path="/connections/:conversationId" element={<LegacyChatsRedirect/>}/>
    <Route path="/chats" element={<Probe/>}/><Route path="/chats/:conversationId" element={<Probe/>}/>
  </Routes></MemoryRouter>);
  await waitFor(()=>expect(screen.getByTestId("redirect").textContent).toBe(path.replace("connections","chats")+"?from=push#message"));
});
it("shows readable report context and a truthful local update time on a request row without nested links",async()=>{
  const row=state.chat.conversations.find(v=>v.conversationId==="request")!;
  row.updatedAt=new Date("2026-10-30T10:00:00Z").getTime();
  row.lastMessage={id:"message",conversationId:"request",authorId:"requester",recipientId:"viewer",body:"Is it yours?",messageType:"TEXT",contextReportId:"report"};
  render(app());fireEvent.click(screen.getByRole("button",{name:"Requests, 1"}));
  expect(await screen.findByText(/Blue wallet/)).toBeTruthy();
  const link=screen.getByRole("link",{name:"Open conversation with Robin Lane"});expect(link.querySelector("a")).toBeNull();
  expect(link.closest("li")?.querySelector("time")?.getAttribute("datetime")).toBe("2026-10-30T10:00:00.000Z");
});
