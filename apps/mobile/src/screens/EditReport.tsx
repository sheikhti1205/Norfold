import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useBlocker, useNavigate, useParams, type BlockerFunction } from "react-router";
import { RESOLVED_STATUSES, type Attachment, type PostItem } from "@norfold/shared";
import { useIsPresent } from "framer-motion";
import { ConfirmDialog } from "../components/AdaptiveTaskSurface";
import { TaskScreen } from "../components/TaskScreen";
import { registerBackInterceptor } from "../components/backNavigation";
import { useAuth } from "../auth";
import { Button } from "../components/Button";
import { announce } from "../components/LiveRegion";
import { ErrorView } from "../components/uiPrimitives";
import {
  ReportEditor,
  reportEditorIsDirty,
  reportEditorValuesFromPost,
  validateReportEditorValues,
  type ReportEditorErrors,
  type ReportEditorValues,
} from "../components/ReportEditor";
import {
  fetchPost,
  removePostAttachment,
  updatePost,
  type ClearablePostField,
  type UpdatePostInput,
} from "../services/posts";
import {
  formatReportDocumentSize,
  isReportDocumentAttachment,
  openReportDocument,
  reportDocumentKindLabel,
  reportDocumentUserMessage,
} from "../services/reportDocuments";
import { friendlyError } from "../utils/friendlyErrors";

export interface EditReportProps {
  /**
   * The report to edit. Optional: when it is omitted the id is read from the
   * route (`/my/:id/edit`), which is how the app mounts this screen. A
   * caller that owns the route differently can pass the id explicitly.
   */
  postId?: string;
}

/**
 * What a user loses when they leave with unsaved edits.
 *
 * The screen asks with the canonical `ConfirmDialog`, so leaving a dirty
 * draft is one accessible alert dialog with a real Cancel, not a browser
 * prompt that cannot be styled, announced or reached from a task surface.
 */
export const UNSAVED_CHANGES_MESSAGE =
  "You have unsaved changes to this report. Leave without saving them?";

/**
 * Build the update payload from the editor values and the baseline the
 * editor was hydrated with.
 *
 * Compare the baseline and the draft: an already-empty field is not a
 * removal, and a coordinate still present in the draft must never also be
 * named in the clear request.
 *
 * THE MAP PIN IS NOT A CLEAR ON A TEXT EDIT. The picker cannot turn free
 * text into coordinates, so retyping the place name arrives with no
 * coordinates at all. A report that already carries a published pin must not
 * lose it because the owner changed the wording: the pin goes only when the
 * owner CLEARS the place, which removes the name and the pin together.
 *
 * Clearing a previously published YouTube link explicitly names youtube_url.
 * An already-empty field sends no clear, preserving ordinary partial updates.
 */
export function buildUpdateInput(
  values: ReportEditorValues,
  baseline: ReportEditorValues,
): UpdatePostInput {
  const clearFields: ClearablePostField[] = [];
  const baselineLabel = (baseline.location.label ?? "").trim();
  const nextLabel = (values.location.label ?? "").trim();
  // A half-pin (a legacy row with only one coordinate) is a pin too.
  const hadPin = baseline.location.latitude != null || baseline.location.longitude != null;
  if (nextLabel === "" && baselineLabel !== "") clearFields.push("location_label");
  if (nextLabel === "" && hadPin &&
      values.location.latitude == null && values.location.longitude == null) {
    clearFields.push("latitude", "longitude");
  }
  const youtubeUrl = values.youtubeUrl.trim();
  if (youtubeUrl === "" && baseline.youtubeUrl.trim() !== "") clearFields.push("youtube_url");

  const input: UpdatePostInput = {};
  if (values.type !== baseline.type) input.type = values.type;
  if (values.title.trim() !== baseline.title.trim()) input.title = values.title.trim();
  if (values.description.trim() !== baseline.description.trim()) input.description = values.description.trim();
  if (values.category !== baseline.category && values.category !== "") input.category = values.category;
  if (values.eventDate !== baseline.eventDate) input.eventDate = values.eventDate;
  if (values.location.latitude != null && values.location.latitude !== baseline.location.latitude) input.latitude = values.location.latitude;
  if (values.location.longitude != null && values.location.longitude !== baseline.location.longitude) input.longitude = values.location.longitude;
  if (nextLabel && nextLabel !== baselineLabel) input.locationLabel = nextLabel;
  if (youtubeUrl && youtubeUrl !== baseline.youtubeUrl.trim()) input.youtubeUrl = youtubeUrl;
  if (clearFields.length) input.clearFields = clearFields;
  return input;
}

