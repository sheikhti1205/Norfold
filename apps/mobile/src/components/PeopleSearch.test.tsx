// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PeopleSearchPage } from "../services/people";
const state = vi.hoisted(() => ({
  account:"viewer", search:vi.fn(), chatAccount:"viewer",
  projections:null as Record<string, unknown> | null,
  conversations:[] as Array<{ peerId:string; cachedProjection?:unknown }>,
  chatStatus:"ready" as "closed" | "opening" | "ready" | "offline" | "error",
}));
const suggestions = vi.hoisted(() => ({ feed:vi.fn(), identities:vi.fn() }));
vi.mock("../auth", () => ({useAuth:()=>({user:{id:state.account}})}));
vi.mock("../services/messaging/useMessaging", () => ({ useMessaging: () => ({
  accountId:state.chatAccount, currentProjections:state.projections,
  conversations:state.conversations, status:state.chatStatus,
}) }));
vi.mock("../services/people",async original=>({...await original<typeof import("../services/people")>(),searchPeople:(...args:unknown[])=>state.search(...args)}));
vi.mock("../services/posts", () => ({ fetchFeed: (...args:unknown[]) => suggestions.feed(...args) }));
vi.mock("../services/accountLabels", () => ({ fetchAccountIdentities: (...args:unknown[]) => suggestions.identities(...args) }));
import { PeopleSearch, useSuggestedPeople } from "./PeopleSearch";
const river={id:"peer",username:"river",displayName:"River Lee",avatarUrl:null};
const cursor={query:"river",rank:1,username:"river",id:"peer"};
const view=(query:string)=><MemoryRouter><PeopleSearch query={query}/></MemoryRouter>;
function reportBy(author:{id:string;username:string;displayName?:string|null}, blockedAuthor=false){
  return { id:`post-${author.id}`, blockedAuthor, author:{avatarUrl:null,displayName:null,emailVerified:true,phoneVerified:false,createdAt:"2026-01-01T00:00:00.000Z",...author} };
}
async function flushed(){await act(async()=>{});}
async function tick(){await act(async()=>{vi.advanceTimersByTime(250);});}
beforeEach(()=>{
  vi.useFakeTimers();state.account="viewer";state.chatAccount="viewer";state.projections=null;
  state.conversations=[];state.chatStatus="ready";
  state.search.mockReset().mockResolvedValue({items:[river],nextCursor:null});
  suggestions.feed.mockReset().mockResolvedValue({items:[],nextCursor:null,total:0});
  suggestions.identities.mockReset().mockResolvedValue(new Map());
});
afterEach(()=>{cleanup();vi.useRealTimers();});
it("does not search empty input and debounces before showing public-profile rows",async()=>{
  const mount=render(view(" @ "));await tick();expect(state.search).not.toHaveBeenCalled();
  mount.rerender(view(" @River "));expect(state.search).not.toHaveBeenCalled();await tick();
  expect(screen.getByRole("link",{name:/River Lee @river/}).getAttribute("href")).toBe("/u/river");
  // The people directory carries the one person card too, so a tap on a phone
  // opens it here as well.
  expect(screen.getByRole("link",{name:/River Lee @river/}).closest(".fb-profile-preview-trigger")).toBeTruthy();
  expect(screen.queryByRole("button",{name:"Connect"})).toBeNull();
});
it("keeps a one-character RPC exact match and adds only people already visible",async()=>{
  const exact={id:"exact",username:"r",displayName:"Rae",avatarUrl:null};
  // The RPC can return an exact username at one character; the same person may
  // also be a visible suggestion, and must appear once.
  state.search.mockResolvedValue({items:[exact,river],nextCursor:null});
  state.projections={chat:{conversationId:"c1",peerId:"peer",mode:"CONNECTED",request:"NONE",ownBlocked:false}};
  suggestions.identities.mockResolvedValue(new Map([["peer",river]]));
  render(view("r"));await tick();await flushed();
  expect(state.search).toHaveBeenCalledWith("r",expect.objectContaining({cursor:null}));
  expect(screen.getByText("Rae")).toBeTruthy();
  expect(screen.getAllByText("@river")).toHaveLength(1);
  expect(screen.getByText("2 people shown")).toBeTruthy();
  expect(screen.getByText(/at least two characters/i)).toBeTruthy();
});
it("never merges a blocked or self suggestion into a short query",async()=>{
  state.search.mockResolvedValue({items:[],nextCursor:null});
  state.projections={
    chat:{conversationId:"c1",peerId:"peer",mode:"CONNECTED",request:"NONE",ownBlocked:false},
    blocked:{conversationId:"c2",peerId:"blocked",mode:"CONNECTED",request:"NONE",ownBlocked:true},
  };
  suggestions.identities.mockResolvedValue(new Map([
    ["peer",river],
    ["blocked",{id:"blocked",username:"river_blocked",displayName:"River Blocked",avatarUrl:null}],
  ]));
  render(view("r"));await tick();await flushed();
  expect(screen.getByText("@river")).toBeTruthy();
  expect(screen.queryByText("@river_blocked")).toBeNull();
  expect(screen.queryByText("@viewer")).toBeNull();
});
it("drops short-query suggestions as soon as the query moves on",async()=>{
  state.search.mockResolvedValue({items:[],nextCursor:null});
  state.projections={chat:{conversationId:"c1",peerId:"peer",mode:"CONNECTED",request:"NONE",ownBlocked:false}};
  suggestions.identities.mockResolvedValue(new Map([["peer",river]]));
  const mount=render(view("r"));await tick();await flushed();
  expect(screen.getByText("@river")).toBeTruthy();
  mount.rerender(view("zz"));
  // The previous query's visible people must not stay on screen while the new
  // directory request is still out.
  expect(screen.queryByText("@river")).toBeNull();
});
it("aborts stale queries and never paints a response that ignores abort",async()=>{
  let resolve!:(page:PeopleSearchPage)=>void;
  state.search.mockReturnValueOnce(new Promise<PeopleSearchPage>(done=>{resolve=done;}));
  const mount=render(view("river"));await tick();const signal=state.search.mock.calls[0]?.[1].signal as AbortSignal;
  mount.rerender(view("other"));expect(signal.aborted).toBe(true);
  await act(async()=>{resolve({items:[river],nextCursor:null});});
  expect(screen.queryByRole("link",{name:/River Lee/})).toBeNull();
});
it("replaces the search lifetime and removes prior-account rows synchronously",async()=>{
  const mount=render(view("river"));await tick();expect(screen.getByText("@river")).toBeTruthy();
  const signal=state.search.mock.calls[0]?.[1].signal as AbortSignal;
  state.account="replacement";mount.rerender(view("river"));
  expect(screen.queryByText("@river")).toBeNull();expect(signal.aborted).toBe(true);
});
it("appends bounded cursor pages without duplicate rows or losing earlier results",async()=>{
  state.search.mockResolvedValueOnce({items:[river],nextCursor:cursor})
    .mockResolvedValueOnce({items:[river,{...river,id:"other",username:"riverbank"}],nextCursor:null});
  render(view("river"));await tick();fireEvent.click(screen.getByRole("button",{name:"Load more people"}));
  await act(async()=>{});
  expect(screen.getAllByRole("link")).toHaveLength(2);
  expect(state.search.mock.calls[1]?.[1].cursor).toEqual(cursor);
  expect(screen.queryByRole("button",{name:"Load more people"})).toBeNull();
});
it("offers a truthful retry after failure and announces an empty result",async()=>{
  state.search.mockRejectedValueOnce(new Error("private backend error")).mockResolvedValueOnce({items:[],nextCursor:null});
  render(view("river"));await tick();expect(screen.getByRole("alert").textContent).not.toContain("private backend");
  fireEvent.click(screen.getByRole("button",{name:"Try again"}));await act(async()=>{});
  expect(screen.getByRole("status").textContent).toMatch(/no people found/i);
});
it("shows viewer-authorized relationship state without exposing the counterpart's private decisions",async()=>{
  state.projections={chat:{peerId:"peer",mode:"REQUEST",request:"OUTGOING",ownBlocked:false}};
  const mount=render(view("river"));await tick();expect(screen.getByText("Request sent")).toBeTruthy();
  state.projections={chat:{peerId:"peer",mode:"CONNECTED",request:"NONE",ownBlocked:false}};
  mount.rerender(view("river"));expect(screen.getByText("Friends")).toBeTruthy();
  state.chatAccount="other";mount.rerender(view("river"));expect(screen.queryByText("Friends")).toBeNull();
});
it("suggests chat peers and report authors when the query is empty",async()=>{
  state.projections={chat:{conversationId:"c1",peerId:"peer",mode:"CONNECTED",request:"NONE",ownBlocked:false}};
  suggestions.identities.mockResolvedValue(new Map([["peer",river]]));
  suggestions.feed.mockResolvedValue({items:[
    reportBy({id:"author",username:"sam_r",displayName:"Sam Rivera"}),
    reportBy({id:"viewer",username:"me"}),
    reportBy({id:"blocked",username:"blocked_person"},true),
    reportBy({id:"author",username:"sam_r",displayName:"Sam Rivera"}),
  ],nextCursor:null,total:4});
  render(view(""));await flushed();
  expect(screen.getByRole("heading",{name:"Suggested people"})).toBeTruthy();
  expect(screen.getByRole("link",{name:/River Lee @river/}).getAttribute("href")).toBe("/u/river");
  expect(screen.getByText("Friends")).toBeTruthy();
  expect(screen.getByText("@sam_r")).toBeTruthy();
  expect(screen.queryByText("@me")).toBeNull();
  expect(screen.queryByText("@blocked_person")).toBeNull();
  expect(screen.getAllByText("@sam_r")).toHaveLength(1);
  expect(state.search).not.toHaveBeenCalled();
});
it("says honestly when there is nobody to suggest yet",async()=>{
  render(view(""));await flushed();
  expect(screen.getByRole("heading",{name:"No one to suggest yet"})).toBeTruthy();
  expect(screen.getByText(/search by name or @username/i)).toBeTruthy();
});
it("suggests a cached chat peer before the live projection set arrives",async()=>{
  // Cold Connect: the local conversation index is already on the device and
  // names the peer, so the page does not have to wait for a network refresh.
  state.projections=null;
  state.conversations=[
    {peerId:"peer",cachedProjection:{conversationId:"c1",peerId:"peer",mode:"CONNECTED",request:"NONE",ownBlocked:false}},
    {peerId:"blocked_peer",cachedProjection:{conversationId:"c2",peerId:"blocked_peer",mode:"CONNECTED",request:"NONE",ownBlocked:true}},
  ];
  suggestions.identities.mockResolvedValue(new Map([
    ["peer",river],
    ["blocked_peer",{id:"blocked_peer",username:"gone",displayName:"Gone",avatarUrl:null}],
  ]));
  render(view(""));await flushed();
  expect(screen.getByRole("link",{name:/River Lee @river/})).toBeTruthy();
  expect(screen.getByText("Friends")).toBeTruthy();
  expect(screen.queryByText("@gone")).toBeNull();
});
it("waits for the chat runtime instead of claiming there is nobody",async()=>{
  // Before the runtime has read its local index, an empty list is not proof
  // there are no people: the empty state must not flash first.
  state.chatStatus="opening";
  const mount=render(view(""));await flushed();
  expect(screen.queryByRole("heading",{name:"No one to suggest yet"})).toBeNull();
  expect(screen.getByText("Finding people…")).toBeTruthy();
  state.chatStatus="ready";
  state.conversations=[{peerId:"peer",cachedProjection:{conversationId:"c1",peerId:"peer",mode:"CONNECTED",request:"NONE",ownBlocked:false}}];
  suggestions.identities.mockResolvedValue(new Map([["peer",river]]));
  mount.rerender(view(""));await flushed();
  expect(screen.getByRole("link",{name:/River Lee @river/})).toBeTruthy();
});
it("keeps loaded suggestions when the chat identity read fails",async()=>{
  state.projections={chat:{conversationId:"c1",peerId:"peer",mode:"CONNECTED",request:"NONE",ownBlocked:false}};
  suggestions.identities.mockRejectedValue(new Error("no identities"));
  suggestions.feed.mockResolvedValue({items:[reportBy({id:"author",username:"sam_r"})],nextCursor:null,total:1});
  render(view(""));await flushed();
  expect(screen.getByText("@sam_r")).toBeTruthy();
  expect(screen.queryByText("Couldn't load suggestions.")).toBeNull();
});
it("reports a failed chat identity read as a retryable source failure",async()=>{
  // No report author to carry the rows: the identity read is the only source,
  // so its failure must surface instead of reading as a complete empty set.
  state.projections={chat:{conversationId:"c1",peerId:"peer",mode:"CONNECTED",request:"NONE",ownBlocked:false}};
  suggestions.identities.mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(new Map([["peer",river]]));
  render(view(""));await flushed();
  expect(screen.getByText("Couldn't load suggestions.")).toBeTruthy();
  expect(screen.queryByText("@river")).toBeNull();
  fireEvent.click(screen.getByRole("button",{name:"Try again"}));
  await flushed();
  expect(screen.getByText("@river")).toBeTruthy();
  expect(screen.queryByText("Couldn't load suggestions.")).toBeNull();
});
function SuggestionsProbe({ account }: { account: string }) {
  const { rows, loading } = useSuggestedPeople(account);
  return <ul data-testid="suggestions">
    {rows.map((row) => <li key={row.person.id}>{row.person.username}:{row.relationship ?? ""}</li>)}
    <li data-testid="loading">{loading ? "loading" : "ready"}</li>
  </ul>;
}
it("never paints the previous account's suggestions while the next reads are out",async()=>{
  state.account="alpha";state.chatAccount="alpha";
  state.projections={a:{conversationId:"c1",peerId:"peerA",mode:"CONNECTED",request:"NONE",ownBlocked:false}};
  suggestions.identities.mockResolvedValue(new Map([["peerA",{id:"peerA",username:"alpha_peer",displayName:"Alpha Peer",avatarUrl:null}]]));
  suggestions.feed.mockResolvedValue({items:[reportBy({id:"authorA",username:"author_a",displayName:"Author A"})],nextCursor:null,total:1});
  const mount=render(<SuggestionsProbe account="alpha"/>);await flushed();
  expect(screen.getByText(/alpha_peer/)).toBeTruthy();
  expect(screen.getByText(/author_a/)).toBeTruthy();
  // Switch account with the next reads held open: the same mounted hook must
  // reject alpha's rows synchronously, not after an effect reset.
  state.chatAccount="beta";
  state.projections={b:{conversationId:"c2",peerId:"peerB",mode:"CONNECTED",request:"NONE",ownBlocked:false}};
  suggestions.identities.mockReturnValue(new Promise(()=>{}));
  suggestions.feed.mockReturnValue(new Promise(()=>{}));
  mount.rerender(<SuggestionsProbe account="beta"/>);
  expect(screen.queryByText(/alpha_peer/)).toBeNull();
  expect(screen.queryByText(/author_a/)).toBeNull();
});
it("never re-adds a peer blocked by live or cached projection from older report authorship",async()=>{
  state.account="viewer";state.chatAccount="viewer";
  state.projections={live:{conversationId:"c1",peerId:"live_blocked",mode:"CONNECTED",request:"NONE",ownBlocked:true}};
  state.conversations=[{peerId:"cached_blocked",cachedProjection:{conversationId:"c2",peerId:"cached_blocked",mode:"CONNECTED",request:"NONE",ownBlocked:true}}];
  suggestions.identities.mockResolvedValue(new Map());
  suggestions.feed.mockResolvedValue({items:[
    reportBy({id:"live_blocked",username:"live_blocked_user",displayName:"Live Blocked"}),
    reportBy({id:"cached_blocked",username:"cached_blocked_user",displayName:"Cached Blocked"}),
    reportBy({id:"friend",username:"friend_user",displayName:"Friend User"}),
  ],nextCursor:null,total:3});
  render(<SuggestionsProbe account="viewer"/>);await flushed();
  expect(screen.queryByText(/live_blocked_user/)).toBeNull();
  expect(screen.queryByText(/cached_blocked_user/)).toBeNull();
  expect(screen.getByText(/friend_user/)).toBeTruthy();
});
