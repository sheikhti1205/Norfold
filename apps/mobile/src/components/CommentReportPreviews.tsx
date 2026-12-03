import { createContext, useContext, useRef, type ReactNode } from "react";
import {
  ensureReportPreview, readReportPreview, retryReportPreview, subscribeReportPreview,
  type ReportPreviewSnapshot,
} from "../services/reportPreviewCache";

/**
 * One shared owner for comment report-reference resolution (M2 D5).
 *
 * The map itself now lives in `services/reportPreviewCache` so it survives this
 * provider: a comment list that refetches (a new `resetKey`) or a report bubble
 * the reader returns to no longer restarts from "Loading report…". This file is
 * only the React adapter — one store per `resetKey`, scoped so a payload read
 * under one account can never render for another.
 *
 * - a comment-list refetch passes a new key, so the store asks the cache for a
 *   different scope and never reads the previous list's snapshot; and
 * - an account switch passes a different key, so a late payload for the
 *   previous account can neither render nor suppress the new account's read.
 *
 * `read` returns `{ status: "loading" }` only for a genuinely cold id; every
 * other state comes from the cache, and a settled card is never blanked by a
 * revalidation.
 */

export type ReportPreviewEntry = ReportPreviewSnapshot;

export interface ReportPreviewStore {
  read(postId: string): ReportPreviewEntry;
  ensure(postId: string): void;
  retry(postId: string): void;
  subscribe(listener: () => void): () => void;
}

function createReportPreviewStore(scope: string): ReportPreviewStore {
  const listeners = new Set<() => void>();
  let scopeSubscription: (() => void) | null = null;
  const fanOut = () => {
    for (const listener of [...listeners]) listener();
  };

  return {
    read(postId) {
      return readReportPreview(scope, postId);
    },
    ensure(postId) {
      void ensureReportPreview(scope, postId);
    },
    retry(postId) {
      void retryReportPreview(scope, postId);
    },
    subscribe(listener) {
      listeners.add(listener);
      // The cache only keeps its ticker and its focus/visibility listeners
      // alive while something is subscribed; one scope subscription covers
      // every card in this list.
      if (!scopeSubscription) scopeSubscription = subscribeReportPreview(scope, null, fanOut);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && scopeSubscription) {
          scopeSubscription();
          scopeSubscription = null;
        }
      };
    },
  };
}

const ReportPreviewContext = createContext<ReportPreviewStore | null>(null);

export function useReportPreviewStore(): ReportPreviewStore {
  const store = useContext(ReportPreviewContext);
  if (!store) throw new Error("useReportPreview must be used within a ReportPreviewProvider");
  return store;
}

export function ReportPreviewProvider({
  children,
  resetKey,
}: {
  children: ReactNode;
  /** Change to read a different cache scope (list refetch, account switch). */
  resetKey: string;
}) {
  // A new key means a new store: pending reads settle into the cache under the
  // old scope, so they cannot deliver a stale payload to the new render. The ref
  // makes the store lifetime explicit — React does not guarantee `useMemo`
  // retention, and a silently discarded cache would re-read every card.
  const storeRef = useRef<{ key: string; store: ReportPreviewStore } | null>(null);
  if (!storeRef.current || storeRef.current.key !== resetKey) {
    storeRef.current = { key: resetKey, store: createReportPreviewStore(resetKey) };
  }
  return (
    <ReportPreviewContext.Provider value={storeRef.current.store}>
      {children}
    </ReportPreviewContext.Provider>
  );
}
