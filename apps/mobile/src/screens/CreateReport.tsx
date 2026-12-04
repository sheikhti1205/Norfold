import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { Capacitor } from "@capacitor/core";
import { isReleasedCategory, type Category, type PostType } from "@norfold/shared";
import { useAuth } from "../auth";
import { Button } from "../components/Button";
import { tiptapToMarkdown } from "../components/RichTextEditor";
import { measureDescription } from "../services/richText";
import type { Editor } from "@tiptap/react";
import type { LocationValue } from "../components/LocationPicker";
import { announce } from "../components/LiveRegion";
import { MAX_REPORT_PHOTOS, publishReport, publishReportWithAttachments, publishReportWithPhotos } from "../services/posts";
import { clearDraft, draftGeneration, draftIsMeaningful, loadDraft, saveDraft } from "../services/reportDraft";
import type { ReportDraft, ReportDocumentRef, ReportPhotoRef } from "../services/reportDraft";
import {
  MAX_REPORT_ATTACHMENTS,
  REPORT_DOCUMENT_MIMES,
  clearDocumentStore,
  dropStashedDocument,
  formatReportDocumentSize,
  getStashedDocument,
  persistStashedDocuments,
  reportDocumentKindLabel,
  reportDocumentRejection,
  restoreStashedDocuments,
  stashDocumentFile,
  type ReportDocument,
} from "../services/reportDocuments";
import { friendlyError } from "../utils/friendlyErrors";
import { isNativeCameraAvailable, normalizeForUpload, type PickedPhoto } from "../services/photo";
import { chooseNativeImage, chooseNativeImages, importNativeImageUri, importedImageToFile } from "../services/media/nativeMedia";
import { ClientError } from "../utils/clientErrors";
import { ACCEPTED_STILL_FORMATS_LABEL, ACCEPTED_STILL_MIME_TYPES, isAcceptedStillMime, UPLOAD_MAX_BYTES } from "../services/media/mediaPolicy";
import { AnimatePresence, motion } from "framer-motion";
import { ReportMediaPicker } from "../components/ReportMediaPicker";
import { CameraCapture } from "../components/CameraCapture";
import { MediaViewer } from "../components/MediaViewer";
import { ConfirmDialog } from "../components/AdaptiveTaskSurface";
import { TaskScreen } from "../components/TaskScreen";
import { historyDepth, registerBackInterceptor } from "../components/backNavigation";
import { ReportEditor, type ReportEditorErrors, type ReportEditorValues } from "../components/ReportEditor";
import { fadeVariants, motionDurations, motionEasings } from "../components/uiMotion";
import { createHashRegistry, formatBatchNotice, processReportBatch } from "../services/media/reportBatch";
import { computeSha256Hex } from "../services/media/dedupe";
import {
  dropStashedPhoto,
  clearPhotoStore,
  getStashedPhoto,
  getStashedPhotoMeta,
  persistStashedPhotos,
  reviveNativePhotos,
  restoreStashedPhotos,
  stashPhotoFile,
} from "../services/photoStore";
import { todayInputValue, isFutureDate } from "../utils/dates";
import { isValidPostYouTubeUrl } from "../utils/youtubeUrl";
import { useKeyboardInset } from "../hooks/keyboardInset";
import { profileFor } from "../services/ai/modelProfiles";
import type { GenerateFn } from "../services/ai/types";
import {
  LocalRouteError,
  NARROW_TASK_PROFILE_ID,
  generateForCategoryLive,
  generateForFieldsLive,
  nlHelperState,
} from "../services/liveNarrowTasks";
import { NL_SUGGESTION_FAILURE_NOTE, NL_SUGGESTION_LOW_MEMORY_NOTE } from "./nlHelperCopy";
import { getApplicationAi } from "../services/ai/applicationAi";
import { DROPPED_CATEGORY_NOTE } from "../services/reportSuggestionNotes";
import {
  suggestReportFields,
  type ReportFieldSuggestion,
  type ReportSuggestionField,
} from "../services/reportFieldSuggestions";
import {
  suggestCategoryForText,
  type CategorySuggestion,
} from "../services/categorySuggestion";
import { diag, startActionTrace, clearAmbientTrace } from "../services/diag";
import { PublishOutcomeUncertainError, UploadCancelledError } from "../services/publishOutcome";


/** Batch status notice crossfade (queued -> processing -> ready/failed). */
const statusCrossfade = {
  type: "tween",
  duration: motionDurations.fast,
  ease: motionEasings.inOut,
} as const;

/** Upload progress bar interpolates only as far as real observed progress. */
const uploadBarTransition = {
  type: "tween",
  duration: motionDurations.standard,
  ease: motionEasings.out,
} as const;

/** Upload transport ceiling (canonical UPLOAD_MAX_BYTES — mirrors the bucket
 * safety bound) applied to the normalized derivative, never to the user's
 * source. The accepted set is the canonical ACCEPTED_STILL_MIME_TYPES and
 * the gate is isAcceptedStillMime (L-CONSOLIDATE: no local list — the
 * picker, the gates below, and the advertised sentence all read one
 * source). Sources up to 100 MB in JPEG/PNG/WebP/GIF/HEIC/HEIF/AVIF/BMP
 * are accepted when platform-readable; normalization downsamples to a
 * bounded derivative first. */
const ACCEPTED_IMAGE_TYPES: readonly string[] = ACCEPTED_STILL_MIME_TYPES;
const MAX_IMAGE_BYTES = UPLOAD_MAX_BYTES;

/**
 * FBX-001: one native selection item. Preparation is deferred to `resolve` so
 * the batch can convert items one at a time (order, per-item failure, progress,
 * cancel) through the canonical native processor — never through a File/HTML
 * bridge fallback. A camera capture resolves its already-bounded derivative; a
 * gallery item imports its granted `content://` URI.
 */
interface NativePick {
  picked: PickedPhoto;
  resolve: (opts?: { signal?: AbortSignal }) => Promise<File>;
}

/** Client-side validation mirrors server (W6 #17). */
const TITLE_MIN = 3;
const TITLE_MAX = 120;
const DESCRIPTION_MIN = 10;
const DESCRIPTION_MAX = 3000;
const LOCATION_LABEL_MAX = 200;