/**
 * Documents on an existing report, shown read-only with a removal action.
 *
 * The update RPC writes metadata only, so documents are not edited here beyond
 * removal. Removal is the narrow owner-scoped RPC; the stored bytes are queued
 * for cleanup by the existing attachment-delete trigger.
 */
function EditableReportDocuments({
  documents,
  disabled,
  onOpen,
  onRequestRemove,
}: {
  documents: readonly Attachment[];
  disabled: boolean;
  onOpen: (document: Attachment) => void;
  onRequestRemove: (document: Attachment) => void;
}) {
  if (documents.length === 0) return null;
  return (
    <section className="flex flex-col gap-2" aria-labelledby="edit-report-documents-title" data-testid="edit-report-documents">
      <h2 id="edit-report-documents-title" className="text-sm font-medium text-on-surface-variant">
        Documents
      </h2>
      <ul className="flex flex-col gap-2" role="list" aria-label="Attached documents">
        {documents.map((document) => (
          <li
            key={document.id}
            className="flex items-center justify-between gap-3 rounded-m3-sm border border-outline-variant px-3 py-2"
          >
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 rounded-full bg-surface-container px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-on-surface-variant">
                {reportDocumentKindLabel(document.mimeType)}
              </span>
              <div className="min-w-0">
                <p className="truncate text-sm">{document.fileName}</p>
                <p className="text-xs text-on-surface-variant">{formatReportDocumentSize(document.fileSize)}</p>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <Button type="button" variant="outline" size="md" disabled={disabled} onClick={() => onOpen(document)}>
                Open
              </Button>
              <Button type="button" variant="text" size="md" disabled={disabled} onClick={() => onRequestRemove(document)}>
                Remove
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Edit one of the caller's own reports.
 *
 * The screen owns three things and nothing else: the loaded report, the
 * editor's values, and the unsaved-changes guard. Everything else is the
 * canonical editor component, the canonical update path
 * (`norfold_update_post_client`) and the canonical error copy
 * (`friendlyError`).
 *
 * What it refuses, and says so:
 *   * a report that is not the caller's — the server refuses it too, and the
 *     screen never pretends otherwise;
 *   * a report that is already resolved (recovered or closed) — its details
 *     are locked, and the screen says what unlocks them.
 *
 * The photos are shown read-only: the update RPC writes the report's
 * metadata only, so a photo cannot be added, removed or reordered here.
 */
export function EditReport({ postId }: EditReportProps) {
  const { user } = useAuth();
  const params = useParams();
  const id = postId ?? params.id ?? "";
  const isPresent = useIsPresent();
  const wasPresent = useRef(isPresent);
  const [entry, setEntry] = useState(0);
  // AnimatePresence can reuse an exiting route when Back reverses its exit.
  // That is a fresh visit, not revival of the discarded draft/pending writes.
  useLayoutEffect(() => {
    if (isPresent && !wasPresent.current) setEntry((value) => value + 1);
    wasPresent.current = isPresent;
  }, [isPresent]);
  // A draft belongs to one account/report lifetime, including its local controls.
  return <EditReportSession key={JSON.stringify([user?.id ?? null, id, entry])} id={id} userId={user?.id} />;
}

function EditReportSession({ id, userId }: { id: string; userId?: string }) {
  const navigate = useNavigate();

  const [post, setPost] = useState<PostItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [values, setValues] = useState<ReportEditorValues | null>(null);
  const [fieldErrors, setFieldErrors] = useState<ReportEditorErrors>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveHint, setSaveHint] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [documentBusyId, setDocumentBusyId] = useState<string | null>(null);
  const [confirmRemoveDocument, setConfirmRemoveDocument] = useState<Attachment | null>(null);
  const [documentActionError, setDocumentActionError] = useState<string | null>(null);
  const [documentNotice, setDocumentNotice] = useState<string | null>(null);

  // The baseline the editor was hydrated with. It is a SNAPSHOT, so "dirty"
  // compares against what the server had, not against the live values.
  const baselineRef = useRef<ReportEditorValues | null>(null);
  const dirtyRef = useRef(false);
  const activeRef = useRef(false);
  const saveInFlightRef = useRef(false);

  useLayoutEffect(() => {
    activeRef.current = true;
    return () => { activeRef.current = false; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!id) {
      setLoading(false);
      setLoadError("That report could not be found.");
      return;
    }
    setLoading(true);
    setLoadError(null);
    void fetchPost(id)
      .then((loaded) => {
        if (cancelled) return;
        const hydrated = reportEditorValuesFromPost(loaded);
        baselineRef.current = hydrated;
        setPost(loaded);
        setValues(hydrated);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(friendlyError(err).message);
      })
      .finally(() => {
        if (cancelled) return;
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);

  const dirty = useMemo(
    () => (!saved && values && baselineRef.current ? reportEditorIsDirty(values, baselineRef.current) : false),
    [values, saved],
  );
  dirtyRef.current = dirty;

  // One guard for shell links, deep-link navigation, the screen's own Back,
  // the discard button and POP. Native back still lets topmost dialogs consume
  // it first; when it reaches router navigation this blocker asks exactly once.
  const blocker = useBlocker(useCallback<BlockerFunction>(({ currentLocation, nextLocation }) => {
    // Search/state changes do not unmount this report's draft. The departure
    // is admitted only by the confirmation below.
    if (!activeRef.current || !dirtyRef.current || currentLocation.pathname === nextLocation.pathname) return false;
    return true;
  }, []));

  // The canonical confirmation, not `window.confirm`: it keeps the surface's
  // own layering, focus handling and Back consumption.
  const [confirmLeave, setConfirmLeave] = useState(false);
  const leaving = confirmLeave || blocker.state === "blocked";
  // A save that settles while the leave question is open must not redirect the
  // user: their chosen destination is the one that wins.
  const departurePending = useRef(false);
  departurePending.current = leaving;

  const stayHere = useCallback(() => {
    if (blocker.state === "blocked") blocker.reset();
    setConfirmLeave(false);
  }, [blocker]);

  const leaveWithoutSaving = useCallback(() => {
    // Fence pending writes synchronously: AnimatePresence keeps the departing
    // editor mounted during its exit.
    activeRef.current = false;
    setConfirmLeave(false);
    if (blocker.state === "blocked") blocker.proceed();
    else navigate("/my");
  }, [blocker, navigate]);

  // Leaving the page entirely (tab close, app exit) asks as well.
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  const onChange = useCallback((patch: Partial<ReportEditorValues>) => {
    if (!activeRef.current || saveInFlightRef.current) return;
    // A settled save does not make LATER edits saved. Without this, keeping the
    // editor open after a save completes (the leave question was open) would
    // pin `saved` forever, so the next edit could neither be saved nor guarded.
    setSaved(false);
    setValues((current) => (current ? { ...current, ...patch } : current));
    setFieldErrors((current) => {
      const next = { ...current };
      for (const key of Object.keys(patch) as Array<keyof ReportEditorValues>) {
        delete next[key];
      }
      return next;
    });
  }, []);

  const onSave = useCallback(async () => {
    if (!activeRef.current || saveInFlightRef.current || !post || !values || !baselineRef.current ||
        post.userId !== userId || RESOLVED_STATUSES.includes(post.status) || !dirtyRef.current) return;
    const errors = validateReportEditorValues(values);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      announce("Fix the highlighted fields before saving.");
      return;
    }
    saveInFlightRef.current = true;
    setSaving(true);
    setSaveError(null);
    setSaveHint(null);
    try {
      await updatePost(post.id, buildUpdateInput(values, baselineRef.current));
      if (!activeRef.current) return;
      baselineRef.current = values;
      dirtyRef.current = false;
      setSaved(true);
      announce("Report updated.");
      if (!departurePending.current) navigate("/my");
    } catch (err) {
      if (!activeRef.current) return;
      // The server's own refusal is shown as it is. The edits stay on screen:
      // a failed save never discards what the owner typed.
      const friendly = friendlyError(err);
      setSaveError(friendly.message);
      // The server validates the MERGED row, so a refusal can be about a
      // value that was already saved rather than about what was just typed.
      setSaveHint(
        friendly.code === "VALIDATION"
          ? "If you did not change that field, the value already saved on the report may be what the server refused."
          : null,
      );
      announce(friendly.message);
    } finally {
      saveInFlightRef.current = false;
      if (activeRef.current) setSaving(false);
    }
  }, [post, values, userId, navigate]);

  const openDocument = useCallback(async (document: Attachment) => {
    try {
      await openReportDocument(document);
    } catch (err) {
      // The open path throws only our bounded document copy; keep it verbatim.
      const message = reportDocumentUserMessage(err);
      if (activeRef.current) {
        setDocumentActionError(message);
        announce(message);
      }
    }
  }, []);

  const requestRemoveDocument = useCallback((document: Attachment) => {
    if (!activeRef.current || saveInFlightRef.current || documentBusyId) return;
    setDocumentActionError(null);
    setConfirmRemoveDocument(document);
  }, [documentBusyId]);

  const removeSelectedDocument = useCallback(async () => {
    const target = confirmRemoveDocument;
    if (!target || !post || post.userId !== userId || !activeRef.current || saveInFlightRef.current) {
      setConfirmRemoveDocument(null);
      return;
    }
    setConfirmRemoveDocument(null);
    setDocumentBusyId(target.id);
    setDocumentActionError(null);
    setDocumentNotice(null);
    try {
      await removePostAttachment(post.id, target.id);
      if (!activeRef.current) return;
      setPost((current) =>
        current && current.id === post.id
          ? { ...current, attachments: current.attachments.filter((item) => item.id !== target.id) }
          : current,
      );
      const message = `${target.fileName || "Document"} removed.`;
      setDocumentNotice(message);
      announce(message);
    } catch (err) {
      if (!activeRef.current) return;
      const message = friendlyError(err).message;
      setDocumentActionError(message);
      announce(message);
    } finally {
      if (activeRef.current) setDocumentBusyId(null);
    }
  }, [confirmRemoveDocument, post, userId]);

  const leave = useCallback(() => {
    if (dirtyRef.current) {
      setConfirmLeave(true);
      return;
    }
    navigate("/my");
  }, [navigate]);

  // The editor is the page now, so Android back has no overlay to dismiss: the
  // screen consumes it and runs the same guard as its own Back control, leaving
  // the open question to its own bridge.
  const editing = !loading && !loadError && post !== null && values !== null;
  useEffect(() => {
    if (!editing) return;
    return registerBackInterceptor(() => {
      if (!activeRef.current) return false;
      // A save in flight owns the screen: the press is consumed and nothing
      // moves, so a late settle cannot land on a screen the person left.
      if (saving) return true;
      // The leave question is open: its own bridge takes the press.
      if (leaving) return false;
      leave();
      return true;
    });
  }, [editing, saving, leaving, leave]);

  if (loading) {
    return (
      <div className="flex h-full flex-col gap-4 px-4 py-5" data-testid="edit-report-loading">
        <p className="text-sm text-on-surface-variant">Loading your report…</p>
      </div>
    );
  }

  if (loadError || !post || !values) {
    return (
      <div className="flex h-full flex-col gap-4 px-4 py-5">
        <ErrorView message={loadError ?? "That report could not be found."} onRetry={loadError ? () => window.location.reload() : undefined} />
        <Button type="button" variant="outline" size="md" onClick={() => navigate("/my")}>
          Back to My Reports
        </Button>
      </div>
    );
  }

  const isOwner = userId === post.userId;
  const isResolved = RESOLVED_STATUSES.includes(post.status);
  const reportDocuments = post.attachments.filter(isReportDocumentAttachment);
  const documentActionDisabled = saving || documentBusyId !== null;

  return (
    // A real screen, not a task dialog: the editor owns the route, so nothing
    // is inert behind it and its nested editor and menus work.
    <TaskScreen
      title="Edit report"
      description={saved ? "Saved." : "Change the details of your report."}
      onBack={leave}
      busy={saving}
    >
    <div className="flex flex-col gap-4" data-testid="edit-report">

      {!isOwner && (
        <p role="alert" className="rounded-m3-sm border border-error px-3 py-2 text-sm text-error">
          This report isn&apos;t yours to edit.
        </p>
      )}

      {isOwner && isResolved && (
        <div role="status" className="rounded-m3-sm bg-surface-container-low px-3 py-2 text-sm">
          <p className="font-medium">This report is {post.status === "RECOVERED" ? "recovered" : "closed"}.</p>
          <p className="mt-1 text-on-surface-variant">
            {post.status === "RECOVERED"
              ? "A recovered report cannot be reopened or edited here."
              : "A closed report cannot be edited here. Set it back to Open on My Reports to change the details."}
          </p>
        </div>
      )}

      {saveError && (
        <div role="alert" className="rounded-m3-sm border border-error px-3 py-2 text-sm text-error">
          <p>{saveError}</p>
          {saveHint && <p className="mt-1 text-on-surface-variant">{saveHint}</p>}
        </div>
      )}

      {isOwner && !isResolved && (
        <form
          className="flex flex-col gap-5"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void onSave();
          }}
        >
          <ReportEditor
            values={values}
            onChange={onChange}
            errors={fieldErrors}
            photos={post.attachments}
            disabled={saving}
            publishedLocation={baselineRef.current?.location}
          />
          {documentNotice && (
            <p role="status" className="rounded-m3-sm border border-outline-variant px-3 py-2 text-sm">
              {documentNotice}
            </p>
          )}
          {documentActionError && (
            <p role="alert" className="rounded-m3-sm border border-error px-3 py-2 text-sm text-error">
              {documentActionError}
            </p>
          )}
          <EditableReportDocuments
            documents={reportDocuments}
            disabled={documentActionDisabled}
            onOpen={(document) => void openDocument(document)}
            onRequestRemove={requestRemoveDocument}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="lg" loading={saving} disabled={!dirty}>
              {dirty ? "Save changes" : "No changes to save"}
            </Button>
            <Button type="button" variant="text" size="md" onClick={leave}>
              {dirty ? "Discard changes" : "Back to My Reports"}
            </Button>
          </div>
        </form>
      )}
    </div>

    <ConfirmDialog
      open={leaving}
      onClose={stayHere}
      onConfirm={leaveWithoutSaving}
      title="Leave without saving?"
      confirmLabel="Leave without saving"
      cancelLabel="Keep editing"
      destructive
    >
      <p>{UNSAVED_CHANGES_MESSAGE}</p>
    </ConfirmDialog>
    <ConfirmDialog
      open={confirmRemoveDocument !== null}
      onClose={() => setConfirmRemoveDocument(null)}
      onConfirm={() => void removeSelectedDocument()}
      title="Remove this document?"
      confirmLabel="Remove document"
      cancelLabel="Keep document"
      destructive
    >
      <p>
        {confirmRemoveDocument?.fileName || "This document"} is permanently removed from the report.
        Photos and the other documents are kept.
      </p>
    </ConfirmDialog>
    </TaskScreen>
  );
}
