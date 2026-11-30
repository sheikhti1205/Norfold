// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

/**
 * A sliced consumer is not a plain subscriber: a publication that leaves its
 * fields untouched must not re-render it. The store is mocked at the module
 * boundary so the test owns every publication, and the real hook's cache and
 * equality are what is being measured.
 */
const store = vi.hoisted(() => {
  type Snapshot = {
    accountId: string | null;
    status: "closed" | "opening" | "ready" | "offline" | "error";
    conversations: Array<{ conversationId: string }>;
    currentProjections: null;
    displayProjections: null;
    threadSync: { conversationId: string; mode: string; missing: number } | null;
    error: string | null;
    revision: number;
    localReady: boolean;
  };
  let snapshot: Snapshot = {
    accountId: "u1", status: "ready", conversations: [], currentProjections: null,
    displayProjections: null, threadSync: null, error: null, revision: 1, localReady: true,
  };
  const listeners = new Set<() => void>();
  return {
    EMPTY_MESSAGING_SNAPSHOT: {
      accountId: null, status: "closed" as const, conversations: [] as unknown[], currentProjections: null,
      displayProjections: null, threadSync: null, restoration: null, error: null, revision: 0,
    },
    read: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    publish(next: Partial<Snapshot>) {
      snapshot = { ...snapshot, ...next };
      for (const listener of listeners) listener();
    },
  };
});

vi.mock("../../auth", () => ({ useAuth: () => ({ user: { id: "u1" } }) }));
vi.mock("./runtime", () => ({
  EMPTY_MESSAGING_SNAPSHOT: store.EMPTY_MESSAGING_SNAPSHOT,
  getMessagingRuntimeSnapshot: store.read,
  subscribeMessagingRuntime: store.subscribe,
}));

import { useMessaging } from "./useMessaging";

afterEach(cleanup);

it("re-renders a sliced consumer only when its slice moves", () => {
  let renders = 0;
  const { result } = renderHook(() => {
    renders++;
    return useMessaging((snapshot) => ({ status: snapshot.status, conversations: snapshot.conversations }),
      (a, b) => a.status === b.status && a.conversations === b.conversations);
  });
  expect(renders).toBe(1);
  expect(result.current.status).toBe("ready");
  // A thread gate and a revision move are not this slice.
  act(() => store.publish({ revision: 2, threadSync: { conversationId: "c", mode: "ready", missing: 0 } }));
  expect(renders).toBe(1);
  // The conversation list is.
  act(() => store.publish({ conversations: [{ conversationId: "c" }] }));
  expect(renders).toBe(2);
  expect(result.current.conversations).toHaveLength(1);
});
