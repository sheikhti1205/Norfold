import { clearFeedCaches } from "../hooks/feedCache";
import { clearNearbySession } from "./nearby";
import { clearPhotoStore } from "./photoStore";
import { clearDocumentStore } from "./reportDocuments";
import { resetLocalAiForAccount } from "./ai/applicationAi";
import { clearDraft } from "./reportDraft";
import { clearAllConversationDrafts } from "./conversationDrafts";
import { clearMessagingRuntime } from "./messaging/runtime";
import { clearDriveBackup } from "./messaging/backupRuntime";
import { clearAccountIdentityCache } from "./accountLabels";

/**
 * Drops all user-scoped local data: the in-memory report draft, unsent chat
 * drafts, stashed photo Files, feed caches, and the private Nearby search
 * center. Must run on every sign-out path (explicit logout, Supabase
 * SIGNED_OUT, mid-session refresh failure), otherwise the next account inherits
 * the previous user's draft, photos, and search area.
 *
 * Phase A (Step 8): on-device AI residency is also released (in-flight
 * inference aborted, engines unloaded best-effort). Model downloads survive:
 * logout never wipes verified model files.
 */
export function clearUserScopedLocalState(): void {
  clearAccountIdentityCache();
  clearDriveBackup();
  clearMessagingRuntime();
  clearDraft();
  clearAllConversationDrafts();
  clearPhotoStore();
  clearDocumentStore();
  clearFeedCaches();
  clearNearbySession();
  void resetLocalAiForAccount();
}
