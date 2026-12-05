// @vitest-environment node
/** Canonical runtime + session + platform IndexedDB storage + real SDK, with the
 * network and the realtime fan-out faked. Decoder replaced: no rendered/native/
 * hosted acceptance claim. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { createClient } from "@supabase/supabase-js";
import { createSupabaseFunctionFetch } from "../supabaseClient";
import type { PlatformMessagingHandle } from "./platformHistory";
import { mediaFixture, deferred } from "./mediaTestDoubles";
import type { MediaMetadata } from "./media";
import type { MailboxEnvelope } from "./history";
import { listPendingMessagingDeletions } from "./scopedMediaBytes";
import { MESSAGING_SEND_DEADLINE_MS } from "./session";
import { verifyDeviceProof, type DeviceChallenge } from "./webDeviceIdentity";

const boundary = vi.hoisted(() => ({ sdk: null as unknown, raw: null as unknown,
  handles: [] as PlatformMessagingHandle[], url: "https://runtime.example.test" }));
vi.mock("../supabaseClient", async (original) => ({ ...await original<typeof import("../supabaseClient")>(),
  getSupabase: () => boundary.sdk,
  getSupabaseBackendUrl: () => boundary.url,
  fetchSupabaseFunction: (...args: unknown[]) => (boundary.raw as (...args: unknown[]) => unknown)(...args),
}));
vi.mock("./platformHistory", async (original) => {
  const real = await original<typeof import("./platformHistory")>();
  return { ...real, openPlatformMessagingHistory: async (...args: Parameters<typeof real.openPlatformMessagingHistory>) => {
    const handle = await real.openPlatformMessagingHistory(...args); boundary.handles.push(handle); return handle;
  } };
});
vi.mock("../media/webTranscode", () => ({ transcodeImageForWeb: async () => new Uint8Array(1) }));
/**
 * Runtime subscribes to `chat:invalidate` through the realtime fan-out. This
 * fixture has no socket, so the fan-out is replaced by an in-process emitter
 * that delivers the exact payload the private inbox topic would broadcast.
 */
const chatHints = vi.hoisted(() => ({ handlers: new Set<(payload: Record<string, unknown>) => void>() }));
vi.mock("../realtime", () => ({
  onRealtime: (event: string, handler: (payload: Record<string, unknown>) => void) => {
    if (event !== "chat:invalidate") return () => undefined;
    chatHints.handlers.add(handler);
    return () => { chatHints.handlers.delete(handler); };
  },
  emitChatInvalidate: (payload: Record<string, unknown>) => {
    for (const handler of [...chatHints.handlers]) handler(payload);
  },
}));

// All identities and keys are synthetic test values, never credentials.
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const A = id(1), B = id(2), DEVICE = id(3), CONV = id(4);
let runtime: typeof import("./runtime"), account: string, online: boolean, uploadFails: boolean;
let requestLog: string[], mail: MailboxEnvelope[], remote: Map<string, { metadata: MediaMetadata; bytes: ArrayBuffer }>;
let fixtureNetwork: typeof fetch;
/** Publication position of the next synthetic mailbox row; only ever rises. */
let mailPosition: number;
let acked: Set<string>, deliveryGate: ReturnType<typeof deferred> | null, entered: ReturnType<typeof deferred>;
let lastGetSignal: AbortSignal | null;
let mutationGate: ReturnType<typeof deferred> | null, mutationEntered: ReturnType<typeof deferred>, connected: boolean;
let downloadStatus: number;
let sent: Array<Record<string, unknown>>;
/** Identity whose next SEND the gateway takes but never answers. */
let stallSend: string | null;
let muted: Map<string, boolean>, muteFails: boolean;
let wakes: Array<{ messageId: string; committed: boolean }>;
let headPosition: number, headRevision: number, headState: number;
let rangeGate: ReturnType<typeof deferred> | null;
let rangeEntered: ReturnType<typeof deferred> | null;
/** Bodies the synthetic conversation prefix actually carries, by position. */
let rangeMail: Map<number, MailboxEnvelope>;
let rangeMalformedOnce: boolean;
let authSession: string | null, enrollmentGate: ReturnType<typeof deferred> | null;
let enrollmentCalls: string[], challenges: Map<string, Record<string, unknown>>;
let peerCalls: Array<{action: string; args: Record<string, unknown>}>;
let receiptGate: ReturnType<typeof deferred> | null, receiptEntered: ReturnType<typeof deferred> | null;
/** Parks any state read, so a test can hold a whole pass before its reconcile. */
let stateSyncGate: ReturnType<typeof deferred> | null;
let viewsGate: ReturnType<typeof deferred> | null;

async function waitForState(predicate: (state: ReturnType<typeof runtime.getMessagingRuntimeSnapshot>) => boolean) {
  if (predicate(runtime.getMessagingRuntimeSnapshot())) return;
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => { stop(); reject(new Error("runtime transition timed out")); }, 3000);
    const stop = runtime.subscribeMessagingRuntime(() => {
      if (predicate(runtime.getMessagingRuntimeSnapshot())) { clearTimeout(timeout); stop(); resolve(); }
    });
  });
}

/** Wait for one refresh pass to publish the terminal frame that ends it.
 *
 * A routine pass keeps the last accepted rows while it reads and replaces them
 * with the freshly fetched set when it ends, so the named conversation keeps the
 * same projection object until that frame lands. `previous` is the row captured
 * before the pass was requested; the keep-live copy a pass publishes at its
 * start reuses the row objects, so only the terminal publication moves this
 * identity. Callers let an earlier pass retire first, so the pass observed here
 * is the one they mean to measure and nothing is queued behind it. */
async function waitForRefreshSettle(previous: unknown) {
  await waitForState((state) => state.status === "ready"
    && state.currentProjections !== null
    && state.currentProjections[CONV] !== undefined
    && state.currentProjections[CONV] !== previous);
}

/** Let a pass whose terminal frame was just observed run its exit sequence, which
 * clears the in-flight marker and starts anything it coalesced. */
async function letPassRetire() {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

type ChatHintEmitter = { emitChatInvalidate(payload: Record<string, unknown>): void };
/** Deliver one `chat:invalidate` hint, exactly as the private inbox topic would. */
async function emitChatHint(payload: Record<string, unknown>) {
  (await import("../realtime") as unknown as ChatHintEmitter).emitChatInvalidate(payload);
}

beforeEach(async () => {
  vi.resetModules(); boundary.handles = []; account = A; online = true; uploadFails = false;
  chatHints.handlers.clear();
  authSession = id(11); enrollmentGate = null; enrollmentCalls = []; challenges = new Map();
  peerCalls=[]; receiptGate = null; receiptEntered = null; stateSyncGate = null; viewsGate = null;
  headPosition = 0; headRevision = 1; headState = 0; rangeGate = null; rangeEntered = null;
  rangeMail = new Map(); rangeMalformedOnce = false;
  requestLog = []; mail = []; mailPosition = 0; remote = new Map(); acked = new Set(); deliveryGate = null;
  entered = deferred(); lastGetSignal = null;
  mutationGate = null; mutationEntered = deferred(); connected = true;
    downloadStatus = 200; sent = []; stallSend = null; muted = new Map(); muteFails = false; wakes = [];
  const items = new Map<string, string>([["norfold.messaging.installation.v1", DEVICE]]);
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("localStorage", { getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => { items.set(key, value); } });
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  // Preserve the real synthetic Web Locks owner; an online stub must not
  // disable the origin-wide storage admission used by the production adapter.
  vi.stubGlobal("navigator",{locks:navigator.locks,get onLine(){return online;}});
  const network: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (!online) throw new Error("offline");
    if (request.url.endsWith("/device-enroll")) {
      const { challengeId, signature } = await request.json() as { challengeId: string; signature: string };
      const c = challenges.get(challengeId)!;
      const proof: DeviceChallenge = { version: 1, purpose: "REGISTER", accountId: account,
        signerDeviceId: DEVICE, peerDeviceId: DEVICE, sessionId: c.sessionId as string,
        nonce: c.nonce as string, channelBinding: "0".repeat(64), issuedAt: c.issuedAt as number, expiresAt: c.expiresAt as number };
      expect(await verifyDeviceProof({ backendUrl: boundary.url, accountId: account, deviceId: DEVICE },
        c.publicKey as string, proof, Uint8Array.from(signature.match(/../g)!, p => parseInt(p, 16)).buffer,
        { now: Date.now() })).toBe(true);
      enrollmentCalls.push("commit");
      if (enrollmentGate) await enrollmentGate.promise;
      return Response.json({ device: { accountId: account, sessionId: c.sessionId, deviceId: DEVICE, generation: id(99) } });
    }
    if (request.url.endsWith("/chat-wake")) {
      const { message_id: messageId } = await request.json() as { message_id: string };
      wakes.push({ messageId, committed: [...remote.values()].some(row => row.metadata.messageId === messageId) });
      return Response.json({ ok: true });
    }
    if (request.url.includes("/rpc/")) {
      const args = await request.json() as Record<string, unknown>;
      if (request.url.endsWith("norfold_device_enrollment_challenge")) {
        expect(args.p_device_id).toBe(DEVICE);
        const c = { challengeId: id(500 + challenges.size), accountId: account, deviceId: DEVICE,
          sessionId: authSession, publicKey: args.p_public_key, nonce: "a".repeat(64), issuedAt: Date.now() - 1, expiresAt: Date.now() + 60_000 };
        challenges.set(c.challengeId, c); enrollmentCalls.push("challenge"); return Response.json(c);
      }
       if(request.url.endsWith("norfold_history_peer")){
         peerCalls.push({action:args.p_action as string,args:args.p_args as Record<string,unknown>});
         return Response.json([]);
       }
       // The cursor names no p_account_id: one call settles every row this
       // device holds at or below the position, the way the server does it.
       if (request.url.endsWith("norfold_chat_ack_conversation")) {
         expect(args.p_device_id).toBe(DEVICE);
         const through = args.p_applied_through as number;
         requestLog.push("ACK_CONVERSATION");
         mail = mail.filter((row) => (row.position ?? 0) > through);
         return Response.json(through);
       }
       expect(args.p_account_id).toBe(account); expect(args.p_device_id).toBe(DEVICE);
       if (request.url.endsWith("norfold_chat_set_muted")) {
         expect(args.p_conversation_id).toBe(CONV); expect(typeof args.p_muted).toBe("boolean");
         requestLog.push("MUTE"); mutationEntered.resolve();
         if (mutationGate) await mutationGate.promise;
         if (muteFails) return Response.json({ message: "Preference unavailable" }, { status: 503 });
         muted.set(args.p_account_id as string, args.p_muted as boolean); return Response.json(args.p_muted);
       }
      if (request.url.endsWith("norfold_fetch_chat_media_delivery")) {
        requestLog.push("delivery");
        return Response.json([...remote.values()].filter(({ metadata: m }) => !acked.has(m.id)).map(({ metadata: m }) => ({
          version: 1, attachmentId: m.id, messageId: m.messageId, sha256: m.sha256, mime: m.mime,
          bytes: m.byteSize, width: m.width, height: m.height, durationMs: m.durationMs,
          expiresAt: new Date(m.expiresAt!).toISOString(),
        })));
      }
      if (request.url.endsWith("norfold_ack_chat_media_delivery")) {
        const key = args.p_attachment_id as string;
        requestLog.push(`media-ack:${key}`);
        const owner = [...boundary.handles].reverse().find((handle) => handle.scope.accountId === account)!;
        expect(await owner.history.readMedia(key)).toEqual(remote.get(key)!.bytes);
        acked.add(key); return new Response(null, { status: 204 });
      }
      // Receipt reads have their own RPC, not the exchange's p_action envelope.
      // One read can be parked to prove that a hinted paint does not wait behind
      // the screen's receipt work.
      if (request.url.endsWith("norfold_chat_receipt_view")) {
        requestLog.push("RECEIPT_VIEW");
        receiptEntered?.resolve();
        if (receiptGate) await receiptGate.promise;
        return Response.json({ context: null, readIds: [] });
      }
      const action = args.p_action as string, fields = args.p_args as Record<string, unknown>;
      requestLog.push(action);
      // The live head, in the shape the server publishes. A follow read captures
      // it when the call starts and pages from it, exactly as
      // norfold_chat_follow_internal reads the head before it builds a page.
      const fixtureHead = (conversationId: unknown) => ({ accountId: account, conversationId,
        streamId: "fixture-stream", epoch: "fixture-epoch", revision: headRevision, position: headPosition,
        messageHead: headState === headPosition && headState > 0 ? headPosition - 1 : headPosition, stateHead: headState, serverTime: 1_000 });
      const entriesFrom = (after: number, through: number) => Array.from({ length: through - after }, (_, i) => {
        const position = after + i + 1, envelope = rangeMail.get(position);
        // A mapped body is an available publication; every other position
        // keeps the honest UNAVAILABLE disposition the other tests rely on.
        return envelope
          ? { position, kind: "MESSAGE", sourceId: envelope.event.eventId, messageId: envelope.event.message.id,
            publishedAt: 900, envelope }
          : { position, kind: "MESSAGE", sourceId: id(1000 + position), messageId: id(1000 + position),
            publishedAt: 900, disposition: "UNAVAILABLE" };
      });
      if (action === "HEAD") return Response.json(fixtureHead(fields.conversationId));
      if (action === "CONVERSATION_SYNC") {
        rangeEntered?.resolve();
        if (rangeGate) await rangeGate.promise;
        if (rangeMalformedOnce) { rangeMalformedOnce = false; return Response.json({}); }
        const after = fields.afterPosition as number, target = fields.head as { position: number };
        return Response.json({ head: fields.head, afterPosition: after, throughPosition: target.position,
          entries: entriesFrom(after, target.position) });
      }
      if (action === "CONVERSATION_FOLLOW") {
        const head = fixtureHead(fields.conversationId);
        rangeEntered?.resolve();
        if (rangeGate) await rangeGate.promise;
        if (rangeMalformedOnce) { rangeMalformedOnce = false; return Response.json({}); }
        const after = fields.afterPosition as number, through = Math.min(head.position, after + 100);
        return Response.json({ head, afterPosition: after, throughPosition: through,
          hasMore: through < head.position, entries: entriesFrom(after, through) });
      }
      if (action === "REGISTER" || action === "STATE_ACK") return Response.json(null);
      if (action === "DELETE_FOR_ME" || action === "UNSEND") return Response.json(fields.messageId);
      if (action === "STATE_SYNC") { if (stateSyncGate) await stateSyncGate.promise; return Response.json([]); }
      if (action === "VIEWS" && viewsGate) await viewsGate.promise;
      if (action === "VIEWS") return Response.json([{ conversationId: CONV, peerId: account === A ? B : A,
        mode: connected ? "CONNECTED" : "REQUEST", request: "NONE", requestEpoch: null, ownBlocked: false,
         ownHidden: false, ownDeclined: false, ownMuted: muted.get(account) ?? false,
         // END republishes both members as REQUEST/NONE and
         // norfold_chat_publish_member bumps that viewer's revision with the
         // change. A changed projection at an unchanged revision is a real
         // conflict the durable cache must refuse, so the fixture must move the
         // revision with mode the way the server does.
         revision: (muted.get(account) ? 2 : 1) + (connected ? 0 : 1) }]);
      if (action === "END") {
        mutationEntered.resolve(); if (mutationGate) await mutationGate.promise;
        connected = false; return Response.json(null);
      }
      if (action === "SEND") {
        // The gateway defaults omitted messageType to TEXT; MEDIA is explicit.
        expect(["MEDIA", undefined]).toContain(fields.messageType); sent.push(fields);
        if (stallSend === fields.messageId) {
          // This attempt reached the gateway and its answer never came back, so
          // the row stays durable while the client keeps its exact identity.
          stallSend = null;
          return new Promise<Response>(() => undefined);
        }
        mail.push({ accountId: account, deviceId: DEVICE, mailboxId: id(400), position: ++mailPosition,
          event: { kind: "TEXT", eventId: id(300),
          sequence: 1, message: { id: fields.messageId as string, conversationId: fields.conversationId as string,
            authorId: account, recipientId: fields.recipientId as string, body: fields.body as string } } });
        return Response.json(fields.messageId);
      }
      if (action === "SYNC") return Response.json(mail);
      throw new Error(`unexpected action ${action}`);
    }
    const key = request.headers.get("x-attachment-id")!;
    if (request.method === "GET") {
      requestLog.push(`GET:${key}`); lastGetSignal = init!.signal!;
      if (deliveryGate) { entered.resolve(); await deliveryGate.promise; }
      if (downloadStatus !== 200) return new Response(null, { status: downloadStatus });
      return new Response(remote.get(key)!.bytes.slice(0), { headers: { "content-type": "image/png" } });
    }
    requestLog.push(`POST:${key}`);
    if (uploadFails) return new Response(null, { status: 503 });
    const owner = [...boundary.handles].reverse().find((handle) => handle.scope.accountId === account)!;
    const row = (await owner.history.listMedia(CONV)).find((m) => m.id === key)!;
    expect((await owner.history.getMessage(row.messageId))?.server).toBeDefined();
    remote.set(key, { metadata: { ...row, expiresAt: Date.now() + 60_000 }, bytes: await request.arrayBuffer() });
    return Response.json({ attachmentId: key, sha256: row.sha256, mime: row.mime,
      bytes: row.byteSize, width: row.width, height: row.height, durationMs: row.durationMs });
  };
  fixtureNetwork = network;
  const config = { url: boundary.url, key: "sb_publishable_synthetic_runtime" };
  boundary.sdk = createClient(config.url, config.key, { accessToken: async () => `synthetic-${account}`, global: { fetch: network } });
  boundary.raw = createSupabaseFunctionFetch(config, { getSession: async () => ({ data: {
    session: { user: { id: account }, access_token: `synthetic-${account}` } }, error: null }) }, network);
  const realRuntime = await import("./runtime");
  // Existing fixtures now explicitly supply a synthetic Auth session. All actual
  // runtime/session/signer/SDK/storage code still executes (network only is fake).
  runtime = { ...realRuntime, setMessagingAccount: (next, session = id(11)) => {
    authSession = session; realRuntime.setMessagingAccount(next, session);
  } };
});
afterEach(async () => {
  runtime.clearMessagingRuntime(); deliveryGate?.resolve(); mutationGate?.resolve(); rangeGate?.resolve(); enrollmentGate?.resolve();
  receiptGate?.resolve(); stateSyncGate?.resolve(); viewsGate?.resolve();
  await Promise.all(boundary.handles.map((handle) => handle.close()));
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe("Auth session lifetime within the same account",()=>{
  it("executes production foreground discovery through the enrolled SDK and cached empty conversation",async()=>{
    runtime.setMessagingAccount(A,id(11));await waitForState(s=>s.status==="ready");
    await vi.waitFor(()=>expect(peerCalls).toContainEqual({action:"DISCOVER",args:{conversationId:CONV}}),{timeout:5500});
    expect(peerCalls[0]).toEqual({action:"PENDING",args:{}});
    expect(enrollmentCalls).toEqual(["challenge","commit"]);
    expect(await boundary.handles[0]!.history.listMessages(CONV)).toEqual([]);
  });
  /**
   * A burst from this account's other installation never enters this device's
   * mailbox, so its positions stay UNAVAILABLE for the life of the conversation.
   * Re-asking the peer layer on that unchanged condition restarted its exchange
   * from every fast pass, which one idle tab turned into a PENDING about once a
   * second for as long as it stayed open. Only new evidence may buy a look, and
   * the owner's own per-conversation floor bounds how often even that can happen.
   */
  it("does not re-ask the peer layer for bodies that stay missing", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    // The mailbox carries none of the prefix: every position is an honest
    // UNAVAILABLE record, exactly the shape a permanent burst leaves behind.
    headPosition = 3;
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    const history = boundary.handles.at(-1)!.history;
    expect((await history.listConversationUnavailable(CONV)).length).toBeGreaterThan(0);
    // The record itself is new evidence, so the first wake does look.
    peerCalls.length = 0;
    await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7801) });
    // The hint's own pass buys the look; asking for an explicit pass here would
    // merge a full ticket into the same slot and upgrade the queue to a mode that
    // never asks the peer layer at all.
    await vi.waitFor(() => expect(peerCalls.some((call) => call.action === "DISCOVER")).toBe(true), { timeout: 10_000 });
    peerCalls.length = 0;
    // Five more wakes name the same thread while the missing set, its newest
    // position and the head all stay the same. The owner's 20 s floor is no
    // longer what refuses them: the clock moves past it between every wake, so
    // only the unchanged evidence stands between a wake and a look.
    const quietTick = vi.spyOn(history, "listConversations").mockResolvedValue([]);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (let pass = 0; pass < 5; pass++) {
        vi.setSystemTime(Date.now() + 21_000);
        await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7810 + pass) });
        // Real timers still pace the wakes; only the wall clock jumps.
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
      }
      // Let a ticket coalesced behind the last pass finish before counting.
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    } finally {
      vi.useRealTimers();
      quietTick.mockRestore();
    }
    // No discovery was bought by the unchanged records. Removing the evidence
    // gate while leaving this clock would admit a look here, which is exactly
    // what the floor alone cannot catch.
    expect(peerCalls.filter((call) => call.action === "DISCOVER")).toEqual([]);
    detach();
  });
  it("buys exactly one look when the evidence changes after the floor", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    headPosition = 3;
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    const history = boundary.handles.at(-1)!.history;
    peerCalls.length = 0;
    await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7820) });
    await vi.waitFor(() => expect(peerCalls.some((call) => call.action === "DISCOVER")).toBe(true), { timeout: 10_000 });
    // Let that look's own follow-up window close, so this request is not merely
    // queued behind it and the floor is measured from the look it names.
    await new Promise<void>((resolve) => setTimeout(resolve, 2_000));
    peerCalls.length = 0;
    const quietTick = vi.spyOn(history, "listConversations").mockResolvedValue([]);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 21_000);
      // The head advanced, so even the same missing positions are new evidence.
      headRevision = 2;
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7821) });
      // Past the floor, that changed evidence buys the one look it describes.
      // Only the wall clock is faked, so this poll is still paced in real time.
      for (let attempt = 0; attempt < 60 && !peerCalls.some((call) => call.action === "DISCOVER"); attempt++) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      expect(peerCalls.filter((call) => call.action === "DISCOVER")).toHaveLength(1);
      peerCalls.length = 0;
      // The same evidence again buys nothing, even another floor later.
      vi.setSystemTime(Date.now() + 21_000);
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7822) });
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
      expect(peerCalls.filter((call) => call.action === "DISCOVER")).toEqual([]);
    } finally {
      vi.useRealTimers();
      quietTick.mockRestore();
    }
    detach();
  });
  /**
   * The floor and the evidence gate are two separate memories. A look the floor
   * refused must not also claim the evidence, or the conversation would have to
   * change again before the window it is genuinely waiting on ever opens.
   */
  it("leaves the evidence unclaimed when the floor refuses a look", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    headPosition = 3;
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    const history = boundary.handles.at(-1)!.history;
    peerCalls.length = 0;
    await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7830) });
    await vi.waitFor(() => expect(peerCalls.some((call) => call.action === "DISCOVER")).toBe(true), { timeout: 10_000 });
    // Let that look's own follow-up window close; only its floor still applies.
    await new Promise<void>((resolve) => setTimeout(resolve, 2_000));
    peerCalls.length = 0;
    const quietTick = vi.spyOn(history, "listConversations").mockResolvedValue([]);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // New evidence arrives while the floor is still closed. The window, not the
      // evidence, is what refuses this request.
      vi.setSystemTime(Date.now() + 4_000);
      headRevision = 2;
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7831) });
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      expect(peerCalls.filter((call) => call.action === "DISCOVER")).toEqual([]);
      // The refusal bought nothing, so it must also have remembered nothing: the
      // same evidence buys its look once the window opens.
      vi.setSystemTime(Date.now() + 18_000);
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7832) });
      for (let attempt = 0; attempt < 60 && !peerCalls.some((call) => call.action === "DISCOVER"); attempt++) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      expect(peerCalls.filter((call) => call.action === "DISCOVER")).toHaveLength(1);
      // Admitted, that evidence is now the gate's: it buys nothing again.
      peerCalls.length = 0;
      vi.setSystemTime(Date.now() + 21_000);
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7833) });
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      expect(peerCalls.filter((call) => call.action === "DISCOVER")).toEqual([]);
    } finally {
      vi.useRealTimers();
      quietTick.mockRestore();
    }
    detach();
  });
  it("lets push join the latest same-session lifetime across StrictMode cleanup/setup", async () => {
    const shared = runtime.ensureMessagingDevice(A, id(11));
    runtime.clearMessagingRuntime();
    runtime.setMessagingAccount(A, id(11));
    await expect(shared).resolves.toBeUndefined();
    await waitForState(s => s.status === "ready");
    expect(boundary.handles).toHaveLength(1);
  });
  it("signs and enrolls before REGISTER/history RPC and lets push join the same owner", async () => {
    enrollmentGate = deferred();
    runtime.setMessagingAccount(A, id(11));
    await vi.waitFor(() => expect(enrollmentCalls).toEqual(["challenge", "commit"]));
    expect(requestLog).toEqual([]);
    const shared = runtime.ensureMessagingDevice(A, id(11));
    enrollmentGate.resolve(); await shared;
    await waitForState(s => s.status === "ready");
    expect(enrollmentCalls).toEqual(["challenge", "commit"]);
    expect(boundary.handles).toHaveLength(1);
    expect(requestLog[0]).toBe("REGISTER");
  });
  /**
   * The inbox handler writes the arrival before its identity guard; the runtime
   * is the routing decision that says what happened to it next. Both the record
   * and the stamp run inside the hint's own call, so this test never waits on a
   * pass or a timer to read the route.
   */
  it("stamps a routed hint's arrival with the lane it was given", async () => {
    const latency = await import("./latency");
    runtime.setMessagingAccount(A, id(11));
    await waitForState((state) => state.status === "ready");
    expect(runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV]).toBeDefined();

    // Exactly what the private inbox handler writes before dispatching.
    latency.recordHintArrival(CONV, "joined");
    await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7801) });
    expect(latency.recentHintArrivals().at(-1)?.route).toBe("direct");

    // A hint naming no conversation this account knows falls through to the
    // account-wide lane.
    latency.recordHintArrival(null, "joined");
    await emitChatHint({ accountId: A, invalidate: true, messageId: id(7802) });
    expect(latency.recentHintArrivals().at(-1)?.route).toBe("wide");
  });
  it("cancels late enrollment on same-account replacement without sending old REGISTER", async () => {
    enrollmentGate = deferred();
    runtime.setMessagingAccount(A, id(11));
    await vi.waitFor(() => expect(enrollmentCalls).toContain("commit"));
    runtime.setMessagingAccount(A, id(12));
    enrollmentGate.resolve(); enrollmentGate = null;
    await waitForState(s => s.status === "ready");
    expect(enrollmentCalls).toEqual(["challenge", "commit", "challenge", "commit"]);
    expect(requestLog.filter(x => x === "REGISTER")).toHaveLength(1);
  });
  it("keeps refresh in one owner but replaces the owner synchronously for a new session",async()=>{
    runtime.setMessagingAccount(A,id(11)); await waitForState(s=>s.status==="ready");
    const prior=boundary.handles[0]!;
    runtime.setMessagingAccount(A,id(11)); expect(boundary.handles).toHaveLength(1);
    runtime.setMessagingAccount(A,id(12));
    expect(runtime.getMessagingRuntimeSnapshot()).toMatchObject({accountId:A,status:"opening",conversations:[],currentProjections:null});
    await waitForState(s=>s.status==="ready"); expect(boundary.handles).toHaveLength(2);
    await expect(prior.history.listConversations()).rejects.toThrow();
  });
  it("closes Chat when the SDK has no usable session without discarding durable history",async()=>{
    runtime.setMessagingAccount(A,id(11)); await waitForState(s=>s.status==="ready");
    runtime.setMessagingAccount(A,null);
    expect(runtime.getMessagingRuntimeSnapshot()).toMatchObject({accountId:null,status:"closed"});
    runtime.setMessagingAccount(A,id(12)); await waitForState(s=>s.status==="ready");
    expect(boundary.handles).toHaveLength(2);
  });
  it("aborts an old same-account media request before admitting the replacement owner",async()=>{
    runtime.setMessagingAccount(A,id(11)); await waitForState(s=>s.status==="ready");
    const inbound=await mediaFixture(id(202),id(102),{direction:"IN",expiresAt:Date.now()+60_000});
    remote.set(id(202),inbound);
    await boundary.handles[0]!.history.persistInbound({accountId:A,deviceId:DEVICE,mailboxId:id(402),event:{kind:"TEXT",eventId:id(302),sequence:2,
      message:{id:id(102),conversationId:CONV,authorId:B,recipientId:A,body:""}}});
    deliveryGate=deferred(); const prior=runtime.refreshMessaging(A); await entered.promise;
    runtime.setMessagingAccount(A,id(12)); expect(lastGetSignal?.aborted).toBe(true);
    deliveryGate.resolve(); await prior; await waitForState(s=>s.status==="ready");
    expect(boundary.handles).toHaveLength(2);
  });
});

