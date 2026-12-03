import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { AlertTriangle, LoaderCircle, Mic, Pause, Play, SendHorizontal, Trash2 } from "lucide-react";
import { VOICE_MAX_MS } from "../services/messaging/voice";
import { formatVoiceDuration } from "../services/messaging/voicePlayback";
import "./voiceNote.css";

/** Bars in a delivered voice waveform. The fixed Signal geometry:
 *  46 × 2px bars + 45 × 2px gaps = 182px. */
export const VOICE_WAVEFORM_BARS = 46;
/** A bar with no decoded peak, and the floor of every real bar. */
const VOICE_BAR_BASE = 4;
/** The tallest bar at full amplitude. */
const VOICE_BAR_MAX = 20;
/** Bars stay 2px wide with a 2px gap, so one lane slot is 4px. */
const VOICE_BAR_GAP = 2;
const VOICE_BAR_PITCH = 4;
/** The live take fills this window before the lane starts sliding. */
export const VOICE_LIVE_WINDOW_MS = 10_000;
/** A narrow phone still shows a waveform; a wide desktop stays bounded. */
const VOICE_LIVE_MIN_BARS = 24;
const VOICE_LIVE_MAX_BARS = 200;
/** A delivered note's lane is measured like the live one, but its density is
 *  bounded: never fewer than 24 bars, never more than the fixed 46. */
const VOICE_FIT_MIN_BARS = 24;
const VOICE_FIT_MAX_BARS = VOICE_WAVEFORM_BARS;

/** One bounded whole-number percentage for the recorder bar and its ARIA value. */
function boundedPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

