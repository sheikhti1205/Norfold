import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AdaptiveTaskSurface } from "./AdaptiveTaskSurface";
import { Button } from "./Button";
import { TextAreaField } from "./Fields";
import { PreferenceRadioRow } from "./settings";
import { announce } from "./LiveRegion";
import { REPORT_REASON_HINTS, REPORT_REASON_LABELS } from "../utils/safetyCopy";
import { REPORT_REASONS, type ReportReason } from "../services/moderation";
import {
  AI_ANSWER_DETAIL_MAX,
  AI_ANSWER_EXCERPT_MAX,
  aiAnswerExcerpt,
  reportAiAnswer,
} from "../services/aiAnswerReports";

/** The answer a reader chose to report, with whatever provenance is known. */
export interface AiAnswerReportTarget {
  answer: string;
  providerId: string | null;
  modelId: string | null;
  /** The chip text already shown for this answer, e.g. "openrouter · model". */
  sourceLabel: string | null;
}

export interface AiAnswerReportSheetProps {
  open: boolean;
  onClose: () => void;
  target: AiAnswerReportTarget | null;
  onReported?: (receiptId: string) => void;
}

/**
 * ONE sheet for reporting an AI answer.
 *
 * Play's generative-AI policy asks for an in-product report path for model
 * output. This sheet is that path for the optional BYOK chat; it is not a
 * moderation decision and does not change the answer on screen.
 *
 * THE DEFAULT IS NOT TO SEND THE ANSWER. The server always receives a digest,
 * so the report is identifiable, but the text leaves the device only when the
 * person ticks "Include the answer text" - and then only the answer's own
 * bounded prefix, previewed here exactly as it will be sent. An API key, the
 * prompt and the rest of the conversation are never part of the request.
 */
export function AiAnswerReportSheet({ open, onClose, target, onReported }: AiAnswerReportSheetProps) {
  const groupName = useId();
  const [reason, setReason] = useState<ReportReason | "">("");
  const [detail, setDetail] = useState("");
  const [includeAnswer, setIncludeAnswer] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  const generation = useRef(0);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      generation.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    generation.current += 1;
    setReason("");
    setDetail("");
    setIncludeAnswer(false);
    setSending(false);
    setSent(false);
    setError(null);
  }, [open, target?.answer, target?.providerId, target?.modelId]);

  if (!target) return null;

  // Bind the target's fields to consts before the async closure: a parameter
  // keeps its nullable type inside a nested function, and these values must not
  // be re-read after the sheet is replaced.
  const answer = target.answer;
  const providerId = target.providerId;
  const modelId = target.modelId;
  const sourceLabel = target.sourceLabel;
  const preview = aiAnswerExcerpt(answer);
  const truncated = preview.length < answer.length;

  async function send(): Promise<void> {
    if (sending) return;
    const requestGeneration = generation.current;
    const isCurrent = () => alive.current && generation.current === requestGeneration;
    if (reason === "") {
      setError("Choose what is wrong so we know where to look.");
      announce("Choose what is wrong so we know where to look.");
      return;
    }
    setSending(true);
    setError(null);
    try {
      const receiptId = await reportAiAnswer({
        providerId,
        modelId,
        answer,
        excerpt: includeAnswer ? aiAnswerExcerpt(answer) : null,
        reason,
        detail: detail.trim() === "" ? null : detail.trim(),
      });
      if (!isCurrent()) return;
      setSent(true);
      announce("Answer reported.");
      onReported?.(receiptId);
    } catch (caught) {
      if (!isCurrent()) return;
      const message = caught instanceof Error ? caught.message : "The report did not reach the server. Try again.";
      setError(message);
      announce(message);
    } finally {
      if (isCurrent()) setSending(false);
    }
  }

  return createPortal(
    <AdaptiveTaskSurface
      open={open}
      onClose={onClose}
      title="Report an AI answer"
      description="This goes to Norfold's moderators. It does not change the answer on your screen."
      width="compact"
    >
      {sent ? (
        <div className="flex flex-col gap-3 py-2" data-testid="ai-report-receipt">
          <p role="status" className="text-base font-semibold text-on-surface">
            Answer reported.
          </p>
          <p className="text-sm text-on-surface-variant">
            Your report is in the moderation queue. We do not reply in this chat.
          </p>
          <Button variant="outline" onClick={onClose} className="self-start">
            Done
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-4 py-2">
          {sourceLabel ? (
            <p className="text-xs text-on-surface-variant">
              Answer from <span className="font-medium text-on-surface">{sourceLabel}</span>
            </p>
          ) : null}

          <fieldset className="fb-choice-fieldset flex flex-col gap-2">
            <legend className="mb-1 text-sm font-medium text-on-surface">What is wrong?</legend>
            <div className="fb-choice-list flex flex-col">
              {REPORT_REASONS.map((value) => (
                <PreferenceRadioRow
                  key={value}
                  name={groupName}
                  value={value}
                  title={REPORT_REASON_LABELS[value]}
                  description={REPORT_REASON_HINTS[value]}
                  checked={reason === value}
                  onChange={() => {
                    setReason(value);
                    setError(null);
                  }}
                  disabled={sending}
                />
              ))}
            </div>
          </fieldset>

          <label className="flex items-start gap-3 rounded-m3-md border border-outline-variant bg-surface-container-low p-4 text-sm">
            <input
              type="checkbox"
              className="mt-1 h-5 w-5 shrink-0 accent-primary"
              checked={includeAnswer}
              disabled={sending}
              onChange={(event) => setIncludeAnswer(event.target.checked)}
            />
            <span>
              Include the answer text
              <span className="mt-1 block text-xs text-on-surface-variant">
                Off by default. Your API key and the rest of the conversation are never sent.
              </span>
            </span>
          </label>

          {includeAnswer ? (
            <div className="flex flex-col gap-1">
              <p className="text-xs font-medium text-on-surface">This is what will be sent:</p>
              <blockquote
                data-testid="ai-report-preview"
                className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-m3-sm border border-outline-variant bg-surface-container p-3 text-sm text-on-surface-variant"
              >
                {preview}
                {truncated ? "…" : ""}
              </blockquote>
              <p className="text-xs text-on-surface-variant">
                The first {AI_ANSWER_EXCERPT_MAX} characters at most.
              </p>
            </div>
          ) : null}

          <TextAreaField
            label="Anything else we should know? (optional)"
            hint={`Up to ${AI_ANSWER_DETAIL_MAX} characters.`}
            value={detail}
            maxLength={AI_ANSWER_DETAIL_MAX}
            disabled={sending}
            onChange={(event) => setDetail(event.target.value)}
          />

          {error !== null ? (
            <p role="alert" className="text-sm text-error">
              {error}
            </p>
          ) : null}

          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="text" onClick={onClose} disabled={sending}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void send()} loading={sending}>
              Send report
            </Button>
          </div>
        </div>
      )}
    </AdaptiveTaskSurface>,
    document.body,
  );
}
