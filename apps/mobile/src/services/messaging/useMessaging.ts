import { useCallback, useRef, useSyncExternalStore } from "react";
import { useAuth } from "../../auth";
import { EMPTY_MESSAGING_SNAPSHOT, getMessagingRuntimeSnapshot, subscribeMessagingRuntime,
  type MessagingRuntimeSnapshot } from "./runtime";

/** Extra render-time scope fence: a newly rendered account must never observe
 * the previous account's snapshot while the auth effect is still pending.
 *
 * This requires a signed-in session, like every messaging surface. A person
 * card can be seen outside that shell (it guards itself with
 * `useOptionalAuth` before it mounts anything that reads messaging), so the
 * optional session never reaches this hook. */
function scopedSnapshot(accountId: string | undefined): MessagingRuntimeSnapshot {
  const snapshot = getMessagingRuntimeSnapshot();
  return snapshot.accountId === accountId ? snapshot : EMPTY_MESSAGING_SNAPSHOT;
}

/**
 * A slice of the store that re-renders its consumer only when the slice moved.
 *
 * The store publishes a new snapshot object for every change, so a consumer that
 * paints from a few fields re-renders for all the others: the conversation rail
 * was rebuilt for every thread gate and every revision move, neither of which
 * changes a row it shows. This keeps the previous slice while `equal` says the
 * new one is the same, so React is handed an unchanged value and commits
 * nothing.
 *
 * The slice is computed once per raw store value, never once per render, and
 * `select`/`equal` are read through refs, so an inline selector neither
 * resubscribes nor defeats that cache. `equal` must stay conservative: a field
 * that differs must be reported unequal, or the consumer keeps stale data.
 *
 * The value is read during render from the same scoped store, so a newly
 * rendered account can never observe the previous account's slice.
 */
function useMessagingSlice<T>(select: (snapshot: MessagingRuntimeSnapshot) => T,
  equal: (a: T, b: T) => boolean): T {
  const user = useAuth().user;
  const accountId = user?.id;
  const accountRef = useRef(accountId); accountRef.current = accountId;
  const selectRef = useRef(select); selectRef.current = select;
  const equalRef = useRef(equal); equalRef.current = equal;
  // The store value the cached slice came from, so a render that is not caused
  // by a publication reuses the slice instead of selecting it again.
  const cache = useRef<{ snapshot: MessagingRuntimeSnapshot | null; value: T } | null>(null);
  const getSelected = useCallback(() => {
    const snapshot = scopedSnapshot(accountRef.current);
    const before = cache.current;
    if (before && before.snapshot === snapshot) return before.value;
    const selected = selectRef.current(snapshot);
    const value = before && equalRef.current(before.value, selected) ? before.value : selected;
    cache.current = { snapshot, value };
    return value;
  }, []);
  const serverCache = useRef<{ value: T } | null>(null);
  const getServerSelected = useCallback(() => {
    if (!serverCache.current) serverCache.current = { value: selectRef.current(EMPTY_MESSAGING_SNAPSHOT) };
    return serverCache.current.value;
  }, []);
  return useSyncExternalStore(subscribeMessagingRuntime, getSelected, getServerSelected);
}

const identitySnapshot = (snapshot: MessagingRuntimeSnapshot) => snapshot;

/** The whole live snapshot, or a selected slice of it.
 *
 * With no selector this is the exact subscription every surface already had: a
 * publication hands back the new snapshot and the consumer re-renders. A caller
 * that names the fields it paints can pass `select` (and the equality for them)
 * and stop re-rendering for the rest. */
export function useMessaging(): MessagingRuntimeSnapshot;
export function useMessaging<T>(select: (snapshot: MessagingRuntimeSnapshot) => T,
  equal?: (a: T, b: T) => boolean): T;
export function useMessaging<T>(select?: (snapshot: MessagingRuntimeSnapshot) => T,
  equal?: (a: T, b: T) => boolean): MessagingRuntimeSnapshot | T {
  const selected = (select ?? identitySnapshot) as (snapshot: MessagingRuntimeSnapshot) => T | MessagingRuntimeSnapshot;
  return useMessagingSlice(selected, (equal ?? Object.is) as
    (a: T | MessagingRuntimeSnapshot, b: T | MessagingRuntimeSnapshot) => boolean);
}