/** Milliseconds that are safe to print and compare. */
function safeMillis(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function clampMillis(value: number, max: number): number {
  if (!Number.isFinite(value) || max <= 0) return 0;
  return Math.min(max, Math.max(0, Math.round(value)));
}

/** Bars that fit a measured lane: one 2px bar plus one 2px gap per slot,
 * bounded so a narrow phone still shows a waveform and a wide desktop stays
 * bounded. Width 0 or unmeasurable (jsdom, a hidden pane) keeps the delivered
 * note's 46 bars as the deterministic fallback. */
export function liveBarCount(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return VOICE_WAVEFORM_BARS;
  const fitting = Math.floor((width + VOICE_BAR_GAP) / VOICE_BAR_PITCH);
  return Math.min(VOICE_LIVE_MAX_BARS, Math.max(VOICE_LIVE_MIN_BARS, fitting));
}

/** Bars that fit the delivered note's lane beside the play control, the
 * countdown and the receipt. Width 0 or unmeasurable (jsdom, a hidden pane)
 * keeps the fixed 46 as the deterministic fallback. */
export function deliveredBarCount(width: number): number {
  if (!Number.isFinite(width) || width <= 0) return VOICE_WAVEFORM_BARS;
  const fitting = Math.floor((width + VOICE_BAR_GAP) / VOICE_BAR_PITCH);
  return Math.min(VOICE_FIT_MAX_BARS, Math.max(VOICE_FIT_MIN_BARS, fitting));
}

/** One whole-second timeline for the recorder's two clocks, so elapsed plus
 * remaining always adds up to the printed total. The bar keeps the real percentage. */
function voiceClock(positionMs: number, totalMs: number) {
  const totalSeconds = Math.floor(safeMillis(totalMs) / 1000);
  const elapsedSeconds = Math.min(totalSeconds, Math.floor(safeMillis(positionMs) / 1000));
  const leftSeconds = Math.max(0, totalSeconds - elapsedSeconds);
  return {
    elapsed: formatVoiceDuration(elapsedSeconds * 1000),
    left: `${formatVoiceDuration(leftSeconds * 1000)} left`,
    total: formatVoiceDuration(totalSeconds * 1000),
  };
}

/** The recorder's paused-preview progress. The recording itself no longer paints
 * this bar: its waveform fill is the progress, and this bar stands in for the
 * preview scrub only. */
export function VoiceProgress({ value, label, text }: {
  value: number; label: string; text: string;
}) {
  const percent = boundedPercent(value);
  return <span className="fb-chat-voice-progress" role="progressbar" aria-label={label}
    aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={text}>
    <span className="fb-chat-voice-progress-fill" style={{ width: `${percent}%` }} />
  </span>;
}

/** One bar's height from a 0–1 peak. No peak (unknown or undecoded) is the
 * 4px baseline, which is Signal's own no-data look rather than an invented shape. */
function voiceBarHeight(peak: number | undefined): number {
  if (typeof peak !== "number" || !Number.isFinite(peak)) return VOICE_BAR_BASE;
  return VOICE_BAR_BASE + Math.round(Math.min(1, Math.max(0, peak)) * (VOICE_BAR_MAX - VOICE_BAR_BASE));
}

/** How many of the drawn bars a playhead at `positionMs` has passed. The bar
 * under the playhead is the target: round, with a floor so any real progress
 * shows at least the first bar. */
function playedBars(positionMs: number, durationMs: number, count = VOICE_WAVEFORM_BARS): number {
  const known = durationMs > 0;
  const position = known ? Math.min(durationMs, Math.max(0, Math.round(positionMs))) : 0;
  return known && position > 0
    ? Math.max(1, Math.min(count, Math.round((position / durationMs) * count)))
    : 0;
}

/** One bars track: the delivered note's measured 24–46 bars and the live take's
 * measured count. The bars are the visible track and their colour is progress. */
function VoiceBars({ peaks, filled, count = VOICE_WAVEFORM_BARS }: {
  peaks: readonly number[] | null; filled: number; count?: number;
}) {
  return <span className="fb-chat-voice-bars" aria-hidden="true">
    {Array.from({ length: count }, (_, index) => (
      <span key={index} className={index < filled ? "fb-chat-voice-bar is-played" : "fb-chat-voice-bar"}
        style={{ height: `${voiceBarHeight(peaks?.[index] ?? 0)}px` }} />
    ))}
  </span>;
}

/** The measured track and its transparent range overlay. The native range owns
 * pointer-down seek, drag scrub, touch and the slider keyboard model; the bars
 * are the visible track and their colour is the progress. */
function VoiceWaveform({ peaks, positionMs, durationMs, onSeek, disabled }: {
  peaks: readonly number[] | null;
  positionMs: number;
  durationMs: number;
  onSeek: (milliseconds: number) => void;
  disabled: boolean;
}) {
  const known = durationMs > 0;
  const position = known ? Math.min(durationMs, Math.max(0, Math.round(positionMs))) : 0;
  // The lane owns the width left after the play control, the countdown and the
  // receipt, so it draws only the 2px bars that fit there. No measurement (or a
  // 0 width) keeps the fixed 46 as the deterministic fallback.
  const lane = useRef<HTMLSpanElement | null>(null);
  const [barCount, setBarCount] = useState(VOICE_WAVEFORM_BARS);
  useEffect(() => {
    const node = lane.current;
    if (!node) { setBarCount(VOICE_WAVEFORM_BARS); return; }
    const apply = (width: number) => setBarCount(deliveredBarCount(width));
    const measure = () => apply(node.getBoundingClientRect().width || node.clientWidth);
    measure();
    if (typeof ResizeObserver !== "function") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries?.[0];
      if (entry) apply(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const filled = playedBars(position, durationMs, barCount);
  const dragging = useRef(false);
  function seekFromPointer(event: ReactPointerEvent<HTMLInputElement>) {
    if (!known) return;
    const box = event.currentTarget.getBoundingClientRect();
    if (!(box.width > 0)) return;
    const ratio = Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
    onSeek(Math.round(ratio * durationMs));
  }
  function seekFromKey(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (!known) return;
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      onSeek(event.key === "Home" ? 0 : durationMs);
      return;
    }
    const step = event.key === "ArrowLeft" || event.key === "ArrowRight" ? 5_000
      : event.key === "PageUp" || event.key === "PageDown" ? 10_000 : 0;
    if (step === 0) return;
    event.preventDefault();
    const backward = event.key === "ArrowLeft" || event.key === "PageDown";
    onSeek(Math.min(durationMs, Math.max(0, position + (backward ? -step : step))));
  }
  return <span className="fb-chat-voice-wave" ref={lane}>
    <VoiceBars peaks={peaks} filled={filled} count={barCount} />
    <input type="range" className="fb-chat-voice-seek"
      min={0} max={known ? durationMs : 0} step={1}
      value={known ? position : 0}
      onChange={(event) => onSeek(Number(event.target.value))}
      onPointerDown={(event) => {
        dragging.current = true;
        try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* no capture */ }
        seekFromPointer(event);
      }}
      onPointerMove={(event) => { if (dragging.current) seekFromPointer(event); }}
      onPointerUp={(event) => {
        dragging.current = false;
        try { event.currentTarget.releasePointerCapture(event.pointerId); } catch { /* already released */ }
      }}
      onPointerCancel={() => { dragging.current = false; }}
      onKeyDown={seekFromKey}
      aria-label="Seek in voice message"
      aria-valuetext={known
        ? `${formatVoiceDuration(position)} of ${formatVoiceDuration(durationMs)}`
        : "Voice message length unknown"}
      disabled={disabled || !known} />
  </span>;
}

/** The live take's lane, left to right. `windowMs` is the fixed scale of the
 * lane, so the take fills it over its first ten seconds; every bar carries only
 * readings that overlap that slice. After ten seconds the same window slides,
 * so the lane shows the newest ten seconds at full width. Each reading stands
 * for its whole tick interval `[index * step, (index + 1) * step)`, so the slots
 * it covers are painted together and the lane stays continuous; no reading in
 * the visible window is dropped, repeated or invented, and a slot with no
 * covering reading stays at the base line. Returns exactly `barCount` 0–1
 * heights. */
export function liveBars(
  peaks: readonly number[] | null | undefined,
  elapsedMs: number,
  windowMs: number,
  barCount: number,
): number[] {
  const count = Math.max(0, Math.floor(barCount));
  const bars = Array.from({ length: count }, () => 0);
  const elapsed = safeMillis(elapsedMs);
  const window = safeMillis(windowMs) || VOICE_LIVE_WINDOW_MS;
  if (count === 0 || !peaks || peaks.length === 0 || elapsed === 0) return bars;
  const windowStart = Math.max(0, elapsed - window);
  const step = elapsed / peaks.length;
  const slotMs = window / count;
  for (let index = 0; index < peaks.length; index += 1) {
    const peak = peaks[index];
    if (typeof peak !== "number" || !Number.isFinite(peak)) continue;
    // One reading is the measurement for its whole tick, not a point sample:
    // every slot its interval overlaps carries that height, with the maximum
    // winning wherever two readings share a slot.
    const start = index * step;
    const end = (index + 1) * step;
    if (end <= windowStart) continue;
    const value = Math.min(1, Math.max(0, peak));
    // The tolerance keeps an interval that ends exactly on a slot boundary out
    // of the next slot when the division lands a few ulps past the integer.
    const firstSlot = Math.max(0, Math.floor((start - windowStart) / slotMs + 1e-9));
    const lastSlot = Math.min(count - 1, Math.ceil((end - windowStart) / slotMs - 1e-9) - 1);
    for (let slot = firstSlot; slot <= lastSlot; slot += 1) {
      if (value > (bars[slot] ?? 0)) bars[slot] = value;
    }
  }
  return bars;
}

/** How much of the live lane the take has reached: half at five seconds, full
 * at ten, and full for the rest of the take while the samples slide. */
function liveFilledBars(elapsedMs: number, windowMs: number, barCount: number): number {
  const elapsed = safeMillis(elapsedMs);
  const window = safeMillis(windowMs) || VOICE_LIVE_WINDOW_MS;
  const count = Math.max(0, Math.floor(barCount));
  if (count === 0 || elapsed === 0) return 0;
  return Math.min(count, Math.max(1, Math.round((Math.min(elapsed, window) / window) * count)));
}

export type VoiceBubbleState = "idle" | "loading" | "ready" | "failed" | "missing" | "unavailable";

/** The remedy is the accessible name of the failure mark, never a sentence in
 * the bubble. A downloaded copy can be re-fetched when the store still holds it. */
function voiceFailureLabel(state: VoiceBubbleState, canDownload: boolean): string {
  if (state === "failed") {
    return canDownload ? "Voice message didn’t load. Download it again" : "Voice message didn’t load. Try again";
  }
  if (state === "missing") {
    return canDownload ? "Voice message isn’t on this device. Download it again" : "Voice message isn’t on this device";
  }
  return "Voice message is no longer available";
}

/**
 * The delivered note: one 48px transport row. A 36px circular control, the
 * measured waveform, one countdown, and the time/receipt passed in from the
 * transcript on that same row. Nothing else: no second progress line, no
 * loading sentence and no clock before the audio has been decoded (`--:--`).
 */
export function VoiceMessagePlayer(props: {
  /** Decoded peaks, 0–1. Undefined until the audio has been decoded. */
  peaks?: readonly number[] | null;
  playing: boolean;
  state?: VoiceBubbleState;
  /** Decoded length. Undefined until metadata exists: the row shows `--:--`. */
  durationMs?: number;
  /** This note's authoritative clock; omitted while the player holds another note. */
  positionMs?: number;
  rate: number;
  onRate: () => void;
  onToggle: () => void;
  onSeek?: (milliseconds: number) => void;
  onRetry?: () => void;
  canDownload?: boolean;
  /** The transcript's time and receipt, painted on this row's trailing edge so
   *  the bubble never grows a second 18px line for them. */
  status?: ReactNode;
}) {
  const { playing, state = "ready", durationMs, positionMs, rate, onRate, onToggle } = props;
  const onSeek = props.onSeek ?? (() => undefined);
  const onRetry = props.onRetry ?? (() => undefined);
  const duration = safeMillis(durationMs);
  const known = duration > 0;
  const owned = typeof positionMs === "number" && Number.isFinite(positionMs) ? positionMs : undefined;
  const lastPosition = useRef(0);
  if (owned !== undefined) lastPosition.current = clampMillis(owned, duration || VOICE_MAX_MS);
  const position = clampMillis(owned ?? lastPosition.current, duration);
  const remaining = known ? Math.max(0, duration - position) : null;
  const loading = state === "loading";
  const failed = state === "failed" || state === "missing" || state === "unavailable";
  const label = loading ? "Loading voice message"
    : failed ? voiceFailureLabel(state, props.canDownload === true)
    : playing ? "Pause voice message" : "Play voice message";
  return <div className="fb-chat-voice">
    <div className="fb-chat-voice-row">
      <button type="button" className="fb-chat-voice-toggle"
        aria-label={label} disabled={loading || state === "unavailable"}
        onClick={() => { if (failed) onRetry(); else onToggle(); }}>
        {loading ? <LoaderCircle className="fb-chat-video-spin" size={18} aria-hidden="true" />
          : failed ? <AlertTriangle size={17} aria-hidden="true" />
          : playing ? <Pause size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />}
      </button>
      <VoiceWaveform peaks={props.peaks ?? null} positionMs={position} durationMs={duration}
        onSeek={onSeek} disabled={loading || failed} />
      <span className="fb-chat-voice-duration" aria-hidden="true">
        {known ? formatVoiceDuration(remaining ?? 0) : "--:--"}
      </span>
      {playing && <button type="button" className="fb-chat-voice-rate"
        aria-label={`Change playback speed, currently ${rate}×`} onClick={onRate}>{rate}×</button>}
      {props.status}
    </div>
  </div>;
}

function captureRemaining(captureElapsedMs: number, captureLimitMs: number) {
  const limit = safeMillis(captureLimitMs) || VOICE_MAX_MS;
  const elapsed = clampMillis(captureElapsedMs, limit);
  const remaining = Math.max(0, limit - elapsed);
  return {
    limit,
    elapsed,
    finalMinute: remaining > 0 && remaining <= 60_000,
  };
}

/** Replaces (never stacks above) the text composer with the same transport the
 * delivered note uses: discard, a player-sized toggle, a live waveform that owns
 * the lane between the controls with the elapsed/remaining clock beneath it, and
 * send. The paused preview swaps the waveform for its scrub bar. The five-minute
 * ceiling still opens review; it never sends. */
export function VoiceRecordingPanel(props: {
  phase: "recording" | "pausing" | "review";
  /** Live 0–1 levels from the recorder, one per tick; the take's waveform. */
  peaks?: readonly number[]; elapsedMs: number; percent: number;
  /** This take's authoritative preview clock, a real 0 included. Omit while the
   * playback owner holds another note or clip; `percent` is the legacy fallback. */
  positionMs?: number;
  /** The take's recorded length. Wins over `captureElapsedMs` and `elapsedMs`. */
  durationMs?: number;
  captureElapsedMs?: number; captureLimitMs?: number;
  playing: boolean; previewReady?: boolean; canResume?: boolean; sending?: boolean; allowed?: boolean;
  onPreview: () => void; onPause: () => void; onResume: () => void; onDiscard: () => void; onSend: () => void;
}) {
  const {
    phase, elapsedMs, percent, positionMs, durationMs, captureElapsedMs, captureLimitMs = VOICE_MAX_MS,
    playing, previewReady = false, canResume = false, sending = false, allowed = true,
    onPreview, onPause, onResume, onDiscard, onSend,
  } = props;
  const review = phase === "review";
  const capture = captureRemaining(captureElapsedMs ?? elapsedMs, captureLimitMs);
  // Review has its own clock: the recorded container, not the live capture
  // limit. `captureElapsedMs` is the take's duration in review.
  const total = review ? (safeMillis(durationMs) || safeMillis(captureElapsedMs) || safeMillis(elapsedMs)) : capture.limit;
  // An explicit clock, including a real 0 after a seek or a reset, is
  // authoritative: this take owns it. Only a caller that withholds the clock
  // (the element is holding another note) falls back below.
  const supplied = review && typeof positionMs === "number" && Number.isFinite(positionMs)
    ? clampMillis(positionMs, total)
    : undefined;
  const legacy = review ? Math.round((boundedPercent(percent) / 100) * total) : capture.elapsed;
  // Legacy callers that forward only the playing percent send 0 on pause. Keep
  // their last real preview position for this take, never for an explicit 0.
  const lastReview = useRef(0);
  const lastTotal = useRef(total);
  if (!review || lastTotal.current !== total) {
    lastReview.current = 0;
    lastTotal.current = total;
  }
  if (review) {
    if (supplied !== undefined) lastReview.current = supplied;
    else if (playing || legacy > 0) lastReview.current = legacy;
  }
  const position = review
    ? supplied !== undefined ? supplied
      : playing || legacy > 0 ? legacy
        : Math.min(total, lastReview.current)
    : capture.elapsed;
  const progress = total > 0 ? (position / total) * 100 : 0;
  const finalMinute = review ? false : capture.finalMinute;
  const clock = voiceClock(position, total);
  // The live lane owns the width it is given; its bar count follows that
  // measurement, so a phone and a desktop keep the same 2px rhythm instead of
  // stretching the delivered note's fixed 46-bar track. No measurement or a 0
  // width keeps the deterministic 46-bar fallback.
  const lane = useRef<HTMLSpanElement | null>(null);
  const [laneBars, setLaneBars] = useState(VOICE_WAVEFORM_BARS);
  useEffect(() => {
    const node = lane.current;
    if (!node) { setLaneBars(VOICE_WAVEFORM_BARS); return; }
    const apply = (width: number) => setLaneBars(liveBarCount(width));
    const measure = () => apply(node.getBoundingClientRect().width || node.clientWidth);
    measure();
    // Without ResizeObserver (jsdom, an older WebView) the viewport resize is
    // the only reflow signal; the first measurement above is still authoritative.
    if (typeof ResizeObserver !== "function") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries?.[0];
      if (entry) apply(entry.contentRect.width);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [review]);
  // The live take is scaled to its first ten seconds; after that the same
  // window slides so only the newest ten seconds stay visible.
  const live = review ? null : liveBars(props.peaks, capture.elapsed, VOICE_LIVE_WINDOW_MS, laneBars);
  const filled = review ? 0 : liveFilledBars(capture.elapsed, VOICE_LIVE_WINDOW_MS, laneBars);
  // One polite notice per phase change, never per tick.
  const status = sending ? "Sending voice message"
    : review ? "Recording paused. Preview, resume or send."
    : phase === "pausing" ? "Preparing preview"
    : finalMinute ? "Recording. One minute left"
    : "Recording";
  return <div className="fb-chat-voice-panel" role="group"
    aria-label={review ? "Voice message ready" : "Recording voice message"} aria-busy={phase === "pausing" || sending}>
    <span className="sr-only" role="status">{status}</span>
    <div className="fb-voice-panel-actions">
      <button type="button" className="fb-voice-panel-discard" aria-label="Discard recording"
        onClick={onDiscard} disabled={sending}>
        <Trash2 size={23} aria-hidden="true" />
      </button>
      <button type="button" className="fb-chat-voice-toggle"
        aria-label={review ? (playing ? "Pause voice preview" : "Play voice preview") : "Pause recording"}
        disabled={review ? !previewReady || sending : phase === "pausing" || sending}
        onClick={review ? onPreview : onPause}>
        {review
          ? playing ? <Pause size={16} aria-hidden="true" /> : <Play size={16} aria-hidden="true" />
          : <Pause size={16} aria-hidden="true" />}
      </button>
      <span className="fb-voice-panel-body">
        {review
          ? <VoiceProgress value={progress} label="Voice preview progress"
              text={`${clock.elapsed} of ${clock.total}, ${clock.left}`} />
          : <span className="fb-voice-panel-wave">
              <span className="fb-chat-voice-dot" aria-hidden="true" />
              <span className="fb-chat-voice-wave fb-chat-voice-wave-live" aria-hidden="true" ref={lane}>
                <VoiceBars peaks={live} filled={filled} count={laneBars} />
              </span>
            </span>}
      </span>
      {review && <button type="button" className="fb-voice-panel-resume" aria-label="Resume recording"
          onClick={onResume} disabled={!canResume || sending}><Mic size={22} aria-hidden="true" /></button>}
      <button type="button" className="fb-voice-panel-send"
        aria-label={sending ? "Sending voice message" : "Send voice message"}
        onClick={onSend} disabled={phase === "pausing" || !allowed || sending}>
        {sending ? <LoaderCircle className="fb-voice-sending" size={25} aria-hidden="true" />
          : <SendHorizontal size={25} fill="currentColor" aria-hidden="true" />}
      </button>
    </div>
    <span className="fb-voice-panel-clock">
      <span className="fb-chat-voice-time">{clock.elapsed}</span>
      <span className={finalMinute ? "fb-chat-voice-remaining fb-voice-panel-remaining" : "fb-chat-voice-remaining"}>
        {clock.left}
      </span>
    </span>
  </div>;
}