describe("active conversation canonical catch-up", () => {
  it("deduplicates durable thread reads and reopens from a synchronous account-fenced cache", async () => {
    runtime.setMessagingAccount(A); await waitForState(s => s.status === "ready");
    const history = boundary.handles.at(-1)!.history;
    await history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(900), event: {
      kind: "TEXT", eventId: id(901), sequence: 1,
      message: { id: id(902), conversationId: CONV, authorId: B, recipientId: A, body: "cached body" },
    } });
    const reads = vi.spyOn(history, "listMessages");
    const [first, second] = await Promise.all([runtime.readMessagingThreadState(A, CONV), runtime.readMessagingThreadState(A, CONV)]);
    expect(first).toBe(second); expect(reads).toHaveBeenCalledTimes(1);
    expect(runtime.getCachedMessagingThreadState(A, CONV)).toBe(first);
    await runtime.readMessagingThreadState(A, CONV); expect(reads).toHaveBeenCalledTimes(1);
    await history.applyStateChange({ accountId: A, deviceId: DEVICE, change: { kind: "DELETE_FOR_ME",
      eventId: id(903), sequence: 1, conversationId: CONV, occurredAt: 10,
      messageId: id(902), messageSequence: 1, authorId: B, recipientId: A } });
    await runtime.refreshMessaging(A);
    expect(runtime.getCachedMessagingThreadState(A, CONV)?.messages.some(m => m.id === id(902))).toBe(false);
    runtime.clearMessagingRuntime();
    expect(runtime.getCachedMessagingThreadState(A, CONV)).toBeNull();
    expect(runtime.getCachedMessagingThreadState(B, CONV)).toBeNull();
  });
  it("exposes durable local history before enrollment finishes, without live authority", async () => {
    enrollmentGate = deferred(); runtime.setMessagingAccount(A);
    await vi.waitFor(() => expect(enrollmentCalls).toContain("commit"));
    expect(runtime.getMessagingRuntimeSnapshot()).toMatchObject({ localReady: true, currentProjections: null });
    await expect(runtime.readMessagingThreadState(A, CONV)).resolves.toMatchObject({ messages: [] });
    enrollmentGate.resolve();
    await waitForState(s => s.status === "ready");
  });
  it("does not let one overlapping backup import release another import's restore hold", async () => {
    runtime.setMessagingAccount(A); await waitForState(s => s.status === "ready");
    const history = boundary.handles.at(-1)!.history, original = history.importSnapshot;
    const firstEntered = deferred(), secondEntered = deferred(), firstRelease = deferred(), secondRelease = deferred();
    let calls = 0;
    vi.spyOn(history, "importSnapshot").mockImplementation(async snapshot => {
      const first = calls++ === 0;
      (first ? firstEntered : secondEntered).resolve();
      await (first ? firstRelease : secondRelease).promise;
      return original(snapshot);
    });
    const snapshot = { conversations: [{ id: CONV, lastSequence: 11, createdAt: 0, updatedAt: 0 }],
      messages: Array.from({ length: 11 }, (_, i) => ({ id: id(900 + i), conversationId: CONV, authorId: B, recipientId: A,
        messageType: "TEXT" as const, body: "restored", serverEventId: id(900 + i), serverSequence: i + 1, unsentAt: null, createdAt: 0 })),
      tombstones: [], deletedForMe: [], clears: [] };
    const first = runtime.importMessagingSnapshot(A, snapshot); await firstEntered.promise;
    const second = runtime.importMessagingSnapshot(A, snapshot); await secondEntered.promise;
    firstRelease.resolve(); await first;
    expect(runtime.getMessagingRuntimeSnapshot().restoration).toMatchObject({ source: "backup", missing: 11 });
    secondRelease.resolve(); await second;
    expect(runtime.getMessagingRuntimeSnapshot().restoration).toBeNull();
  });
  it("holds a backup import with more than ten missing messages until its durable commit and releases on failure", async () => {
    runtime.setMessagingAccount(A); await waitForState(s => s.status === "ready");
    const handle = boundary.handles.at(-1)!, entered = deferred(), release = deferred();
    const original = handle.history.importSnapshot;
    vi.spyOn(handle.history, "importSnapshot").mockImplementation(async snapshot => {
      entered.resolve(); await release.promise; return original(snapshot);
    });
    const snapshot = { conversations: [{ id: CONV, lastSequence: 11, createdAt: 0, updatedAt: 0 }],
      messages: Array.from({ length: 11 }, (_, i) => ({ id: id(800 + i), conversationId: CONV, authorId: B, recipientId: A,
        messageType: "TEXT" as const, body: "restored", serverEventId: id(800 + i), serverSequence: i + 1, unsentAt: null, createdAt: 0 })),
      tombstones: [], deletedForMe: [], clears: [] };
    const importing = runtime.importMessagingSnapshot(A, snapshot); await entered.promise;
    expect(runtime.getMessagingRuntimeSnapshot().restoration).toMatchObject({ source: "backup", missing: 11 });
    release.resolve(); await importing;
    expect(runtime.getMessagingRuntimeSnapshot().restoration).toBeNull();
    expect((await handle.history.listMessages(CONV))).toHaveLength(11);
    vi.spyOn(handle.history, "importSnapshot").mockRejectedValue(new Error("storage failed"));
    await expect(runtime.importMessagingSnapshot(A, snapshot)).rejects.toThrow("storage failed");
    expect(runtime.getMessagingRuntimeSnapshot().restoration).toBeNull();
  });
  it("announces a large initial history replay before writing its first page", async () => {
    runtime.setMessagingAccount(A); await waitForState(s => s.status === "ready");
    headPosition = 11; rangeGate = deferred();
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState(s => s.threadSync?.mode === "blocking");
    expect(runtime.getMessagingRuntimeSnapshot().threadSync).toMatchObject({ missing: 11, reason: "unknown" });
    // The gate raises the runtime's one restore lease, so the sheet is up for
    // this replay; the prefix commit clears it, not the later ready frame.
    expect(runtime.getMessagingRuntimeSnapshot().restoration).toMatchObject({ source: "history", missing: 11 });
    rangeGate.resolve(); await waitForState(s => s.threadSync?.mode === "ready");
    expect(runtime.getMessagingRuntimeSnapshot().restoration).toBeNull();
    detach();
  });
  it("drains the mailbox before the open thread's first head read", async () => {
    runtime.setMessagingAccount(A); await waitForState(s => s.status === "ready");
    // Let the mount pass retire, so only the pass below is measured.
    await runtime.refreshMessaging(A);
    // Twenty bodies that arrived while this device was not running. They are in
    // the mailbox, not in the conversation prefix the reconcile pages.
    for (let position = 1; position <= 20; position++) mail.push({
      accountId: A, deviceId: DEVICE, mailboxId: id(600 + position), position,
      event: { kind: "TEXT", eventId: id(1600 + position), sequence: position,
        message: { id: id(1600 + position), conversationId: CONV, authorId: B, recipientId: A, body: `missed ${position}` } },
    });
    mailPosition = 20;
    // The server's head moved with those publications, so the open thread's own
    // reconcile is a twenty-position replay that the drained rows already cover.
    headPosition = 20;
    requestLog.length = 0;
    const restored: string[] = [];
    const stop = runtime.subscribeMessagingRuntime(() => {
      const restoration = runtime.getMessagingRuntimeSnapshot().restoration;
      if (restoration) restored.push(`${restoration.source}:${restoration.missing}`);
    });
    const detach = runtime.watchMessagingThread(A, CONV);
    try {
      await waitForState(s => s.threadSync?.mode === "ready");
      // The drain runs before the head the open thread's reconcile reads, so the
      // frame the reader gets already carries those bodies.
      const drain = requestLog.indexOf("SYNC"), head = requestLog.indexOf("HEAD");
      expect(drain).toBeGreaterThanOrEqual(0);
      expect(drain).toBeLessThan(head);
      expect(restored).toContain("history:20");
      expect(runtime.getMessagingRuntimeSnapshot().restoration).toBeNull();
      // The drain made the row durable before that first head, not after it.
      expect(await boundary.handles.at(-1)!.history.getMessage(id(1620))).not.toBeNull();
    } finally { stop(); detach(); }
  });
  /**
   * The steady state is a ready gate. A mailbox drain on that state used to end
   * its lease by reading that pre-reconcile ready gate, then the reconcile's own
   * blocking gate raised it again in the same pass: the sheet closed and
   * reopened. The drain now hands the lease to the read this pass still owes.
   */
  it("keeps one restore lease across a mid-pass drain and the same pass's blocking prefix", async () => {
    runtime.setMessagingAccount(A); await waitForState(s => s.status === "ready");
    requestLog.length = 0;
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState(s => s.threadSync?.mode === "ready");
    // Let the opening pass retire; its delivery probe is its last request.
    await vi.waitFor(() => expect(requestLog).toContain("delivery"), { timeout: 3000 });
    await waitForState(s => s.status === "ready" && !!s.currentProjections);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The defect's precondition: the open thread already published a ready gate.
    expect(runtime.getMessagingRuntimeSnapshot().threadSync).toMatchObject({ conversationId: CONV, mode: "ready" });
    // Move both the mailbox and the head by twenty, so the drain has work and the
    // read this same pass owes is a real blocking replay.
    for (let position = 1; position <= 20; position++) mail.push({
      accountId: A, deviceId: DEVICE, mailboxId: id(700 + position), position,
      event: { kind: "TEXT", eventId: id(1700 + position), sequence: position,
        message: { id: id(1700 + position), conversationId: CONV, authorId: B, recipientId: A, body: `late ${position}` } },
    });
    mailPosition = 20; headPosition = 20;
    // Record every distinct restoration value the store publishes in the window.
    const transitions: Array<{ source: string; missing: number } | null> = [];
    let last: string | null = null;
    const stop = runtime.subscribeMessagingRuntime(() => {
      const restoration = runtime.getMessagingRuntimeSnapshot().restoration ?? null;
      const key = restoration ? `${restoration.source}:${restoration.missing}` : null;
      if (key !== last) { last = key; transitions.push(restoration); }
    });
    try {
      await runtime.refreshMessaging(A);
      // If this refresh joined a pass that was still settling, its full follow-up
      // is the one that drains and commits. Wait for that commit so the window is
      // measured whole, not only up to the first half of it.
      await vi.waitFor(async () =>
        expect((await boundary.handles.at(-1)!.history.getConversationCheckpoint(CONV))?.position).toBe(20),
        { timeout: 3000 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      // One raise and one clear, and the clear comes last: no null between two
      // raises inside this pass.
      expect(transitions.filter((value) => value !== null)).toHaveLength(1);
      expect(transitions.filter((value) => value === null)).toHaveLength(1);
      expect(transitions.slice(0, -1)).not.toContain(null);
      expect(transitions[0]).toMatchObject({ source: "history", missing: 20 });
      expect(transitions.at(-1)).toBeNull();
      // The lease is gone only because the pass settled the replay, not because
      // it dropped the sheet before the blocking gate.
      expect(runtime.getMessagingRuntimeSnapshot().restoration).toBeNull();
      expect(runtime.getMessagingRuntimeSnapshot().threadSync?.mode).toBe("ready");
    } finally { stop(); detach(); }
  });
  it.each([[10, "soft"], [11, "blocking"]] as const)("checks an open thread then gates %i unseen events on reconnect as %s", async (gap, mode) => {
    runtime.setMessagingAccount(A); await waitForState(s => s.status === "ready");
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState(s => s.threadSync?.mode === "ready");
    const handle = boundary.handles.at(-1)!;
    expect((await handle.history.getConversationCheckpoint(CONV))?.position).toBe(0);
    headPosition = gap; rangeGate = deferred();
    window.dispatchEvent(new Event("focus"));
    await waitForState(s => s.threadSync?.mode === mode);
    expect(runtime.getMessagingRuntimeSnapshot().threadSync).toMatchObject({ conversationId: CONV, missing: gap });
    expect((await handle.history.getConversationCheckpoint(CONV))?.position).toBe(0);
    rangeGate.resolve();
    await waitForState(s => s.threadSync?.mode === "ready");
    expect((await handle.history.getConversationCheckpoint(CONV))?.position).toBe(gap);
    detach(); expect(runtime.getMessagingRuntimeSnapshot().threadSync).toBeNull();
  });
  it("hard-updates a zero-gap authority change and ignores a late result after thread close", async () => {
    runtime.setMessagingAccount(A); await waitForState(s => s.status === "ready");
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState(s => s.threadSync?.mode === "ready");
    headRevision++; rangeGate = deferred(); window.dispatchEvent(new Event("online"));
    await waitForState(s => s.threadSync?.mode === "blocking");
    detach(); rangeGate.resolve();
    await runtime.refreshMessaging(A);
    expect(runtime.getMessagingRuntimeSnapshot().threadSync).toBeNull();
  });
  it("never publishes an older ready gate after a newer reconnect invalidates its authority", async () => {
    runtime.setMessagingAccount(A); await waitForState(s => s.status === "ready");
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState(s => s.threadSync?.mode === "ready");
    headPosition = 11; rangeGate = deferred(); rangeEntered = deferred(); const oldRange = rangeGate;
    window.dispatchEvent(new Event("focus"));
    await waitForState(s => s.threadSync?.mode === "blocking");
    await rangeEntered.promise;
    const modes: string[] = [];
    const unsubscribe = runtime.subscribeMessagingRuntime(() => {
      const mode = runtime.getMessagingRuntimeSnapshot().threadSync?.mode; if (mode) modes.push(mode);
    });
    try {
      headRevision++; rangeGate = deferred();
      window.dispatchEvent(new Event("online"));
      oldRange.resolve();
      await waitForState(s => s.threadSync?.mode === "blocking");
      expect(modes).not.toContain("ready");
      rangeGate.resolve(); await waitForState(s => s.threadSync?.mode === "ready");
    } finally { oldRange.resolve(); rangeGate?.resolve(); unsubscribe(); detach(); }
  });
  it("keeps failed catch-up gated and retries without losing cached history", async () => {
    runtime.setMessagingAccount(A); await waitForState(s => s.status === "ready");
    const handle = boundary.handles.at(-1)!;
    await handle.history.enqueueOutgoing({ id: id(900), conversationId: CONV, authorId: A, recipientId: B, body: "Cached draft" });
    // Do not dispatch this deliberately unclassified row; cached content survives.
    online = false;
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState(s => s.threadSync?.mode === "error");
    expect((await handle.history.getMessage(id(900)))?.body).toBe("Cached draft");
    online = true; await runtime.refreshMessaging(A);
    await waitForState(s => s.threadSync?.mode === "ready");
    detach();
  });
});