/** Check if a date string is a valid calendar date in YYYY-MM-DD format. */
function isValidCalendarDate(isoDate: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return false;
  const parts = isoDate.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** A draft photo came from native capture but has no stashed File yet. */
function canCreateObjectUrl(): boolean {
  return typeof URL !== "undefined" && typeof URL.createObjectURL === "function";
}

/**
 * Preview URL for a report photo. ALWAYS the validated File's object URL —
 * never the picker's original URI. Picker format metadata is unreliable (an
 * HEIC file mislabeled as JPG converts fine in the native processor but would
 * preview as a broken original), while the File bytes are exactly what was validated,
 * hashed and will be published. The original native URI is retained
 * separately on `picked` for recovery and provenance. Callers revoke blob
 * URLs on remove/clear/unmount.
 */
function previewUrlFor(file: File): string {
  return canCreateObjectUrl() ? URL.createObjectURL(file) : "";
}

/** Keeps only categories that are live for submission; staged/unknown ones are dropped. */
function releasedCategoryOrEmpty(value: string | null | undefined): Category | "" {
  return value && isReleasedCategory(value) ? (value as Category) : "";
}

/** Ordered photo ids for a draft: the durable list, else the legacy first-photo field. */
function draftPhotoIds(draft: ReportDraft | null): string[] {
  if (draft?.photoIds?.length) return draft.photoIds;
  return draft?.photoId ? [draft.photoId] : [];
}

/** Ref lookup for a photo id: the durable per-photo ref, else legacy first-photo fields. */
function draftPhotoRef(draft: ReportDraft | null, id: string): ReportPhotoRef | null {
  const ref = draft?.photoRefs?.find((r) => r.id === id);
  if (ref) return ref;
  if (draft?.photoId === id) {
    return {
      id,
      nativeUri: draft.photoNativeUri,
      webPath: draft.photoWebPath,
      format: draft.photoFormat,
    };
  }
  return null;
}

/** Native picked value for a durable ref (null when there is no native URI). */
function refToPicked(ref: ReportPhotoRef | null): PickedPhoto | null {
  const uri = ref?.nativeUri;
  if (!uri || uri.startsWith("blob:")) return null;
  const web = ref?.webPath;
  return {
    nativeUri: uri,
    webPath: web && !web.startsWith("blob:") ? web : uri,
    format: ref?.format ?? "jpg",
    id: crypto.randomUUID(),
    motionPhoto: ref?.motionPhoto,
  };
}

/** Draft photos with a native ref but no stashed File (revivable via importNativeImageUri). */
function findPendingNativeRestores(
  draft: ReportDraft | null,
): { id: string; picked: PickedPhoto }[] {
  const pending: { id: string; picked: PickedPhoto }[] = [];
  for (const id of draftPhotoIds(draft)) {
    if (getStashedPhoto(id)) continue;
    const ref = draftPhotoRef(draft, id);
    const uri = ref?.nativeUri;
    if (!uri || uri.startsWith("blob:")) continue;
    const web = ref?.webPath;
    pending.push({
      id,
      picked: {
        nativeUri: uri,
        webPath: web && !web.startsWith("blob:") ? web : uri,
        format: ref?.format ?? "jpg",
        id: crypto.randomUUID(),
      },
    });
  }
  return pending;
}

/**
 * The "Suggest details" action's transports.
 *
 * Live on-device composers (`liveNarrowTasks`, strictly local: a natural-language
 * description of someone's lost property must never leave the device, so a local
 * failure surfaces as-is and is never escalated to a network transport). Tests
 * inject fakes one level down, by mocking the composer modules, so this is not a
 * test seam and is not exported. Suggestions-only contract is unchanged (never
 * publish, never auto-apply).
 */
const aiSuggestDeps: {
  generateForFields: GenerateFn;
  generateForCategory: GenerateFn;
} = {
  generateForFields: generateForFieldsLive,
  generateForCategory: generateForCategoryLive,
};

/**
 * The live route's own timeout receipt.
 *
 * The field op deliberately collapses every non-abort engine failure into
 * `RUNTIME_ERROR` before it returns (see `nlHelperCopy`), so a route timeout is
 * no longer distinguishable in the `AiResult`. The thrown error at the generate
 * seam still carries the route's denial reason; capture it there.
 */
function isRouteTimeoutError(error: unknown): boolean {
  return error instanceof LocalRouteError && error.denialReason === "TIMEOUT";
}

/**
 * The native helper refused the load because the device is under memory
 * pressure. It is a recoverable "not now", never a missing or broken install.
 */
function isRouteLowMemoryError(error: unknown): boolean {
  return error instanceof LocalRouteError && error.denialReason === "LOW_MEMORY";
}

/**
 * Report AI is an Android-only on-device capability: the canonical platform
 * predicate, not the generic native one (iOS builds do not ship the helper).
 */
function reportAiAvailable(): boolean {
  return Capacitor.isNativePlatform() === true && Capacitor.getPlatform?.() === "android";
}

/**
 * §8 keyboard composition mode, in one place:
 *
 * - `KEYBOARD_PHOTO_FRACTION` is the share of the visible area above the IME
 *   the photo carousel may keep (the spec's 35–45% band, at its middle);
 * - `KEYBOARD_PHOTO_MIN_PX` keeps a short viewport from collapsing a photo to a
 *   sliver — under it the photo holds a usable size and the form scrolls;
 * - `KEYBOARD_TAIL_PX` is the scroll tail the form gains so the last field (and
 *   the formatting rail) can always be scrolled clear of the keyboard.
 */
const KEYBOARD_PHOTO_FRACTION = 0.4;
const KEYBOARD_PHOTO_MIN_PX = 120;
const KEYBOARD_TAIL_PX = 8;

/**
 * A field suggestion that would overwrite what the person already wrote. The
 * write waits on the app's canonical alert dialog, so the question keeps the
 * task surface's layering, focus return and Back consumption instead of a
 * native browser prompt.
 */
interface AiFieldReplacement {
  /** Suggestion key this write resolves once it lands. */
  resolveKey: string;
  field: ReportSuggestionField;
  value: string;
}

const REPLACE_SUGGESTION_TITLE: Record<ReportSuggestionField, string> = {
  title: "Replace the existing title with this suggestion?",
  description: "Replace the existing description with this suggestion?",
  date: "Replace the existing date with this suggestion?",
  category: "Replace the existing category with this suggestion?",
};

export function CreateReport() {
  const { user } = useAuth();
  // A mounted route can outlive an auth change. Unmount its entire form/editor
  // before the new account can see or autosave any of the previous owner's state.
  return <ReportForm key={user?.id ?? "signed-out"} />;
}

function ReportForm() {
  const { user } = useAuth();
  const navigate = useNavigate();
  // §8: while the person is typing the description the composer switches to a
  // composition layout — the description and its formatting rail stay above the
  // IME, the photos keep ~40% of what is left, and the form gains a scroll tail.
  // Sticky rather than fixed, and no programmatic scrolling: opening the keyboard
  // must not reflow the fields or fight the browser's own scroll-into-view.
  const keyboard = useKeyboardInset();
  // Composition mode belongs to the description being edited, not to "a keyboard
  // is up": a docked editor would otherwise sit over whichever field the person
  // taps next — including the one the IME just scrolled into view.
  const [descriptionFocused, setDescriptionFocused] = useState(false);
  const composing = keyboard.open && descriptionFocused;
  const photoBudgetPx = Math.max(
    KEYBOARD_PHOTO_MIN_PX,
    Math.round(keyboard.viewportHeightPx * KEYBOARD_PHOTO_FRACTION),
  );
  // The tail is reserved whenever the keyboard is up, whichever field has focus,
  // so the focused field can always be brought clear of the IME.
  const formStyle = keyboard.open
    ? { paddingBottom: keyboard.insetPx + KEYBOARD_TAIL_PX }
    : undefined;
  // Per-account draft: each signed-in account restores only its own report.
  const accountId = user?.id ?? null;
  const renderGeneration = draftGeneration(accountId);
  const [initialDraft] = useState(() => loadDraft(accountId));
  const [type, setType] = useState<PostType>(initialDraft?.type ?? "LOST");
  const [title, setTitle] = useState(initialDraft?.title ?? "");
  const [description, setDescription] = useState(initialDraft?.description ?? "");
  const [category, setCategory] = useState<Category | "">(
    releasedCategoryOrEmpty(initialDraft?.category),
  );
  const [eventDate, setEventDate] = useState(initialDraft?.eventDate ?? todayInputValue());
  const [location, setLocation] = useState<LocationValue>(
    initialDraft?.location ?? {
      label: "",
      latitude: null,
      longitude: null,
    },
  );
  const [youtubeUrl, setYoutubeUrl] = useState(initialDraft?.youtubeUrl ?? "");
  /**
   * Text restored from the retired free-text helper. Older drafts can hold a
   * note the person typed there and nowhere else, so it is preserved verbatim
   * (only the edges are trimmed) until they explicitly recover it into the
   * description or discard it. It is never merged into the description by
   * itself, never sent to the suggestion helper, and never published alone.
   */
  const [savedNote, setSavedNote] = useState<string | null>(() => {
    const note = (initialDraft?.aiSuggestInput ?? "").trim();
    return note ? note : null;
  });
  const [savedNoteOpen, setSavedNoteOpen] = useState(false);
  /** Ordered report photos (0–5), restored from the durable per-account draft. */
  interface ReportPhoto {
    id: string;
    file: File;
    previewUrl: string;
    picked: PickedPhoto | null;
    /** SHA-256 of raw bytes, used for exact duplicate detection. */
    hash?: string;
  }
  function initialPhotos(draft: ReportDraft | null): ReportPhoto[] {
    const restored: ReportPhoto[] = [];
    for (const id of draftPhotoIds(draft).slice(0, MAX_REPORT_PHOTOS)) {
      const stashed = getStashedPhoto(id);
      if (!stashed || restored.some((p) => p.id === id)) continue;
      const ref = draftPhotoRef(draft, id);
      const nativeUri = ref?.nativeUri;
      const restoredPicked =
        nativeUri && !nativeUri.startsWith("blob:")
          ? {
              nativeUri,
              webPath: ref?.webPath && !ref.webPath.startsWith("blob:") ? ref.webPath : nativeUri,
              format: ref?.format ?? "jpg",
              id: crypto.randomUUID(),
            }
          : (getStashedPhotoMeta(id)?.picked ?? null);
      restored.push({
        id,
        file: stashed,
        previewUrl: previewUrlFor(stashed),
        picked: restoredPicked,
      });
    }
    return restored;
  }
  const [photos, setPhotos] = useState<ReportPhoto[]>(() => initialPhotos(initialDraft));
  const photosRef = useRef(photos);
  const [photoRecoveryReady, setPhotoRecoveryReady] = useState(() => draftPhotoIds(initialDraft).length === 0);
  /** Ordered PDF/text files. Bytes live in services/reportDocuments. */
  const [documents, setDocuments] = useState<ReportDocument[]>([]);
  const documentsRef = useRef<ReportDocument[]>([]);
  const [documentRecoveryReady, setDocumentRecoveryReady] = useState(
    () => (initialDraft?.documentRefs?.length ?? 0) === 0,
  );
  const [failedDocumentIds, setFailedDocumentIds] = useState<string[]>([]);
  const [documentErrors, setDocumentErrors] = useState<string[]>([]);
  const [documentSaveWarning, setDocumentSaveWarning] = useState(false);
  // The document picker input is mounted only after its control is pressed, so
  // the photo path keeps its existing always-present input and the document
  // input costs nothing until it is used. This is a plain WebView file input on
  // every platform: the Android shell already relies on the same control for
  // feedback attachments, so report documents are not gated on the native
  // camera bridge.
  const [documentInputOpen, setDocumentInputOpen] = useState(false);
  const restorePromiseRef = useRef<Promise<void>>(Promise.resolve());
  const [editorResetKey, setEditorResetKey] = useState(0);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmRemovePhotos, setConfirmRemovePhotos] = useState(false);
  // The pending suggestion write that would replace existing field content.
  const [aiConfirmReplace, setAiConfirmReplace] = useState<AiFieldReplacement | null>(null);
  const [previewPhotoId, setPreviewPhotoId] = useState<string | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const hashRegistryRef = useRef(createHashRegistry());
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // Serializes overlapping picker work (R-073): a second action queues behind
  // the first instead of racing the shared hash registry or the 5-photo cap.
  // Coalesced (Lane C): rapid gallery re-taps must not pile full batches, so
  // a still-queued gallery batch is superseded by the latest selection (drop
  // the obsolete queued batch, keep the latest). Camera shutter presses are
  // never coalescable — each is an irreplaceable capture that must be kept.
  // The backlog is surfaced in the status line (pickBacklog) instead of being
  // silently inherited at submit. pickQueueRef always drains to idle so
  // onSubmit still snapshots settled work.
  interface PendingPickBatch {
    kind: "native" | "web";
    /** A still-queued batch with coalescable=true is superseded by a newer one. */
    coalescable: boolean;
    nativeItems?: NativePick[];
    webItems?: File[];
  }
  const pickQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pickRunningRef = useRef(false);
  const pickPendingRef = useRef<PendingPickBatch[]>([]);
  const pickDrainResolveRef = useRef<(() => void) | null>(null);
  const [pickBacklog, setPickBacklog] = useState(0);
  async function drainPickQueue(): Promise<void> {
    for (;;) {
      const next = pickPendingRef.current.shift();
      setPickBacklog(pickPendingRef.current.length);
      if (!next) break;
      try {
        if (next.kind === "native") await runNativeBatch(next.nativeItems ?? []);
        else await runWebBatch(next.webItems ?? []);
      } catch {
        // Per-batch failures are reported via screen state, never via the queue.
      }
    }
    pickRunningRef.current = false;
    setPickBacklog(0);
    pickDrainResolveRef.current?.();
    pickDrainResolveRef.current = null;
  }
  const enqueuePending = (batch: PendingPickBatch): void => {
    const pending = pickPendingRef.current;
    const tail = pending[pending.length - 1];
    if (batch.coalescable && tail?.coalescable && tail.kind === batch.kind) {
      // Drop the obsolete queued batch; the latest selection supersedes it.
      pending[pending.length - 1] = batch;
    } else {
      pending.push(batch);
    }
    setPickBacklog(pending.length);
    if (!pickRunningRef.current) {
      pickRunningRef.current = true;
      pickQueueRef.current = new Promise<void>((resolve) => {
        pickDrainResolveRef.current = resolve;
      });
      void drainPickQueue();
    }
  };
  /** Per-batch photo conversion progress ("Processing N of M") + cancel. */
  const [pickProgress, setPickProgress] = useState<{ done: number; total: number } | null>(null);
  const pickAbortRef = useRef<AbortController | null>(null);
  function cancelPick(): void {
    pickAbortRef.current?.abort();
  }
  /** Multi-photo publish progress ("Uploading i/N") + cooperative cancel. */
  const [uploadProgress, setUploadProgress] = useState<{ completed: number; total: number } | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  function cancelUpload(): void {
    uploadAbortRef.current?.abort();
  }
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(initialDraft?.publishOutcome === "uncertain");
  const [error, setError] = useState<string | null>(null);
  const [photoSaveWarning, setPhotoSaveWarning] = useState(false);
  const [photoRestoreError, setPhotoRestoreError] = useState(false);
  const [photoLimitNotice, setPhotoLimitNotice] = useState<string | null>(null);
  // Per-file pick failures ("name: reason"), reset on every new pick. The old
  // single generic message could only describe the last failure when several
  // files failed for different reasons.
  const [photoFileErrors, setPhotoFileErrors] = useState<string[]>([]);
  // FBX-001: a native item that could not be prepared becomes a named, retryable
  // row (not a silent drop, not a File-bridge fallback). The row keeps the item's
  // own resolver so Retry re-runs the canonical native processor for just that
  // item; Remove discards it. Reset on every new pick.
  interface FailedPick {
    key: string;
    /** 1-based label within the selection that produced it. */
    position: number;
    reason: string;
    pick: NativePick;
  }
  const [failedPicks, setFailedPicks] = useState<FailedPick[]>([]);
  const [fieldErrors, setFieldErrors] = useState<{
    title?: string;
    description?: string;
    category?: string;
    eventDate?: string;
    locationLabel?: string;
    youtubeUrl?: string;
  }>({});
  const validationSummaryRef = useRef<HTMLParagraphElement>(null);
  const [validationAttempt, setValidationAttempt] = useState(0);
  useEffect(() => {
    if (validationAttempt > 0) validationSummaryRef.current?.focus();
  }, [validationAttempt]);
  const submitting = useRef(false);
  // Mount/account lifetime. The form is keyed by account, so this is false as
  // soon as the screen is left or the account is replaced. Every continuation
  // after an await must check it before touching drafts, photos or navigation:
  // an abandoned publish settling later belongs to a form that no longer exists.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);
  const traceIdRef = useRef<string | null>(null);
  const descriptionEditorRef = useRef<Editor | null>(null);
  const descriptionLiveRef = useRef(description);
  // Report AI is Android-only, and opening this form is the eligibility
  // signal for the load-only warm-up: no download, no generation, and a warm-up
  // failure stays silent so entering the form never shows an AI error.
  const reportAiEligible = reportAiAvailable();
  useEffect(() => {
    if (!reportAiEligible) return;
    void getApplicationAi().prewarmNeedle().catch(() => {});
  }, [reportAiEligible]);
  // --- Suggest details from what is written (§11 narrow helper) -----------
  // The local text/category helper reads the title and description the person
  // already wrote and surfaces reviewable per-field patches.
  // Suggestions only: accepting one writes exactly that one field, after an
  // explicit confirm when it would replace existing text; Keep sends nothing
  // (no setter, no network). Nothing here publishes, auto-applies, or touches
  // draft/photo lifecycle, and nothing here names a model, a provider or a
  // confidence score — those are diagnostics, not consumer copy.
  const [aiFieldPatches, setAiFieldPatches] = useState<ReportFieldSuggestion[]>([]);
  const [aiFieldDroppedCategory, setAiFieldDroppedCategory] = useState(false);
  const [aiCatSuggestion, setAiCatSuggestion] = useState<CategorySuggestion | null>(null);
  const [aiCatDropped, setAiCatDropped] = useState(false);
  const [aiSuggestBusy, setAiSuggestBusy] = useState(false);
  const [aiSuggestError, setAiSuggestError] = useState<string | null>(null);
  // MINOR-2: the not-set-up sentence tells the person to open Manage local
  // tools, so this surface owes them that control — this screen has no other
  // way there.
  const [aiSuggestManageModels, setAiSuggestManageModels] = useState(false);
  const [aiSuggestResolved, setAiSuggestResolved] = useState<Record<string, boolean>>({});
  // Generation token: a response that resolves after
  // a newer request started — or after unmount — is stale and dropped, never
  // rendered into another request's panel.
  const aiSuggestGen = useRef(0);
  const aiSuggestAbort = useRef<AbortController | null>(null);

  function aiSuggestResolve(key: string): void {
    setAiSuggestResolved((previous) => ({ ...previous, [key]: true }));
  }

  /** Commit one reviewed suggestion and retire its chip. */
  function aiSuggestWrite(replacement: AiFieldReplacement): void {
    if (replacement.field === "title") {
      setTitle(replacement.value);
    } else if (replacement.field === "description") {
      descriptionLiveRef.current = replacement.value;
      setDescription(replacement.value);
    } else if (replacement.field === "date") {
      setEventDate(replacement.value);
    } else {
      setCategory(replacement.value as Category);
    }
    aiSuggestResolve(replacement.resolveKey);
  }

  function aiSuggestApplyField(patch: ReportFieldSuggestion): void {
    const replacement: AiFieldReplacement = {
      resolveKey: `field:${patch.field}`,
      field: patch.field,
      value: patch.suggestedValue,
    };
    if (patch.field === "title") {
      // An empty field takes the suggestion silently; replacing typed content asks.
      if (title.trim() && patch.suggestedValue !== title) {
        setAiConfirmReplace(replacement);
        return;
      }
    } else if (patch.field === "description") {
      if (description.trim() && patch.suggestedValue !== description) {
        setAiConfirmReplace(replacement);
        return;
      }
    } else if (patch.field === "date") {
      // Validation gates are preserved: only a real, non-future calendar date
      // may land in the form. Free-text date hints ("yesterday") stay manual.
      if (!isValidCalendarDate(patch.suggestedValue) || isFutureDate(patch.suggestedValue)) return;
      if (eventDate !== patch.suggestedValue) {
        setAiConfirmReplace(replacement);
        return;
      }
    } else if (patch.field === "category") {
      // Double-guard: built patches are released, but the form never accepts
      // an unreleased value even if a service regresses.
      if (!isReleasedCategory(patch.suggestedValue)) return;
      if (category && patch.suggestedValue !== category) {
        setAiConfirmReplace(replacement);
        return;
      }
    }
    aiSuggestWrite(replacement);
  }

  function aiSuggestApplyCategory(suggestion: CategorySuggestion): void {
    if (!isReleasedCategory(suggestion.suggestedCategory)) return;
    const replacement: AiFieldReplacement = {
      resolveKey: "categorySuggestion",
      field: "category",
      value: suggestion.suggestedCategory,
    };
    if (category && suggestion.suggestedCategory !== category) {
      setAiConfirmReplace(replacement);
      return;
    }
    aiSuggestWrite(replacement);
  }

  function aiSuggestStop(): void {
    aiSuggestAbort.current?.abort();
  }

  /**
   * §11: the sentence a failed/empty suggestion deserves, asked of the device.
   *
   * "Nothing found to suggest" was said even when the helper was absent on this
   * device, which blames the person's sentence for a device state. The state
   * decides the copy (CF-040 F6 pattern, one map in `nlHelperCopy`), and the
   * answer is dropped if the request went stale while the state was read.
   */
  async function aiSuggestFailureNote(gen: number): Promise<string | null> {
    const state = await nlHelperState();
    if (aiSuggestGen.current !== gen) return null;
    // Only `not-set-up` can be changed by the person, and only that state's copy
    // names an action — so only there does the control appear.
    setAiSuggestManageModels(state === "not-set-up");
    return NL_SUGGESTION_FAILURE_NOTE[state];
  }

  async function aiSuggestRequest(): Promise<void> {
    // Round-3 review NIT-1: a NEW attempt invalidates the older one BEFORE any
    // of the early returns, not only on the path that reaches the model. Both
    // synchronous paths below write a message of their own, and an older attempt
    // whose device probe is still pending must not be able to overwrite it (nor,
    // later, decorate a discarded form).
    aiSuggestAbort.current?.abort();
    const gen = ++aiSuggestGen.current;
    const controller = new AbortController();
    aiSuggestAbort.current = controller;
    setAiSuggestManageModels(false);
    // The one primary description (plus the title beside it) is the input. There
    // is no second text box to fall back to, and nothing is sent until the
    // person asks.
    const text = `${title} ${description}`.trim();
    if (!text) {
      // This attempt never reaches the model, so it is not busy: the older
      // attempt's `finally` is stale by generation and will not clear the flag.
      aiSuggestAbort.current = null;
      setAiSuggestBusy(false);
      setAiSuggestError("Add a title or a description first, then choose Suggest details.");
      return;
    }
    // IF-108: both ops are served by the same on-device structured (tool) model
    // as Smart Search, so they must be parsed with that model's profile. The
    // prose profile's `[thought]` envelope truncated tool output and silently
    // dropped the whole suggestion set.
    const profile = profileFor(NARROW_TASK_PROFILE_ID);
    if (!profile) {
      // Unreachable with today's catalogue (the narrow-task profile always
      // resolves), kept deliberately: a build that narrows the catalogue must
      // say so rather than send an undefined profile into the op.
      aiSuggestAbort.current = null;
      setAiSuggestBusy(false);
      setAiSuggestError("Suggestions aren't available here. Keep writing — nothing is blocked.");
      return;
    }
    setAiSuggestBusy(true);
    setAiSuggestError(null);
    setAiFieldPatches([]);
    setAiFieldDroppedCategory(false);
    setAiCatSuggestion(null);
    setAiCatDropped(false);
    setAiSuggestResolved({});
    // The generate seam's own receipts for THIS attempt. They live outside the
    // `try` because a throw from the op still has to answer with the memory
    // condition the seam already observed; a `catch` cannot read a binding
    // scoped to the `try` block.
    let fieldRouteTimedOut = false;
    let fieldRouteLowMemory = false;
    try {
      // The on-device router serves ONE inference at a time: a competing route
      // begun while the first is still settling is rejected as busy (the
      // `extract-report-fields` op keeps its lease until native completion
      // settles). Run the field extraction first, render it, and only then ask
      // for the optional category — never two native operations at once.
      // The op flattens an engine failure into `RUNTIME_ERROR`, so observe the
      // route's own timeout and memory receipts at the generate seam before
      // that happens.
      const generateForFields: GenerateFn = async (prompt, options) => {
        try {
          return await aiSuggestDeps.generateForFields(prompt, options);
        } catch (error) {
          if (isRouteTimeoutError(error)) fieldRouteTimedOut = true;
          if (isRouteLowMemoryError(error)) fieldRouteLowMemory = true;
          throw error;
        }
      };
      const fieldsResult = await suggestReportFields(
        generateForFields,
        text,
        profile,
        { signal: controller.signal },
      );
      if (aiSuggestGen.current !== gen) return; // stale: drop, never render
      if (fieldsResult.ok) {
        setAiFieldPatches([...fieldsResult.value.suggestions]);
        setAiFieldDroppedCategory(fieldsResult.value.droppedCategory);
      } else if (fieldsResult.error.errorClass === "CANCELLED") {
        // No affordance to clear here: the flag is reset at the top of every
        // attempt, so a cancelled field op cannot be observing a live one.
        setAiSuggestError("Suggestion stopped.");
      } else if (fieldRouteLowMemory) {
        // Memory pressure is the device's answer, not a missing install: say so
        // calmly, offer no reinstall, and keep the form usable.
        setAiSuggestManageModels(false);
        setAiSuggestError(NL_SUGGESTION_LOW_MEMORY_NOTE);
      } else {
        const note = await aiSuggestFailureNote(gen);
        if (note !== null) setAiSuggestError(note);
      }
      // Stop, a newer attempt, or unmount invalidates the rest of this run:
      // the category op must never start under a stale generation.
      if (aiSuggestGen.current !== gen) return;
      if (controller.signal.aborted) {
        // A Stop that landed while a failure note was being read must not leave
        // that note (or its install affordance) standing with no op left to
        // cancel — the person's last action was Stop.
        setAiSuggestManageModels(false);
        setAiSuggestError("Suggestion stopped.");
        return;
      }
      // A timed-out field route very likely still holds the native lease: the
      // visible request returns at its bound while the coordinator keeps the
      // gate busy until tracked native work settles. Starting the optional
      // category op into that window only earns a "runtime is busy" failure, so
      // skip it. Genuine non-timeout failures still get the category fallback,
      // and the field result (or its failure note) is already rendered.
      if (fieldRouteTimedOut) return;
      // The same memory condition would refuse the category op too, and the
      // calm note is already on screen: do not spend a second load or replace
      // that note with a generic failure.
      if (fieldRouteLowMemory) return;
      // Field patches are already reviewable at this point. Ask the classifier
      // only when the extraction did not itself assign a released category —
      // asking again would duplicate the same useful answer and spend a second
      // serial native operation.
      const fieldAssignedCategory =
        fieldsResult.ok &&
        fieldsResult.value.suggestions.some((patch) => patch.field === "category");
      if (fieldAssignedCategory) return;
      let categoryLowMemory = false;
      const generateForCategory: GenerateFn = async (prompt, options) => {
        try {
          return await aiSuggestDeps.generateForCategory(prompt, options);
        } catch (error) {
          if (isRouteLowMemoryError(error)) categoryLowMemory = true;
          throw error;
        }
      };
      const categoryResult = await suggestCategoryForText(
        generateForCategory,
        text.slice(0, 280),
        profile,
        { signal: controller.signal },
      );
      if (aiSuggestGen.current !== gen) return; // stale: drop
      if (categoryResult.ok) {
        setAiCatSuggestion(categoryResult.value.suggestion);
        setAiCatDropped(categoryResult.value.dropped);
      } else if (categoryResult.error.errorClass === "CANCELLED") {
        setAiSuggestManageModels(false);
        setAiSuggestError("Suggestion stopped.");
      } else if (categoryLowMemory) {
        setAiSuggestManageModels(false);
        setAiSuggestError(NL_SUGGESTION_LOW_MEMORY_NOTE);
      } else if (fieldsResult.ok) {
        // A failed category op never blocks field patches; the failure shows
        // only when there is nothing else to review.
        setAiCatDropped(false);
      } else {
        const note = await aiSuggestFailureNote(gen);
        if (note !== null) setAiSuggestError(note);
      }
    } catch {
      if (aiSuggestGen.current !== gen) return; // stale: drop
      if (fieldRouteLowMemory) {
        setAiSuggestManageModels(false);
        setAiSuggestError(NL_SUGGESTION_LOW_MEMORY_NOTE);
        return;
      }
      const note = await aiSuggestFailureNote(gen);
      if (note !== null) setAiSuggestError(note);
    } finally {
      if (aiSuggestGen.current === gen) {
        setAiSuggestBusy(false);
        aiSuggestAbort.current = null;
      }
    }
  }

  // Unmount (or StrictMode remount) invalidates any in-flight suggestion
  // request: its late resolution is stale and must never populate the panel.
  useEffect(() => () => {
    aiSuggestGen.current++;
    aiSuggestAbort.current?.abort();
  }, []);

  // Durable mount restore: rehydrate persisted photo bytes,
  // then reopen native-ref slots through photoStore's canonical revive
  // (reviveNativePhotos → NorfoldMedia importNativeImageUri),
  // then merge everything into state in draft order. Never touches the editor.
  // Unrecoverable slots are NAMED (failedPhotoIds) instead of a bare boolean:
  // publish stays blocked until the user retries or explicitly removes the
  // unavailable photos, so a report can never silently publish with missing
  // attachments and the screen can never wedge in a non-publishable state.
  const [failedPhotoIds, setFailedPhotoIds] = useState<string[]>([]);
  const recoveringRef = useRef(false);

  async function recoverPhotos(isCancelled: () => boolean): Promise<void> {
    if (recoveringRef.current) return;
    recoveringRef.current = true;
    const generation = renderGeneration;
    try {
      setPhotoRestoreError(false);
      setFailedPhotoIds([]);
      const draftIds = draftPhotoIds(initialDraft).slice(0, MAX_REPORT_PHOTOS);
      const missing = new Set<string>();
      try {
        await restoreStashedPhotos(accountId);
      } catch {
        for (const id of draftIds) missing.add(id);
      }
      if (isCancelled() || generation !== draftGeneration(accountId)) return;
      const pendings = findPendingNativeRestores(initialDraft);
      // FBX-030: revive through photoStore's canonical registry path only
      // (reviveNativePhotos → importNativeImageUri). A durable ref must be a
      // granted content URI; anything else (a blob:, a deleted capture with no
      // stashed File) and any unreachable/failed processor run is classified
      // into `failed` and named below. The old HTML/File revive (photoToFile)
      // is gone: it could not read a content URI and silently produced a dead
      // attachment — this screen never falls back to it.
      const revive = await reviveNativePhotos(pendings, {
        accountId,
        isCancelled: () => isCancelled() || generation !== draftGeneration(accountId),
      });
      if (isCancelled() || generation !== draftGeneration(accountId)) return;
      for (const id of revive.failed) missing.add(id);
      const revived = new Set(revive.restored);
      for (const id of draftIds) {
        if (photosRef.current.some((p) => p.id === id)) continue;
        if (revived.has(id)) continue;
        if (getStashedPhoto(id)) continue;
        missing.add(id);
      }
      // Mixed-success contract: every recovered slot is merged into state
      // FIRST (revived Files are restashed under their ORIGINAL ids so
      // draft references, ordering and persistence stay coherent), and only
      // then are the failed slots reported. Removing an unavailable photo can
      // therefore never drop a successfully converted sibling.
      const next = [...photosRef.current];
      for (const id of draftIds) {
        if (next.some((p) => p.id === id)) continue;
        const file = getStashedPhoto(id);
        if (!file) continue;
        const ref = draftPhotoRef(initialDraft, id);
        const picked = revived.has(id)
          ? getStashedPhotoMeta(id)?.picked ?? refToPicked(ref) ?? null
          : refToPicked(ref) ?? getStashedPhotoMeta(id)?.picked ?? null;
        next.push({
          id,
          file,
          previewUrl: previewUrlFor(file),
          picked,
        });
      }
      const registry = createHashRegistry();
      const unique: ReportPhoto[] = [];
      const duplicateIds: string[] = [];
      for (const item of next) {
        if (!draftIds.includes(item.id)) {
          unique.push(item);
          continue;
        }
        try {
          const hash = await computeSha256Hex(item.file);
          if (registry.has(hash)) {
            duplicateIds.push(item.id);
            continue;
          }
          registry.add(hash);
          unique.push({ ...item, hash });
        } catch {
          unique.push(item);
        }
      }
      if (isCancelled() || generation !== draftGeneration(accountId)) return;
      for (const id of duplicateIds) dropStashedPhoto(id, accountId);
      hashRegistryRef.current = registry;
      photosRef.current = unique;
      setPhotos(unique);
      const failed = draftIds.filter((id) => missing.has(id) && !unique.some((p) => p.id === id));
      if (failed.length > 0) {
        setFailedPhotoIds(failed);
        setPhotoRestoreError(true);
        return;
      }
      setPhotoRecoveryReady(true);
    } catch {
      // A restore can fail in ways no per-photo affordance can express (a
      // hostile draft, a broken registry). Name every slot the draft asked for
      // that state does not hold and hand the outcome to the recovery UI, so
      // this path can never leave publish gated with nothing to act on. With
      // nothing outstanding there is nothing to restore, so the form opens.
      if (isCancelled() || generation !== draftGeneration(accountId)) return;
      const outstanding = draftPhotoIds(initialDraft)
        .slice(0, MAX_REPORT_PHOTOS)
        .filter((id) => !photosRef.current.some((p) => p.id === id));
      setFailedPhotoIds(outstanding);
      setPhotoRestoreError(outstanding.length > 0);
      if (outstanding.length === 0) setPhotoRecoveryReady(true);
    } finally {
      recoveringRef.current = false;
    }
  }

  async function recoverDocuments(isCancelled: () => boolean): Promise<void> {
    const generation = renderGeneration;
    const refs = initialDraft?.documentRefs ?? [];
    if (refs.length === 0) {
      setDocumentRecoveryReady(true);
      return;
    }
    setFailedDocumentIds([]);
    setDocumentSaveWarning(false);
    const missing = new Set<string>();
    try {
      await restoreStashedDocuments(accountId);
    } catch {
      // IndexedDB unavailable is not proof the live session lost its Files:
      // the in-memory store below is still checked before anything is named.
    }
    if (isCancelled() || generation !== draftGeneration(accountId)) return;
    const restored: ReportDocument[] = [];
    for (const ref of refs) {
      const document = getStashedDocument(accountId, ref.id);
      if (document) restored.push(document);
      else missing.add(ref.id);
    }
    documentsRef.current = restored;
    setDocuments(restored);
    if (missing.size > 0) {
      setFailedDocumentIds([...missing]);
      setDocumentRecoveryReady(false);
      return;
    }
    setDocumentRecoveryReady(true);
  }

  useEffect(() => {
    let cancelled = false;
    // The mount promise is never awaited bare: a rejection must not surface as
    // an unhandled rejection, and the recoverers own the visible outcome.
    restorePromiseRef.current = (async () => {
      await recoverPhotos(() => cancelled).catch(() => {});
      await recoverDocuments(() => cancelled).catch(() => {});
    })();
    return () => {
      cancelled = true;
    };
    // Mount-only: accountId is fixed for the signed-in session mount.
  }, []);

  /** Manual retry after a failed recovery: re-gates publish until it settles. */
  function retryPhotoRecovery(): void {
    setPhotoRecoveryReady(false);
    restorePromiseRef.current = recoverPhotos(() => false).catch(() => {});
  }

  /**
   * Explicit, confirmed prune of the named unrecoverable slots. Draft text and
   * recovered photos are untouched; the autosave effect then persists the
   * pruned photo list, so the dead-end can never recur for these ids.
   */
  function removeUnavailablePhotos(): void {
    if (failedPhotoIds.length === 0) return;
    setConfirmRemovePhotos(true);
  }

  function applyPhotoPrune(): void {
    for (const id of failedPhotoIds) dropStashedPhoto(id, accountId);
    setFailedPhotoIds([]);
    setPhotoRestoreError(false);
    setPhotoRecoveryReady(true);
    announce("Unavailable photos removed. Recovered photos kept.");
  }

  /** Human labels ("Photo 2") for failed slots in draft order. */
  function failedPhotoLabels(ids: string[]): string {
    const order = draftPhotoIds(initialDraft).slice(0, MAX_REPORT_PHOTOS);
    const labels = ids.map((id) => {
      const position = order.indexOf(id);
      return position === -1 ? "a photo" : `Photo ${position + 1}`;
    });
    return labels.length === 1 ? labels[0]! : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
  }

  /** Names (or "a document") for document refs that could not be recovered. */
  function failedDocumentLabels(ids: string[]): string {
    const refs = initialDraft?.documentRefs ?? [];
    const labels = ids.map((id) => {
      const name = refs.find((ref) => ref.id === id)?.name?.trim();
      return name || "a document";
    });
    return labels.length === 1 ? labels[0]! : `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
  }

  // Preserve the draft across in-app navigation (Help and map helper) AND
  // process death: cheap JSON metadata on every form/photo change (per
  // account), photo bytes via the separate photo effect below. Legacy
  // first-photo fields are still written for older readers.
  useEffect(() => {
    const first = photos[0] ?? null;
    saveDraft(
      {
        publishOutcome: uncertain ? "uncertain" : undefined,
        type,
        title,
        description,
        category,
        eventDate,
        location,
        youtubeUrl,
        // Keep a restored legacy note inside its own draft lifetime: it survives
        // autosave and navigation until the person recovers or discards it, and
        // a draft that never had one never grows the key.
        ...(savedNote ? { aiSuggestInput: savedNote } : {}),
        photoId: photoRecoveryReady ? first?.id ?? null : initialDraft?.photoId ?? null,
        photoNativeUri: photoRecoveryReady ? first?.picked?.nativeUri ?? null : initialDraft?.photoNativeUri ?? null,
        photoWebPath: photoRecoveryReady ? first?.picked?.webPath ?? first?.previewUrl ?? null : initialDraft?.photoWebPath ?? null,
        photoFormat: photoRecoveryReady ? first?.picked?.format ?? null : initialDraft?.photoFormat ?? null,
        photoIds: photoRecoveryReady ? photos.map((p) => p.id) : draftPhotoIds(initialDraft),
        photoRefs: photoRecoveryReady ? photos.map((p) => ({
          id: p.id,
          name: p.file.name,
          type: p.file.type,
          size: p.file.size,
          nativeUri: p.picked?.nativeUri ?? null,
          webPath: p.picked?.webPath ?? null,
          format: p.picked?.format ?? null,
          motionPhoto: p.picked?.motionPhoto,
        })) : initialDraft?.photoRefs ?? [],
        documentRefs: documentRecoveryReady
          ? documents.map((document): ReportDocumentRef => ({
              id: document.id,
              name: document.name,
              type: document.mime,
              size: document.size,
            }))
          : initialDraft?.documentRefs ?? [],
      },
      accountId,
      renderGeneration,
    );
  }, [type, title, description, category, eventDate, location, youtubeUrl, savedNote, photos, documents, accountId, renderGeneration, uncertain, photoRecoveryReady, documentRecoveryReady]);

  // Photo bytes follow the photo set only (not every keystroke): the registry
  // mirrors memory authoritatively, so removals are pruned on write.
  // Order-only changes (reorder) skip the byte snapshot: display order lives in
  // the JSON draft autosave below, and accepted Files are immutable, so an
  // unchanged id/size/name/type set means the bytes are already durable.
  //
  // Durability contract: persistedPhotoSigRef marks only the signature whose
  // write SUCCEEDED. A failed write leaves it untouched so the same photo set
  // is retried automatically (manual Retry button or the next effect run) —
  // a failed persist is never represented as a durable snapshot.
  const persistedPhotoSigRef = useRef<string | null>(null);
  const [photoSaveRetryKey, setPhotoSaveRetryKey] = useState(0);
  // True while a photo-byte write is in flight. The failure warning clears
  // only on a confirmed durable write — never optimistically when Retry is
  // pressed — and a "Saving photos…" status covers the in-flight window.
  const [photoSavePending, setPhotoSavePending] = useState(false);
  useEffect(() => {
    if (!photoRecoveryReady) return;
    const sig = photos
      .map((p) => `${p.id}:${p.file.size}:${p.file.name}:${p.file.type}`)
      .sort()
      .join("|");
    if (persistedPhotoSigRef.current === sig) return;
    let cancelled = false;
    setPhotoSavePending(true);
    // Warning-only persist: a resolved non-durable report (bytes that cannot
    // survive process death) warns just like a real storage failure, without
    // dropping the live session photos.
    void persistStashedPhotos(accountId).then(
      (report) => {
        if (cancelled) return;
        const durable = report ? report.durable : false;
        setPhotoSaveWarning(!durable);
        setPhotoSavePending(false);
        if (durable) persistedPhotoSigRef.current = sig;
      },
      () => { if (!cancelled) { setPhotoSaveWarning(true); setPhotoSavePending(false); } },
    );
    return () => { cancelled = true; };
  }, [photos, accountId, photoRecoveryReady, photoSaveRetryKey]);

  // Document bytes follow the document set only. A failed write leaves the
  // signature unset so the next change retries, and the visible warning says the
  // snapshot is not durable rather than pretending it is.
  const persistedDocumentSigRef = useRef<string | null>(null);
  useEffect(() => {
    if (!documentRecoveryReady) return;
    const sig = documents
      .map((document) => `${document.id}:${document.size}:${document.name}:${document.mime}`)
      .sort()
      .join("|");
    if (persistedDocumentSigRef.current === sig) return;
    let cancelled = false;
    void persistStashedDocuments(accountId).then(
      ({ durable }) => {
        if (cancelled) return;
        setDocumentSaveWarning(!durable);
        if (durable) persistedDocumentSigRef.current = sig;
      },
      () => { if (!cancelled) setDocumentSaveWarning(true); },
    );
    return () => { cancelled = true; };
  }, [documents, accountId, documentRecoveryReady]);

  // Document picker: the hidden input exists only while the control is in use.
  // The focus listener re-arms it if the native picker closed with no change,
  // and a successful change closes it explicitly.
  useEffect(() => {
    if (!documentInputOpen) return;
    const close = () => setDocumentInputOpen(false);
    window.addEventListener("focus", close, { once: true });
    return () => window.removeEventListener("focus", close);
  }, [documentInputOpen]);

  const attachDocumentInput = useCallback((node: HTMLInputElement | null) => {
    // Opening in the ref callback keeps the browser's user-gesture context.
    if (node) node.click();
  }, []);

  function retryPhotoSave(): void {
    // Deliberately NOT clearing the warning here: it clears only after the
    // retry's durable write confirms. The pending status covers the gap.
    setPhotoSaveRetryKey((key) => key + 1);
  }

  // Blob lifecycle (W6 #16): revoke preview URLs on unmount but KEEP stashed Files.
  // Remount recreates object URLs from the stashed Files (all 5 slots via the
  // durable draft + photo registry).
  const mediaPickerPhotos = useMemo(
    () =>
      photos.map((p) => ({
        id: p.id,
        webPath: p.previewUrl,
        motionPhoto: p.picked?.motionPhoto,
      })),
    [photos],
  );
  useEffect(() => {
    return () => {
      for (const p of photosRef.current) {
        if (p.previewUrl.startsWith("blob:")) URL.revokeObjectURL(p.previewUrl);
      }
    };
  }, []);

  // The discard is destructive, so it asks through the canonical dialog inside
  // this task surface rather than a browser prompt.
  function discardDraft() {
    if (!draftHasContent) return;
    setConfirmDiscard(true);
  }

  /**
   * Explicit recovery of a note restored from the retired helper. Before this
   * tap the note is only kept in the draft: it is never written into the
   * description, never folded into suggestion input, and never published. An
   * empty description takes the note as-is; a written one is appended to,
   * never replaced, so the person's own text always wins. The note then leaves
   * the draft, so a clean draft carries no legacy key.
   */
  function recoverSavedNote(): void {
    if (!savedNote) return;
    const current = descriptionLiveRef.current;
    patchEditor({ description: current.trim() ? `${current}\n\n${savedNote}` : savedNote });
    setSavedNote(null);
    setSavedNoteOpen(false);
    announce("Saved note moved to the description.");
  }

  function discardSavedNote(): void {
    setSavedNote(null);
    setSavedNoteOpen(false);
    announce("Saved note discarded.");
  }

  /**
   * An uncertain publish pauses the form until the person reconciles it. They
   * come back from My Reports to the same content, so the pause is lifted here
   * and nothing else changes: only the outcome flag, never a field or a photo.
   */
  function clearUncertainOutcome() {
    setUncertain(false);
    // The failure message's instruction ("check My Reports before trying
    // again") is exactly what the person just did, so it goes with the lock.
    setError(null);
    announce("Publishing resumed. Your draft is unchanged.");
  }

  // Component state only: a storage read here would answer from the draft the
  // autosave effect has not written yet, and never re-run when it does. Text is
  // not the whole answer — a text-less draft whose photos failed recovery is
  // still something the person must be able to discard, or the failed-recovery
  // screen wedges with no way out. Slots still pending recovery come from
  // `initialDraft`, the draft this component loaded once at mount. Once
  // recovery settles only live state counts, so a confirmed prune cannot leave a
  // phantom photo behind. A form holding nothing has nothing to discard, so the
  // control is unavailable rather than silently doing nothing.
  const draftHasContent = useMemo(() => {
    const current = {
      type,
      title,
      description,
      category,
      eventDate,
      location,
      youtubeUrl,
      aiSuggestInput: savedNote ?? undefined,
    };
    const hasPhotos =
      photos.length > 0 ||
      failedPhotoIds.length > 0 ||
      (!photoRecoveryReady && draftPhotoIds(initialDraft).length > 0);
    const hasDocuments =
      documents.length > 0 ||
      failedDocumentIds.length > 0 ||
      (!documentRecoveryReady && (initialDraft?.documentRefs?.length ?? 0) > 0);
    return draftIsMeaningful(current) || hasPhotos || hasDocuments;
  }, [type, title, description, category, eventDate, location, youtubeUrl, savedNote, photos, documents, failedPhotoIds, failedDocumentIds, accountId, initialDraft, photoRecoveryReady, documentRecoveryReady]);

  function clearDraftAndReset() {
    clearDraft(accountId);
    // Round-3 review MINOR-1: the discard is authoritative for in-flight work
    // too. A suggestion still awaiting the device probe is invalidated here, so
    // its note cannot be written back onto the emptied form — which, on
    // `not-set-up`, would re-render the install link on a draft that no longer
    // exists. The older attempt's `finally` is stale by generation, so this is
    // also where its busy flag is cleared.
    aiSuggestAbort.current?.abort();
    aiSuggestGen.current++;
    aiSuggestAbort.current = null;
    setAiSuggestBusy(false);
    setType("LOST");
    setTitle("");
    descriptionLiveRef.current = "";
    setDescription("");
    setCategory("");
    setEventDate(todayInputValue());
    setLocation({ label: "", latitude: null, longitude: null });
    setYoutubeUrl("");
    // The helper's note and install affordance belong to this draft, so they
    // clear with it.
    setAiSuggestManageModels(false);
    setAiSuggestError(null);
    // A restored legacy note belongs to the discarded draft too: once the draft
    // is gone there is nothing left to recover it into.
    setSavedNote(null);
    setSavedNoteOpen(false);
    clearPhotos();
    clearDocuments();
    // A failed recovery must never wedge the screen: discarding resolves the
    // recovery gate so a completely new report can be started immediately.
    setFailedPhotoIds([]);
    setPhotoRestoreError(false);
    setPhotoRecoveryReady(true);
    setDocumentRecoveryReady(true);
    setUncertain(false);
    announce("Report draft discarded.");
  }

  /** Photo slots left after documents consume shared attachment slots. */
  function photoSlotLimit(): number {
    return Math.max(0, Math.min(MAX_REPORT_PHOTOS, MAX_REPORT_ATTACHMENTS - documentsRef.current.length));
  }

  function attachmentSlotsRemaining(): number {
    return Math.max(0, MAX_REPORT_ATTACHMENTS - photosRef.current.length - documentsRef.current.length);
  }

  function onPickDocuments(files: FileList | File[] | null): void {
    if (!files) return;
    const errors: string[] = [];
    const next = [...documentsRef.current];
    for (const file of Array.from(files)) {
      if (MAX_REPORT_ATTACHMENTS - photosRef.current.length - next.length <= 0) {
        errors.push(`${file.name}: reports hold up to ${MAX_REPORT_ATTACHMENTS} attachments.`);
        continue;
      }
      const rejection = reportDocumentRejection(file);
      if (rejection) {
        errors.push(`${file.name}: ${rejection}`);
        continue;
      }
      next.push(stashDocumentFile(file, accountId));
    }
    documentsRef.current = next;
    setDocuments(next);
    setDocumentErrors(errors);
  }

  function removeDocument(id: string): void {
    dropStashedDocument(accountId, id);
    documentsRef.current = documentsRef.current.filter((document) => document.id !== id);
    setDocuments(documentsRef.current);
    setFailedDocumentIds((current) => current.filter((failed) => failed !== id));
    setDocumentErrors([]);
  }

  function removeUnavailableDocuments(): void {
    for (const id of failedDocumentIds) dropStashedDocument(accountId, id);
    documentsRef.current = documentsRef.current.filter((document) => !failedDocumentIds.includes(document.id));
    setDocuments(documentsRef.current);
    setFailedDocumentIds([]);
    setDocumentRecoveryReady(true);
    announce("Unavailable documents removed. Other attachments kept.");
  }

  function retryDocumentRecovery(): void {
    setFailedDocumentIds([]);
    setDocumentErrors([]);
    void recoverDocuments(() => false);
  }

  function clearDocuments(): void {
    documentsRef.current = [];
    setDocuments([]);
    setFailedDocumentIds([]);
    setDocumentErrors([]);
    setDocumentSaveWarning(false);
    clearDocumentStore(accountId);
  }

  function acceptPickedPhoto(file: File, photo: PickedPhoto | null, hash?: string): string {
    const id = stashPhotoFile(file, { picked: photo ?? null, accountId });
    const preview = previewUrlFor(file);
    const next = [...photosRef.current, { id, file, previewUrl: preview, picked: photo ?? null, hash }];
    // Update the ref synchronously too: queued async work and publish read the
    // ref, not the render-time state, so they must not observe a stale list.
    photosRef.current = next;
    setPhotos(next);
    return id;
  }

  /**
   * Add a whole gallery batch in selection order using exact-byte duplicate
   * detection. One unreadable item never discards the others (R-065, R-068,
   * R-071, R-081).
   */
  /**
   * Queue a native gallery/camera batch. Gallery re-taps are coalescable (a
   * still-queued selection is superseded by the latest); camera captures are
   * irreplaceable and always run.
   */
  function onPickBatch(picks: NativePick[], opts?: { coalescable?: boolean }): void {
    setError(null);
    setPhotoFileErrors([]);
    // Sibling failed rows are preserved: a retry removes only its own row
    // (retryFailedPick) and a new batch appends its failures at completion,
    // so re-picking while failures are pending never destroys them.
    enqueuePending({ kind: "native", coalescable: opts?.coalescable ?? false, nativeItems: picks });
  }

  /**
   * Convert one native batch in selection order with per-photo progress.
   * Each item is converted at CURRENT capacity (photosRef is updated
   * synchronously on accept): an invalid item never consumes a slot or
   * prevents later valid items in the same selection from arriving (R-065,
   * R-068, R-071, R-081). Cancelling aborts the remaining items;
   * already-accepted tiles stay. Failures are labeled by selection position
   * ("Photo 2") — never by native URIs, which must not leak into the
   * interface. FBX-001: preparation goes through the injected native
   * converter, so a failure becomes a retryable row instead of a File fallback.
   */
  async function runNativeBatch(picks: NativePick[]): Promise<void> {
    await restorePromiseRef.current;
    const remaining = photoSlotLimit() - photosRef.current.length;
    if (remaining <= 0) {
      // Documents may be what consumed the shared slots; name the real limit
      // rather than the photo cap the form no longer offers.
      const limit = photoSlotLimit();
      setPhotoLimitNotice(limit === 0
        ? "All attachment slots are used by documents. Remove a document to add photos."
        : `Reports hold up to ${limit} photos in a fixed order. Remove one first.`);
      return;
    }
    const controller = new AbortController();
    pickAbortRef.current = controller;
    setPickProgress({ done: 0, total: picks.length });
    let accepted = 0;
    let duplicates = 0;
    let unreadable = 0;
    let overflow = 0;
    // Policy rejections (a converted file that is still over the transport
    // ceiling or not a supported type) stay plain messages: retrying the same
    // bytes cannot help. Preparation failures become retryable rows instead.
    const policyFailures: string[] = [];
    const failedRows: FailedPick[] = [];
    let cancelled = false;
    try {
      for (const [selectionIndex, item] of picks.entries()) {
        if (controller.signal.aborted) {
          cancelled = true;
          break;
        }
        // The picker was asked for `remaining`, but a vendor picker can ignore
        // that limit. Refuse here too, so a draft whose slots are partly held
        // by documents can never accept more photos than the form offers.
        if (photoSlotLimit() - photosRef.current.length <= 0) {
          overflow += 1;
          setPickProgress({ done: selectionIndex + 1, total: picks.length });
          continue;
        }
        const position = selectionIndex + 1;
        const result = await processReportBatch(
          [item.picked],
          photosRef.current.length,
          hashRegistryRef.current,
          (photo, file, hash) => {
            if (!isAcceptedStillMime(file.type) || file.size > MAX_IMAGE_BYTES) {
              hashRegistryRef.current.delete(hash);
              unreadable += 1;
              policyFailures.push(`Photo ${position}: ${file.size > MAX_IMAGE_BYTES
                ? "that photo is still too large after preparing. Try a smaller image or re-save it as JPEG."
                : `that file isn't a supported photo. Choose a ${ACCEPTED_STILL_FORMATS_LABEL} photo.`}`);
              return;
            }
            acceptPickedPhoto(file, photo, hash);
            accepted += 1;
          },
          selectionIndex,
          {
            signal: controller.signal,
            // FBX-001: the canonical native processor (never photoToFile's fetch).
            // The batch signal reaches the native import so a cancel aborts
            // the in-flight item instead of waiting it out.
            convert: (_photo, opts) => item.resolve({ signal: opts?.signal }),
          },
        );
        duplicates += result.duplicates.length;
        unreadable += result.unreadable.length;
        overflow += result.overflow.length;
        for (const failed of result.unreadable) {
          failedRows.push({
            key: item.picked.id,
            position: failed.index + 1,
            reason: failed.reason,
            pick: item,
          });
        }
        setPickProgress({ done: selectionIndex + 1, total: picks.length });
        if (controller.signal.aborted || result.cancelled) {
          cancelled = true;
          break;
        }
      }
      setPhotoFileErrors(policyFailures);
      // Append: failures from an earlier batch (or a retried row's
      // siblings) stay until the user retries or dismisses them.
      setFailedPicks((current) => [...current, ...failedRows]);
      const notice = formatBatchNotice(accepted, duplicates, unreadable, overflow, photoSlotLimit());
      setPhotoLimitNotice(
        cancelled
          ? [notice, "cancelled"].filter(Boolean).join(" · ") || "Photo processing cancelled."
          : notice || null,
      );
      diag("report.picker.batch", {
        picked: picks.length,
        accepted,
        duplicates,
        unreadable,
        overflow,
        cancelled,
      }, { traceId: traceIdRef.current ?? undefined });
    } finally {
      pickAbortRef.current = null;
      setPickProgress(null);
    }
  }

  /** FBX-001: re-run the canonical native processor for one failed item. */
  function retryFailedPick(key: string): void {
    const target = failedPicks.find((f) => f.key === key);
    if (!target) return;
    setFailedPicks((current) => current.filter((f) => f.key !== key));
    onPickBatch([{ picked: target.pick.picked, resolve: target.pick.resolve }]);
  }

  /** FBX-001: discard one failed item without touching the recovered photos. */
  function dismissFailedPick(key: string): void {
    setFailedPicks((current) => current.filter((f) => f.key !== key));
  }

  /**
   * Web file-input path: the SAME sequential contract as the native batch
   * (processReportBatch). Files are validated in selection order and only
   * successfully accepted files consume the five-photo capacity — an
   * unreadable first file never starves a valid second one. A digest failure
   * rejects the photo outright instead of accepting it hashless, which would
   * silently break the exact-duplicate guarantee.
   * Async-safe: the work runs on the pick queue, and publish awaits the queue
   * before snapshotting, so a fast "pick then publish" never drops a photo.
   */
  function onPickFiles(files: FileList | File[] | null): void {
    if (!files || files.length === 0) return;
    const list = Array.from(files);
    setError(null);
    setPhotoFileErrors([]);
    enqueuePending({ kind: "web", coalescable: true, webItems: list });
  }

  async function runWebBatch(list: File[]): Promise<void> {
    await restorePromiseRef.current;
    let accepted = 0;
    let duplicates = 0;
    let unreadable = 0;
    let overflow = 0;
    // Per-file failures: when several files fail for different reasons the
    // user must see WHICH filename caused WHICH failure, not one generic
    // message that only describes the last error.
    const failures: string[] = [];
    for (const file of list) {
      if (photoSlotLimit() - photosRef.current.length <= 0) {
        overflow += 1;
        continue;
      }
      // Normalize-first: HEIC/HEIF/AVIF/BMP sources normalize to a bounded
      // JPEG/PNG/WebP derivative. The pre-gate only rejects empty files and
      // obvious non-images; anything image-like goes through preparation so a
      // readable source is never refused for its declared type.
      if (file.size === 0) {
        failures.push(`${file.name}: that file is empty. Choose a photo file and try again.`);
        unreadable += 1;
        continue;
      }
      let payload: File;
      try {
        payload = await normalizeForUpload(file);
      } catch (err) {
        failures.push(`${file.name}: ${friendlyError(err).message}`);
        unreadable += 1;
        continue;
      }
      // Transport ceiling applies to the normalized derivative only.
      if (!isAcceptedStillMime(payload.type) || payload.size > MAX_IMAGE_BYTES) {
        failures.push(`${file.name}: that photo is still too large after preparing. Try a smaller image or re-save it as JPEG.`);
        unreadable += 1;
        continue;
      }
      let digest: string;
      try {
        digest = await computeSha256Hex(payload);
      } catch {
        failures.push(`${file.name}: that photo could not be verified. Please try it again.`);
        unreadable += 1;
        continue;
      }
      if (hashRegistryRef.current.has(digest)) {
        duplicates += 1;
        continue;
      }
      hashRegistryRef.current.add(digest);
      acceptPickedPhoto(payload, null, digest);
      accepted += 1;
    }
    setPhotoFileErrors(failures);
    setPhotoLimitNotice(formatBatchNotice(accepted, duplicates, unreadable, overflow, photoSlotLimit()) || null);
    diag("report.picker.web", {
      picked: list.length,
      accepted,
      duplicates,
      unreadable,
      overflow,
    }, { traceId: traceIdRef.current ?? undefined });
  }

  async function onAddGallery(): Promise<void> {
    const remaining = photoSlotLimit() - photosRef.current.length;
    if (remaining <= 0) return;
    if (!isNativeCameraAvailable()) {
      fileInputRef.current?.click();
      return;
    }
    try {
      // FBX-001: the canonical permissionless picker returns ordered granted
      // content URIs; each is imported one at a time by the batch so an
      // unreadable item fails alone, keeps its position, and is never read
      // through a File/HTML bridge fallback.
      const uris = await chooseNativeImages({ source: "photos", limit: remaining });
      if (!uris || uris.length === 0) return;
      const picks: NativePick[] = uris.map((uri) => {
        const picked: PickedPhoto = { nativeUri: uri, webPath: uri, format: "jpg", id: crypto.randomUUID() };
        return {
          picked,
          resolve: async (opts) => {
            const imported = await importNativeImageUri(uri, { signal: opts?.signal });
            picked.motionPhoto = imported.motionStillUsed;
            return importedImageToFile(imported);
          },
        };
      });
      onPickBatch(picks, { coalescable: true });
    } catch (err) {
      setError(friendlyError(err).message);
    }
  }

  async function onAddCamera(): Promise<void> {
    if (!isNativeCameraAvailable()) {
      // Desktop browsers ignore `capture` on a file input, so the old fallback
      // was a gallery dialog wearing a camera label. Open the real camera.
      setCameraOpen(true);
      return;
    }
    try {
      // FBX-001: the delegated camera capture returns its already-bounded
      // derivative (the private capture file is deleted at cleanup), so there is
      // no URI to revive later — the stashed File is the durable artifact.
      const imported = await chooseNativeImage({ source: "camera", highQuality: false });
      if (!imported) return; // cancelled
      const file = importedImageToFile(imported);
      const picked: PickedPhoto = {
        nativeUri: "",
        webPath: "",
        format: file.type === "image/png" ? "png" : "jpg",
        id: crypto.randomUUID(),
        motionPhoto: imported.motionStillUsed,
      };
      onPickBatch([{ picked, resolve: async () => file }]);
    } catch (err) {
      setError(friendlyError(err).message);
    }
  }

  function removePhoto(id: string): void {
    const target = photosRef.current.find((p) => p.id === id);
    if (target?.hash) hashRegistryRef.current.delete(target.hash);
    if (target?.previewUrl.startsWith("blob:")) URL.revokeObjectURL(target.previewUrl);
    dropStashedPhoto(id, accountId);
    photosRef.current = photosRef.current.filter((p) => p.id !== id);
    setPhotos(photosRef.current);
    setPreviewPhotoId((current) => (current === id ? null : current));
    setPhotoLimitNotice(null);
  }

  function movePhotoById(id: string, direction: "earlier" | "later"): void {
    const index = photosRef.current.findIndex((p) => p.id === id);
    if (index === -1) return;
    const swapWith = index + (direction === "earlier" ? -1 : 1);
    if (swapWith < 0 || swapWith >= photosRef.current.length) return;
    const next = [...photosRef.current];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(swapWith, 0, moved);
    photosRef.current = next;
    setPhotos(next);
  }

  /**
   * Moving a photo to the front is what makes it the cover (§6), so
   * "Make cover" is one reorder with one owner — no separate cover field that
   * could disagree with the visible order.
   */
  function makeCoverPhoto(id: string): void {
    const index = photosRef.current.findIndex((p) => p.id === id);
    if (index <= 0) return;
    const next = [...photosRef.current];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.unshift(moved);
    photosRef.current = next;
    setPhotos(next);
    // The badge is visible; a screen-reader user gets no other confirmation
    // that the order changed, and the slide labels are the only place the cover
    // is named.
    announce(`Photo ${index + 1} is now the cover.`);
  }

  function clearPhotos(): void {
    for (const p of photosRef.current) {
      if (p.previewUrl.startsWith("blob:")) URL.revokeObjectURL(p.previewUrl);
      dropStashedPhoto(p.id, accountId);
    }
    hashRegistryRef.current = createHashRegistry();
    photosRef.current = [];
    setPhotos([]);
    setPreviewPhotoId(null);
    setPhotoLimitNotice(null);
    setPhotoFileErrors([]);
    setFailedPicks([]);
  }

  async function onSubmit(e: React.FormEvent) {
    // Defense-in-depth against nested interactive sheets (location search,
    // link dialog): only a submit that originates from THIS form may publish.
    // A submit event bubbled from any other control is ignored outright.
    if (e.target !== e.currentTarget) return;
    e.preventDefault();
    if (submitting.current || uncertain || !photoRecoveryReady || !documentRecoveryReady) return;
    // Start a new trace for this publish action
    traceIdRef.current = startActionTrace();
    clearAmbientTrace();
    setError(null);
    const trimmedTitle = title.trim();
    const editorDescription =
      descriptionEditorRef.current !== null
        ? (() => {
            try {
              return tiptapToMarkdown(descriptionEditorRef.current.getJSON());
            } catch {
              return null;
            }
          })()
        : null;
    const liveDescription =
      descriptionLiveRef.current === description &&
      editorDescription !== null &&
      editorDescription !== description
        ? editorDescription
        : descriptionLiveRef.current;
    if (liveDescription !== description) {
      descriptionLiveRef.current = liveDescription;
      setDescription(liveDescription);
    }
    const trimmedDescription = measureDescription(liveDescription).trimmed;
    // ED-05 contract: the business rule stays stored-Markdown length
    // (DESCRIPTION_MAX against the submitted string), shared with the editor
    // counter through measureDescription so `**`, `##`, list prefixes, `>`
    // and link destinations never surprise the user at publish time.
    const trimmedYoutube = youtubeUrl.trim();
    const trimmedLocationLabel = location.label.trim();
    const errs = {
      title: !trimmedTitle
        ? "Enter a short title."
        : trimmedTitle.length < TITLE_MIN
          ? `Title must be at least ${TITLE_MIN} characters.`
          : trimmedTitle.length > TITLE_MAX
            ? `Title must be at most ${TITLE_MAX} characters.`
            : undefined,
      description: !trimmedDescription
        ? "Describe the item so it can be recognised."
        : trimmedDescription.length < DESCRIPTION_MIN
          ? `Description must be at least ${DESCRIPTION_MIN} characters.`
          : trimmedDescription.length > DESCRIPTION_MAX
            ? `Description must be at most ${DESCRIPTION_MAX} characters.`
            : undefined,
      category: !category
        ? "Choose a category."
        : !isReleasedCategory(category)
          ? "Choose one of the available categories."
          : undefined,
      eventDate: !eventDate
        ? "Choose a date."
        : !isValidCalendarDate(eventDate)
          ? "Choose a valid date."
          : isFutureDate(eventDate)
            ? "The date can't be in the future."
            : undefined,
      locationLabel: trimmedLocationLabel.length > LOCATION_LABEL_MAX
        ? "Location label is too long."
        : undefined,
      youtubeUrl:
        trimmedYoutube && !isValidPostYouTubeUrl(trimmedYoutube)
          ? "That doesn't look like a YouTube link."
          : undefined,
    };
    setFieldErrors(errs);
    // `!category` also narrows the type for publishReport below.
    if (errs.title || errs.description || errs.category || errs.eventDate || errs.locationLabel || errs.youtubeUrl || !category) {
      announce("Fix the highlighted fields before publishing.");
      setValidationAttempt((attempt) => attempt + 1);
      return;
    }
    submitting.current = true;
    setBusy(true);
    // The account this submit belongs to. The create RPC runs under the live
    // session, so the captured id travels with the request and refuses a swap.
    const publishAccount = accountId;
    // Let any queued duplicate-detection finish before we snapshot the files,
    // so identical bytes cannot slip into the same publish (R-068).
    await pickQueueRef.current.catch(() => {});
    if (!aliveRef.current) return;
    const reportFiles = photosRef.current.map((p) => p.file);
    const reportDocuments = documentsRef.current.map((document) => document.file);
    // Diag: publish start
    diag("report.publish.start", {
      type,
      hasPhoto: reportFiles.length > 0,
      photoBytes: reportFiles[0]?.size ?? 0,
      photoMime: reportFiles[0]?.type ?? null,
      photoCount: reportFiles.length,
      documentCount: reportDocuments.length,
      hasLocation: location.latitude !== null && location.longitude !== null,
      hasYoutube: !!trimmedYoutube,
    }, { traceId: traceIdRef.current ?? undefined });
    try {
      // Inside the try: `submitting`/`busy` are reset in the finally below, so
      // this await must never be able to escape onSubmit and wedge the form.
      await restorePromiseRef.current;
      if (!aliveRef.current) return;
      // Explicit user confirmation is this submit: nothing publishes without it.
      // 0–1 photos keep the legacy single-photo path; 2–5 use the ordered multi path.
      const reportInput = {
        type,
        title: trimmedTitle,
        description: trimmedDescription,
        category,
        eventDate,
        locationLabel: trimmedLocationLabel || undefined,
        latitude: location.latitude,
        longitude: location.longitude,
        youtubeUrl: trimmedYoutube || undefined,
        expectedAccountId: publishAccount ?? undefined,
      };
      // Multi-attachment uploads report "Uploading i/N" with cancel. The cancel
      // is cooperative: staging runs strictly in order and calls onProgress
      // after each file, so throwing there skips every remaining file while its
      // own catch removes exactly this attempt's staged objects — no orphaned
      // uploads, local Files untouched for retry.
      const attachmentCount = reportFiles.length + reportDocuments.length;
      const uploadController = attachmentCount > 1 ? new AbortController() : null;
      uploadAbortRef.current = uploadController;
      if (uploadController) setUploadProgress({ completed: 0, total: attachmentCount });
      const uploadOptions = {
        traceId: traceIdRef.current ?? undefined,
        signal: uploadController?.signal,
        // The irreversible create must not happen for a form that no longer
        // exists (left the screen, account replaced).
        isCurrent: () => aliveRef.current,
        onProgress: ({ completed, total }: { completed: number; total: number }) => {
          if (uploadController?.signal.aborted) throw new UploadCancelledError();
          setUploadProgress({ completed, total });
        },
      };
      // Photo-only keeps the exact previous route (0–1 legacy single, 2–5 the
      // ordered multi-photo path). A document — alone or beside photos — goes
      // through the shared five-attachment pipeline.
      const postId =
        reportDocuments.length > 0
          ? await publishReportWithAttachments(reportInput, reportFiles, reportDocuments, uploadOptions)
          : reportFiles.length <= 1
            ? await publishReport(reportInput, reportFiles[0] ?? null, traceIdRef.current ?? undefined,
                () => aliveRef.current)
            : await publishReportWithPhotos(reportInput, reportFiles, uploadOptions);
      // Diag: publish success
      diag("report.publish.success", {
        postId,
      }, { traceId: traceIdRef.current ?? undefined });
      // The write is irreversible and already committed, but the UI cleanup is
      // not: a settled publish from a form the person left (or from another
      // account) must never clear a newer draft or steal its navigation.
      if (!aliveRef.current) return;
      clearDraft(accountId);
      clearPhotos();
      clearDocuments();
      clearPhotoStore(accountId);
      setType("LOST");
      setTitle("");
      descriptionLiveRef.current = "";
      descriptionEditorRef.current = null;
      setDescription("");
      setCategory("");
      setEventDate(todayInputValue());
      setLocation({ label: "", latitude: null, longitude: null });
      setYoutubeUrl("");
      // A published report must not leave the helper's affordance or error
      // state behind for the next one, and any in-flight suggestion is
      // invalidated so it cannot write them back (round-3 review MINOR-1;
      // defensive here, since success navigates away).
      aiSuggestAbort.current?.abort();
      aiSuggestGen.current++;
      aiSuggestAbort.current = null;
      setAiSuggestBusy(false);
      setAiSuggestManageModels(false);
      setAiSuggestError(null);
      setSavedNote(null);
      setSavedNoteOpen(false);
      setFieldErrors({});
      setUncertain(false);
      setEditorResetKey((key) => key + 1);
      announce("Report published.");
      navigate(`/posts/${postId}`, { replace: true });
    } catch (err) {
      if (err instanceof UploadCancelledError || (err instanceof Error && err.name === "UploadCancelledError")) {
        // Cooperative cancel: staged objects for this attempt were already
        // removed by uploadPhotos; the draft and local photos stay for retry.
        diag("report.publish.cancelled", {
          photoCount: reportFiles.length,
        }, { traceId: traceIdRef.current ?? undefined });
        setError(err.message);
        announce("Upload cancelled. Your attachments are kept.");
      } else {
        // Diag: publish error
        diag("report.publish.error", {
          message: friendlyError(err).message,
          code: err instanceof Error ? (err as { code?: string }).code ?? "unknown" : "unknown",
        }, { traceId: traceIdRef.current ?? undefined });
        if (err instanceof PublishOutcomeUncertainError) {
          setUncertain(true);
          setError(err.message);
        } else {
          const friendly = friendlyError(err);
          setError(friendly.code === "UNKNOWN" ? friendlyError(new ClientError("PUBLISH_FAILED")).message : friendly.message);
        }
      }
    } finally {
      uploadAbortRef.current = null;
      setUploadProgress(null);
      submitting.current = false;
      setBusy(false);
    }
  }

  // The viewer uses the draft's photo identities; navigation never mutates order.
  const previewIndex = previewPhotoId ? photos.findIndex((p) => p.id === previewPhotoId) : -1;

  // One crossfading slot for the batch pipeline: queued -> processing ->
  // ready/failed, keyed by kind so progress numbers tick in place and only a
  // state change crossfades. Opacity only — colour never animates.
  const pickStatus = pickProgress
    ? {
        kind: "processing" as const,
        text: `Processing ${pickProgress.done} of ${pickProgress.total}${
          pickBacklog > 0 ? ` · ${pickBacklog} batch queued` : ""
        }`,
        tone: "",
      }
    : pickBacklog > 0
      ? {
          kind: "queued" as const,
          text: `${pickBacklog} batch queued…`,
          tone: "text-on-surface-variant",
        }
      : photoLimitNotice
        ? { kind: "notice" as const, text: photoLimitNotice, tone: "text-error" }
        : null;

  // Real observed upload ratio — the bar never runs ahead of the counts.
  const uploadPercent =
    uploadProgress && uploadProgress.total > 0
      ? Math.min(100, Math.round((uploadProgress.completed / uploadProgress.total) * 100))
      : 0;

  // One shared field implementation. The create screen still owns the state —
  // drafts, photo recovery and the details helper all depend on it — and the
  // canonical ReportEditor renders the fields from these values.
  const editorValues: ReportEditorValues = { type, title, description, category, eventDate, location, youtubeUrl };
  const editorErrors: ReportEditorErrors = {
    title: fieldErrors.title,
    description: fieldErrors.description,
    category: fieldErrors.category,
    eventDate: fieldErrors.eventDate,
    location: fieldErrors.locationLabel,
    youtubeUrl: fieldErrors.youtubeUrl,
  };
  function patchEditor(patch: Partial<ReportEditorValues>) {
    if (patch.type !== undefined) setType(patch.type);
    if (patch.title !== undefined) {
      setTitle(patch.title);
      if (fieldErrors.title) setFieldErrors((f) => ({ ...f, title: undefined }));
    }
    if (patch.description !== undefined) {
      descriptionLiveRef.current = patch.description;
      setDescription(patch.description);
      if (fieldErrors.description) setFieldErrors((f) => ({ ...f, description: undefined }));
    }
    if (patch.category !== undefined) {
      setCategory(patch.category);
      if (fieldErrors.category) setFieldErrors((f) => ({ ...f, category: undefined }));
    }
    if (patch.eventDate !== undefined) {
      setEventDate(patch.eventDate);
      if (fieldErrors.eventDate) setFieldErrors((f) => ({ ...f, eventDate: undefined }));
    }
    if (patch.location !== undefined) {
      setLocation(patch.location);
      if (fieldErrors.locationLabel) setFieldErrors((f) => ({ ...f, locationLabel: undefined }));
    }
    if (patch.youtubeUrl !== undefined) {
      setYoutubeUrl(patch.youtubeUrl);
      if (fieldErrors.youtubeUrl) setFieldErrors((f) => ({ ...f, youtubeUrl: undefined }));
    }
  }

  // Leaving the surface never publishes and never discards: the draft is saved
  // per account, so closing and coming back restores exactly what was typed.
  const closeSurface = useCallback(() => {
    if (historyDepth() > 0) navigate(-1);
    else navigate("/", { replace: true });
  }, [navigate]);

  // Hardware Back used to be the task surface's bridge, which called this same
  // exit; the composer is a route now, so the screen consumes the press itself
  // and takes the identical destination.
  const screenDialogOpen = confirmDiscard || confirmRemovePhotos || aiConfirmReplace !== null;
  useEffect(() => {
    return registerBackInterceptor(() => {
      // A publish in flight owns the draft: the press moves nothing, so a late
      // settle cannot land on a screen the person left.
      if (busy) return true;
      // A question inside the screen is topmost: its own bridge takes the press.
      if (screenDialogOpen) return false;
      closeSurface();
      return true;
    });
  }, [busy, screenDialogOpen, closeSurface]);

  return (
    // A real screen, not a task dialog: the composer owns the route, so nothing
    // is inert behind it and its nested editor and menus work. The page
    // scrolls; the draft survives leaving it.
    <TaskScreen
      title="Create report"
      description={
        user?.username ? `Posting as @${user.username}. Be specific — details help reunions.` : undefined
      }
      onBack={closeSurface}
      busy={busy}
    >
      <form
        onSubmit={onSubmit}
        className="flex flex-col gap-5"
        noValidate
        style={formStyle}
      >
      {validationAttempt > 0 && Object.values(fieldErrors).some(Boolean) && (
        <p ref={validationSummaryRef} tabIndex={-1} className="text-sm text-error">
          Fix the highlighted fields before publishing.
        </p>
      )}
      <p
        className="rounded-m3-sm border border-outline-variant px-3 py-2 text-xs text-on-surface-variant"
        role="note"
      >
        {type === "LOST"
          ? "Safety tip: post about your own item, and blur anything sensitive — addresses, papers, faces or serial numbers — before you add a photo."
          : "Safety tip: describe what you found and where, and blur anything sensitive — addresses, papers, faces or serial numbers — before you add a photo."}
      </p>

      {error && (
        <p className="rounded-m3-sm border border-error px-3 py-2 text-sm text-error" role="alert">
          {error}
        </p>
      )}

      {photoSavePending && photos.length > 0 && (
        <p className="rounded-m3-sm border border-outline-variant px-3 py-2 text-sm" role="status">
          Saving photos…
        </p>
      )}
      {photoSaveWarning && !photoSavePending && photos.length > 0 && (
        <div className="rounded-m3-sm border border-error px-3 py-2 text-sm text-error" role="alert">
          <p>
            Photos could not be saved for draft recovery. Your photos are still
            here for this session — retry saving without reselecting anything.
          </p>
          <div className="mt-2">
            <Button type="button" variant="outline" size="md" onClick={retryPhotoSave}>
              Retry saving photos
            </Button>
          </div>
        </div>
      )}

      {photoRestoreError && failedPhotoIds.length > 0 && (
        <div className="rounded-m3-sm border border-error px-3 py-2 text-sm text-error" role="alert">
          <p>
            Saved photos could not be recovered ({failedPhotoLabels(failedPhotoIds)}). Your title,
            description, date, location and recovered photos are kept — nothing publishes until you
            retry or remove the unavailable photos.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="md" onClick={retryPhotoRecovery}>
              Retry recovery
            </Button>
            <Button type="button" variant="text" size="md" onClick={removeUnavailablePhotos}>
              Remove unavailable and continue
            </Button>
          </div>
        </div>
      )}

      {uncertain && (
        <div role="status" className="rounded-m3-sm border border-outline-variant px-3 py-2 text-sm">
          This report may already be published. Your draft is kept; publishing again is paused.
          <div className="mt-2 flex flex-wrap gap-2">
            <Button type="button" variant="text" size="md" onClick={() => navigate("/my")}>Check My Reports</Button>
            <Button type="button" variant="outline" size="md" onClick={clearUncertainOutcome}>Not there — keep editing</Button>
          </div>
        </div>
      )}

      <ReportEditor
        values={editorValues}
        onChange={patchEditor}
        errors={editorErrors}
        // Fields stay editable while saved photos are still being recovered:
        // only publishing waits for them (the picker and Publish stay gated).
        disabled={busy || uncertain}
        editorRef={descriptionEditorRef}
        editorKey={editorResetKey}
        // §8: with the keyboard up this docks to the bottom edge of the visible
        // area, so the editor AND its formatting rail stay above the IME. It
        // stays `sticky` — in flow — rather than `fixed`, so nothing around it
        // reflows when the keyboard opens; the negative margin bleeds the dock's
        // background to the form's edges without changing the editor's box.
        descriptionWrapper={(editor) => (
          <div
            data-testid="report-description"
            onFocus={() => setDescriptionFocused(true)}
            onBlur={() => setDescriptionFocused(false)}
            className={composing ? "-mx-4 sticky bottom-0 z-10 bg-surface px-4" : undefined}
          >
            {editor}
          </div>
        )}
        media={
          <>
          {/* Photo (optional) */}
          <section className="flex flex-col gap-3">
            <ReportMediaPicker
              photos={mediaPickerPhotos}
              disabled={busy || uncertain || !photoRecoveryReady}
              maxPhotos={photoSlotLimit()}
              onAddCamera={onAddCamera}
              onAddGallery={() => void onAddGallery()}
              onRemove={removePhoto}
              onMove={movePhotoById}
              onMakeCover={makeCoverPhoto}
              onPreview={setPreviewPhotoId}
              // §8: with the keyboard up the photos keep ~40% of the viable area;
              // omitted otherwise, so the carousel's own bound applies.
              photoMaxHeightPx={composing ? photoBudgetPx : undefined}
            />
            <AnimatePresence mode="popLayout" initial={false}>
              {pickStatus && (
                <motion.div
                  key={pickStatus.kind}
                  role="status"
                  aria-live="polite"
                  data-testid="photo-pick-status"
                  data-status={pickStatus.kind}
                  className={`flex items-center gap-2 text-xs ${pickStatus.tone}`}
                  variants={fadeVariants}
                  initial="hidden"
                  animate="visible"
                  exit="hidden"
                  transition={statusCrossfade}
                >
                  <span>{pickStatus.text}</span>
                  {pickStatus.kind === "processing" && (
                    <Button type="button" variant="text" size="md" onClick={cancelPick}>
                      Cancel
                    </Button>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
            {photoFileErrors.length > 0 && (
              <div className="text-xs text-error" role="alert">
                <p>Some photos couldn&apos;t be added:</p>
                <ul className="list-disc pl-5">
                  {photoFileErrors.map((message, index) => (
                    <li key={`${index}-${message}`}>{message}</li>
                  ))}
                </ul>
              </div>
            )}
            {failedPicks.length > 0 && (
              <ul className="flex flex-col gap-2" role="list" aria-label="Photos that couldn't be added">
                {failedPicks.map((failed) => (
                  <li
                    key={failed.key}
                    className="flex items-start justify-between gap-3 rounded-m3-sm border border-error/40 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm text-error">Photo {failed.position} couldn&apos;t be added.</p>
                      <p className="text-xs text-on-surface-variant">{failed.reason}</p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button type="button" variant="text" size="md" onClick={() => retryFailedPick(failed.key)}>
                        Retry
                      </Button>
                      <Button type="button" variant="text" size="md" onClick={() => dismissFailedPick(failed.key)}>
                        Remove
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {!isNativeCameraAvailable() && (
              <input
                ref={fileInputRef}
                type="file"
                multiple
                // FBX-003: the picker advertises EXACTLY the accepted set — one
                // source of truth, so the file dialog and the post-prepare gate
                // can never disagree about which containers are welcome.
                accept={ACCEPTED_IMAGE_TYPES.join(",")}
                className="sr-only"
                onChange={(e) => {
                  onPickFiles(e.target.files);
                  e.target.value = "";
                }}
              />
            )}
            <CameraCapture open={cameraOpen} onClose={() => setCameraOpen(false)}
              onCapture={(file) => onPickFiles([file])}
              onChoosePhoto={() => fileInputRef.current?.click()} />
          </section>

          {/* Documents (optional): bounded PDF / plain text beside the photos. */}
          <section className="flex flex-col gap-2" aria-labelledby="report-documents-heading">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-baseline gap-2">
                <h3 id="report-documents-heading" className="text-sm font-medium">Documents</h3>
                <span className="text-xs text-on-surface-variant">
                  {documents.length}/{MAX_REPORT_ATTACHMENTS - photos.length}
                </span>
              </div>
              <Button
                type="button"
                variant="outline"
                size="md"
                disabled={
                  busy ||
                  uncertain ||
                  !photoRecoveryReady ||
                  !documentRecoveryReady ||
                  attachmentSlotsRemaining() <= 0
                }
                onClick={() => setDocumentInputOpen(true)}
              >
                Add PDF or text
              </Button>
            </div>
            <p className="text-xs text-on-surface-variant">
              PDF or plain text, up to 8 MB each. Photos and documents together: {MAX_REPORT_ATTACHMENTS}.
            </p>
            {documentInputOpen && (
              <input
                ref={attachDocumentInput}
                type="file"
                multiple
                accept={REPORT_DOCUMENT_MIMES.join(",")}
                className="sr-only"
                data-testid="report-document-input"
                onChange={(e) => {
                  onPickDocuments(e.target.files);
                  e.target.value = "";
                  setDocumentInputOpen(false);
                }}
              />
            )}
            {failedDocumentIds.length > 0 && (
              <div className="rounded-m3-sm border border-error px-3 py-2 text-sm text-error" role="alert">
                <p>
                  Saved documents could not be recovered ({failedDocumentLabels(failedDocumentIds)}). Nothing
                  publishes until you re-add or remove them.
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button type="button" variant="outline" size="md" onClick={retryDocumentRecovery}>
                    Retry recovery
                  </Button>
                  <Button type="button" variant="text" size="md" onClick={removeUnavailableDocuments}>
                    Remove unavailable documents
                  </Button>
                </div>
              </div>
            )}
            {documents.length > 0 && (
              <ul className="flex flex-col gap-2" role="list" aria-label="Attached documents">
                {documents.map((document) => (
                  <li
                    key={document.id}
                    className="flex items-center justify-between gap-3 rounded-m3-sm border border-outline-variant px-3 py-2"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="shrink-0 rounded-full bg-surface-container px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-on-surface-variant">
                        {reportDocumentKindLabel(document.mime)}
                      </span>
                      <div className="min-w-0">
                        <p className="truncate text-sm">{document.name}</p>
                        <p className="text-xs text-on-surface-variant">{formatReportDocumentSize(document.size)}</p>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="text"
                      size="md"
                      disabled={busy}
                      onClick={() => removeDocument(document.id)}
                    >
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {documentErrors.length > 0 && (
              <div className="text-xs text-error" role="alert">
                <p>Some documents couldn&apos;t be added:</p>
                <ul className="list-disc pl-5">
                  {documentErrors.map((message, index) => (
                    <li key={`${index}-${message}`}>{message}</li>
                  ))}
                </ul>
              </div>
            )}
            {documentSaveWarning && documents.length > 0 && (
              <p className="text-xs text-error" role="alert">
                Documents could not be saved for draft recovery. They are still here for this session.
              </p>
            )}
          </section>
          </>
        }
        afterDescription={
          <>
            {savedNote && (
              // A note restored from the retired free-text helper. It is shown
              // only after an explicit review tap and only moves into the
              // description on an explicit recovery tap — never by autosave,
              // never into suggestion input.
              <div
                data-testid="report-saved-note"
                className="flex flex-col gap-1"
              >
                <p className="text-xs text-on-surface-variant">Saved note from an earlier draft</p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="md"
                    aria-expanded={savedNoteOpen}
                    aria-controls={savedNoteOpen ? "report-saved-note-text" : undefined}
                    onClick={() => setSavedNoteOpen((open) => !open)}
                  >
                    {savedNoteOpen ? "Hide saved note" : "Recover saved note"}
                  </Button>
                </div>
                {savedNoteOpen && (
                  <>
                    <p
                      id="report-saved-note-text"
                      data-testid="report-saved-note-text"
                      className="whitespace-pre-wrap break-words rounded-m3-sm bg-surface-container px-2 py-1 text-sm"
                    >
                      {savedNote}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button type="button" variant="primary" size="md" onClick={recoverSavedNote}>
                        {description.trim() ? "Append to description" : "Use as description"}
                      </Button>
                      <Button type="button" variant="text" size="md" onClick={discardSavedNote}>
                        Discard note
                      </Button>
                    </div>
                  </>
                )}
              </div>
            )}
            {reportAiEligible && (
              // §11 narrow helper: suggests details from the title and
              // description the person already wrote. Additive and reviewable —
              // each suggestion is applied only by an explicit tap on that
              // field, and Keep leaves the form alone. Android-only: web builds
              // never render or start this capability.
              <div
                data-testid="report-suggest-details"
                className="flex flex-col gap-2"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="md"
                    onClick={() => void aiSuggestRequest()}
                  >
                    {aiSuggestBusy ? "Suggesting…" : "Suggest details"}
                  </Button>
                  {aiSuggestBusy && (
                    <Button type="button" variant="text" size="md" onClick={aiSuggestStop}>
                      Stop
                    </Button>
                  )}
                </div>
                {aiSuggestError && (
                  <div
                    role="alert"
                    className="flex flex-wrap items-center gap-2 text-sm text-error"
                    data-testid="report-suggestion-note-row"
                  >
                    <span>{aiSuggestError}</span>
                    {aiSuggestManageModels && (
                      // A real link, not a button: the models screen is a destination, so
                      // it keeps link semantics and keyboard activation while the router
                      // navigates in-app. The href is an ordinary path, so a copied or
                      // modified click opens the same address in a new tab.
                      <Link
                        to="/settings/local-intelligence/downloads"
                        data-testid="report-suggestion-manage-models"
                        className="inline-flex min-h-[48px] items-center justify-center rounded-m3-md border border-outline px-5 text-sm font-medium text-on-surface transition-colors hover:bg-surface-container"
                      >
                        Manage local tools
                      </Link>
                    )}
                  </div>
                )}
                {aiFieldDroppedCategory && (
                  <p role="status" className="text-sm text-on-surface-variant">
                    {DROPPED_CATEGORY_NOTE}
                  </p>
                )}
                {aiCatDropped && !aiFieldDroppedCategory && (
                  <p role="status" className="text-sm text-on-surface-variant">
                    {DROPPED_CATEGORY_NOTE}
                  </p>
                )}
                {aiFieldPatches
                  .filter((patch) => !aiSuggestResolved[`field:${patch.field}`])
                  .map((patch) => {
                    const dateApplicable =
                      patch.field !== "date" ||
                      (isValidCalendarDate(patch.suggestedValue) && !isFutureDate(patch.suggestedValue));
                    return (
                      <div
                        key={`ai-field-${patch.field}`}
                        className="flex flex-col gap-1 rounded-m3-sm border border-outline-variant p-2"
                      >
                        <p className="text-xs text-on-surface-variant">Suggested {patch.field}</p>
                        <p className="text-sm">{patch.suggestedValue}</p>
                        <div className="flex flex-wrap gap-2">
                          <Button
                            type="button"
                            variant="primary"
                            size="md"
                            onClick={() => aiSuggestApplyField(patch)}
                            disabled={!dateApplicable}
                          >
                            Use this {patch.field}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="md"
                            onClick={() => aiSuggestResolve(`field:${patch.field}`)}
                          >
                            Keep mine
                          </Button>
                        </div>
                        {!dateApplicable && (
                          <p className="text-xs text-on-surface-variant">
                            That date needs a calendar date — pick it in the date field instead.
                          </p>
                        )}
                      </div>
                    );
                  })}
                {aiCatSuggestion && !aiSuggestResolved.categorySuggestion && (
                  <div className="flex flex-col gap-1 rounded-m3-sm border border-outline-variant p-2">
                    <p className="text-xs text-on-surface-variant">Suggested category</p>
                    <p className="text-sm">{aiCatSuggestion.suggestedCategory}</p>
                    <div className="flex flex-wrap gap-2">
                      <Button type="button" variant="primary" size="md" onClick={() => aiSuggestApplyCategory(aiCatSuggestion)}>
                        Use this category
                      </Button>
                      <Button type="button" variant="outline" size="md" onClick={() => aiSuggestResolve("categorySuggestion")}>
                        Keep mine
                      </Button>
                    </div>
                  </div>
                )}
                {(aiFieldPatches.length > 0 || aiCatSuggestion) &&
                  // Field patches are reviewable while the optional category op is
                  // still running; "everything found" waits for the whole run.
                  !aiSuggestBusy &&
                  aiFieldPatches.every((patch) => aiSuggestResolved[`field:${patch.field}`]) &&
                  (!aiCatSuggestion || aiSuggestResolved.categorySuggestion) && (
                    <p role="status" className="text-xs text-on-surface-variant">
                      That's everything found in that description.
                    </p>
                  )}
              </div>
            )}
          </>
        }
      />

      <MediaViewer
        items={photos.map((photo, i) => ({ id: photo.id, src: photo.previewUrl, alt: `Selected photo ${i + 1}` }))}
        index={previewIndex >= 0 ? previewIndex : null}
        onIndexChange={(index) => setPreviewPhotoId(photos[index]?.id ?? null)}
        onClose={() => setPreviewPhotoId(null)}
      />
      {uploadProgress && (
        <div className="flex flex-col gap-1" role="status" aria-live="polite" data-testid="upload-progress">
          <div className="flex items-center gap-2 text-sm">
            {uploadProgress.completed < uploadProgress.total ? (
              <>
                <span>
                  Uploading {Math.min(uploadProgress.completed + 1, uploadProgress.total)} of {uploadProgress.total}
                </span>
                <Button type="button" variant="text" size="md" onClick={cancelUpload}>
                  Cancel upload
                </Button>
              </>
            ) : (
              <span>Publishing…</span>
            )}
          </div>
          {/* Real observed progress only: the bar never runs ahead of the
              completed/total counts it is derived from. */}
          <div
            role="progressbar"
            aria-label="Upload progress"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={uploadPercent}
            className="h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-surface-container"
          >
            <motion.div
              className="h-full w-full origin-left rounded-full bg-on-surface"
              initial={{ scaleX: 0 }}
              animate={{ scaleX: uploadPercent / 100 }}
              transition={uploadBarTransition}
              data-upload-percent={uploadPercent}
            />
          </div>
        </div>
      )}
      <Button type="submit" size="lg" loading={busy} disabled={uncertain || !photoRecoveryReady || !documentRecoveryReady}>
        Publish {type === "LOST" ? "lost" : "found"} report
      </Button>
      <Button type="button" variant="text" size="md" onClick={discardDraft} disabled={busy || !draftHasContent}>
        Discard draft
      </Button>
      </form>

      <ConfirmDialog
        open={confirmRemovePhotos}
        onClose={() => setConfirmRemovePhotos(false)}
        title={`Remove ${failedPhotoLabels(failedPhotoIds)}?`}
        confirmLabel="Remove photos"
        cancelLabel="Keep them"
        destructive
        onConfirm={() => {
          setConfirmRemovePhotos(false);
          applyPhotoPrune();
        }}
      >
        <p>You continue with the recovered photos. Your title, description, date and location are kept.</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={aiConfirmReplace !== null}
        onClose={() => setAiConfirmReplace(null)}
        title={aiConfirmReplace ? REPLACE_SUGGESTION_TITLE[aiConfirmReplace.field] : ""}
        confirmLabel="Replace"
        cancelLabel="Keep mine"
        destructive
        onConfirm={() => {
          const pending = aiConfirmReplace;
          setAiConfirmReplace(null);
          if (pending) aiSuggestWrite(pending);
        }}
      />

      <ConfirmDialog
        open={confirmDiscard}
        onClose={() => setConfirmDiscard(false)}
        title="Discard this report?"
        confirmLabel="Discard draft"
        cancelLabel="Keep writing"
        destructive
        // A publish in flight owns the draft: the discard cannot be confirmed
        // while its outcome is still unknown.
        confirmDisabled={busy}
        onConfirm={() => {
          setConfirmDiscard(false);
          clearDraftAndReset();
        }}
      >
        <p>
          The draft and its photos are cleared from this device.
          {uncertain ? " This report may already be published." : " Nothing has been published."}
        </p>
      </ConfirmDialog>
    </TaskScreen>
  );
}
