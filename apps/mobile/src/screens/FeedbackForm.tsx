import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Capacitor } from "@capacitor/core";
import { Check, Paperclip, X } from "lucide-react";
import { Button } from "../components/Button";
import { announce } from "../components/LiveRegion";
import { SettingsPage, StatusPill } from "../components/settings";
import { widthBand } from "../components/responsive";
import { APP_VERSION } from "../services/appCapabilities";
import {
  FEEDBACK_ATTACHMENT_ACCEPT,
  FEEDBACK_ATTACHMENT_MAX,
  FEEDBACK_CATEGORY_LABELS,
  FEEDBACK_CATEGORIES,
  FEEDBACK_MESSAGE_MAX,
  FEEDBACK_STATUS_LABELS,
  createFeedbackAttachment,
  fetchAppRatingContext,
  listMyFeedback,
  rateApp,
  removeFeedbackAttachment,
  submitFeedback,
  submitFeedbackWithAttachments,
  uploadFeedbackAttachment,
  validateFeedbackAttachment,
  type FeedbackAttachment,
  type FeedbackCategory,
  type MyFeedback,
  type AppRatingContext,
} from "../services/feedback";
import { friendlyError } from "../utils/friendlyErrors";
import { UNAVAILABLE_SENTENCES, formatSafetyDate } from "../utils/safetyCopy";
import { isMissingServerFunction } from "../utils/safetyService";
import { useAuth } from "../auth";
import { useSafetyLifetime } from "../utils/useSafetyLifetime";
import {
  joinAppRatingRoom,
  onRealtime,
} from "../services/realtime";
import "./FeedbackForm.css";

/** One line per kind, so a reader picks the right one before writing. */
const FEEDBACK_CATEGORY_HINTS: Readonly<Record<FeedbackCategory, string>> = {
  BUG: "Something crashes, fails, or does not respond.",
  SUGGESTION: "An idea for something Norfold should do.",
  USABILITY: "A screen is confusing, cramped, or hard to reach.",
  OTHER: "Anything that does not fit the other three.",
};

/** The counter turns into a warning this close to the server's bound. */
const FEEDBACK_COUNTER_WARNING = 200;

/**
 * The one feedback form.
 *
 * The four kinds are the server's four kinds (MC D30) — a closed vocabulary,
 * not a free-text category — and the note is the only free text a reader
 * sends.
 *
 * THE TECHNICAL CONTEXT IS FOUR NAMED SCALARS, NEVER A BLOB. The server's
 * function has no `jsonb` parameter at all, so a client physically cannot
 * upload a log, a token or a prompt history through that switch (MC D31). This
 * form offers one explicit switch: when it is off, NO technical value is sent
 * at all; when it is on, the four scalars below and nothing else travel. The
 * copy says exactly that, because "include technical details" without saying
 * which details is a promise nobody can keep.
 *
 * FILES ARE A SEPARATE, EXPLICIT CHOICE. A screenshot or document is picked
 * through its own control and stored in the private feedback bucket; the
 * technical switch never adds or removes one. The copy says what happens to a
 * file, because attaching one is consent to send it.
 *
 * THE READER SEES THEIR OWN STATUS, AND NOTHING ELSE. The server grants
 * `id, category, status, created_at, updated_at` and deliberately withholds
 * the message, the technical context and the moderator's note (MC D32). This
 * screen shows the four it was given: the kind, the state and the date.
 *
 * THE SCREEN IS ONE SUPPORT TASK, NOT A SETTINGS PAGE. The rating, the kind,
 * the message and the history are one column, in the order a reader answers
 * them. Selection is the product's selected-state language (a sliding pill on
 * the rating, a filled rounded card on the kind), and the message is the
 * shared 20px composer shell with its action in the composer's own foot.
 */
export function FeedbackForm() {
  const { user } = useAuth();
  return user ? <ScopedFeedbackForm key={user.id} /> : null;
}