describe("production messaging mute owner", () => {
  it("sets the explicit own preference via the real SDK and refreshes live and durable own state", async () => {
    runtime.setMessagingAccount(A); await waitForState(s => s.status === "ready" && !!s.currentProjections);
    await runtime.setMessagingMuted(A, CONV, true);
    await waitForState(s => s.currentProjections?.[CONV]?.ownMuted === true);
    expect(runtime.getMessagingRuntimeSnapshot().conversations[0]?.cachedProjection?.ownMuted).toBe(true);
    expect(sent).toEqual([]);
    await runtime.setMessagingMuted(A, CONV, false);
    await waitForState(s => s.currentProjections?.[CONV]?.ownMuted === false);
    expect(requestLog.filter(s => s === "MUTE")).toHaveLength(2);
  });
  it("rejects offline, foreign-account and unknown-conversation mutations without optimistic cached state", async () => {
    runtime.setMessagingAccount(A); await waitForState(s => s.status === "ready" && !!s.currentProjections);
    await expect(runtime.setMessagingMuted(B, CONV, true)).rejects.toThrow();
    await expect(runtime.setMessagingMuted(A, id(999), true)).rejects.toThrow();
    online = false; window.dispatchEvent(new Event("offline"));
    await expect(runtime.setMessagingMuted(A, CONV, true)).rejects.toThrow();
    expect(requestLog).not.toContain("MUTE");
    expect(runtime.getMessagingRuntimeSnapshot().conversations[0]?.cachedProjection?.ownMuted).toBe(false);
  });
  it("reports setter failure and refetches unchanged own state rather than claiming muted", async () => {
    runtime.setMessagingAccount(A); await waitForState(s => s.status === "ready" && !!s.currentProjections);
    muteFails = true;
    await expect(runtime.setMessagingMuted(A, CONV, true)).rejects.toThrow();
    await waitForState(s => s.status === "ready" && !!s.currentProjections);
    expect(runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV]?.ownMuted).toBe(false);
  });
  it("invalidates pending authority and refuses a late mute completion after account replacement", async () => {
    runtime.setMessagingAccount(A); await waitForState(s => s.status === "ready" && !!s.currentProjections);
    mutationGate = deferred();
    const work = runtime.setMessagingMuted(A, CONV, true);
    const rejected = expect(work).rejects.toThrow();
    await mutationEntered.promise;
    // A mute is an in-place preference, not a revocation: the pane keeps its
    // last accepted projection (as a fresh copy, so reads captured before the
    // request stay fenced) while the server answers. Only the account
    // replacement below clears it.
    expect(runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV]?.ownMuted).toBe(false);
    expect(runtime.getMessagingRuntimeSnapshot().displayProjections?.[CONV]).toBeTruthy();
    account = B; runtime.setMessagingAccount(B); mutationGate.resolve();
    await rejected;
    await waitForState(s => s.accountId === B && s.status === "ready");
    expect(boundary.handles.at(-1)?.scope.accountId).toBe(B);
    await waitForState(s => !!s.currentProjections);
    expect(runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV]?.ownMuted).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe("production messaging media owner", () => {
  it("vetoes passive interruptions while background media sync owns a transfer", async () => {
    const { appActivityBusy } = await import("../appActivity");
    runtime.setMessagingAccount(A); await waitForState(state => state.status === "ready");
    const inbound = await mediaFixture(id(202), id(102), { direction: "IN", expiresAt: Date.now() + 60_000 });
    remote.set(id(202), inbound);
    await boundary.handles[0]!.history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(402),
      event: { kind: "TEXT", eventId: id(302), sequence: 2,
        message: { id: id(102), conversationId: CONV, authorId: B, recipientId: A, body: "" } } });
    deliveryGate = deferred(); const refresh = runtime.refreshMessaging(A);
    await entered.promise;
    const busyDuring = appActivityBusy();
    deliveryGate.resolve(); await refresh;
    expect(busyDuring).toBe(true);
    expect(appActivityBusy()).toBe(false);
  });
  async function seedUnknown() {
    const history = boundary.handles[0]!.history;
    await history.enqueueOutgoing({ id: id(101), conversationId: CONV, authorId: A, recipientId: B, body: "Older caption" });
    const request = indexedDB.open(`norfold-human-history-v1:${A}:${DEVICE}`);
    const db = await new Promise<IDBDatabase>((resolve, reject) => { request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("messages", "readwrite"), store = tx.objectStore("messages"), read = store.get(id(101));
      read.onsuccess = () => { const legacy = { ...read.result }; delete legacy.messageType; store.put(legacy); };
      tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error);
    }); db.close();
  }
  it("recovers only an explicitly selected unknown queued message, preserving its identity and caption", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    await seedUnknown();
    await runtime.recoverMessagingText(A, CONV, id(101));
    expect((await boundary.handles[0]!.history.getMessage(id(101)))?.messageType).toBe("TEXT");
    await runtime.refreshMessaging(A);
    // A coalesced wake returns the existing pass; wait for the follow-up that
    // actually sends the re-admitted row, not an earlier ready snapshot.
    await waitForState((state) => state.status === "ready" && sent.length === 1).catch(async (error: Error) => {
      throw new Error(`${error.message}: ${JSON.stringify({ requests: requestLog, state: runtime.getMessagingRuntimeSnapshot(), thread: await runtime.readMessagingThreadState(A, CONV) })}`);
    });
    expect(sent).toEqual([{ conversationId: CONV, recipientId: B, messageId: id(101), body: "Older caption", createdAt: expect.any(Number),
      expectedHead: { accountId: A, conversationId: CONV, streamId: "fixture-stream", epoch: "fixture-epoch",
        revision: 1, position: 0, messageHead: 0, stateHead: 0, serverTime: 1_000 } }]);
    expect((await runtime.readMessagingThreadState(A, CONV)).outbox).toEqual([]);
  });
  it("does not recover a message from another conversation or inactive account", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    await seedUnknown();
    await expect(runtime.recoverMessagingText(A, id(999), id(101))).rejects.toThrow();
    await expect(runtime.recoverMessagingText(B, CONV, id(101))).rejects.toThrow();
    expect(sent).toEqual([]);
    expect((await runtime.readMessagingThreadState(A, CONV)).outbox[0]?.status).toBe("NEEDS_REVIEW");
  });
  it("does not re-admit a reviewed message once an authoritative echo has already resolved it", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    await seedUnknown();
    await boundary.handles[0]!.history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(401),
      event: { kind: "TEXT", eventId: id(301), sequence: 1, message: { id: id(101), conversationId: CONV,
        authorId: A, recipientId: B, body: "Older caption", messageType: "TEXT" } } });
    await expect(runtime.recoverMessagingText(A, CONV, id(101))).rejects.toThrow(/review/);
    expect(sent).toEqual([]);
    expect((await runtime.readMessagingThreadState(A, CONV)).outbox).toEqual([]);
  });
  it("allows deleting an unknown queued message locally without network admission", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    await seedUnknown(); const before = [...requestLog];
    online = false;
    await runtime.removeMessagingMessage(A, CONV, id(101), false);
    expect(await runtime.readMessagingThreadState(A, CONV)).toEqual({ messages: [], media: [], outbox: [] });
    expect(requestLog).toEqual(before); expect(sent).toEqual([]);
  });
  it("purges captured A after switching to B without closing B or starting cleanup network work", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    await boundary.handles[0]!.history.enqueueOutgoing({ id: id(101), conversationId: CONV, authorId: A, recipientId: B, body: "private A" });
    runtime.setMessagingAccount(B); account = B;
    await waitForState((state) => state.accountId === B && state.status === "ready");
    const b = boundary.handles.at(-1)!;
    await b.history.enqueueOutgoing({ id: id(102), conversationId: CONV, authorId: B, recipientId: A, body: "private B" });
    const requests = [...requestLog];
    await runtime.purgeMessagingAccount(A);
    expect(runtime.getMessagingRuntimeSnapshot()).toMatchObject({ accountId: B, status: "ready" });
    expect((await runtime.readMessagingThread(B, CONV)).map((row) => row.body)).toEqual(["private B"]);
    expect(requestLog).toEqual(requests);
    expect(boundary.handles).toHaveLength(2);
    expect(await listPendingMessagingDeletions()).toEqual([]);
    runtime.setMessagingAccount(A); account = A;
    await waitForState((state) => state.accountId === A && state.status === "error");
    expect(boundary.handles).toHaveLength(2);
  });

  it("drains A's already pending platform close before cleanup and leaves replacement B alive", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    const a = boundary.handles[0]!, close = a.close.bind(a), gate = deferred(), closing = deferred();
    vi.spyOn(a, "close").mockImplementation(async () => { closing.resolve(); await gate.promise; await close(); });
    runtime.setMessagingAccount(B); account = B; await closing.promise;
    let purging: Promise<void> | undefined;
    try {
      purging = runtime.purgeMessagingAccount(A);
      // Await independent fence persistence instead of sleeping or assuming a
      // launched purge has already been admitted durably.
      const { beginMessagingAccountDeletion } = await import("./scopedMediaBytes");
      await beginMessagingAccountDeletion(A);
      expect(await listPendingMessagingDeletions()).toEqual([A]);
      expect(boundary.handles).toHaveLength(1);
    } finally { gate.resolve(); }
    await purging;
    await waitForState((state) => state.accountId === B && state.status === "ready");
    expect(await runtime.readMessagingThread(B, CONV)).toEqual([]);
  });

  it("active deletion aborts a pending GET and prevents late byte persistence or ACK", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    const inbound = await mediaFixture(id(202), id(102), { direction: "IN", expiresAt: Date.now() + 60_000 });
    remote.set(id(202), inbound);
    await boundary.handles[0]!.history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(402),
      event: { kind: "TEXT", eventId: id(302), sequence: 2,
        message: { id: id(102), conversationId: CONV, authorId: B, recipientId: A, body: "" } } });
    deliveryGate = deferred(); const refresh = runtime.refreshMessaging(A);
    await entered.promise;
    const purge = runtime.purgeMessagingAccount(A);
    expect(runtime.getMessagingRuntimeSnapshot().accountId).toBeNull();
    expect(lastGetSignal?.aborted).toBe(true);
    await purge;
    deliveryGate.resolve(); await refresh;
    expect(requestLog).not.toContain(`media-ack:${id(202)}`);
    expect(await listPendingMessagingDeletions()).toEqual([]);
  });

  it("cannot restore stale receipt authority while end is pending during an older refresh", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    const inbound = await mediaFixture(id(202), id(102), { direction: "IN", expiresAt: Date.now() + 60_000 });
    remote.set(id(202), inbound);
    await boundary.handles[0]!.history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(402),
      event: { kind: "TEXT", eventId: id(302), sequence: 2,
        message: { id: id(102), conversationId: CONV, authorId: B, recipientId: A, body: "" } } });
    deliveryGate = deferred(); mutationGate = deferred(); const oldRefresh = runtime.refreshMessaging(A);
    await Promise.race([entered.promise, oldRefresh.then(() => { throw new Error("refresh completed without media GET"); })]);
    const ending = runtime.changeMessagingRelationship(A, CONV, "end");
    await mutationEntered.promise; await oldRefresh;
    try { expect(runtime.getMessagingRuntimeSnapshot().currentProjections).toBeNull(); }
    finally { deliveryGate.resolve(); mutationGate.resolve(); await ending; }
  });
  it("opens owned bytes, queues offline, then existing online wake reaches own-device READY", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    online = false;
    const fixture = await mediaFixture(id(201), id(101));
    expect(await runtime.sendMessagingMedia(A, CONV, B, "", fixture.metadata, fixture.bytes)).toBe(id(101));
    await waitForState((state) => state.status === "offline");
    expect((await runtime.readMessagingThreadState(A, CONV)).media[0]?.state).toBe("QUEUED");
    online = true; window.dispatchEvent(new Event("online"));
    await waitForState((state) => state.status === "ready");
    const state = await runtime.readMessagingThreadState(A, CONV);
    expect(state.messages[0]?.body).toBe(""); expect(state.outbox).toEqual([]);
    expect(state.media[0]?.state).toBe("READY");
    expect(await runtime.readMessagingMedia(A, id(201))).toEqual(fixture.bytes);
    expect(requestLog.indexOf("ACK_CONVERSATION")).toBeLessThan(requestLog.indexOf(`POST:${id(201)}`));
    expect(requestLog).toContain(`media-ack:${id(201)}`); expect(requestLog).not.toContain(`GET:${id(201)}`);
  });

  it("quietly retries a failed pass without another focus, click or network event", async () => {
    runtime.setMessagingAccount(A); await waitForState(state => state.status === "ready");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      online = false; await runtime.refreshMessaging(A);
      expect(runtime.getMessagingRuntimeSnapshot().status).toBe("offline");
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      online = true; await vi.advanceTimersByTimeAsync(3_000);
      await waitForState(state => state.status === "ready");
      expect(runtime.getMessagingRuntimeSnapshot().error).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("preserves local media on ordinary logout and same-account reopen", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    const fixture = await mediaFixture(id(201), id(101));
    await runtime.sendMessagingMedia(A, CONV, B, "caption", fixture.metadata, fixture.bytes);
    await runtime.refreshMessaging(A);
    await waitForState((state) => state.status === "ready");
    runtime.clearMessagingRuntime(); runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready");
    expect((await runtime.readMessagingThreadState(A, CONV)).media[0]?.state).toBe("READY");
    expect(await runtime.readMessagingMedia(A, id(201))).toEqual(fixture.bytes);
  });

  it("removes an offline pending photo locally without a remote delete or unsend", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    online = false;
    const fixture = await mediaFixture(id(201), id(101));
    await runtime.sendMessagingMedia(A, CONV, B, "caption", fixture.metadata, fixture.bytes);
    await waitForState((state) => state.status === "offline");
    const requests = [...requestLog];
    await runtime.removeMessagingMessage(A, CONV, id(101), false);
    expect(await runtime.readMessagingThreadState(A, CONV)).toEqual({ messages: [], outbox: [], media: [] });
    expect(await runtime.readMessagingMedia(A, id(201))).toBeNull();
    expect(requestLog).toEqual(requests);
  });

  it("replays the exact stable IDs after durable admission committed but its return was lost", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    online = false;
    const fixture = await mediaFixture(id(201), id(101)), history = boundary.handles[0]!.history;
    const enqueue = history.enqueueOutgoingWithMedia.bind(history);
    vi.spyOn(history, "enqueueOutgoingWithMedia").mockImplementationOnce(async (...args) => {
      await enqueue(...args); throw new Error("synthetic lost completion");
    });
    await expect(runtime.sendMessagingMedia(A, CONV, B, "caption", fixture.metadata, fixture.bytes)).rejects.toThrow(/lost completion/);
    expect(await runtime.sendMessagingMedia(A, CONV, B, "caption", fixture.metadata, fixture.bytes)).toBe(id(101));
    const rows = await runtime.readMessagingThreadState(A, CONV);
    expect(rows.messages.map((row) => row.id)).toEqual([id(101)]);
    expect(rows.outbox.map((row) => row.messageId)).toEqual([id(101)]);
    expect(rows.media.map((row) => row.id)).toEqual([id(201)]);
    expect(await runtime.readMessagingMedia(A, id(201))).toEqual(fixture.bytes);
  });

  it("does not send a removed photo caption as plain text after its upload metadata disappeared", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    online = false;
    const fixture = await mediaFixture(id(201), id(101)), history = boundary.handles[0]!.history;
    await runtime.sendMessagingMedia(A, CONV, B, "private cancelled caption", fixture.metadata, fixture.bytes);
    await waitForState((state) => state.status === "offline");
    const list = history.listMedia.bind(history);
    vi.spyOn(history, "listMedia").mockImplementationOnce(async (...args) => {
      // Outbox has already been claimed. Canonical erasure wins before the
      // session discovers metadata, so it must not downgrade MEDIA to TEXT.
      await history.removeMediaForMessage(id(101));
      return list(...args);
    });
    online = true; await runtime.refreshMessaging(A);
    expect(requestLog).not.toContain("SEND");
    expect(await runtime.readMessagingThreadState(A, CONV)).toEqual({ messages: [], outbox: [], media: [] });
  });

  it("rejects local cancellation if a server echo wins after the session's initial read", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    online = false;
    const fixture = await mediaFixture(id(201), id(101)), history = boundary.handles[0]!.history;
    await runtime.sendMessagingMedia(A, CONV, B, "caption", fixture.metadata, fixture.bytes);
    await waitForState((state) => state.status === "offline");
    const remove = history.removeMediaForMessage.bind(history);
    vi.spyOn(history, "removeMediaForMessage").mockImplementationOnce(async (...args) => {
      await history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(401), event: { kind: "TEXT",
        eventId: id(301), sequence: 1, message: { id: id(101), conversationId: CONV, authorId: A, recipientId: B, body: "caption" } } });
      await remove(...args);
    });
    await expect(runtime.removeMessagingMessage(A, CONV, id(101), false)).rejects.toThrow(/pending/i);
    expect((await runtime.readMessagingThreadState(A, CONV)).messages[0]?.server?.sequence).toBe(1);
    expect(await runtime.readMessagingMedia(A, id(201))).toEqual(fixture.bytes);
    expect(requestLog).not.toContain("DELETE_FOR_ME");
  });

  it("keeps echoed deletion on the remote state-sync path rather than silently applying local-only erasure", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    const fixture = await mediaFixture(id(201), id(101));
    await runtime.sendMessagingMedia(A, CONV, B, "caption", fixture.metadata, fixture.bytes);
    await runtime.refreshMessaging(A); await waitForState((state) => state.status === "ready");
    const start = requestLog.length;
    await runtime.removeMessagingMessage(A, CONV, id(101), false);
    expect(requestLog.slice(start)).toContain("DELETE_FOR_ME");
    expect(requestLog.slice(start)).toContain("STATE_SYNC");
    // This synthetic server has not supplied the deletion state envelope yet.
    // Do not pretend a mutation HTTP result is the durable erasure event.
    expect((await runtime.readMessagingThreadState(A, CONV)).messages[0]?.body).toBe("caption");
  });

  it.each([404, 503])("preserves explicit download HTTP%s outcome through the production runtime", async (status) => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    const fixture = await mediaFixture(id(201), id(101));
    await runtime.sendMessagingMedia(A, CONV, B, "caption", fixture.metadata, fixture.bytes);
    await runtime.refreshMessaging(A); await waitForState((state) => state.status === "ready");
    await boundary.handles[0]!.history.evictMedia(1);
    downloadStatus = status;
    const start = requestLog.length;
    await expect(runtime.downloadMessagingMedia(A, CONV, id(201))).rejects.toMatchObject({ name: status === 404 ? "PhotoUnavailableError" : "Error" });
    expect(await runtime.readMessagingMedia(A, id(201))).toBeNull();
    expect(requestLog.slice(start).filter((entry) => /^(GET:|POST:|media-ack:|delivery$)/.test(entry))).toEqual([`GET:${id(201)}`]);
  });

  it("receives incoming media despite outgoing POST failure", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    const inbound = await mediaFixture(id(202), id(102), { direction: "IN", expiresAt: Date.now() + 60_000 });
    remote.set(id(202), inbound);
    await boundary.handles[0]!.history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(402),
      event: { kind: "TEXT", eventId: id(302), sequence: 2,
        message: { id: id(102), conversationId: CONV, authorId: B, recipientId: A, body: "" } } });
    uploadFails = true;
    const outgoing = await mediaFixture(id(201), id(101));
    await runtime.sendMessagingMedia(A, CONV, B, "", outgoing.metadata, outgoing.bytes);
    await runtime.refreshMessaging(A); await waitForState((state) => state.status === "ready");
    expect((await runtime.readMessagingThreadState(A, CONV)).media.map((row) => row.state)).toEqual(["FAILED", "READY"]);
    expect(runtime.getMessagingRuntimeSnapshot().error).toMatch(/photo/i);
    expect(wakes.filter(wake => wake.messageId === id(101)).every(wake => !wake.committed)).toBe(true);
  });

  it("switches A to B during GET without late A persistence, ACK or B contamination", async () => {
    runtime.setMessagingAccount(A); await waitForState((state) => state.status === "ready");
    const inbound = await mediaFixture(id(202), id(102), { direction: "IN", expiresAt: Date.now() + 60_000 });
    remote.set(id(202), inbound);
    await boundary.handles[0]!.history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(402),
      event: { kind: "TEXT", eventId: id(302), sequence: 2,
        message: { id: id(102), conversationId: CONV, authorId: B, recipientId: A, body: "" } } });
    deliveryGate = deferred(); const pending = runtime.refreshMessaging(A);
    await Promise.race([entered.promise, pending.then(() => { throw new Error("refresh completed without media GET"); })]);
    runtime.setMessagingAccount(B); account = B;
    expect(lastGetSignal?.aborted).toBe(true);
    deliveryGate.resolve(); await pending;
    await waitForState((state) => state.accountId === B && state.status === "ready");
    expect((await runtime.readMessagingThreadState(B, CONV)).media).toEqual([]);
    expect(requestLog).not.toContain(`media-ack:${id(202)}`);
    account = A; runtime.setMessagingAccount(A); remote.clear();
    await waitForState((state) => state.accountId === A && state.status === "ready");
    expect((await runtime.readMessagingThreadState(A, CONV)).media).toEqual([]);
  });
});

