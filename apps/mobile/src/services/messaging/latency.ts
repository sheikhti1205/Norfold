/**
 * Chat wake → paint latency and hint arrivals, memory only.
 *
 * This is diagnostic instrumentation for the message fast path: a wake hint
 * arrives over Realtime, and the pass it triggers must publish the conversation
 * the reader is looking at soon after. Nothing here is telemetry — there is no
 * network call, no storage, no analytics and no production console output. The
 * data lives in bounded ring buffers for the lifetime of the process, so a
 * developer can ask `recentLatencySamples()` (or `recentHintArrivals()`) from a
 * devtools console instead of instrumenting the app again.
 *
 * A hint is only ever paired with a paint that names the same conversation:
 * a hint whose conversation is unknown (or that never gets a matching paint) is
 * dropped rather than reported as an unmeasurable sample. That is why the
 * arrival ring exists: it records every hint that reached the inbox channel,
 * with or without a conversation id, so an empty latency ring can be read as
 * "no hint" instead of "hint arrived, unmeasured".
 */
export interface ChatLatencySample {
  /** Conversation the hint named; absent signals are never sampled. */
  conversationId?: string;
  /** Milliseconds from the hint to the pass that published its data. */
  ms: number;
  /** Wall-clock time the sample was taken. */
  at: number;
}

/** How a hint can be acted on once it has been routed. */
export type ChatHintRoute = "direct" | "wide" | "synthetic" | "push";

/** One hint as it reached the inbox channel, before it was acted on. */
export interface ChatHintArrival {
  /** Monotonic local timestamp (ms since the runtime started). */
  at: number;
  /** Conversation the hint named, or null when the server named none. */
  conversationId: string | null;
  /** Inbox channel status when the hint reached the handler, or null. */
  channelStatus: string | null;
  /** Route the router actually took; null until routing, unknown at arrival. */
  route: ChatHintRoute | null;
}

/** Samples retained for inspection; older ones are overwritten. */
const SAMPLE_LIMIT = 50;
/** Arrivals retained for inspection; older ones are overwritten. */
const ARRIVAL_LIMIT = 100;
/** Hints allowed to wait for a paint before the oldest is dropped. */
const PENDING_LIMIT = 20;
/** A hint with no paint in this window is treated as unmeasurable. */
const PENDING_TTL_MS = 10_000;

const samples: ChatLatencySample[] = [];
const arrivals: ChatHintArrival[] = [];
const pending: Array<{ conversationId: string; at: number }> = [];

/** Monotonic where the runtime provides it; the wall clock is the fallback. */
function monotonicNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/**
 * Record that a wake hint for `conversationId` arrived. A hint without a
 * conversation id cannot be paired with a conversation paint, so it is ignored
 * instead of being reported as a sample that never completes.
 */
export function markHintReceived(conversationId?: string): void {
  if (typeof conversationId !== "string" || conversationId.length === 0) return;
  const at = Date.now();
  const cutoff = at - PENDING_TTL_MS;
  // Entries are appended in arrival order, so anything expired (or anything
  // beyond the cap) sits at the front.
  while (pending.length > 0 && ((pending[0]?.at ?? at) < cutoff || pending.length >= PENDING_LIMIT)) {
    pending.shift();
  }
  pending.push({ conversationId, at });
}

/**
 * Record that the pass carrying the pending hint published `conversationId`.
 * Oldest matching hint wins; a paint with no waiting hint records nothing.
 */
export function markConversationPainted(conversationId: string): void {
  const at = Date.now();
  const cutoff = at - PENDING_TTL_MS;
  const index = pending.findIndex(
    (entry) => entry.conversationId === conversationId && entry.at >= cutoff,
  );
  if (index < 0) return;
  const hint = pending[index]!;
  pending.splice(index, 1);
  const sample: ChatLatencySample = { conversationId, ms: Math.max(0, at - hint.at), at };
  samples.push(sample);
  while (samples.length > SAMPLE_LIMIT) samples.shift();
  // Development-only: a release build records the sample but never logs it.
  // eslint-disable-next-line no-console -- development-only; release builds drop this branch.
  if (import.meta.env.DEV) console.debug(`[chat] wake→paint ${sample.ms}ms`, conversationId);
}

/** Most recent samples, oldest first. A copy: callers cannot mutate the buffer. */
export function recentLatencySamples(): readonly ChatLatencySample[] {
  return samples.slice();
}

/**
 * Record that a hint reached the inbox channel, BEFORE any account/identity
 * guard. A hint with no conversation id, or one fenced off by a sign-out, still
 * appears here; the route is unknown at arrival and is left null. Memory only:
 * no ids beyond the routing hint, no bodies, no persistence, no logging.
 */
export function recordHintArrival(
  conversationId: string | null | undefined,
  channelStatus: string | null | undefined,
): void {
  arrivals.push({
    at: monotonicNow(),
    conversationId: typeof conversationId === "string" && conversationId.length > 0 ? conversationId : null,
    channelStatus: typeof channelStatus === "string" && channelStatus.length > 0 ? channelStatus : null,
    route: null,
  });
  while (arrivals.length > ARRIVAL_LIMIT) arrivals.shift();
}

/** Drop every recorded arrival (account switch or sign-out). */
export function resetHintArrivals(): void {
  arrivals.length = 0;
}

/**
 * Stamp the route onto the newest arrival, once, from the routing decision.
 * `conversationId` must be the id this dispatch named (null for none): it keeps
 * a later account-wide dispatch from mis-stamping an earlier arrival that was
 * fenced before it could be routed. An arrival nothing routed keeps null.
 */
export function markHintRoute(route: ChatHintRoute, conversationId: string | null | undefined): void {
  const arrival = arrivals[arrivals.length - 1];
  if (!arrival || arrival.route !== null) return;
  const hinted = typeof conversationId === "string" && conversationId.length > 0 ? conversationId : null;
  if (arrival.conversationId !== hinted) return;
  arrival.route = route;
}

/** Most recent arrivals, oldest first. A copy: callers cannot mutate the buffer. */
export function recentHintArrivals(): readonly ChatHintArrival[] {
  return arrivals.slice();
}

/**
 * Debug surface for an attached devtools session. The installed app is a
 * bundled WebView, so a console cannot import this module; the rings are
 * reachable through one read-only, non-enumerable global instead. It holds no
 * data of its own and exposes only the same copies the exports return.
 */
function installLatencyDebugGlobal(): void {
  if (typeof globalThis === "undefined") return;
  Object.defineProperty(globalThis, "__norfoldLatency", {
    value: Object.freeze({
      samples: recentLatencySamples,
      arrivals: recentHintArrivals,
    }),
    enumerable: false,
    // Redefinable so a fresh module evaluation (tests, fast refresh) replaces
    // the bag instead of throwing on the already-installed one.
    configurable: true,
    writable: false,
  });
}

installLatencyDebugGlobal();