function ScopedFeedbackForm() {
  const alive = useSafetyLifetime();
  const uid = useId();
  const [category, setCategory] = useState<FeedbackCategory | "">("");
  const [message, setMessage] = useState("");
  const [includeTechnical, setIncludeTechnical] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [mine, setMine] = useState<MyFeedback[] | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [rating, setRating] = useState<AppRatingContext | null>(null);
  const [ratingError, setRatingError] = useState<"load" | "save" | null>(null);
  const [ratingBusy, setRatingBusy] = useState(false);
  const ratingSaving = useRef(false);
  const [pendingScore, setPendingScore] = useState<number | null>(null);
  const [ratingNotice, setRatingNotice] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<FeedbackAttachment[]>([]);
  const attachmentFiles = useRef<Map<string, File>>(new Map());
  const fileInput = useRef<HTMLInputElement>(null);

  const loadRating = useCallback(async () => {
    setRatingError(null);
    try {
      const result = await fetchAppRatingContext();
      if (alive.current) setRating(result);
    } catch {
      if (alive.current) setRatingError("load");
    }
  }, [alive]);

  const saveRating = async (score: number) => {
    if (ratingSaving.current) return;
    ratingSaving.current = true;
    setRatingBusy(true);
    setPendingScore(score);
    setRatingError(null);
    setRatingNotice(null);
    try {
      const result = await rateApp(score);
      // The server broadcasts the new aggregate on the private app-rating topic
      // when the row is written, so this screen updates from the same event the
      // other open screens receive instead of publishing its own copy.
      if (!alive.current) return;
      setRating(result);
      setPendingScore((current) => current === score ? null : current);
      setRatingNotice("Rating saved. Thank you.");
      announce("Rating saved. Thank you.");
    } catch {
      if (alive.current) setRatingError("save");
    } finally {
      ratingSaving.current = false;
      if (alive.current) setRatingBusy(false);
    }
  };

  const loadMine = useCallback(async () => {
    setHistoryError(null);
    setMine(null);
    try {
      const rows = await listMyFeedback();
      if (alive.current) setMine(rows);
    } catch (err) {
      if (alive.current) setHistoryError(isMissingServerFunction(err)
        ? "Your feedback history is not available in this build yet."
        : friendlyError(err).message);
    }
  }, [alive]);

  useEffect(() => {
    void loadMine();
  }, [loadMine]);

  useEffect(() => { void loadRating(); }, [loadRating]);

  // Live aggregate while this screen is mounted. The topic carries an average
  // and a count only — never a score, a user id or a per-user row — so applying
  // it can update the shared line without touching this reader's own choice.
  useEffect(() => {
    const off = onRealtime("app-rating:changed", (payload) => {
      if (!alive.current) return;
      const count = payload.count;
      const average = payload.average;
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) return;
      if (count > 0 && (typeof average !== "number" || !Number.isFinite(average))) return;
      setRating((current) => current
        ? { ...current, average: count === 0 ? null : average as number, count }
        : current);
    });
    const leaveRoom = joinAppRatingRoom();
    return () => {
      off();
      leaveRoom();
    };
  }, [alive]);

  const scalars = useMemo(() => {
    if (!includeTechnical) {
      return { appVersion: null, platform: null, screen: null, deviceClass: null };
    }
    const band = widthBand(typeof window === "undefined" ? 599 : window.innerWidth);
    const deviceClass = band === "compact" ? "phone" : band === "medium" ? "large screen" : "wide screen";
    return {
      appVersion: APP_VERSION,
      platform: Capacitor.getPlatform(),
      // This form is the feedback screen. Never collect an arbitrary fragment,
      // query, dynamic account/report ID or auth callback as technical context.
      screen: "feedback",
      deviceClass,
    };
  }, [includeTechnical]);

  /** Add picked files, refusing any the narrow server policy would reject. */
  const addFiles = (list: FileList | null) => {
    if (!list || list.length === 0) return;
    setError(null);
    const picked: FeedbackAttachment[] = [];
    let refusal: string | null = null;
    for (const file of Array.from(list)) {
      if (attachments.length + picked.length >= FEEDBACK_ATTACHMENT_MAX) {
        refusal = `You can attach up to ${FEEDBACK_ATTACHMENT_MAX} files.`;
        break;
      }
      const problem = validateFeedbackAttachment(file);
      if (problem) {
        refusal = problem;
        continue;
      }
      const entry = createFeedbackAttachment(file);
      attachmentFiles.current.set(entry.id, file);
      picked.push(entry);
    }
    if (picked.length > 0) setAttachments((current) => [...current, ...picked]);
    if (refusal) {
      setError(refusal);
      announce(refusal);
    }
  };

  /** Drop a file: revoke its bytes and its staged metadata. Never blocks. */
  const removeFile = async (attachment: FeedbackAttachment) => {
    attachmentFiles.current.delete(attachment.id);
    setAttachments((current) => current.filter((entry) => entry.id !== attachment.id));
    await removeFeedbackAttachment(attachment);
  };

  /** Upload any not-yet-staged files; returns their ids in selection order. */
  const stageAttachments = async (): Promise<string[]> => {
    const ids: string[] = [];
    for (const attachment of attachments) {
      if (attachment.status === "uploaded") {
        ids.push(attachment.id);
        continue;
      }
      const file = attachmentFiles.current.get(attachment.id);
      if (!file) throw new Error("That file is no longer available. Choose it again.");
      setAttachments((current) => current.map((entry) => entry.id === attachment.id
        ? { ...entry, status: "uploading", error: undefined }
        : entry));
      try {
        const objectKey = await uploadFeedbackAttachment(attachment, file);
        setAttachments((current) => current.map((entry) => entry.id === attachment.id
          ? { ...entry, status: "uploaded", objectKey }
          : entry));
        ids.push(attachment.id);
      } catch (uploadError) {
        const sentence = friendlyError(uploadError).message;
        setAttachments((current) => current.map((entry) => entry.id === attachment.id
          ? { ...entry, status: "failed", error: sentence }
          : entry));
        throw uploadError;
      }
    }
    return ids;
  };

  const send = async (): Promise<void> => {
    if (sending) return;
    if (category === "") {
      setError("Choose what kind of feedback this is.");
      announce("Choose what kind of feedback this is.");
      return;
    }
    if (message.trim() === "") {
      setError("Write something before sending feedback.");
      announce("Write something before sending feedback.");
      return;
    }
    setSending(true);
    setError(null);
    setNotice(null);
    const draft = {
      category: category as FeedbackCategory,
      message,
      includeTechnicalInfo: includeTechnical,
      appVersion: scalars.appVersion,
      platform: scalars.platform,
      screen: scalars.screen,
      deviceClass: scalars.deviceClass,
    };
    try {
      if (attachments.length === 0) {
        await submitFeedback(draft);
      } else {
        const ids = await stageAttachments();
        await submitFeedbackWithAttachments(draft, ids);
      }
      if (!alive.current) return;
      const outcome = "Thanks, your feedback was sent.";
      setNotice(outcome);
      announce(outcome);
      setMessage("");
      setCategory("");
      setIncludeTechnical(false);
      setAttachments([]);
      attachmentFiles.current.clear();
      await loadMine();
    } catch (err) {
      if (!alive.current) return;
      const sentence = isMissingServerFunction(err)
        ? UNAVAILABLE_SENTENCES.feedback
        : friendlyError(err).message;
      setError(sentence);
      announce(sentence);
    } finally {
      if (alive.current) setSending(false);
    }
  };

  const selectedScore = pendingScore ?? rating?.myScore ?? null;
  const nearLimit = FEEDBACK_MESSAGE_MAX - message.length <= FEEDBACK_COUNTER_WARNING;
  const messageId = `${uid}-message`;
  const counterId = `${uid}-counter`;
  const technicalNoteId = `${uid}-technical-note`;

  return (
    <SettingsPage
      title="Send feedback"
      backTo="/settings"
      className="fb-feedback-page"
    >
      <header className="fb-feedback-intro">
        <p className="fb-feedback-lead">Tell us what is working, or what is not.</p>
        <p className="fb-feedback-boundary">
          Only what you write, the kind you choose, any files you attach, and the details you opt
          into reach our team.
        </p>
      </header>

      <section className="fb-feedback-section" aria-labelledby={`${uid}-rating-title`}>
        <h2 id={`${uid}-rating-title`} className="fb-feedback-section-title">
          Rate your experience with Norfold
        </h2>
        <div className="fb-feedback-rating">
          {rating ? (
            <>
              <fieldset aria-busy={ratingBusy} className="fb-feedback-rating-fieldset">
                <legend className="sr-only">Rate your experience with Norfold</legend>
                <div
                  className="fb-feedback-rating-track"
                  data-selected={selectedScore ?? undefined}
                >
                  <span
                    className="fb-feedback-rating-pill"
                    data-empty={selectedScore === null || undefined}
                    aria-hidden="true"
                  />
                  {[1, 2, 3, 4, 5].map((score) => (
                    <label
                      key={score}
                      className="fb-feedback-rating-option"
                      data-selected={selectedScore === score || undefined}
                    >
                      <input
                        type="radio"
                        name="app-rating"
                        value={score}
                        aria-label={`${score} out of 5`}
                        checked={selectedScore === score}
                        onChange={() => setPendingScore(score)}
                        onClick={() => void saveRating(score)}
                        className="fb-feedback-rating-input"
                      />
                      <span className="fb-feedback-rating-score" aria-hidden="true">{score}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
              {pendingScore !== null && (
                <p className="fb-feedback-rating-note">Rating not saved yet.</p>
              )}
              <p className="fb-feedback-rating-caption">
                {rating.count === 0
                  ? "No ratings yet."
                  : `${rating.average!.toFixed(1)} out of 5 from ${rating.count} ${rating.count === 1 ? "rating" : "ratings"}.`}
              </p>
              {ratingNotice && (
                <p role="status" className="fb-feedback-rating-note">{ratingNotice}</p>
              )}
            </>
          ) : !ratingError ? (
            <p role="status" className="fb-feedback-rating-caption">Loading ratings…</p>
          ) : null}
          {ratingError && (
            <div role="alert" className="fb-feedback-alert">
              <p>{ratingError === "load" ? "Could not load ratings." : "Could not save your rating."}</p>
              <button type="button" className="fb-feedback-retry" onClick={() => {
                if (ratingError === "load") void loadRating();
                else if (pendingScore !== null) void saveRating(pendingScore);
              }}>Retry rating</button>
            </div>
          )}
        </div>
      </section>

      <section className="fb-feedback-section" aria-labelledby={`${uid}-category-title`}>
        <h2 id={`${uid}-category-title`} className="fb-feedback-section-title">
          What kind of feedback is this?
        </h2>
        <fieldset className="fb-feedback-category-fieldset">
          <legend className="sr-only">What kind of feedback is this?</legend>
          <div className="fb-feedback-category-list">
            {FEEDBACK_CATEGORIES.map((value) => {
              const optionId = `${uid}-category-${value}`;
              const checked = category === value;
              return (
                <label key={value} className="fb-feedback-category" data-checked={checked || undefined}>
                  <input
                    type="radio"
                    name="feedback-category"
                    value={value}
                    checked={checked}
                    onChange={() => {
                      setCategory(value);
                      setError(null);
                    }}
                    aria-labelledby={`${optionId}-title`}
                    aria-describedby={`${optionId}-hint`}
                    className="fb-feedback-category-input"
                  />
                  <span className="fb-feedback-category-mark" aria-hidden="true">
                    {checked && <Check size={14} strokeWidth={3} />}
                  </span>
                  <span className="fb-feedback-category-copy">
                    <span id={`${optionId}-title`} className="fb-feedback-category-title">
                      {FEEDBACK_CATEGORY_LABELS[value]}
                    </span>
                    <span id={`${optionId}-hint`} className="fb-feedback-category-hint">
                      {FEEDBACK_CATEGORY_HINTS[value]}
                    </span>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
      </section>

      <section className="fb-feedback-section" aria-labelledby={`${uid}-message-title`}>
        <h2 id={`${uid}-message-title`} className="fb-feedback-section-title">Your message</h2>
        <div className="fb-composer-shell fb-feedback-composer">
          <div className="fb-feedback-composer-field">
            <label htmlFor={messageId} className="sr-only">Tell us what happened</label>
            <textarea
              id={messageId}
              className="fb-feedback-message"
              rows={5}
              value={message}
              maxLength={FEEDBACK_MESSAGE_MAX}
              placeholder="Describe what happened, or what you would like to change."
              aria-describedby={`${counterId} ${technicalNoteId}`}
              onChange={(event) => {
                setMessage(event.target.value);
                setError(null);
              }}
            />
          </div>
          <div className="fb-feedback-composer-footer">
            <button
              type="button"
              role="switch"
              aria-checked={includeTechnical}
              aria-describedby={technicalNoteId}
              className="fb-feedback-technical"
              onClick={() => setIncludeTechnical(!includeTechnical)}
            >
              <span aria-hidden="true" className="fb-switch-track" data-checked={includeTechnical}>
                <span className="fb-switch-thumb">
                  {includeTechnical && <Check size={14} strokeWidth={3} />}
                </span>
              </span>
              <span className="fb-feedback-technical-label">Include technical details</span>
            </button>
            <span
              id={counterId}
              className="fb-feedback-counter"
              data-warning={nearLimit || undefined}
              data-testid="feedback-counter"
              aria-label={`${message.length} of ${FEEDBACK_MESSAGE_MAX} characters used`}
            >
              {message.length} / {FEEDBACK_MESSAGE_MAX}
            </span>
            <Button
              className="fb-feedback-send"
              onClick={() => void send()}
              loading={sending}
            >
              Send feedback
            </Button>
          </div>
          <div className="fb-feedback-attachments">
            <input
              ref={fileInput}
              type="file"
              multiple
              accept={FEEDBACK_ATTACHMENT_ACCEPT}
              className="fb-feedback-file-input"
              data-testid="feedback-attachment-input"
              aria-label="Add files to your feedback"
              aria-describedby={`${uid}-attachment-note`}
              onChange={(event) => {
                addFiles(event.target.files);
                event.target.value = "";
              }}
            />
            <button
              type="button"
              className="fb-feedback-attach"
              onClick={() => fileInput.current?.click()}
              disabled={sending || attachments.length >= FEEDBACK_ATTACHMENT_MAX}
            >
              <Paperclip size={16} aria-hidden="true" />
              <span>Attach a file</span>
            </button>
            <span id={`${uid}-attachment-note`} className="fb-feedback-attachment-hint">
              Images, PDF or text · up to {FEEDBACK_ATTACHMENT_MAX} files · 8 MB each. A file you
              attach is sent with this feedback and can be opened only by the person reviewing it.
            </span>
          </div>
          {attachments.length > 0 ? (
            <ul className="fb-feedback-attachment-list" data-testid="feedback-attachments">
              {attachments.map((attachment) => (
                <li key={attachment.id} className="fb-feedback-attachment" data-status={attachment.status}>
                  <span className="fb-feedback-attachment-name">{attachment.fileName}</span>
                  {attachment.status === "uploading" ? (
                    <span className="fb-feedback-attachment-state" role="status">Uploading…</span>
                  ) : null}
                  {attachment.status === "failed" ? (
                    <span className="fb-feedback-attachment-error" role="alert">
                      {attachment.error ?? "Upload failed. Try again."}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="fb-feedback-attachment-remove"
                    aria-label={`Remove ${attachment.fileName}`}
                    disabled={sending}
                    onClick={() => void removeFile(attachment)}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <p id={technicalNoteId} className="fb-feedback-composer-note">
            Adds your app version, device type, platform and screen. Never your message,
            location or account details. Files you attach are separate from this switch.
          </p>
        </div>
        {notice ? (
          <p role="status" data-testid="feedback-notice" className="fb-feedback-line">
            {notice}
          </p>
        ) : null}
        {error ? (
          <p role="alert" data-testid="feedback-error" className="fb-feedback-line" data-tone="error">
            {error}
          </p>
        ) : null}
      </section>

      <section className="fb-feedback-section" aria-labelledby={`${uid}-history-title`}>
        <h2 id={`${uid}-history-title`} className="fb-feedback-section-title">Feedback you sent</h2>
        <p className="fb-feedback-section-note">
          Track the status of your own feedback here. Our team can review what you send.
        </p>
        {historyError && (
          <div role="alert" data-testid="feedback-history-error" className="fb-feedback-alert">
            <p>{historyError}</p>
            <button type="button" className="fb-feedback-retry" onClick={() => void loadMine()}>
              Retry feedback history
            </button>
          </div>
        )}
        {!historyError && mine === null ? (
          <p role="status" className="fb-feedback-line">
            Loading your feedback…
          </p>
        ) : null}
        {mine !== null && mine.length === 0 ? (
          <p className="fb-feedback-line">You haven’t sent any feedback yet.</p>
        ) : null}
        {mine !== null && mine.length > 0 ? (
          <ul className="fb-feedback-history">
            {mine.map((row) => (
              <li
                key={row.id}
                className="fb-feedback-history-row"
                data-testid="feedback-history-row"
                aria-label={`${FEEDBACK_CATEGORY_LABELS[row.category]}, ${FEEDBACK_STATUS_LABELS[row.status]}`}
              >
                <span className="fb-feedback-history-copy">
                  <span className="fb-feedback-history-title">{FEEDBACK_CATEGORY_LABELS[row.category]}</span>
                  <span className="fb-feedback-history-date">Sent {formatSafetyDate(row.createdAt)}</span>
                </span>
                <StatusPill tone={row.status === "RESOLVED" ? "success" : "neutral"}>
                  {FEEDBACK_STATUS_LABELS[row.status]}
                </StatusPill>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </SettingsPage>
  );
}