describe("foreground fast path", () => {
  it("keeps one admitted text when its local reload fails", async () => {
    runtime.setMessagingAccount(A);
    await waitForState(state => state.status === "ready" && !!state.currentProjections);
    const history = boundary.handles[0]!.history;
    const enqueue = history.enqueueOutgoing.bind(history);
    vi.spyOn(history, "enqueueOutgoing").mockImplementation(async (...args) => {
      await enqueue(...args);
      vi.spyOn(history, "listConversations").mockRejectedValueOnce(new Error("reload failed"));
    });
    const result = await runtime.sendMessagingText(A, CONV, B, "Saved once");
    expect(result).toEqual({ id: expect.any(String), viewStale: true });
    const messages = await history.listMessages(CONV);
    expect(messages.filter(message => message.body === "Saved once")).toHaveLength(1);
    expect(messages.find(message => message.body === "Saved once")?.id).toBe((result as { id: string }).id);
  });
  it("discovers committed incoming photo bytes after a foreground hint without a focus or manual full refresh", async () => {
    runtime.setMessagingAccount(A); await waitForState(state => state.status === "ready" && !!state.currentProjections);
    requestLog.length = 0;
    const inbound = await mediaFixture(id(202), id(102), { direction: "IN", expiresAt: Date.now() + 60_000 });
    remote.set(id(202), inbound);
    mail.push({ accountId: A, deviceId: DEVICE, mailboxId: id(402), position: ++mailPosition,
      event: { kind: "TEXT", eventId: id(302), sequence: 2,
      message: { id: id(102), conversationId: CONV, authorId: B, recipientId: A, body: "Committed caption", messageType: "MEDIA" } } });
    runtime.invalidateMessaging(A);
    await vi.waitFor(async () => {
      const state = await runtime.readMessagingThreadState(A, CONV);
      expect(state.media[0]?.state).toBe("READY");
    });
    expect(await boundary.handles[0]!.history.readMedia(id(202))).toEqual(inbound.bytes);
    expect(requestLog).toContain(`media-ack:${id(202)}`);
  });
  it("kicks the message-scoped photo wake again only after the upload has committed", async () => {
    runtime.setMessagingAccount(A); await waitForState(state => state.status === "ready" && !!state.currentProjections);
    const outgoing = await mediaFixture(id(201), id(101));
    await runtime.sendMessagingMedia(A, CONV, B, "Photo", outgoing.metadata, outgoing.bytes);
    await vi.waitFor(() => expect(wakes.filter(wake => wake.messageId === id(101))).toEqual([
      { messageId: id(101), committed: false }, { messageId: id(101), committed: true },
    ]));
  });
  /** A synthetic conversation-prefix page body the reconcile can apply. */
  const prefixBody = (sequence: number, body: string): MailboxEnvelope => ({
    accountId: A, deviceId: DEVICE, mailboxId: id(450 + sequence),
    event: { kind: "TEXT", eventId: id(1500 + sequence), sequence,
      message: { id: id(1500 + sequence), conversationId: CONV, authorId: B, recipientId: A, body } },
  });
  it("settles an outgoing text in the conversation it names instead of rescanning views", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    requestLog.length = 0;

    await runtime.sendMessagingText(A, CONV, B, "hello");
    // The targeted pass admits the queued row and settles its echo. Wait for
    // that rather than for a publish: the reconcile frame may paint earlier.
    await vi.waitFor(() => expect(sent.map((fields) => fields.body)).toContain("hello"), { timeout: 3000 });
    await vi.waitFor(async () =>
      expect((await runtime.readMessagingThreadState(A, CONV)).outbox).toEqual([]), { timeout: 3000 });

    // The send is admitted, its echo settled, and the durable mailbox cursor raised.
    expect(requestLog).toContain("SEND");
    expect(requestLog).toContain("SYNC");
    expect(requestLog).toContain("ACK_CONVERSATION");
    // The send named a conversation this account already knows, so the fast
    // pass reconciles that thread and skips the whole-account VIEWS scan.
    expect(requestLog).not.toContain("VIEWS");
    expect(requestLog).not.toContain("REGISTER");
    // No attachment upload is attempted by a plain text pass (the chat-wake
    // POST is the message-scoped push hint and is not media work).
    expect(requestLog.filter((entry) => /^POST:[0-9a-f-]{36}$/.test(entry))).toEqual([]);
    // Live receipt authority survives the targeted fast pass.
    expect(runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV]?.mode).toBe("CONNECTED");

    requestLog.length = 0;
    runtime.invalidateMessaging(A);
    // A content-free wake names no conversation, so the existing fallback
    // account-wide fast pass still refreshes the shared projection set.
    await vi.waitFor(() => expect(requestLog).toContain("VIEWS"), { timeout: 3000 });
    await vi.waitFor(() => expect(requestLog).toContain("SYNC"), { timeout: 3000 });
    expect(requestLog).not.toContain("REGISTER");
    expect(runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV]?.mode).toBe("CONNECTED");
  });
  it.each([
    { name: "reconciles the open thread when only a parked send remains", queued: false },
    { name: "lets queued work reconcile and send without touching a parked row", queued: true },
  ])("$name", async ({ queued }) => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    let gateMark = 0;
    const detach = runtime.watchMessagingThread(A, CONV);
    try {
      await waitForState((state) => {
        if (state.threadSync?.mode !== "ready") return false;
        gateMark = requestLog.length;
        return true;
      });
      await vi.waitFor(() => expect(requestLog.slice(gateMark)).toContain("delivery"), { timeout: 3000 });
      const { history } = boundary.handles[0]!;
      const parkedId = id(701), queuedId = id(702);
      const parked = { id: parkedId, conversationId: CONV, authorId: A, recipientId: B, body: "Needs explicit retry" };
      await history.enqueueOutgoing(parked);
      const attempt = await history.claimNextOutgoing();
      expect(attempt?.message.id).toBe(parkedId);
      expect(await history.failOutgoing(attempt!, null)).toBe(true);
      const before = (await history.listOutbox())[0];
      expect(before).toMatchObject({ messageId: parkedId, status: "FAILED", parked: true, attempts: 1 });
      if (queued) await history.enqueueOutgoing({ ...parked, id: queuedId, body: "Still queued" });

      const revision = runtime.getMessagingRuntimeSnapshot().revision;
      requestLog.length = 0;
      // A full refresh resets the gate to checking and would mask the bug.
      runtime.invalidateMessaging(A);
      await waitForState((state) => state.revision > revision && requestLog.includes("SYNC"));

      if (queued) {
        const sendIndex = requestLog.indexOf("SEND");
        expect(sendIndex).toBeGreaterThan(0);
        // The state page and head are issued together, so either can land first.
        expect([...requestLog.slice(0, sendIndex).filter((action) => action === "STATE_SYNC" || action === "HEAD")].sort())
          .toEqual(["HEAD", "STATE_SYNC"]);
        expect(sent.map((args) => args.messageId)).toEqual([queuedId]);
      } else {
        expect(requestLog).toContain("HEAD");
        expect(sent).toEqual([]);
      }
      const thread = await runtime.readMessagingThreadState(A, CONV);
      expect(thread.outbox).toEqual([before]);
      expect(thread.messages).toContainEqual(expect.objectContaining({ id: parkedId, body: parked.body }));
    } finally { detach(); }
  });
  it("meets the open thread once for a queued send instead of reconciling it twice", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    let gateMark = 0;
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => {
      if (state.threadSync?.mode !== "ready") return false;
      // Synchronous at the gate publication, inside the pass that published it.
      gateMark = requestLog.length;
      return true;
    });
    // That pass still owes its own mailbox read and media sweep; its delivery
    // probe is the last call it makes, so counting from here starts settled.
    await vi.waitFor(() => expect(requestLog.slice(gateMark)).toContain("delivery"), { timeout: 3000 });
    requestLog.length = 0;
    await runtime.sendMessagingText(A, CONV, B, "hello");
    await vi.waitFor(() => expect(sent.map((fields) => fields.body)).toContain("hello"), { timeout: 3000 });
    await vi.waitFor(async () =>
      expect((await runtime.readMessagingThreadState(A, CONV)).outbox).toEqual([]), { timeout: 3000 });
    // The submit lane sends first, from the head this device already applied; the
    // pass then reads state for the open thread's gate, reads it once more for its
    // own flush pass, and settles the echo. A lane-less pass put both reads and a
    // HEAD in front of the SEND.
    const afterSubmit = requestLog.filter((entry) => entry !== "delivery");
    expect(afterSubmit[0]).toBe("SEND");
    // The state page and the head are independent reads issued together; the
    // submit lane still sends first and the flush still settles the echo last.
    expect([...afterSubmit.slice(1, 3)].sort()).toEqual(["HEAD", "STATE_SYNC"]);
    expect(afterSubmit.slice(3)).toEqual(["STATE_SYNC", "SYNC", "ACK_CONVERSATION"]);
    expect(runtime.getMessagingRuntimeSnapshot().threadSync).toMatchObject({ conversationId: CONV, mode: "ready" });
    detach();
  });
  it("issues a user submit's SEND before any refresh request", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    // A watched thread is the warm case: the head this device applied is already
    // durable, so not even a HEAD precedes the SEND.
    let gateMark = 0;
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => {
      if (state.threadSync?.mode !== "ready") return false;
      // Synchronous at the gate publication, inside the pass that published it.
      gateMark = requestLog.length;
      return true;
    });
    // That pass still owes its own delivery probe; the mount pass probes too, so
    // measuring from anywhere else would count the wrong pass' tail.
    await vi.waitFor(() => expect(requestLog.slice(gateMark)).toContain("delivery"), { timeout: 3000 });
    requestLog.length = 0;
    await expect(runtime.sendMessagingText(A, CONV, B, "straight to the relay")).resolves.toEqual(expect.any(String));
    // The first request this submit makes is the person's own send: projections,
    // state reads, HEAD and the mailbox all wait until it is settled.
    expect(requestLog.filter((entry) => entry !== "delivery")[0]).toBe("SEND");
    // The head this device applied was enough; nothing read the live head first.
    expect(requestLog.slice(0, requestLog.indexOf("SEND"))).not.toContain("HEAD");
    expect(sent.map((fields) => fields.body)).toEqual(["straight to the relay"]);
    // The ordinary pass still settles the echo afterwards, off the send path.
    await vi.waitFor(async () =>
      expect((await runtime.readMessagingThreadState(A, CONV)).outbox).toEqual([]), { timeout: 3000 });
    expect(requestLog).toContain("SYNC");
    detach();
  });
  it("sends first from a cached session while auth, profile and peer reads are pending", async () => {
    const token = "synthetic-cached-chat-token";
    const storageKey = "runtime-cached-auth";
    const storage = new Map([[storageKey, JSON.stringify({
      access_token: token, refresh_token: "synthetic-refresh-token", token_type: "bearer",
      expires_at: Math.floor(Date.now() / 1000) + 3600, user: { id: A },
    })]]);
    const releaseReads = deferred();
    const pending = new Set<string>();
    const wire: Array<{ path: string; authorization: string | null }> = [];
    let holdPeer = false;
    const sdk = createClient(boundary.url, "sb_publishable_synthetic_runtime", {
      auth: { storageKey, persistSession: true, autoRefreshToken: false, detectSessionInUrl: false,
        storage: { getItem: key => storage.get(key) ?? null,
          setItem: (key, value) => { storage.set(key, value); },
          removeItem: key => { storage.delete(key); } } },
      global: { fetch: async (input, init) => {
        const request = new Request(input, init);
        const path = new URL(request.url).pathname;
        wire.push({ path, authorization: request.headers.get("Authorization") });
        if (path === "/auth/v1/user" || path === "/rest/v1/users") {
          pending.add(path);
          await releaseReads.promise;
          pending.delete(path);
          return Response.json({ id: A });
        }
        if (holdPeer && path === "/rest/v1/rpc/norfold_history_peer") {
          pending.add(path);
          await releaseReads.promise;
          pending.delete(path);
        }
        return fixtureNetwork(request);
      } },
    });
    boundary.sdk = sdk;
    expect((await sdk.auth.getSession()).data.session?.access_token).toBe(token);
    const authRead = sdk.auth.getUser();
    const profileRead = Promise.resolve(sdk.from("users").select("id,username").eq("id", A).single());
    try {
      runtime.setMessagingAccount(A);
      await waitForState((state) => state.status === "ready" && !!state.currentProjections);
      const detach = runtime.watchMessagingThread(A, CONV);
      await waitForState((state) => state.threadSync?.mode === "ready" && !!state.currentProjections);
      const checkpoint = await boundary.handles[0]!.history.getConversationCheckpoint(CONV);
      expect(checkpoint).not.toBeNull();
      detach();
      holdPeer = true;
      await runtime.refreshMessaging(A);
      await vi.waitFor(() => expect([...pending].sort()).toEqual([
        "/auth/v1/user", "/rest/v1/rpc/norfold_history_peer", "/rest/v1/users",
      ]));
      wire.length = 0;
      requestLog.length = 0;
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const before = Date.now(), messageId = id(701);
      const sending = runtime.sendMessagingText(A, CONV, B, "cached session", undefined, undefined, messageId);
      try {
        for (let i = 0; i < 5_000 && !requestLog.length; i++) await new Promise<void>(resolve => setImmediate(resolve));
        expect(wire[0]).toEqual({ path: "/rest/v1/rpc/norfold_chat_exchange", authorization: `Bearer ${token}` });
        expect(requestLog[0]).toBe("SEND");
        expect(sent[0]).toMatchObject({ messageId, expectedHead: checkpoint });
        expect(pending.size).toBe(3);
        expect(Date.now()).toBe(before);
      } finally {
        vi.useRealTimers();
        releaseReads.resolve();
        await sending;
      }
    } finally {
      releaseReads.resolve();
      await Promise.all([authRead, profileRead]);
    }
  });
  it("puts the submit's SEND on the wire while the local publish read is still held", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    // That mount pass still owes its own mailbox read and media sweep.
    await vi.waitFor(() => expect(requestLog).toContain("delivery"), { timeout: 3000 });
    const history = boundary.handles[0]!.history;
    const enqueue = history.enqueueOutgoing.bind(history), list = history.listConversations.bind(history);
    const readHeld = deferred(), releaseRead = deferred();
    vi.spyOn(history, "enqueueOutgoing").mockImplementation(async (...args) => {
      await enqueue(...args);
      // The first view read after this row is durable is the publish it makes.
      vi.spyOn(history, "listConversations").mockImplementationOnce(async () => {
        readHeld.resolve(); await releaseRead.promise; return list();
      });
    });
    const sending = runtime.sendMessagingText(A, CONV, B, "wire first");
    await readHeld.promise;
    // The person's own send is already accepted: it did not queue behind the
    // durable read that only publishes the row for display.
    expect(sent.map((fields) => fields.body)).toEqual(["wire first"]);
    releaseRead.resolve();
    await expect(sending).resolves.toEqual(expect.any(String));
  });
  it("publishes the sender's settlement on the send acknowledgement, not on a later pass", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // That pass still owes its own mailbox read and media sweep; its delivery
    // probe is the last call it makes, so starting from here begins settled.
    await vi.waitFor(() => expect(requestLog).toContain("delivery"), { timeout: 3000 });
    // The screen reads this thread; the same cached frame is what a test reads.
    await runtime.readMessagingThreadState(A, CONV);
    requestLog.length = 0;
    // Every pass that follows the submit is parked before its first state read,
    // so no later pass can be what carries the settled row to the reader.
    stateSyncGate = deferred();
    try {
      await expect(runtime.sendMessagingText(A, CONV, B, "settle on the ack"))
        .resolves.toEqual(expect.any(String));
      // One attempt on the wire: the head this device already applied was
      // enough, so nothing repeated the same message. The parked pass reads
      // state and head together now, but it cannot settle a range, so it is
      // still not what carries the settled row to the reader.
      expect(sent.map((fields) => fields.body)).toEqual(["settle on the ack"]);
      expect(requestLog.filter((action) => action === "SEND")).toHaveLength(1);
      expect(requestLog).not.toContain("CONVERSATION_SYNC");
      // The durable row is settled, and the frame the composer reads says so.
      expect((await runtime.readMessagingThreadState(A, CONV)).outbox)
        .toEqual([expect.objectContaining({ status: "SENDING", accepted: true })]);
      expect(runtime.getCachedMessagingThreadState(A, CONV)?.outbox)
        .toEqual([expect.objectContaining({ status: "SENDING", accepted: true })]);
    } finally { stateSyncGate?.resolve(); stateSyncGate = null; }
    // The pass that was parked still settles the authoritative echo afterwards.
    await vi.waitFor(async () =>
      expect((await runtime.readMessagingThreadState(A, CONV)).outbox).toEqual([]), { timeout: 3000 });
    detach();
  });
  /**
   * The submit's own frame is what stops "Sending…". The account-wide summary
   * read belongs to the conversation list, so it must not stand between an
   * accepted send and the row that shows it: the revision publishes first, and
   * the list follows as its own later frame.
   */
  it("publishes the sender's settled frame before the account-wide summary scan returns", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready" && !!state.currentProjections);
    // Retire the pass the watch started (and anything it queued) so the submit is
    // the only turn that can publish below.
    await runtime.refreshMessaging(A);
    for (let i = 0; i < 50; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    const history = boundary.handles.at(-1)!.history;
    const scans = vi.spyOn(history, "listConversations");
    scans.mockClear();
    const before = runtime.getMessagingRuntimeSnapshot();
    const frames: Array<ReturnType<typeof runtime.getMessagingRuntimeSnapshot>> = [];
    const stop = runtime.subscribeMessagingRuntime(() => frames.push(runtime.getMessagingRuntimeSnapshot()));
    try {
      const messageId = id(721);
      await expect(runtime.sendMessagingText(A, CONV, B, "frame before the scan", undefined, undefined, messageId))
        .resolves.toEqual(expect.any(String));
      // The first publication after the accepted row carries no freshly read
      // conversation list, only the revision: the row's frame went out first and
      // the scan that produces the list is a later frame, or none when nothing
      // moved. A submit that publishes only once that scan returns fails here.
      const frame = frames.find((entry) => entry.revision > before.revision);
      expect(frame).toBeDefined();
      expect(frame!.conversations).toBe(before.conversations);
      expect(sent.map((fields) => fields.body)).toEqual(["frame before the scan"]);
      // The scan still ran on this submit: publishing the frame first did not
      // drop the list the conversation rail is built from.
      expect(scans).toHaveBeenCalled();
      // And the ordinary pass still settles the same identity exactly as before.
      await vi.waitFor(async () =>
        expect((await runtime.readMessagingThreadState(A, CONV)).outbox).toEqual([]), { timeout: 3000 });
      const settled = (await runtime.readMessagingThreadState(A, CONV)).messages
        .find((message) => message.id === messageId);
      expect(settled?.body).toBe("frame before the scan");
      expect(settled?.server).toBeDefined();
    } finally {
      stop();
      detach();
    }
  });
  it("dispatches a submit while a refresh pass is still running", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    // An inbound photo parks the next full pass in its download sweep, so the
    // pass owns the refresh owner for the whole submit below.
    const inbound = await mediaFixture(id(212), id(112), { direction: "IN", expiresAt: Date.now() + 60_000 });
    remote.set(id(212), inbound);
    await boundary.handles[0]!.history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(412),
      event: { kind: "TEXT", eventId: id(312), sequence: 3,
        message: { id: id(112), conversationId: CONV, authorId: B, recipientId: A, body: "", messageType: "MEDIA" } } });
    deliveryGate = deferred();
    const running = runtime.refreshMessaging(A);
    await entered.promise;
    requestLog.length = 0;
    await expect(runtime.sendMessagingText(A, CONV, B, "while parked")).resolves.toEqual(expect.any(String));
    // The row is on the wire while the pass is still parked: the submit was not
    // queued behind it, and nothing was deferred to its follow-up ticket.
    expect(sent.map((fields) => fields.body)).toContain("while parked");
    expect(requestLog).toContain("SEND");
    expect(requestLog).not.toContain("VIEWS");
    deliveryGate.resolve(); deliveryGate = null;
    await running;
    await vi.waitFor(async () =>
      expect((await runtime.readMessagingThreadState(A, CONV)).outbox).toEqual([]), { timeout: 3000 });
  });
  it("issues SEND on a frozen clock while a full refresh waits on VIEWS", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    // Let the mount pass retire first, so the watch below starts its own pass
    // instead of queueing a follow-up behind one that is still unwinding.
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // That pass still owes its mailbox, media and reload work. Its terminal frame
    // is the one that republishes the summaries, so only after it may the refresh
    // below be the sole pass on the wire when the request log is read.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    const checkpoint = await boundary.handles[0]!.history.getConversationCheckpoint(CONV);
    expect(checkpoint).not.toBeNull();

    const heldViews = viewsGate = deferred();
    requestLog.length = 0;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const before = Date.now();
    let refreshed = false;
    const refresh = runtime.refreshMessaging(A).then(() => { refreshed = true; });
    let sending: ReturnType<typeof runtime.sendMessagingText> | undefined;
    try {
      for (let i = 0; i < 5_000 && !requestLog.includes("VIEWS"); i++) {
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      expect(requestLog).toEqual(["REGISTER", "VIEWS"]);
      requestLog.length = 0;
      const messageId = id(713);
      sending = runtime.sendMessagingText(A, CONV, B, "while views are held", undefined, undefined, messageId);
      for (let i = 0; i < 5_000 && !requestLog.length; i++) {
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      expect(requestLog).toEqual(["SEND"]);
      expect(sent[0]).toMatchObject({ messageId, expectedHead: checkpoint });
      expect(refreshed).toBe(false);
      expect(Date.now()).toBe(before);
    } finally {
      detach();
      heldViews.resolve(); viewsGate = null;
      vi.useRealTimers();
      await Promise.all([sending, refresh]);
    }
  });
  it("replays a send queued while offline once the connection returns", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    online = false;
    const result = await runtime.sendMessagingText(A, CONV, B, "queued offline");
    const messageId = typeof result === "string" ? result : result.id;
    // Durable immediately: the row is captured intent, not an attempted send.
    expect((await runtime.readMessagingThreadState(A, CONV)).outbox.map((row) => row.messageId)).toEqual([messageId]);
    await waitForState((state) => state.status === "offline");
    expect(sent).toEqual([]);
    // With no connection the submit lane attempts nothing, so the row keeps the
    // queued state the reader already shows instead of failing an untried send.
    expect((await runtime.readMessagingThreadState(A, CONV)).outbox.map((row) => row.status)).toEqual(["QUEUED"]);
    online = true;
    window.dispatchEvent(new Event("online"));
    await vi.waitFor(async () =>
      expect((await runtime.readMessagingThreadState(A, CONV)).outbox).toEqual([]), { timeout: 3000 });
    expect(sent.map((fields) => fields.body)).toContain("queued offline");
    expect((await runtime.readMessagingThreadState(A, CONV)).messages
      .find((message) => message.id === messageId)?.server).toBeDefined();
    detach();
  });
  it("retries a queued send on its own when the submit lane and its pass both leave it", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    const history = boundary.handles[0]!.history, messageId = id(700);
    const claim = history.claimNextOutgoing.bind(history);
    // The submit lane finds the row behind an earlier send in its conversation,
    // so it takes no lease and reports the row still waiting.
    vi.spyOn(history, "claimSubmitted").mockResolvedValue(null);
    // The pass that follows cannot claim it either. Nothing else in this fixture
    // wakes the runtime afterwards: no peer message, no hint, no focus or online
    // event, so only the retry schedule can move this durable row.
    let refused = false;
    vi.spyOn(history, "claimNextOutgoing").mockImplementation(async (...args) => {
      if (!refused && (await history.listOutbox()).some((row) => row.messageId === messageId
        && row.status === "QUEUED" && !row.accepted)) { refused = true; return null; }
      return claim(...args);
    });
    const result = await runtime.sendMessagingText(A, CONV, B, "self-driving", undefined, undefined, messageId);
    expect(typeof result === "string" ? result : result.id).toBe(messageId);
    // Durable and unattempted: the reader keeps the queued row and no SEND left.
    expect((await runtime.readMessagingThreadState(A, CONV)).outbox)
      .toEqual([expect.objectContaining({ messageId, status: "QUEUED" })]);
    expect(sent).toEqual([]);
    await vi.waitFor(async () => expect((await runtime.readMessagingThreadState(A, CONV)).outbox)
      .toEqual([]), { timeout: 10_000, interval: 100 });
    // Exactly one attempt on the wire for that identity, after the retry.
    expect(sent.map((fields) => fields.body)).toEqual(["self-driving"]);
  }, 15_000);
  it("does not wait forever on a stalled send exchange and retries the same identity", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    const history = boundary.handles[0]!.history, messageId = id(702);
    stallSend = messageId;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const sending = runtime.sendMessagingText(A, CONV, B, "stalled exchange", undefined, undefined, messageId);
      // Let the lane reach the wire before the clock moves.
      for (let i = 0; i < 5_000 && !sent.length; i++) await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sent.map((fields) => fields.body)).toEqual(["stalled exchange"]);
      // Nothing else wakes this fixture: no peer message, hint, focus or online
      // event. Only the exchange's own deadline can end the wait.
      await vi.advanceTimersByTimeAsync(MESSAGING_SEND_DEADLINE_MS + 100);
      const result = await sending;
      expect(typeof result === "string" ? result : result.id).toBe(messageId);
      // Durable and reclaimable: the abandoned attempt released its lease and
      // the caller was not held past the deadline.
      const held = await history.listOutbox();
      expect(held).toEqual([expect.objectContaining({ messageId, status: "FAILED" })]);
      expect(held[0]!.accepted).toBeUndefined();
      // Drain the existing retry schedule on the same clock.
      for (let step = 0; step < 240 && (await history.listOutbox()).length; step++) {
        await vi.advanceTimersByTimeAsync(250);
        for (let i = 0; i < 12; i++) await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(await history.listOutbox()).toEqual([]);
      // Two attempts, one identity: the reply the client never saw is replayed,
      // not sent again as a second message.
      expect(sent.map((fields) => fields.messageId)).toEqual([messageId, messageId]);
      expect((await runtime.readMessagingThreadState(A, CONV)).messages
        .filter((message) => message.id === messageId)).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  }, 20_000);
  it("falls back to the account-wide fast pass for a conversation this device does not know", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    requestLog.length = 0;
    const history = boundary.handles[0]!.history, enqueue = history.enqueueOutgoing.bind(history);
    vi.spyOn(history, "enqueueOutgoing").mockImplementation(async (...args) => {
      await enqueue(...args);
      vi.spyOn(history, "listConversations").mockRejectedValueOnce(new Error("reload failed"));
    });
    const unknown = id(999);
    const result = await runtime.sendMessagingText(A, unknown, B, "Saved once");
    expect(result).toEqual({ id: expect.any(String), viewStale: true });
    // The admitted row is kept exactly once; the unknown target only widened
    // the pass back to the existing account-wide fallback.
    await vi.waitFor(() => expect(requestLog).toContain("VIEWS"), { timeout: 3000 });
    await vi.waitFor(() => expect(runtime.getMessagingRuntimeSnapshot().conversations
      .some((row) => row.conversationId === unknown)).toBe(true), { timeout: 3000 });
    expect((await runtime.readMessagingThreadState(A, unknown)).messages
      .filter((message) => message.body === "Saved once")).toHaveLength(1);
  });
  it("publishes a reconciled closed-thread target before the pass's outbox work", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "Late reply"));
    const history = boundary.handles[0]!.history;
    const claim = history.claimNextOutgoing.bind(history), claimed = deferred(), release = deferred();
    let claims = 0;
    vi.spyOn(history, "claimNextOutgoing").mockImplementation(async (...args) => {
      // The submit lane claims its own row through claimSubmitted, so the first
      // claimNextOutgoing here is the pass's drain; parking it proves what the
      // pass does after that row is already on its way.
      if (++claims === 1) { claimed.resolve(); await release.promise; }
      return claim(...args);
    });
    try {
      await runtime.sendMessagingText(A, CONV, B, "hello");
      // Parked in the unrelated outbox drain, after this pass's reconcile.
      await claimed.promise;
      expect(runtime.getMessagingRuntimeSnapshot().conversations
        .find((value) => value.conversationId === CONV)?.unreadCount).toBe(1);
      // The person's own send already left on its lane; what is still pending at
      // this point is the pass's unrelated drain, not the row's dispatch.
      expect(sent.map((fields) => fields.body)).toContain("hello");
    } finally { release.resolve(); }
    await vi.waitFor(() => expect(sent.map((fields) => fields.body)).toContain("hello"), { timeout: 3000 });
    expect((await runtime.readMessagingThreadState(A, CONV)).messages.map((message) => message.body))
      .toEqual(expect.arrayContaining(["hello", "Late reply"]));
  });
  it("suppresses the early frame when a newer authority supersedes the targeted pass", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "Late reply"));
    rangeGate = deferred(); rangeEntered = deferred();
    const history = boundary.handles[0]!.history;
    const claim = history.claimNextOutgoing.bind(history), claimed = deferred(), release = deferred();
    let claims = 0;
    vi.spyOn(history, "claimNextOutgoing").mockImplementation(async (...args) => {
      // The submit lane claims its own row through claimSubmitted, so the first
      // claimNextOutgoing here is the pass's drain; parking it proves what the
      // pass does after that row is already on its way.
      if (++claims === 1) { claimed.resolve(); await release.promise; }
      return claim(...args);
    });
    try {
      await runtime.sendMessagingText(A, CONV, B, "hello");
      await rangeEntered.promise; // the reconcile page is still in flight
      const full = runtime.refreshMessaging(A); // newer authority supersedes it
      rangeGate.resolve(); rangeGate = null;
      await claimed.promise;
      // The durable prefix landed, but the superseded pass may not paint it.
      expect((await runtime.readMessagingThreadState(A, CONV)).messages
        .some((message) => message.body === "Late reply")).toBe(true);
      expect(runtime.getMessagingRuntimeSnapshot().conversations
        .find((value) => value.conversationId === CONV)?.unreadCount ?? 0).toBe(0);
      release.resolve();
      await full;
    } finally { rangeGate?.resolve(); release.resolve(); }
    await vi.waitFor(() => expect(runtime.getMessagingRuntimeSnapshot().conversations
      .find((value) => value.conversationId === CONV)?.unreadCount).toBe(1), { timeout: 3000 });
  });
  it("refuses the early frame when authority changes while its read is in flight", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "Late reply"));
    const history = boundary.handles[0]!.history;
    const list = history.listConversations.bind(history);
    const readHeld = deferred(), releaseRead = deferred();
    let held = false;
    vi.spyOn(history, "listConversations").mockImplementation(async (...args) => {
      const rows = await list(...args);
      // Hold the read that already carries this pass's reconciled row, so the
      // authority change lands after the reconcile but before its publication.
      if (!held && rows.some((row) => row.conversationId === CONV && row.unreadCount > 0)) {
        held = true; readHeld.resolve(); await releaseRead.promise;
      }
      return rows;
    });
    const claim = history.claimNextOutgoing.bind(history), claimed = deferred(), release = deferred();
    let claims = 0;
    vi.spyOn(history, "claimNextOutgoing").mockImplementation(async (...args) => {
      // The submit lane claims its own row through claimSubmitted, so the first
      // claimNextOutgoing here is the pass's drain; parking it proves what the
      // pass does after that row is already on its way.
      if (++claims === 1) { claimed.resolve(); await release.promise; }
      return claim(...args);
    });
    try {
      await runtime.sendMessagingText(A, CONV, B, "hello");
      await readHeld.promise;
      const revision = runtime.getMessagingRuntimeSnapshot().revision;
      const full = runtime.refreshMessaging(A); // newer authority supersedes the read
      releaseRead.resolve();
      await claimed.promise; // the pass is now parked in outbox work
      expect(runtime.getMessagingRuntimeSnapshot().revision).toBe(revision);
      expect(runtime.getMessagingRuntimeSnapshot().conversations
        .find((row) => row.conversationId === CONV)?.unreadCount ?? 0).toBe(0);
      release.resolve();
      await full;
    } finally { releaseRead.resolve(); release.resolve(); }
    await vi.waitFor(() => expect(runtime.getMessagingRuntimeSnapshot().conversations
      .find((value) => value.conversationId === CONV)?.unreadCount).toBe(1), { timeout: 3000 });
  });
  it("does not publish early when the targeted reconcile fails", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    headPosition = 1; headRevision = 2; rangeMalformedOnce = true;
    rangeMail.set(1, prefixBody(2, "Late reply"));
    const history = boundary.handles[0]!.history;
    const claim = history.claimNextOutgoing.bind(history), claimed = deferred(), release = deferred();
    let claims = 0;
    vi.spyOn(history, "claimNextOutgoing").mockImplementation(async (...args) => {
      // The submit lane claims its own row through claimSubmitted, so the first
      // claimNextOutgoing here is the pass's drain; parking it proves what the
      // pass does after that row is already on its way.
      if (++claims === 1) { claimed.resolve(); await release.promise; }
      return claim(...args);
    });
    try {
      await runtime.sendMessagingText(A, CONV, B, "hello");
      await claimed.promise;
      // The rejected reconcile published nothing; the pass continues to its
      // authoritative follow-up instead of inventing an early frame.
      expect(runtime.getMessagingRuntimeSnapshot().conversations
        .find((value) => value.conversationId === CONV)?.unreadCount ?? 0).toBe(0);
    } finally { release.resolve(); }
    // The refused page left the prefix owed. The row was already dispatched on its
    // lane, so the retry that repairs it is the thread's own reconcile: opening
    // this conversation applies the late reply and publishes it.
    const detach = runtime.watchMessagingThread(A, CONV);
    await vi.waitFor(() => expect(runtime.getMessagingRuntimeSnapshot().conversations
      .find((value) => value.conversationId === CONV)?.unreadCount).toBe(1), { timeout: 3000 });
    detach();
  });
  it("cannot publish a reconciled frame after the account was replaced", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "Late reply"));
    rangeGate = deferred(); rangeEntered = deferred();
    try {
      await runtime.sendMessagingText(A, CONV, B, "hello");
      // The submit's own SEND already queued this account's echo. This fixture's
      // mailbox is not account-keyed, and the replacement account's scope check
      // would refuse a row it inherited from the account that left.
      mail = [];
      await rangeEntered.promise;
      const prior = boundary.handles[0]!;
      account = B; runtime.setMessagingAccount(B, id(13));
      rangeGate.resolve(); rangeGate = null;
      await waitForState((state) => state.accountId === B && state.status === "ready");
      expect(runtime.getMessagingRuntimeSnapshot().conversations
        .some((row) => row.conversationId === CONV && row.unreadCount > 0)).toBe(false);
      await expect(prior.history.listConversations()).rejects.toThrow();
    } finally { rangeGate?.resolve(); }
  });
  it("paints a hinted open thread's new row before the rest of the pass", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // The receipt context below needs the projections this pass republishes, so
    // wait for its terminal frame — past the reconcile publish — and let it
    // retire, so the hint meets a settled owner with nothing queued behind it.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    requestLog.length = 0;
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "Peer reply"));

    // The screen's receipt read for this open thread is already in flight when
    // the hint arrives, exactly as the read receipt effect runs on a device.
    const receiptRead = deferred();
    receiptGate = deferred(); receiptEntered = receiptRead;
    const receipts = runtime.fetchMessagingReceiptView(A, CONV, [id(1502)], new AbortController().signal)
      .catch(() => undefined);
    await receiptRead.promise;
    expect(requestLog).toEqual(["RECEIPT_VIEW"]);
    const hintMark = requestLog.length;

    let frame: { log: string[]; revision: number } | null = null;
    const stop = runtime.subscribeMessagingRuntime(() => {
      const state = runtime.getMessagingRuntimeSnapshot();
      if (frame || state.conversations.find((row) => row.conversationId === CONV)?.unreadCount !== 1) return;
      // The settled frame: the rows are published and the ready gate that now
      // covers them follows in the same synchronous burst, so the composer is
      // never left under the old gate.
      if (state.threadSync?.conversationId !== CONV || state.threadSync.mode !== "ready"
        || state.threadSync.appliedRevision !== state.revision) return;
      frame = { log: requestLog.slice(hintMark), revision: state.revision };
    });
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7702) });
      await vi.waitFor(() => expect(frame).not.toBeNull(), { timeout: 3000 });
      // From the hint to the frame the pass did nothing but settle and publish
      // the conversation it was told about: no views, receipts, peer history or
      // media work went first, and the receipt read is still parked. One
      // exchange names the current head and the page together, so the wake no
      // longer pays a HEAD and a state read before it can ask for the range.
      // The durable rows are painted before their acknowledgement.
      expect([...frame!.log].sort()).toEqual(["CONVERSATION_FOLLOW"]);
      expect(runtime.getMessagingRuntimeSnapshot().threadSync).toMatchObject({
        conversationId: CONV, appliedRevision: frame!.revision });
      // The acknowledgement the paint no longer waits for still goes out, on
      // the pass's own time and before its unrelated work.
      await vi.waitFor(() => expect(requestLog.slice(hintMark)).toContain("ACK_CONVERSATION"), { timeout: 3000 });
      // The rest of the pass still runs afterwards.
      await vi.waitFor(() => expect(requestLog.slice(hintMark + frame!.log.length)).toContain("SYNC"),
        { timeout: 3000 });
    } finally {
      stop(); receiptGate?.resolve(); receiptGate = null; await receipts; detach();
    }
  });
  /**
   * The wake names the conversation and the checkpoint names the position this
   * installation applied, so one exchange can carry both the current head and
   * the page. The paint must not wait behind a separate head read, and a
   * conversation with no finished prefix must still take the ordinary reads.
   */
  it("settles a targeted wake in one exchange", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // That pass still owes its own mailbox read and media sweep; wait for the
    // terminal frame that follows them, so the hint meets a settled owner
    // instead of interleaving with that pass's tail.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    const history = boundary.handles.at(-1)!.history;
    expect(await history.getConversationCheckpoint(CONV)).not.toBeNull();
    requestLog.length = 0;
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "One exchange"));
    let frame: string[] | null = null;
    const stop = runtime.subscribeMessagingRuntime(() => {
      const state = runtime.getMessagingRuntimeSnapshot();
      if (frame || state.conversations.find((row) => row.conversationId === CONV)?.unreadCount !== 1) return;
      frame = [...requestLog];
    });
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7790) });
      await vi.waitFor(() => expect(frame).not.toBeNull(), { timeout: 3000 });
      // One exchange: the server named the head and served the page together.
      // A HEAD, a state read or a CONVERSATION_SYNC here would be the second
      // round trip this path exists to remove.
      expect(frame).toEqual(["CONVERSATION_FOLLOW"]);
      expect((await runtime.readMessagingThreadState(A, CONV)).messages.map((message) => message.body))
        .toContain("One exchange");
      expect(runtime.getMessagingRuntimeSnapshot().threadSync?.mode).toBe("ready");
    } finally { stop(); detach(); }
  });
  it("keeps the ordinary reads for a wake with no applied position", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await new Promise((resolve) => setTimeout(resolve, 0));
    // No thread was opened and no prefix was applied for this conversation, so
    // a follow has no cursor to start from.
    expect(await boundary.handles.at(-1)!.history.getConversationCheckpoint(CONV)).toBeNull();
    requestLog.length = 0;
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "First reply"));
    let frame: string[] | null = null;
    const stop = runtime.subscribeMessagingRuntime(() => {
      const state = runtime.getMessagingRuntimeSnapshot();
      if (frame || state.conversations.find((row) => row.conversationId === CONV)?.unreadCount !== 1) return;
      frame = [...requestLog];
    });
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7791) });
      await vi.waitFor(() => expect(frame).not.toBeNull(), { timeout: 3000 });
      // The fallback is the existing sequence, unchanged: state and head are
      // issued together, then the prefix is read against the head they named.
      expect([...frame!].sort()).toEqual(["CONVERSATION_SYNC", "HEAD", "STATE_SYNC"]);
      expect(frame).not.toContain("CONVERSATION_FOLLOW");
      expect((await runtime.readMessagingThreadState(A, CONV)).messages.map((message) => message.body))
        .toContain("First reply");
    } finally { stop(); }
  });
  /**
   * The peer look is real work with real latency, and this conversation is the
   * one that never stops needing it: a burst from this account's other
   * installation leaves positions this mailbox can never carry. The hint that
   * named the thread is still the first evidence of the row it carried, so the
   * reader gets that row and the gate that covers it while the look is still
   * waiting on its own repository reads.
   */
  it("paints a hinted thread's reconciled rows before the peer repair is awaited", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // That pass still owes its own mailbox read and media sweep; wait for its
    // terminal frame so the hint meets a settled owner with published projections.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    // The wake carries position 2. Position 1 is a body this mailbox does not
    // carry, so the reconcile records it as unavailable and the open thread's
    // peer repair has a real position to ask about.
    headPosition = 2; headRevision = 2;
    rangeMail.set(2, prefixBody(2, "Carried by the mailbox"));
    const history = boundary.handles.at(-1)!.history;
    const repairEntered = deferred(), releaseRepair = deferred();
    const unavailable = history.listConversationUnavailable.bind(history);
    vi.spyOn(history, "listConversationUnavailable").mockImplementation(async (...args) => {
      repairEntered.resolve(); await releaseRepair.promise; return unavailable(...args);
    });
    const hintMark = requestLog.length;
    let frame: { revision: number; log: string[] } | null = null;
    const stop = runtime.subscribeMessagingRuntime(() => {
      const state = runtime.getMessagingRuntimeSnapshot();
      if (frame || state.conversations.find((row) => row.conversationId === CONV)?.unreadCount !== 1) return;
      // The settled frame: the rows are published and the ready gate that now
      // covers them follows in the same synchronous burst.
      if (state.threadSync?.conversationId !== CONV || state.threadSync.mode !== "ready"
        || state.threadSync.appliedRevision !== state.revision) return;
      frame = { revision: state.revision, log: requestLog.slice(hintMark) };
    });
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7720) });
      // The repair reached its first repository read and is parked there.
      await repairEntered.promise;
      // The conversation really carries a position this mailbox could not fill,
      // and the reader already has the row and the gate while the look's own
      // read is unresolved: no part of the look may stand in front of the paint.
      expect(frame).not.toBeNull();
      // Only the named conversation was settled: one exchange carried the head
      // and the page, the prefix was applied, and no account-wide projection
      // scan or peer request ran before the reader had the frame.
      expect([...frame!.log].sort()).toEqual(["CONVERSATION_FOLLOW"]);
      expect((await unavailable(CONV)).length).toBeGreaterThan(0);
      expect(runtime.getMessagingRuntimeSnapshot().threadSync).toMatchObject({
        conversationId: CONV, mode: "ready", appliedRevision: frame!.revision });
      expect((await runtime.readMessagingThreadState(A, CONV)).messages.map((message) => message.body))
        .toContain("Carried by the mailbox");
    } finally { stop(); releaseRepair.resolve(); detach(); }
  });
  /**
   * Moving the look after the paint must not lose what it finds. A peer supplies
   * a body by importing it durably and then publishing through the ordinary
   * follow-up path; this pass already owes that publish after the look, so the
   * recovered body has to end up in the reader's frame.
   */
  it("publishes the body a peer repair yields through the pass that follows it", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // The watched pass still owes its own mailbox and media work; its terminal
    // frame follows that work, so waiting for it also waits for the sweep.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    headPosition = 2; headRevision = 2;
    rangeMail.set(2, prefixBody(2, "Carried by the mailbox"));
    const history = boundary.handles.at(-1)!.history;
    const repairEntered = deferred(), releaseRepair = deferred();
    const unavailable = history.listConversationUnavailable.bind(history);
    let parked = false;
    vi.spyOn(history, "listConversationUnavailable").mockImplementation(async (...args) => {
      if (!parked) { parked = true; repairEntered.resolve(); await releaseRepair.promise; }
      return unavailable(...args);
    });
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7721) });
      await repairEntered.promise;
      const painted = runtime.getMessagingRuntimeSnapshot().revision;
      // The peer recovered the position this mailbox never carried and imported
      // it durably. What the pass still owes is the publish that carries it.
      await history.importSnapshot({ conversations: [{ id: CONV, lastSequence: 2, createdAt: 0, updatedAt: 0 }],
        messages: [{ id: id(1001), conversationId: CONV, authorId: B, recipientId: A, messageType: "TEXT" as const,
          body: "Recovered by peer", serverEventId: id(1001), serverSequence: 1, unsentAt: null, createdAt: 0 }],
        tombstones: [], deletedForMe: [], clears: [] });
      releaseRepair.resolve();
      await vi.waitFor(() => expect(runtime.getMessagingRuntimeSnapshot().revision).toBeGreaterThan(painted),
        { timeout: 3000 });
      expect(runtime.getMessagingRuntimeSnapshot().conversations
        .find((row) => row.conversationId === CONV)?.unreadCount).toBe(2);
      expect((await runtime.readMessagingThreadState(A, CONV)).messages.map((message) => message.body))
        .toContain("Recovered by peer");
    } finally { releaseRepair.resolve(); detach(); }
  });
  /**
   * The look is not a write of this pass, but it is the one step that can import
   * a body after the receive already painted its rows and scanned the summaries.
   * A pass that engaged it must not treat that earlier scan as settled. Nothing
   * is imported here, so only the scan count shows the pass read the list again.
   */
  it("re-reads the summaries when the peer look was engaged, though the receive already published", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // Retire the full pass the watch started so only the hinted pass is measured.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    headPosition = 2; headRevision = 2;
    rangeMail.set(2, prefixBody(2, "Carried by the mailbox"));
    const history = boundary.handles.at(-1)!.history;
    const scans = vi.spyOn(history, "listConversations");
    const before = runtime.getMessagingRuntimeSnapshot();
    scans.mockClear();
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7922) });
      await vi.waitFor(() => expect(runtime.getMessagingRuntimeSnapshot().revision).toBeGreaterThan(before.revision),
        { timeout: 3000 });
      // Position 1 is a body this mailbox never carried, so the pass asks the
      // peer layer once the rows are painted and its terminal scan follows.
      expect((await history.listConversationUnavailable(CONV)).length).toBeGreaterThan(0);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(scans).toHaveBeenCalledTimes(2);
      // The look yielded nothing: the count above is the only evidence, and the
      // list the pass published still carries the one body it had.
      expect(runtime.getMessagingRuntimeSnapshot().conversations
        .find((row) => row.conversationId === CONV)?.unreadCount).toBe(1);
    } finally { detach(); }
  });
  it("paints a hinted conversation before the pass's outbox and media work when it is not the open thread", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    // The follow starts from a position this installation already applied, so the
    // thread is opened once and closed again to commit that checkpoint. The hint
    // below still names a conversation that is not the open one.
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const warm = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // The warm pass still owes its own media sweep. Wait for its terminal frame
    // and let it retire, so the log cleared below carries only the hinted lane.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    warm();
    expect(await boundary.handles.at(-1)!.history.getConversationCheckpoint(CONV)).not.toBeNull();
    requestLog.length = 0;
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "Peer reply"));
    let frame: string[] | null = null;
    const stop = runtime.subscribeMessagingRuntime(() => {
      const state = runtime.getMessagingRuntimeSnapshot();
      if (frame || state.conversations.find((row) => row.conversationId === CONV)?.unreadCount !== 1) return;
      frame = [...requestLog];
    });
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7703) });
      await vi.waitFor(() => expect(frame).not.toBeNull(), { timeout: 3000 });
      // The named conversation is settled and handed to the reader first; the
      // account-wide projection scan is not what painted it. One exchange names
      // the head and the page; nothing else ran before the paint.
      expect([...frame!].sort()).toEqual(["CONVERSATION_FOLLOW"]);
      expect(frame).not.toContain("VIEWS");
      // Everything else still happens afterwards.
      await vi.waitFor(() => expect(requestLog.slice(frame!.length)).toContain("SYNC"), { timeout: 3000 });
    } finally { stop(); }
  });
  /**
   * The receive is shared, not serialized behind the pass. This pass is parked
   * in its media download sweep — work that has nothing to do with the hinted
   * thread — and the hint still paints it, while a second hint for the same
   * thread joins the read already running instead of starting another.
   */
  it("paints a hinted thread while the running pass is parked in media work", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    // A follow starts from an applied position: open and close the thread once so
    // that checkpoint exists before the park, while the hinted conversation is
    // still not the open one.
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const warm = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    warm();
    expect(await boundary.handles.at(-1)!.history.getConversationCheckpoint(CONV)).not.toBeNull();
    // An inbound photo parks the next full pass in its download sweep. That pass
    // has already finished its own state and thread reads, so the parked state
    // is exactly "waiting on unrelated work".
    const inbound = await mediaFixture(id(214), id(114), { direction: "IN", expiresAt: Date.now() + 60_000 });
    remote.set(id(214), inbound);
    await boundary.handles[0]!.history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(414),
      event: { kind: "TEXT", eventId: id(314), sequence: 3,
        message: { id: id(114), conversationId: CONV, authorId: B, recipientId: A, body: "", messageType: "MEDIA" } } });
    deliveryGate = deferred();
    const running = runtime.refreshMessaging(A);
    await entered.promise;
    // The wake carries the next position. Its own prefix read is parked so a
    // second hint arrives while the receive is still running.
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "Peer reply while parked"));
    rangeGate = deferred(); rangeEntered = deferred();
    requestLog.length = 0;
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7730) });
      await rangeEntered.promise;
      expect(deliveryGate).not.toBeNull();
      const settled = requestLog.filter((entry) => entry === "CONVERSATION_FOLLOW");
      expect(settled.length).toBeGreaterThan(0);
      // A second wake for the same thread joins the in-flight receive: one
      // follow read for the pair, not one each, and no separate head exchange.
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7731) });
      expect(requestLog.filter((entry) => entry === "CONVERSATION_FOLLOW")).toHaveLength(1);
      expect(requestLog.filter((entry) => entry === "HEAD" || entry === "CONVERSATION_SYNC")).toEqual([]);
      rangeGate.resolve(); rangeGate = null;
      // The row is painted while the pass is still parked in media: the hint
      // never waited for that pass's media, mailbox or reload work.
      const revision = runtime.getMessagingRuntimeSnapshot().revision;
      await vi.waitFor(() => expect(runtime.getMessagingRuntimeSnapshot().conversations
        .find((row) => row.conversationId === CONV)?.unreadCount ?? 0).toBeGreaterThan(0), { timeout: 3000 });
      // A later revision carrying the unread row is the receive's publish, not
      // anything the parked pass had already emitted.
      expect(runtime.getMessagingRuntimeSnapshot().revision).toBeGreaterThan(revision);
      expect(deliveryGate).not.toBeNull();
      expect(requestLog).not.toContain("SYNC");
    } finally {
      rangeGate?.resolve(); rangeGate = null;
      deliveryGate?.resolve(); deliveryGate = null;
      await running;
    }
  });
  /**
   * A hint that lands while another read for the same thread is running is not
   * answered by that read. The pass that follows waits for the read that
   * actually covers it, so the frame it publishes carries the hinted row
   * instead of leaving it to the pass that only starts after it retires.
   */
  it("publishes a mid-pass hint inside the same pass instead of after it", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // Wait for the watched pass's terminal frame and let it retire, so the hinted
    // reads below are the only ones the log can attribute to this lane.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    // Two published rows read one after another: the first hint's read is held,
    // and the second hint lands while it is still running.
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "First"));
    rangeGate = deferred(); rangeEntered = deferred();
    const follows = () => requestLog.filter((entry) => entry === "CONVERSATION_FOLLOW").length;
    requestLog.length = 0;
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7830) });
      await rangeEntered.promise;
      headPosition = 2; headRevision = 3;
      rangeMail.set(2, prefixBody(3, "Second"));
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7831) });
      // The first read finishes; the retained hint's own read starts and is held.
      rangeGate.resolve(); rangeGate = deferred(); rangeEntered = deferred();
      await vi.waitFor(() => expect(follows()).toBe(2), { timeout: 3000 });
      // The pass must not retire ahead of the read it retained.
      const held = runtime.getMessagingRuntimeSnapshot().revision;
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(runtime.getMessagingRuntimeSnapshot().revision).toBe(held);
      expect(runtime.getMessagingRuntimeSnapshot().status).toBe("ready");
      // Released: the retained read applies both rows, and the pass's frame
      // follows it rather than racing it.
      rangeGate.resolve();
      await vi.waitFor(async () => expect((await boundary.handles.at(-1)!.history.listMessages(CONV)).length).toBe(2),
        { timeout: 3000 });
      await vi.waitFor(() => expect(runtime.getMessagingRuntimeSnapshot().revision).toBeGreaterThan(held), { timeout: 3000 });
      expect(runtime.getMessagingRuntimeSnapshot().status).toBe("ready");
      expect(runtime.getMessagingRuntimeSnapshot().threadSync?.mode).toBe("ready");
    } finally {
      rangeGate?.resolve(); rangeGate = null;
      detach();
      await runtime.refreshMessaging(A).catch(() => undefined);
    }
  });
  /**
   * A gate that is not ready is not proof of a row. An authority or revision
   * move with nothing new still enters the prefix, validates one empty page and
   * commits the same position. Republishing the identical frame there would bump
   * the revision every consumer re-reads and credit a paint the thread never got.
   */
  it("does not republish a frame for a revision move that wrote no row", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "Already read"));
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    expect(await boundary.handles.at(-1)!.history.getConversationCheckpoint(CONV)).not.toBeNull();
    const before = runtime.getMessagingRuntimeSnapshot();
    // Only the head's revision moves: the follow page carries no row.
    headRevision = 3;
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7900) });
      await vi.waitFor(() => expect(runtime.getMessagingRuntimeSnapshot().threadSync).toMatchObject({
        conversationId: CONV, mode: "ready", appliedRevision: before.revision }), { timeout: 3000 });
      // The ready gate rides the frame the reader already had; nothing was
      // published for the empty prefix.
      expect(runtime.getMessagingRuntimeSnapshot().revision).toBe(before.revision);
    } finally {
      detach();
    }
  });
  /**
   * The hint named a row, and that row is the frame. The account-wide summary
   * read belongs to the conversation list, so it must not stand between the
   * named row and its bubble, and the receive that publishes that list itself
   * leaves the pass's terminal reload nothing to read a second time.
   */
  it("publishes a hinted row's frame before the pass's single inbox scan", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // Retire the full pass the watch started so the only pass under measurement
    // is the one the hint starts below.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "Frame before the scan"));
    const history = boundary.handles.at(-1)!.history;
    const scans = vi.spyOn(history, "listConversations");
    const before = runtime.getMessagingRuntimeSnapshot();
    scans.mockClear();
    const frames: Array<{ revision: number; unread: number; gate: string | undefined }> = [];
    const stop = runtime.subscribeMessagingRuntime(() => {
      const state = runtime.getMessagingRuntimeSnapshot();
      frames.push({
        revision: state.revision,
        unread: state.conversations.find((row) => row.conversationId === CONV)?.unreadCount ?? 0,
        gate: state.threadSync?.conversationId === CONV ? state.threadSync.mode : undefined,
      });
    });
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7920) });
      await vi.waitFor(() => expect(frames.some((frame) => frame.revision > before.revision
        && frame.unread === 1 && frame.gate === "ready")).toBe(true), { timeout: 3000 });
      // The first publication after the hint carries the durable row's revision
      // while the conversation list still shows the count from before it: the
      // summary scan runs after the frame, never in front of it.
      const frame = frames.find((entry) => entry.revision > before.revision)!;
      expect(frame.unread).toBe(0);
      expect((await runtime.readMessagingThreadState(A, CONV)).messages.map((message) => message.body))
        .toContain("Frame before the scan");
      // The list the frame did not carry was published by the same receive, so
      // the pass's terminal reload reads the inbox once, not twice.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(scans).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      detach();
    }
  });
  /**
   * The lane is the frame, not the account-wide scan. A hinted read that wrote
   * rows publishes them and hands its summary read off, so the next hint starts
   * its own turn and paints its own row while that scan is still outstanding —
   * the cadence is the turn, not the scan.
   */
  it("paints the next hinted turn while the previous summary scan is outstanding", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // Retire the watch's pass so the hinted turns below are the only reads the
    // request log can attribute to the lane.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    const history = boundary.handles.at(-1)!.history;
    const scanEntered = deferred(), releaseScan = deferred();
    const list = history.listConversations.bind(history);
    let held = false;
    vi.spyOn(history, "listConversations").mockImplementation(async (...args) => {
      const rows = await list(...args);
      // The scan that already carries the hinted row is the list the first turn
      // handed off; it stays outstanding until this test releases it, so nothing
      // below can be its completion.
      if (!held && rows.some((row) => row.conversationId === CONV && row.unreadCount > 0)) {
        held = true; scanEntered.resolve(); await releaseScan.promise;
      }
      return rows;
    });
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "First while scanning"));
    const follows = () => requestLog.filter((entry) => entry === "CONVERSATION_FOLLOW").length;
    requestLog.length = 0;
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7940) });
      await scanEntered.promise;
      const painted = runtime.getMessagingRuntimeSnapshot().revision;
      const issued = follows();
      headPosition = 2; headRevision = 3;
      rangeMail.set(2, prefixBody(3, "Second while scanning"));
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7941) });
      // A second turn, issued and painted while the first scan is still parked:
      // its RPC and revision prove the turn, and the parked read proves the scan
      // was not what ordered them.
      await vi.waitFor(() => {
        expect(follows()).toBe(issued + 1);
        expect(runtime.getMessagingRuntimeSnapshot().revision).toBeGreaterThan(painted);
      }, { timeout: 3000 });
      expect((await history.listMessages(CONV)).map((message) => message.body))
        .toEqual(expect.arrayContaining(["First while scanning", "Second while scanning"]));
      releaseScan.resolve();
      await vi.waitFor(() => expect(runtime.getMessagingRuntimeSnapshot().conversations
        .find((row) => row.conversationId === CONV)?.unreadCount).toBe(2), { timeout: 3000 });
      expect(runtime.getMessagingRuntimeSnapshot().threadSync?.mode).toBe("ready");
    } finally {
      releaseScan.resolve();
      detach();
    }
  });
  /**
   * The supersede fence the on-lane read already had now covers the detached one.
   * A scan that started before a newer frame must not publish the list it read,
   * or the unread count would step back to a state that frame moved past.
   */
  it("refuses a summary scan that a newer frame superseded", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // Retire the watch's pass so the hinted read below is the only turn that can
    // move the revision this test measures.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    const history = boundary.handles.at(-1)!.history;
    const scanEntered = deferred(), releaseScan = deferred();
    const list = history.listConversations.bind(history);
    let held = false;
    vi.spyOn(history, "listConversations").mockImplementation(async (...args) => {
      // Read the rows before parking: this is the list as it stood when the scan
      // started, so publishing it after the newer frame would be stale.
      const rows = await list(...args);
      if (!held && rows.some((row) => row.conversationId === CONV && row.unreadCount > 0)) {
        held = true; scanEntered.resolve(); await releaseScan.promise;
      }
      return rows;
    });
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "First while scanning"));
    const unread: number[] = [];
    const stop = runtime.subscribeMessagingRuntime(() => {
      const state = runtime.getMessagingRuntimeSnapshot();
      unread.push(state.conversations.find((row) => row.conversationId === CONV)?.unreadCount ?? 0);
    });
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7942) });
      await scanEntered.promise;
      // The frame carried the row without the list, so nothing has counted yet.
      expect(unread).not.toContain(1);
      // A newer frame than the scan captured, published while it is still parked.
      await runtime.importMessagingSnapshot(A, { conversations: [{ id: CONV, lastSequence: 3, createdAt: 0, updatedAt: 0 }],
        messages: [{ id: id(1601), conversationId: CONV, authorId: B, recipientId: A, messageType: "TEXT" as const,
          body: "Imported behind the scan", serverEventId: id(1601), serverSequence: 3, unsentAt: null, createdAt: 0 }],
        tombstones: [], deletedForMe: [], clears: [] });
      const afterImport = runtime.getMessagingRuntimeSnapshot().revision;
      expect(runtime.getMessagingRuntimeSnapshot().conversations
        .find((row) => row.conversationId === CONV)?.unreadCount).toBe(2);
      releaseScan.resolve();
      // The read's ready gate publishes only after the parked scan resolves, so
      // waiting for it proves the scan was given every chance to publish its
      // stale list before this test looked.
      await vi.waitFor(() => expect(runtime.getMessagingRuntimeSnapshot().threadSync)
        .toMatchObject({ conversationId: CONV, mode: "ready", appliedRevision: afterImport }), { timeout: 3000 });
      // The stale list never landed: nothing moved the frame past the import, and
      // the count never passed through the 1 the parked scan had already read.
      expect(runtime.getMessagingRuntimeSnapshot().revision).toBe(afterImport);
      expect(unread).not.toContain(1);
    } finally {
      stop();
      releaseScan.resolve();
      detach();
    }
  });
  /**
   * Freeing the lane must not become a second read of the same conversation, nor
   * a scan per painted turn: the turns that arrive while a summary runs replace
   * each other in the one parked slot, so the account pays the scan that was
   * already running plus at most one more, however long the burst.
   */
  it("replaces the parked summary instead of paying a scan per painted turn", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // Retire the watch's pass so the parked scan below is the hinted lane's own.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    const history = boundary.handles.at(-1)!.history;
    const scanEntered = deferred(), releaseScan = deferred();
    const list = history.listConversations.bind(history);
    let scans = 0, held = false, scanBase = 0;
    vi.spyOn(history, "listConversations").mockImplementation(async (...args) => {
      const rows = await list(...args);
      scans++;
      // Only the scan that already carries the first hinted row is parked; it is
      // the one the later turns must not queue behind and must not duplicate.
      if (!held && rows.some((row) => row.conversationId === CONV && row.unreadCount > 0)) {
        held = true; scanBase = scans; scanEntered.resolve(); await releaseScan.promise;
      }
      return rows;
    });
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "First while scanning"));
    const follows = () => requestLog.filter((entry) => entry === "CONVERSATION_FOLLOW").length;
    requestLog.length = 0;
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7943) });
      await scanEntered.promise;
      const issued = follows();
      const before = runtime.getMessagingRuntimeSnapshot().revision;
      headPosition = 2; headRevision = 3;
      rangeMail.set(2, prefixBody(3, "Second while scanning"));
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7944) });
      await vi.waitFor(() => {
        expect(follows()).toBe(issued + 1);
        expect(runtime.getMessagingRuntimeSnapshot().revision).toBeGreaterThan(before);
      }, { timeout: 3000 });
      headPosition = 3; headRevision = 4;
      rangeMail.set(3, prefixBody(4, "Third while scanning"));
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7945) });
      await vi.waitFor(() => expect(follows()).toBe(issued + 2), { timeout: 3000 });
      // Three turns painted, no further scan: the two newer requests replaced
      // each other in the parked slot rather than queueing behind the running one.
      expect(scans).toBe(scanBase);
      expect((await history.listMessages(CONV)).map((message) => message.body))
        .toEqual(expect.arrayContaining(["First while scanning", "Second while scanning", "Third while scanning"]));
      releaseScan.resolve();
      await vi.waitFor(() => expect(runtime.getMessagingRuntimeSnapshot().conversations
        .find((row) => row.conversationId === CONV)?.unreadCount).toBe(3), { timeout: 3000 });
      // A total scan count cannot separate the hand-off slot from the pass's own
      // reads: the pass reloads the summaries itself when it engaged the peer
      // layer, so this number counts those too and proves nothing about
      // replacement. CI read 4 where a replacement-only total would be 2. The
      // property stays unasserted here rather than asserted wrongly; `BURST-4`
      // owns measuring it.
    } finally {
      releaseScan.resolve();
      detach();
    }
  });
  /**
   * Media work is a write lane, so a pass that claimed an upload has not settled
   * the summaries: the receive's own scan ran before the upload. Only a pass
   * that re-reads them afterwards can publish what the media write made visible.
   */
  it("re-reads the summaries when media work wrote, though the receive already published", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    const history = boundary.handles.at(-1)!.history;
    const attachment = await mediaFixture(id(201), id(101));
    // The state a settled send leaves behind: the photo is admitted (its echo is
    // durable and the outbox row is gone) while the attachment is still queued.
    // Seeded after the watch's pass, so no pass has attempted this upload.
    await history.enqueueOutgoingWithMedia({ id: id(101), conversationId: CONV,
      authorId: A, recipientId: B, body: "", messageType: "MEDIA" },
      attachment.metadata, attachment.bytes);
    await history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(451),
      event: { kind: "TEXT", eventId: id(1501), sequence: 1, message: { id: id(101), conversationId: CONV,
        authorId: A, recipientId: B, body: "", messageType: "MEDIA" } } });
    // Read the adapter, not the revision-keyed thread cache: nothing has bumped
    // the revision since this row was written.
    expect(await history.listOutbox()).toEqual([]);
    expect((await history.listMedia(CONV)).map((row) => row.state)).toEqual(["QUEUED"]);
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "Hinted row"));
    // A durable row lands while the upload settles, i.e. after the receive's own
    // summary scan. Only a pass that reads the summaries again can publish it.
    const complete = history.completeMediaUpload.bind(history);
    vi.spyOn(history, "completeMediaUpload").mockImplementation(async (attempt) => {
      await history.persistInbound(prefixBody(9, "Arrived while the upload settled"));
      return complete(attempt);
    });
    const list = history.listConversations.bind(history);
    vi.spyOn(history, "listConversations").mockImplementation(() => {
      requestLog.push("SUMMARY_SCAN"); return list();
    });
    requestLog.length = 0;
    const frames: Array<{ revision: number; unread: number }> = [];
    const stop = runtime.subscribeMessagingRuntime(() => {
      const state = runtime.getMessagingRuntimeSnapshot();
      frames.push({ revision: state.revision,
        unread: state.conversations.find((row) => row.conversationId === CONV)?.unreadCount ?? 0 });
    });
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7921) });
      await vi.waitFor(() => expect(frames.some((frame) => frame.unread === 2)).toBe(true), { timeout: 3000 });
      // The queued attachment was uploaded by the pass this hint started.
      expect(requestLog).toContain(`POST:${id(201)}`);
      // The summary read follows the media write instead of being skipped as
      // settled, and the row it saw is published on a later revision than the
      // one the receive's own summary frame used.
      const post = requestLog.indexOf(`POST:${id(201)}`);
      expect(requestLog.slice(post)).toContain("SUMMARY_SCAN");
      expect(frames.find((frame) => frame.unread === 2)!.revision)
        .toBeGreaterThan(frames.find((frame) => frame.unread === 1)!.revision);
      expect((await history.listMedia(CONV)).map((row) => row.state)).toEqual(["AWAITING_ACK"]);
    } finally {
      stop();
      detach();
    }
  });
  /**
   * A parked request is answered only by a read that covers it, and a retired
   * owner starts no read: its drain refuses at the ownership guard. Closing the
   * account must therefore answer what is parked, or the pass awaiting it never
   * completes and its closure keeps the store reachable.
   */
  it("answers a parked read when its account closes", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const first = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    // A pass parked in media leaves the hint lane as the only receive.
    const inbound = await mediaFixture(id(220), id(120), { direction: "IN", expiresAt: Date.now() + 60_000 });
    remote.set(id(220), inbound);
    await boundary.handles[0]!.history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(420),
      event: { kind: "TEXT", eventId: id(320), sequence: 3,
        message: { id: id(120), conversationId: CONV, authorId: B, recipientId: A, body: "", messageType: "MEDIA" } } });
    deliveryGate = deferred();
    const parkedPass = runtime.refreshMessaging(A);
    await entered.promise;
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "Reopened reply"));
    rangeGate = deferred(); rangeEntered = deferred();
    let second: (() => void) | null = null;
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7780) });
      await rangeEntered.promise;
      // Replacing the lease fences the held read, so the follow-up it retains
      // reads the reopened thread under the current lease.
      first();
      second = runtime.watchMessagingThread(A, CONV);
      // The next head moves so that follow-up has a page to fetch, and that page
      // is held too: it is the read the pass below cannot be covered by.
      headPosition = 2; headRevision = 3;
      rangeMail.set(2, prefixBody(3, "Second reply"));
      rangeGate.resolve();
      rangeGate = deferred(); rangeEntered = deferred();
      await rangeEntered.promise;
      // Let the media pass finish; the full refresh the reopen queued runs next
      // and cannot be covered by the read still held under the old authority.
      deliveryGate.resolve(); deliveryGate = null;
      await parkedPass;
      // Give the queued pass its turn; it runs into the same still-held read.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const next = runtime.refreshMessaging(A);
      let done = false;
      void next.then(() => { done = true; }, () => { done = true; });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(done).toBe(false);
      runtime.clearMessagingRuntime();
      // The parked pass is answered by the close instead of stranding forever.
      await expect(next).resolves.toBeUndefined();
    } finally {
      rangeGate?.resolve(); rangeGate = null;
      deliveryGate?.resolve(); deliveryGate = null;
      second?.();
    }
  });
  /**
   * A receive captures the thread it started under. If the reader closes or
   * switches that thread while the read is still in flight, the durable rows may
   * apply but nothing may be published under the thread that is gone.
   */
  it("does not publish a receive whose watched thread was replaced", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // Wait for the watched pass's terminal frame and let it retire, so the hint
    // meets an idle owner and the pass started below is the one that parks.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    const history = boundary.handles.at(-1)!.history;
    // A parked pass keeps the hint from starting a pass of its own, so only the
    // receive can publish between the detach and the release.
    const inbound = await mediaFixture(id(216), id(116), { direction: "IN", expiresAt: Date.now() + 60_000 });
    remote.set(id(216), inbound);
    await boundary.handles[0]!.history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(416),
      event: { kind: "TEXT", eventId: id(316), sequence: 3,
        message: { id: id(116), conversationId: CONV, authorId: B, recipientId: A, body: "", messageType: "MEDIA" } } });
    deliveryGate = deferred();
    const running = runtime.refreshMessaging(A);
    await entered.promise;
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "Peer reply to a closed thread"));
    rangeGate = deferred(); rangeEntered = deferred();
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7740) });
      await rangeEntered.promise;
      // The reader closes the thread while its receive is still reading.
      detach();
      const revision = runtime.getMessagingRuntimeSnapshot().revision;
      expect(runtime.getMessagingRuntimeSnapshot().threadSync).toBeNull();
      rangeGate.resolve(); rangeGate = null;
      // The read is durable even though it cannot publish: the committed
      // checkpoint is the proof that the receive ran to its gate decision.
      await vi.waitFor(async () => expect((await history.getConversationCheckpoint(CONV))?.revision).toBe(2),
        { timeout: 3000 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      // Nothing was published under the replaced thread: the revision and the
      // closed gate are exactly what the detach left behind.
      expect(runtime.getMessagingRuntimeSnapshot().revision).toBe(revision);
      expect(runtime.getMessagingRuntimeSnapshot().threadSync).toBeNull();
    } finally {
      rangeGate?.resolve(); rangeGate = null;
      deliveryGate?.resolve(); deliveryGate = null;
      await running;
    }
  });
  /**
   * The receive is single-flight by conversation, but its result is only
   * authorized for the lease and authority it captured. A reader who closes and
   * reopens the thread while the read is parked leaves that read fenced: the
   * follow-up must gate the *current* lease, not just publish the durable rows.
   */
  it("gates a thread reopened while its receive was still reading", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const first = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // The watched pass's terminal frame is the one that republishes projections;
    // letting it retire leaves the parked pass below as the only one running.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    // A parked pass keeps the hint on the receive lane; nothing else can
    // reconcile the reopened thread before the follow-up does.
    const inbound = await mediaFixture(id(218), id(118), { direction: "IN", expiresAt: Date.now() + 60_000 });
    remote.set(id(218), inbound);
    await boundary.handles[0]!.history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(418),
      event: { kind: "TEXT", eventId: id(318), sequence: 3,
        message: { id: id(118), conversationId: CONV, authorId: B, recipientId: A, body: "", messageType: "MEDIA" } } });
    deliveryGate = deferred();
    const running = runtime.refreshMessaging(A);
    await entered.promise;
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "Reopened reply"));
    rangeGate = deferred(); rangeEntered = deferred();
    let second: (() => void) | null = null;
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7750) });
      await rangeEntered.promise;
      // Close and reopen the same conversation: the replaced lease and the new
      // authority both revoke the read that is parked in its prefix fetch.
      first();
      second = runtime.watchMessagingThread(A, CONV);
      expect(runtime.getMessagingRuntimeSnapshot().threadSync?.mode).toBe("checking");
      rangeGate.resolve(); rangeGate = null;
      // The parked pass never reaches its own reconcile, so the gate can only
      // come from the follow-up receive the refenced read retained.
      await vi.waitFor(() => expect(runtime.getMessagingRuntimeSnapshot().threadSync).toMatchObject({
        conversationId: CONV, mode: "ready" }), { timeout: 3000 });
      expect(runtime.getMessagingRuntimeSnapshot().status).toBe("ready");
    } finally {
      rangeGate?.resolve(); rangeGate = null;
      deliveryGate?.resolve(); deliveryGate = null;
      second?.();
      await running;
    }
  });
  /**
   * A hint that arrives after the running read captured HEAD is not covered by
   * that read. It joins the single operation but retains one follow-up for the
   * newer head, so the row the second wake named is actually applied.
   */
  it("covers a head that advanced while its receive was still reading", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // The watched pass's terminal frame is the one that republishes projections;
    // letting it retire leaves the parked pass below as the only one running.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    const inbound = await mediaFixture(id(219), id(119), { direction: "IN", expiresAt: Date.now() + 60_000 });
    remote.set(id(219), inbound);
    await boundary.handles[0]!.history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(419),
      event: { kind: "TEXT", eventId: id(319), sequence: 3,
        message: { id: id(119), conversationId: CONV, authorId: B, recipientId: A, body: "", messageType: "MEDIA" } } });
    deliveryGate = deferred();
    const running = runtime.refreshMessaging(A);
    await entered.promise;
    const history = boundary.handles.at(-1)!.history;
    headPosition = 1; headRevision = 1;
    rangeMail.set(1, prefixBody(1, "First reply"));
    rangeGate = deferred(); rangeEntered = deferred();
    try {
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7760) });
      await rangeEntered.promise;
      expect((await history.getConversationCheckpoint(CONV))?.revision).toBe(1);
      // The next message lands after the parked read fetched its HEAD.
      headPosition = 2; headRevision = 2;
      rangeMail.set(2, prefixBody(2, "Advanced reply"));
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7761) });
      rangeGate.resolve(); rangeGate = null;
      // The follow-up read must fetch the newer HEAD and commit it; joining the
      // old read alone would leave the checkpoint at revision 1.
      await vi.waitFor(async () => expect((await history.getConversationCheckpoint(CONV))?.revision).toBe(2),
        { timeout: 3000 });
      expect((await runtime.readMessagingThreadState(A, CONV)).messages.map((message) => message.body))
        .toContain("Advanced reply");
      expect(runtime.getMessagingRuntimeSnapshot().threadSync?.mode).toBe("ready");
    } finally {
      rangeGate?.resolve(); rangeGate = null;
      deliveryGate?.resolve(); deliveryGate = null;
      detach();
      await running;
    }
  });
  /**
   * A pass that started under an older state must not turn a thread a newer
   * receive just settled into an error. An unrelated transport failure is still
   * reported, but the newer ready gate is not regressed.
   */
  it("keeps a ready gate a parked pass did not earn", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await letPassRetire();
    const watchedProjection = runtime.getMessagingRuntimeSnapshot().currentProjections?.[CONV];
    const detach = runtime.watchMessagingThread(A, CONV);
    await waitForState((state) => state.threadSync?.mode === "ready");
    // The watched pass's terminal frame is the one that republishes projections;
    // letting it retire leaves the parked pass below as the only one running.
    await waitForRefreshSettle(watchedProjection);
    await letPassRetire();
    const inbound = await mediaFixture(id(220), id(120), { direction: "IN", expiresAt: Date.now() + 60_000 });
    remote.set(id(220), inbound);
    await boundary.handles[0]!.history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(420),
      event: { kind: "TEXT", eventId: id(320), sequence: 3,
        message: { id: id(120), conversationId: CONV, authorId: B, recipientId: A, body: "", messageType: "MEDIA" } } });
    deliveryGate = deferred();
    const running = runtime.refreshMessaging(A);
    await entered.promise;
    const history = boundary.handles.at(-1)!.history;
    headPosition = 1; headRevision = 2;
    rangeMail.set(1, prefixBody(2, "Settled while parked"));
    rangeGate = deferred(); rangeEntered = deferred();
    let listConversations: ReturnType<typeof vi.spyOn> | null = null;
    // Capture the gate frames this conversation publishes and the first offline
    // frame the older pass produces: that frame must carry the newest gate
    // instead of overwriting it.
    const gates: string[] = [];
    let failedFrame: { status: string; gate: string | null } | null = null;
    const stop = runtime.subscribeMessagingRuntime(() => {
      const state = runtime.getMessagingRuntimeSnapshot();
      if (state.threadSync?.conversationId === CONV) gates.push(state.threadSync.mode);
      if (!failedFrame && state.status === "offline") {
        failedFrame = { status: state.status, gate: state.threadSync?.mode ?? null };
      }
    });
    try {
      gates.length = 0;
      await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: id(7770) });
      await rangeEntered.promise;
      rangeGate.resolve(); rangeGate = null;
      // The hint's read reports the revision move as a blocking gate before it
      // applies, then publishes the ready gate that covers the rows. Wait for
      // that ready frame: the pass's own reconcile published an earlier ready
      // gate, so waiting on "ready" alone can unpark this pass between the
      // hint's two frames.
      await vi.waitFor(() => {
        const moved = gates.indexOf("blocking");
        expect(moved).toBeGreaterThanOrEqual(0);
        expect(gates.slice(moved)).toContain("ready");
      }, { timeout: 3000 });
      expect(runtime.getMessagingRuntimeSnapshot().threadSync).toMatchObject({
        conversationId: CONV, mode: "ready" });
      // Now the older pass fails on its way to its own reload.
      listConversations = vi.spyOn(history, "listConversations")
        .mockRejectedValue(new Error("transport gone"));
      deliveryGate.resolve(); deliveryGate = null;
      await running;
      // The failure is reported, but it may not overwrite the newer ready gate.
      expect(failedFrame).toEqual({ status: "offline", gate: "ready" });
    } finally {
      stop();
      listConversations?.mockRestore();
      rangeGate?.resolve(); rangeGate = null;
      deliveryGate?.resolve(); deliveryGate = null;
      detach();
      await running;
    }
  });
  it("never turns a hint's message id into content", async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const history = boundary.handles[0]!.history;
    const foreign = id(8899);
    // A hinted conversation still reads only its authorized pages. There is no
    // per-message read, so the payload's id can paint nothing by itself.
    requestLog.length = 0;
    await emitChatHint({ accountId: A, invalidate: true, conversationId: CONV, messageId: foreign });
    await vi.waitFor(() => expect(requestLog).toContain("SYNC"), { timeout: 3000 });
    expect((await history.listMessages(CONV)).some((message) => message.id === foreign)).toBe(false);
    expect(sent).toEqual([]);
    // An id the account does not know still runs the ordinary account-wide pass.
    requestLog.length = 0;
    const orphan = id(8898);
    await emitChatHint({ accountId: A, invalidate: true, messageId: orphan });
    await vi.waitFor(() => expect(requestLog).toContain("VIEWS"), { timeout: 3000 });
    expect((await history.listMessages(CONV)).some((message) => message.id === orphan)).toBe(false);
  });

  describe("durable admission boundary", () => {
    it("does not report admission before the durable local commit resolves", async () => {
      runtime.setMessagingAccount(A);
      await waitForState(state => state.status === "ready" && !!state.currentProjections);
      const history = boundary.handles[0]!.history;
      const enqueue = history.enqueueOutgoing.bind(history);
      const entered = deferred(), commit = deferred();
      vi.spyOn(history, "enqueueOutgoing").mockImplementation(async (...args) => {
        entered.resolve(); await commit.promise; return enqueue(...args);
      });
      const admitted = vi.fn();
      const sending = runtime.sendMessagingText(A, CONV, B, "not yet", undefined, undefined, undefined, admitted);
      await entered.promise;
      // The epoch read and the outbox write are the durable boundary; until they
      // settle the message is not admitted and no presentation callback may run.
      expect(admitted).not.toHaveBeenCalled();
      commit.resolve();
      await expect(sending).resolves.toEqual(expect.any(String));
      expect(admitted).toHaveBeenCalledTimes(1);
      expect((await history.listMessages(CONV)).filter(message => message.body === "not yet")).toHaveLength(1);
    });

    it("reports admission while the post-commit view read is still blocked", async () => {
      runtime.setMessagingAccount(A);
      await waitForState(state => state.status === "ready" && !!state.currentProjections);
      const history = boundary.handles[0]!.history;
      const enqueue = history.enqueueOutgoing.bind(history), list = history.listConversations.bind(history);
      const readHeld = deferred(), releaseRead = deferred();
      vi.spyOn(history, "enqueueOutgoing").mockImplementation(async (...args) => {
        await enqueue(...args);
        // The reload that follows admission is the slow view read the composer
        // must not depend on.
        vi.spyOn(history, "listConversations").mockImplementationOnce(async () => {
          readHeld.resolve(); await releaseRead.promise; return list();
        });
      });
      const admitted = vi.fn();
      const sending = runtime.sendMessagingText(A, CONV, B, "before the read", undefined, undefined, undefined, admitted);
      await readHeld.promise;
      expect(admitted).toHaveBeenCalledTimes(1);
      expect((await history.listMessages(CONV)).filter(message => message.body === "before the read")).toHaveLength(1);
      releaseRead.resolve();
      await expect(sending).resolves.toEqual(expect.any(String));
    });

    it("never reports admission to a thread replaced by an account switch", async () => {
      runtime.setMessagingAccount(A);
      await waitForState(state => state.status === "ready" && !!state.currentProjections);
      const history = boundary.handles[0]!.history;
      const enqueue = history.enqueueOutgoing.bind(history);
      const entered = deferred(), commit = deferred();
      vi.spyOn(history, "enqueueOutgoing").mockImplementation(async (...args) => {
        entered.resolve(); await commit.promise; return enqueue(...args);
      });
      const admitted = vi.fn();
      const sending = runtime.sendMessagingText(A, CONV, B, "fenced", undefined, undefined, undefined, admitted);
      sending.catch(() => undefined);
      await entered.promise;
      account = B; runtime.setMessagingAccount(B);
      commit.resolve();
      await expect(sending).rejects.toThrow();
      expect(admitted).not.toHaveBeenCalled();
      await waitForState(state => state.accountId === B && state.status === "ready");
      expect(await boundary.handles.at(-1)!.history.listMessages(CONV)).toEqual([]);
    });

    it("keeps the committed row when the admission callback throws", async () => {
      runtime.setMessagingAccount(A);
      await waitForState(state => state.status === "ready" && !!state.currentProjections);
      const history = boundary.handles[0]!.history;
      const admitted = vi.fn(() => { throw new Error("presentation failed"); });
      const result = await runtime.sendMessagingText(A, CONV, B, "still committed", undefined, undefined, undefined, admitted);
      expect(admitted).toHaveBeenCalledTimes(1);
      expect(result).toEqual(expect.any(String));
      // Presentation work can never reopen a row the outbox already owns.
      expect((await history.listMessages(CONV)).filter(message => message.body === "still committed")).toHaveLength(1);
    });
  });
});

describe("composition instant passthrough", () => {
  const wire = (messageId: string) => sent.find((fields) => fields.messageId === messageId);
  const ready = async () => {
    runtime.setMessagingAccount(A);
    await waitForState((state) => state.status === "ready" && !!state.currentProjections);
  };

  it("carries an explicit composition instant to the SEND wire unchanged", async () => {
    await ready();
    // A batch item can wait behind a slow upload. The relay must receive the
    // selection instant, never the moment the queue drained.
    const instant = Date.now() - 5 * 60_000;
    await expect(runtime.sendMessagingText(A, CONV, B, "Batch item", undefined, undefined, id(107), undefined, instant))
      .resolves.toBe(id(107));
    await vi.waitFor(() => expect(wire(id(107))).toBeDefined(), { timeout: 3000 });
    expect(wire(id(107))?.createdAt).toBe(instant);
  });

  it("stamps the send time when no composition instant is supplied", async () => {
    await ready();
    const before = Date.now();
    await runtime.sendMessagingText(A, CONV, B, "Ordinary text", undefined, undefined, id(108));
    const after = Date.now();
    await vi.waitFor(() => expect(wire(id(108))).toBeDefined(), { timeout: 3000 });
    expect(typeof wire(id(108))?.createdAt).toBe("number");
    expect(wire(id(108))?.createdAt as number).toBeGreaterThanOrEqual(before);
    expect(wire(id(108))?.createdAt as number).toBeLessThanOrEqual(after);
  });

  it("keeps one identity and one composition instant when the same send is retried", async () => {
    await ready();
    const first = Date.now() - 5 * 60_000;
    await expect(runtime.sendMessagingText(A, CONV, B, "Batch item", undefined, undefined, id(109), undefined, first))
      .resolves.toBe(id(109));
    await vi.waitFor(() => expect(wire(id(109))).toBeDefined(), { timeout: 3000 });
    // A retry minutes later is still the same selection: the admitted instant is
    // never re-stamped, so the run the receiver already grouped does not split.
    await expect(runtime.sendMessagingText(A, CONV, B, "Batch item", undefined, undefined, id(109), undefined, Date.now()))
      .resolves.toBe(id(109));
    const rows = (await runtime.readMessagingThreadState(A, CONV)).messages.filter((message) => message.id === id(109));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.createdAt).toBe(first);
    expect(wire(id(109))?.createdAt).toBe(first);
  });

  it.each([Number.NaN, -1, 1.5])("refuses an invalid composition instant (%s) through canonical validation", async (invalid) => {
    await ready();
    await expect(runtime.sendMessagingText(A, CONV, B, "Bad instant", undefined, undefined, id(110), undefined, invalid))
      .rejects.toThrow("Invalid messaging time");
    // Nothing is admitted, so a bad batch value can never become a stored row or
    // a relayed message with an invented time.
    expect(sent).toEqual([]);
    expect(await runtime.readMessagingThreadState(A, CONV)).toEqual({ messages: [], outbox: [], media: [] });
  });
});

describe("routine refresh presentation versus live authority", () => {
  const state = () => runtime.getMessagingRuntimeSnapshot();
  const displayOf = () => state().displayProjections?.[CONV];
  async function readyWithDisplay() {
    runtime.setMessagingAccount(A);
    await waitForState((value) => value.status === "ready" && !!value.currentProjections);
  }
  /** Park the next full pass in its media GET so the mid-refresh snapshot is
   * observable instead of racing the local reload. Returns the same non-null
   * deferred the harness waits on, so each test releases its own gate. */
  async function holdInboundMedia() {
    const inbound = await mediaFixture(id(202), id(102), { direction: "IN", expiresAt: Date.now() + 60_000 });
    remote.set(id(202), inbound);
    await boundary.handles[0]!.history.persistInbound({ accountId: A, deviceId: DEVICE, mailboxId: id(402),
      event: { kind: "TEXT", eventId: id(302), sequence: 2,
        message: { id: id(102), conversationId: CONV, authorId: B, recipientId: A, body: "" } } });
    const gate = deferred();
    deliveryGate = gate;
    return gate;
  }

  it("keeps live rows through a focus refresh so chat actions stay usable", async () => {
    await readyWithDisplay();
    const accepted = displayOf();
    expect(accepted?.mode).toBe("CONNECTED");
    const gate = await holdInboundMedia();
    const published: boolean[] = [];
    const stop = runtime.subscribeMessagingRuntime(() => {
      if (state().accountId === A) published.push(!!state().displayProjections);
    });
    try {
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(requestLog).toContain(`GET:${id(202)}`), { timeout: 3000 });
      const mid = state();
      expect(mid.status).toBe("ready");
      // The rows survive the pass as a fresh identity: the new object fences
      // reads captured before it, while the conversation's own actions stay
      // available instead of greying out until the whole pass returns.
      expect(typeof mid.currentProjections?.[CONV]?.ownMuted).toBe("boolean");
      expect(mid.currentProjections?.[CONV]).toEqual(accepted);
      expect(mid.displayProjections?.[CONV]).toBe(accepted);
      // Stop observing presentation before the mute: a mutation is allowed to
      // revoke it, and only a routine pass is under test here.
      stop();
      const mute = runtime.setMessagingMuted(A, CONV, true);
      await vi.waitFor(() => expect(requestLog).toContain("MUTE"), { timeout: 3000 });
      gate.resolve();
      await expect(mute).resolves.toBeUndefined();
    } finally { stop(); gate.resolve(); }
    await waitForState((value) => value.status === "ready" && !!value.currentProjections);
    expect(published.every(Boolean)).toBe(true);
    expect(displayOf()?.mode).toBe("CONNECTED");
  });

  it("coalesces duplicate routine wakes without blanking presentation", async () => {
    await readyWithDisplay();
    const gate = await holdInboundMedia();
    const blanks: string[] = [];
    const stop = runtime.subscribeMessagingRuntime(() => {
      if (!state().displayProjections) blanks.push("blank");
    });
    try {
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(requestLog).toContain(`GET:${id(202)}`), { timeout: 3000 });
      // The two later wakes arrive while the first pass is still running; they
      // coalesce into one follow-up instead of starting competing passes.
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("online"));
      expect(state().currentProjections?.[CONV]?.mode).toBe("CONNECTED");
      expect(state().displayProjections).not.toBeNull();
    } finally { stop(); gate.resolve(); }
    // The superseded pass publishes the last accepted rows rather than a blank
    // frame, and the coalesced follow-up publishes the fresh authority.
    await waitForState((value) => value.status === "ready" && !!value.currentProjections);
    expect(blanks).toEqual([]);
    expect(displayOf()?.mode).toBe("CONNECTED");
  });

  it("revokes presentation with a relationship mutation and never repaints it from the queued pass", async () => {
    await readyWithDisplay();
    const accepted = displayOf();
    const gate = await holdInboundMedia();
    mutationGate = deferred();
    let ending: Promise<void> | undefined;
    try {
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(requestLog).toContain(`GET:${id(202)}`), { timeout: 3000 });
      ending = runtime.changeMessagingRelationship(A, CONV, "end");
      await mutationEntered.promise;
      const revoked = state();
      expect(revoked.currentProjections).toBeNull();
      // A blocked/ended relationship may not keep offering its old affordances.
      expect(revoked.displayProjections).toBeNull();
      const repainted: Array<string | null> = [];
      const stop = runtime.subscribeMessagingRuntime(() => {
        repainted.push(state().displayProjections?.[CONV]?.mode ?? null);
      });
      try {
        mutationGate.resolve(); gate.resolve();
        // The END refresh coalesces behind the running pass, so the routine
        // completion is the point where a stale display could have come back.
        await ending;
        await waitForState((value) => value.status === "ready" && value.currentProjections?.[CONV]?.mode === "REQUEST");
        expect(repainted).not.toContain("CONNECTED");
        expect(displayOf()?.mode).toBe("REQUEST");
      } finally { stop(); }
    } finally { gate.resolve(); mutationGate?.resolve(); await ending?.catch(() => undefined); }
    expect(accepted?.mode).toBe("CONNECTED");
  });

  it("clears presentation on offline so no stale action affordance survives", async () => {
    await readyWithDisplay();
    expect(displayOf()).not.toBeNull();
    online = false;
    window.dispatchEvent(new Event("offline"));
    expect(state().currentProjections).toBeNull();
    expect(state().displayProjections).toBeNull();
  });
});
