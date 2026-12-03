// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deliveredBarCount, liveBarCount, liveBars, VoiceMessagePlayer, VoiceRecordingPanel } from "./VoiceNote";

afterEach(cleanup);
const peaks = [0, .25, 1, .5, 0];
const noop = () => undefined;

function progress(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('[role="progressbar"]');
}

function fillWidth(container: HTMLElement): string | null {
  return container.querySelector<HTMLElement>(".fb-chat-voice-progress-fill")?.style.width ?? null;
}

function playedBars(container: HTMLElement): number {
  return container.querySelectorAll(".fb-chat-voice-bar.is-played").length;
}

function bars(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(".fb-chat-voice-bar"));
}

describe("delivered voice note", () => {
  it("draws exactly 46 bars at the 4px baseline before any peak exists", () => {
    const { container } = render(<VoiceMessagePlayer durationMs={8_000} positionMs={0}
      playing={false} state="ready" rate={1} onRate={noop} onToggle={noop} />);
    const list = bars(container);
    expect(list).toHaveLength(46);
    for (const bar of list) expect(bar.style.height).toBe("4px");
    // No invented shape and no second progress element: the bars are the track.
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    expect(container.querySelector(".fb-chat-voice-progress")).toBeNull();
    expect(container.querySelector("audio")).toBeNull();
  });

  it("paints the measured peak heights, never a uniform or hash-derived shape", () => {
    const wave = Array.from({ length: 46 }, (_, index) => (index % 2 === 0 ? 1 : 0.1));
    const { container } = render(<VoiceMessagePlayer peaks={wave} durationMs={8_000} positionMs={0}
      playing={false} state="ready" rate={1} onRate={noop} onToggle={noop} />);
    const heights = bars(container).map((bar) => bar.style.height);
    expect(new Set(heights).size).toBe(2);
    expect(heights[0]).toBe("20px");
    expect(heights[1]).toBe("6px");
  });

  it("shows --:-- until metadata exists and counts the remaining time down", () => {
    const { container, rerender } = render(<VoiceMessagePlayer durationMs={undefined} positionMs={0}
      playing={false} state="ready" rate={1} onRate={noop} onToggle={noop} />);
    expect(container.querySelector(".fb-chat-voice-duration")?.textContent).toBe("--:--");
    rerender(<VoiceMessagePlayer durationMs={8_000} positionMs={5_000}
      playing={false} state="ready" rate={1} onRate={noop} onToggle={noop} />);
    expect(container.querySelector(".fb-chat-voice-duration")?.textContent).toBe("0:03");
    expect(container.textContent).not.toContain("left");
  });

  it("recolours the completed bars as progress and keeps a paused bubble stable", () => {
    const { container } = render(<VoiceMessagePlayer peaks={peaks} durationMs={8_000} positionMs={2_000}
      playing={false} state="ready" rate={1} onRate={noop} onToggle={noop} />);
    // 25% of 46 bars = 11.5, rounded to 12 painted bars.
    expect(container.querySelectorAll(".fb-chat-voice-bar.is-played")).toHaveLength(12);
    expect(container.querySelector(".fb-chat-voice-duration")?.textContent).toBe("0:06");
  });

  it("shows the speed chip only while playing and names the current rate", () => {
    const { rerender } = render(<VoiceMessagePlayer durationMs={8_000} positionMs={2_000}
      playing={false} state="ready" rate={1.5} onRate={noop} onToggle={noop} />);
    expect(screen.queryByRole("button", { name: /playback speed/i })).toBeNull();
    rerender(<VoiceMessagePlayer durationMs={8_000} positionMs={2_000}
      playing state="ready" rate={1.5} onRate={noop} onToggle={noop} />);
    const chip = screen.getByRole("button", { name: /playback speed/i });
    expect(chip.getAttribute("aria-label")).toBe("Change playback speed, currently 1.5×");
    expect(chip.textContent).toBe("1.5×");
  });

  it("paints the transcript status inside the one transport row", () => {
    const { container } = render(<VoiceMessagePlayer durationMs={8_000} positionMs={2_000}
      playing={false} state="ready" rate={1} onRate={noop} onToggle={noop}
      status={<span className="probe-status">9:41</span>} />);
    const row = container.querySelector(".fb-chat-voice-row")!;
    const status = row.querySelector(".probe-status");
    expect(status).toBeTruthy();
    expect(container.querySelector(".fb-chat-voice > .probe-status")).toBeNull();
    const duration = row.querySelector(".fb-chat-voice-duration")!;
    expect(duration.compareDocumentPosition(status!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows a spinner and no sentence while the bytes load", () => {
    const { container } = render(<VoiceMessagePlayer durationMs={undefined} positionMs={undefined}
      playing={false} state="loading" rate={1} onRate={noop} onToggle={noop} />);
    expect(container.querySelector(".fb-chat-video-spin")).not.toBeNull();
    expect(container.textContent).not.toMatch(/loading|voice loading/i);
    expect(container.querySelector(".fb-chat-voice-state")).toBeNull();
  });

  it("keeps a failure remedy in the accessible name, not in the bubble", () => {
    const retry = vi.fn();
    const { container } = render(<VoiceMessagePlayer durationMs={undefined} positionMs={undefined}
      playing={false} state="failed" rate={1} onRate={noop} onToggle={noop} onRetry={retry} />);
    expect(container.textContent).not.toMatch(/couldn|didn|try again/i);
    const mark = screen.getByRole("button", { name: /didn’t load/i });
    fireEvent.click(mark);
    expect(retry).toHaveBeenCalledOnce();
    expect(container.querySelector(".fb-chat-voice-state")).toBeNull();
  });

  it("seeks on pointer down, scrubs on drag and maps the slider keyboard", () => {
    const rect = { left: 0, right: 200, top: 0, bottom: 48, width: 200, height: 48, x: 0, y: 0,
      toJSON: () => ({}) } as DOMRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
    const seek = vi.fn();
    const { container } = render(<VoiceMessagePlayer durationMs={8_000} positionMs={1_000}
      playing={false} state="ready" rate={1} onRate={noop} onToggle={noop} onSeek={seek} />);
    const slider = container.querySelector<HTMLInputElement>(".fb-chat-voice-seek")!;
    expect(slider.getAttribute("aria-valuetext")).toBe("0:01 of 0:08");
    const pointer = (type: string, clientX: number) => {
      slider.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX }));
    };
    // Pointer-down seeks at once; the mocked box is 200px wide from x=0.
    pointer("pointerdown", 100);
    expect(seek).toHaveBeenLastCalledWith(4_000);
    // A drag keeps scrubbing with the pointer captured.
    pointer("pointermove", 150);
    expect(seek).toHaveBeenLastCalledWith(6_000);
    pointer("pointerup", 150);
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(seek).toHaveBeenLastCalledWith(6_000);
    fireEvent.keyDown(slider, { key: "PageDown" });
    expect(seek).toHaveBeenLastCalledWith(0);
    fireEvent.keyDown(slider, { key: "End" });
    expect(seek).toHaveBeenLastCalledWith(8_000);
    fireEvent.keyDown(slider, { key: "Home" });
    expect(seek).toHaveBeenLastCalledWith(0);
    vi.restoreAllMocks();
  });
});

describe("recorder waveform and clocks", () => {
  const cases: Array<[number, string, string]> = [
    [0, "0:00", "5:00 left"],
    [60_000, "1:00", "4:00 left"],
    [240_000, "4:00", "1:00 left"],
    [300_000, "5:00", "0:00 left"],
  ];
  for (const [elapsed, left, right] of cases) {
    it(`keeps the ${elapsed}ms clocks and no second track`, () => {
      const { container } = render(<VoiceRecordingPanel phase="recording" peaks={peaks}
        elapsedMs={elapsed} captureElapsedMs={elapsed} percent={0} playing={false}
        onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
      // jsdom has no layout, so the measured lane falls back to 46 bars.
      expect(bars(container)).toHaveLength(46);
      expect(container.querySelector(".fb-chat-voice-seek")).toBeNull();
      expect(container.querySelectorAll('[role="progressbar"]')).toHaveLength(0);
      expect(container.querySelector(".fb-chat-voice-progress")).toBeNull();
      expect(container.querySelectorAll(".fb-voice-capture-fill")).toHaveLength(0);
      expect(container.querySelectorAll(".fb-voice-capture-mark")).toHaveLength(0);
      // The lane fills over its first ten seconds and stays full for the take.
      expect(playedBars(container)).toBe(elapsed === 0 ? 0 : 46);
      expect(container.textContent).toContain(left);
      expect(container.textContent).toContain(right);
    });
  }

  it("uses the five-minute ceiling, fills the lane and never sends on its own", () => {
    const send = vi.fn();
    const { container } = render(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={300_000}
      captureElapsedMs={300_000} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={send} />);
    expect(container.querySelector(".fb-chat-voice-progress")).toBeNull();
    // The full lane is the ten-second window, not a spread across five minutes.
    expect(playedBars(container)).toBe(46);
    expect(container.querySelector(".fb-voice-panel-remaining")).toBeNull();
    expect(send).not.toHaveBeenCalled();
    const button = screen.getByRole("button", { name: "Send voice message" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(send).toHaveBeenCalledOnce();
  });

  it("reads capture time, never the preview percent, while recording", () => {
    const { container } = render(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={95_000}
      captureElapsedMs={95_000} percent={75} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    // Past ten seconds the lane is full and only its content slides.
    expect(playedBars(container)).toBe(46);
    expect(container.textContent).toContain("1:35");
    expect(container.textContent).toContain("3:25 left");
  });

  it("falls back to the elapsed clock when the capture clock is not supplied", () => {
    const { container } = render(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={61_000}
      percent={0} playing={false} onPreview={noop} onPause={noop}
      onResume={noop} onDiscard={noop} onSend={noop} />);
    expect(playedBars(container)).toBe(46);
    expect(container.textContent).toContain("1:01");
    expect(container.textContent).toContain("3:59 left");
  });

  it("clamps non-finite capture values to the five-minute window", () => {
    const { container } = render(<VoiceRecordingPanel phase="recording" peaks={peaks}
      elapsedMs={Number.POSITIVE_INFINITY} captureElapsedMs={Number.POSITIVE_INFINITY}
      captureLimitMs={Number.NaN} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    expect(playedBars(container)).toBe(0);
    expect(container.textContent).toContain("0:00");
    expect(container.textContent).toContain("5:00 left");
  });

  it("uses the recorded total and playback position in review", () => {
    const { container, rerender } = render(<VoiceRecordingPanel phase="review" peaks={peaks}
      elapsedMs={125_000} captureElapsedMs={125_000} percent={0} playing={false}
      previewReady canResume onPreview={noop} onPause={noop} onResume={noop}
      onDiscard={noop} onSend={noop} />);
    expect(container.textContent).toContain("0:00");
    expect(container.textContent).toContain("2:05 left");
    expect(fillWidth(container)).toBe("0%");
    rerender(<VoiceRecordingPanel phase="review" peaks={peaks}
      elapsedMs={25_000} positionMs={25_000} captureElapsedMs={125_000} percent={20} playing
      previewReady canResume onPreview={noop} onPause={noop} onResume={noop}
      onDiscard={noop} onSend={noop} />);
    expect(container.textContent).toContain("0:25");
    expect(container.textContent).toContain("1:40 left");
    expect(fillWidth(container)).toBe("20%");
    expect(progress(container)?.getAttribute("aria-valuenow")).toBe("20");
  });

  it("derives the review position from percent when no explicit position is supplied", () => {
    const { container } = render(<VoiceRecordingPanel phase="review" peaks={peaks}
      elapsedMs={50_000} captureElapsedMs={125_000} percent={40} playing
      previewReady canResume onPreview={noop} onPause={noop} onResume={noop}
      onDiscard={noop} onSend={noop} />);
    expect(container.textContent).toContain("0:50");
    expect(container.textContent).toContain("1:15 left");
    expect(fillWidth(container)).toBe("40%");
  });

  it("holds its own position when the clock is withheld but resets on an explicit zero", () => {
    const { container, rerender } = render(<VoiceRecordingPanel phase="review" peaks={peaks}
      elapsedMs={25_000} positionMs={25_000} captureElapsedMs={125_000} percent={20} playing
      previewReady canResume onPreview={noop} onPause={noop} onResume={noop}
      onDiscard={noop} onSend={noop} />);
    expect(container.textContent).toContain("0:25");
    // The owner pauses: it still reports this take's exact stopped position.
    rerender(<VoiceRecordingPanel phase="review" peaks={peaks}
      elapsedMs={25_000} positionMs={25_000} captureElapsedMs={125_000} percent={20} playing={false}
      previewReady canResume onPreview={noop} onPause={noop} onResume={noop}
      onDiscard={noop} onSend={noop} />);
    expect(container.textContent).toContain("0:25");
    expect(container.textContent).toContain("1:40 left");
    // While the element holds another clip the clock is withheld, and no
    // legacy percent arrives, so this take keeps its own last position.
    rerender(<VoiceRecordingPanel phase="review" peaks={peaks}
      elapsedMs={125_000} positionMs={undefined} captureElapsedMs={125_000} percent={0} playing={false}
      previewReady canResume onPreview={noop} onPause={noop} onResume={noop}
      onDiscard={noop} onSend={noop} />);
    expect(container.textContent).toContain("0:25");
    expect(container.textContent).toContain("1:40 left");
    expect(fillWidth(container)).toBe("20%");
    // An explicit zero is the owner speaking: a preview seek to the start.
    rerender(<VoiceRecordingPanel phase="review" peaks={peaks}
      elapsedMs={125_000} positionMs={0} captureElapsedMs={125_000} percent={0} playing={false}
      previewReady canResume onPreview={noop} onPause={noop} onResume={noop}
      onDiscard={noop} onSend={noop} />);
    expect(container.querySelector(".fb-chat-voice-time")?.textContent).toBe("0:00");
    expect(container.querySelector(".fb-chat-voice-remaining")?.textContent).toBe("2:05 left");
    expect(fillWidth(container)).toBe("0%");
    // A new take must not inherit the previous take's retained position.
    rerender(<VoiceRecordingPanel phase="review" peaks={peaks}
      elapsedMs={60_000} positionMs={undefined} captureElapsedMs={60_000} percent={0} playing={false}
      previewReady canResume onPreview={noop} onPause={noop} onResume={noop}
      onDiscard={noop} onSend={noop} />);
    expect(container.textContent).toContain("0:00");
    expect(container.textContent).toContain("1:00 left");
    expect(fillWidth(container)).toBe("0%");
  });

  it("reaches the exact recorded total and a full bar at the end of review", () => {
    const { container } = render(<VoiceRecordingPanel phase="review" peaks={peaks}
      elapsedMs={8_000} positionMs={8_000} durationMs={8_000} captureElapsedMs={8_000}
      percent={100} playing={false} previewReady canResume onPreview={noop} onPause={noop}
      onResume={noop} onDiscard={noop} onSend={noop} />);
    expect(container.querySelector(".fb-chat-voice-time")?.textContent).toBe("0:08");
    expect(container.querySelector(".fb-chat-voice-remaining")?.textContent).toBe("0:00 left");
    expect(fillWidth(container)).toBe("100%");
    expect(progress(container)?.getAttribute("aria-valuenow")).toBe("100");
    expect(progress(container)?.getAttribute("aria-valuetext")).toBe("0:08 of 0:08, 0:00 left");
  });

  it("clamps a non-finite review duration instead of dividing by it", () => {
    const { container } = render(<VoiceRecordingPanel phase="review" peaks={peaks}
      elapsedMs={Number.NaN} positionMs={Number.NaN} durationMs={Number.POSITIVE_INFINITY}
      captureElapsedMs={Number.NaN} percent={100} playing={false}
      previewReady canResume onPreview={noop} onPause={noop} onResume={noop}
      onDiscard={noop} onSend={noop} />);
    expect(fillWidth(container)).toBe("0%");
    expect(progress(container)?.getAttribute("aria-valuenow")).toBe("0");
    expect(container.textContent).toContain("0:00 left");
  });

  it("keeps the elapsed and remaining labels as separate nowrap units", () => {
    const { container } = render(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={255_000}
      captureElapsedMs={255_000} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    const labels = container.querySelectorAll(".fb-voice-panel-clock > *");
    expect(labels).toHaveLength(2);
    expect(labels[0]?.classList.contains("fb-chat-voice-time")).toBe(true);
    expect(labels[1]?.classList.contains("fb-chat-voice-remaining")).toBe(true);
    expect(labels[0]?.textContent).toBe("4:15");
    expect(labels[1]?.textContent).toBe("0:45 left");
  });
});

describe("recorder status and warnings", () => {
  it("announces the last minute once at the four-minute threshold", () => {
    const { rerender } = render(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={239_999}
      captureElapsedMs={239_999} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    expect(screen.getByRole("status").textContent).toBe("Recording");
    rerender(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={240_000}
      captureElapsedMs={240_000} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    expect(screen.getByRole("status").textContent).toBe("Recording. One minute left");
    rerender(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={255_000}
      captureElapsedMs={255_000} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    expect(screen.getByRole("status").textContent).toBe("Recording. One minute left");
  });

  it("marks the remaining label in the final minute without adding marks", () => {
    const { container, rerender } = render(<VoiceRecordingPanel phase="recording" peaks={peaks}
      elapsedMs={239_999} captureElapsedMs={239_999} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    expect(container.querySelector(".fb-voice-panel-remaining")).toBeNull();
    rerender(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={240_000}
      captureElapsedMs={240_000} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    expect(container.querySelector(".fb-voice-panel-remaining")?.textContent).toBe("1:00 left");
    expect(container.querySelectorAll(".fb-voice-capture-mark")).toHaveLength(0);
    rerender(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={255_000}
      captureElapsedMs={255_000} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    expect(container.querySelector(".fb-voice-panel-remaining")?.textContent).toBe("0:45 left");
  });

  it("keeps sending, preparing and review notices ahead of the minute warning", () => {
    const { rerender } = render(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={255_000}
      captureElapsedMs={255_000} percent={0} playing={false} sending
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    expect(screen.getByRole("status").textContent).toBe("Sending voice message");
    rerender(<VoiceRecordingPanel phase="pausing" peaks={peaks} elapsedMs={255_000}
      captureElapsedMs={255_000} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    expect(screen.getByRole("status").textContent).toBe("Preparing preview");
    rerender(<VoiceRecordingPanel phase="review" peaks={peaks} elapsedMs={255_000}
      captureElapsedMs={255_000} percent={0} playing={false} previewReady canResume
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    expect(screen.getByRole("status").textContent).toBe("Recording paused. Preview, resume or send.");
  });
});

describe("recorder actions and admission", () => {
  it("uses separate compact controls with real resume and icon actions", () => {
    const preview = vi.fn(), resume = vi.fn(), send = vi.fn(), discard = vi.fn();
    render(<VoiceRecordingPanel phase="review" peaks={peaks} elapsedMs={8_000}
      captureElapsedMs={8_000} percent={0} playing={false} previewReady canResume
      onPreview={preview} onPause={noop} onResume={resume} onSend={send} onDiscard={discard} />);
    const panel = screen.getByRole("group", { name: "Voice message ready" });
    const actions = panel.querySelector(".fb-voice-panel-actions");
    for (const name of ["Discard recording", "Play voice preview", "Resume recording", "Send voice message"]) {
      expect(actions?.contains(screen.getByRole("button", { name }))).toBe(true);
    }
    fireEvent.click(screen.getByRole("button", { name: "Play voice preview" }));
    fireEvent.click(screen.getByRole("button", { name: "Resume recording" }));
    fireEvent.click(screen.getByRole("button", { name: "Send voice message" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard recording" }));
    expect(preview).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    expect(discard).toHaveBeenCalledOnce();
    expect(panel.querySelector("textarea")).toBeNull();
    expect(screen.getByRole("button", { name: "Send voice message" }).textContent).toBe("");
  });

  it("sends a live recording without forcing the reader to stop first", () => {
    const send = vi.fn();
    render(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={3_000}
      captureElapsedMs={3_000} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={send} />);
    const button = screen.getByRole("button", { name: "Send voice message" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(send).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Pause recording" })).toBeTruthy();
  });

  it("keeps send unavailable while the take is still being prepared", () => {
    render(<VoiceRecordingPanel phase="pausing" peaks={peaks} elapsedMs={3_000}
      captureElapsedMs={3_000} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    expect((screen.getByRole("button", { name: "Send voice message" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("locks pause, discard and send while a live take is being finalized", () => {
    render(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={3_000}
      captureElapsedMs={3_000} percent={0} playing={false} sending
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    for (const name of ["Pause recording", "Discard recording", "Sending voice message"]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
  });

  it("locks review controls during durable admission", () => {
    render(<VoiceRecordingPanel phase="review" peaks={peaks} elapsedMs={8_000}
      captureElapsedMs={8_000} percent={0} playing={false} previewReady canResume sending
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    for (const name of ["Discard recording", "Resume recording", "Sending voice message"]) {
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
    }
  });
});

describe("recorder waveform and transport", () => {
  function actionLabels(container: HTMLElement): Array<string | null> {
    return Array.from(container.querySelectorAll(".fb-voice-panel-actions button"))
      .map((button) => button.getAttribute("aria-label"));
  }

  it("draws the live lane from the measured bars and never a seek input", () => {
    render(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={60_000}
      captureElapsedMs={60_000} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    const panel = screen.getByRole("group", { name: "Recording voice message" });
    // jsdom has no layout, so the unmeasured lane keeps the 46-bar fallback.
    expect(panel.querySelector(".fb-chat-voice-wave-live")).toBeTruthy();
    expect(panel.querySelectorAll(".fb-chat-voice-bar")).toHaveLength(46);
    expect(panel.querySelector(".fb-chat-voice-seek")).toBeNull();
    expect(panel.querySelector(".fb-chat-voice-dot")).toBeTruthy();
  });

  it("grows the played bars left to right over the first ten seconds", () => {
    function painted(elapsedMs: number): number[] {
      const { container, unmount } = render(<VoiceRecordingPanel phase="recording" peaks={peaks}
        elapsedMs={elapsedMs} captureElapsedMs={elapsedMs} percent={0} playing={false}
        onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
      const indexes = Array.from(container.querySelectorAll(".fb-chat-voice-bar"), (bar, index) => (
        bar.classList.contains("is-played") ? index : -1)).filter((index) => index >= 0);
      unmount();
      return indexes;
    }
    expect(painted(0)).toEqual([]);
    expect(painted(5_000)).toEqual(Array.from({ length: 23 }, (_, index) => index));
    expect(painted(10_000)).toHaveLength(46);
    // After the window is full the lane stays full while its content slides.
    expect(painted(300_000)).toHaveLength(46);
  });

  it("keeps the player's toggle: pause while recording, play and pause for the preview", () => {
    const { rerender } = render(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={1_000}
      captureElapsedMs={1_000} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    const pause = screen.getByRole("button", { name: "Pause recording" });
    expect(pause.classList.contains("fb-chat-voice-toggle")).toBe(true);
    rerender(<VoiceRecordingPanel phase="review" peaks={peaks} elapsedMs={8_000}
      captureElapsedMs={8_000} percent={0} playing={false} previewReady canResume
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    const play = screen.getByRole("button", { name: "Play voice preview" });
    expect(play.classList.contains("fb-chat-voice-toggle")).toBe(true);
    rerender(<VoiceRecordingPanel phase="review" peaks={peaks} elapsedMs={8_000} positionMs={2_000}
      captureElapsedMs={8_000} percent={25} playing previewReady canResume
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    const previewPause = screen.getByRole("button", { name: "Pause voice preview" });
    expect(previewPause.classList.contains("fb-chat-voice-toggle")).toBe(true);
  });

  it("keeps discard first and send last in the same two positions in both phases", () => {
    const { container, rerender } = render(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={1_000}
      captureElapsedMs={1_000} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    expect(actionLabels(container)).toEqual(["Discard recording", "Pause recording", "Send voice message"]);
    rerender(<VoiceRecordingPanel phase="review" peaks={peaks} elapsedMs={8_000}
      captureElapsedMs={8_000} percent={0} playing={false} previewReady canResume
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    const review = actionLabels(container);
    expect(review[0]).toBe("Discard recording");
    expect(review[review.length - 1]).toBe("Send voice message");
    expect(review).toEqual(["Discard recording", "Play voice preview", "Resume recording", "Send voice message"]);
  });

  it("drops the progress bar while recording but keeps it for the review scrub", () => {
    const { container, rerender } = render(<VoiceRecordingPanel phase="recording" peaks={peaks} elapsedMs={1_000}
      captureElapsedMs={1_000} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    expect(container.querySelector(".fb-chat-voice-progress")).toBeNull();
    rerender(<VoiceRecordingPanel phase="review" peaks={peaks} elapsedMs={8_000}
      captureElapsedMs={8_000} percent={0} playing={false} previewReady canResume
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    expect(container.querySelectorAll('[role="progressbar"]')).toHaveLength(1);
    expect(container.querySelector(".fb-chat-voice-progress")).toBeTruthy();
  });
});

describe("live waveform geometry", () => {
  /** jsdom has no layout and no ResizeObserver; this fake reports the lane
   * width the waveform observes, exactly as the browser drives it. */
  class LiveLaneObserver {
    static instances: LiveLaneObserver[] = [];
    readonly callback: ResizeObserverCallback;
    private target: Element | null = null;

    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
      LiveLaneObserver.instances.push(this);
    }

    observe(target: Element): void { this.target = target; }
    unobserve(): void {}
    disconnect(): void { this.target = null; }

    report(width: number): void {
      this.callback(
        [{ target: this.target, contentRect: { width } } as unknown as ResizeObserverEntry],
        this as unknown as ResizeObserver,
      );
    }
  }

  it("fills half the lane at five seconds and all of it at ten", () => {
    function filled(elapsedMs: number): number {
      const { container, unmount } = render(<VoiceRecordingPanel phase="recording" peaks={peaks}
        elapsedMs={elapsedMs} captureElapsedMs={elapsedMs} percent={0} playing={false}
        onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
      const count = container.querySelectorAll(".fb-chat-voice-bar.is-played").length;
      unmount();
      return count;
    }
    expect(filled(5_000)).toBe(23);
    expect(filled(10_000)).toBe(46);
  });

  it("keeps a silent take at the base line across a 200-bar lane", () => {
    LiveLaneObserver.instances = [];
    vi.stubGlobal("ResizeObserver", LiveLaneObserver);
    try {
      const { container } = render(<VoiceRecordingPanel phase="recording" peaks={[0, 0, 0, 0, 0]}
        elapsedMs={10_000} captureElapsedMs={10_000} percent={0} playing={false}
        onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
      const observer = LiveLaneObserver.instances[0];
      if (!observer) throw new Error("the live lane did not observe its width");
      act(() => observer.report(800));
      // Silence paints the whole lane at the 4px base line; no bar is missing.
      expect(bars(container)).toHaveLength(200);
      expect(container.querySelectorAll(".fb-chat-voice-bar.is-played")).toHaveLength(200);
      for (const bar of bars(container)) expect(bar.style.height).toBe("4px");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows only the newest ten seconds once the first ten have filled", () => {
    // 30s of a 120ms tick = 250 readings: the first 166 end before the sliding
    // 20–30s window, and the reading that straddles it is already quiet.
    const samples = Array.from({ length: 250 }, (_, index) => (index < 166 ? 1 : 0.05));
    const { container } = render(<VoiceRecordingPanel phase="recording" peaks={samples}
      elapsedMs={30_000} captureElapsedMs={30_000} percent={0} playing={false}
      onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
    const heights = bars(container).map((bar) => bar.style.height);
    expect(heights).toHaveLength(46);
    // 0.05 maps to the 5px height; no old loud reading leaks into the window.
    expect(new Set(heights)).toEqual(new Set(["5px"]));
  });

  it("paints each reading across its whole tick interval", () => {
    // A short reading owns only the slots its 1s tick overlaps.
    expect(liveBars([1], 1_000, 10_000, 8)).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
    // Two readings tile their own halves of the window; no slot is skipped.
    expect(liveBars([0.2, 0.8], 10_000, 10_000, 4)).toEqual([0.2, 0.2, 0.8, 0.8]);
    expect(liveBars(null, 5_000, 10_000, 4)).toEqual([0, 0, 0, 0]);
    // A reading whose interval ends before the window slides in stays out.
    const old = Array.from({ length: 250 }, (_, index) => (index < 166 ? 1 : 0.5));
    expect(liveBars(old, 30_000, 10_000, 1)).toEqual([0.5]);
  });

  it("keeps a 200-bar lane continuous from 120ms readings", () => {
    // A full ten-second take emits 83 readings. Under the interval rule they
    // tile the lane, so every slot has a real reading instead of a dashed gap.
    const readings = Array.from({ length: 83 }, () => 0.5);
    const lane = liveBars(readings, 10_000, 10_000, 200);
    expect(lane).toHaveLength(200);
    expect(lane.every((height) => height > 0)).toBe(true);
    // Zero peaks still cover every slot; the result is a flat base line.
    const silent = liveBars(Array.from({ length: 83 }, () => 0), 10_000, 10_000, 200);
    expect(silent.every((height) => height === 0)).toBe(true);
  });

  it("paints a silent reading across its slots instead of leaving a gap", () => {
    // Each of the three readings owns a third of the lane: loud, silent, loud.
    // The middle slots are painted as the 0 base line, not left uncovered.
    expect(liveBars([0.6, 0, 0.6], 10_000, 10_000, 6))
      .toEqual([0.6, 0.6, 0, 0, 0.6, 0.6]);
  });

  it("computes the bar count from width with min, max and fallback", () => {
    expect(liveBarCount(0)).toBe(46);
    expect(liveBarCount(Number.NaN)).toBe(46);
    expect(liveBarCount(60)).toBe(24);
    expect(liveBarCount(400)).toBe(100);
    expect(liveBarCount(4_000)).toBe(200);
  });

  it("measures the delivered lane between 24 and 46 bars", () => {
    LiveLaneObserver.instances = [];
    vi.stubGlobal("ResizeObserver", LiveLaneObserver);
    try {
      const { container } = render(<VoiceMessagePlayer durationMs={8_000} positionMs={0}
        playing={false} state="ready" rate={1} onRate={noop} onToggle={noop} />);
      // No layout in jsdom: the first measurement is 0 and keeps the fallback.
      expect(bars(container)).toHaveLength(46);
      const observer = LiveLaneObserver.instances[0];
      if (!observer) throw new Error("the delivered lane did not observe its width");
      act(() => observer.report(400));
      expect(bars(container)).toHaveLength(46);
      act(() => observer.report(120));
      expect(bars(container)).toHaveLength(30);
      act(() => observer.report(40));
      expect(bars(container)).toHaveLength(24);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("computes the delivered bar count with min, max and fallback", () => {
    expect(deliveredBarCount(0)).toBe(46);
    expect(deliveredBarCount(Number.NaN)).toBe(46);
    expect(deliveredBarCount(40)).toBe(24);
    expect(deliveredBarCount(120)).toBe(30);
    expect(deliveredBarCount(4_000)).toBe(46);
  });

  it("changes the bar count when the measured lane width changes", () => {
    LiveLaneObserver.instances = [];
    vi.stubGlobal("ResizeObserver", LiveLaneObserver);
    try {
      const { container, unmount } = render(<VoiceRecordingPanel phase="recording" peaks={peaks}
        elapsedMs={1_000} captureElapsedMs={1_000} percent={0} playing={false}
        onPreview={noop} onPause={noop} onResume={noop} onDiscard={noop} onSend={noop} />);
      // No layout in jsdom: the first measurement is 0 and keeps the fallback.
      expect(bars(container)).toHaveLength(46);
      const observer = LiveLaneObserver.instances[0];
      if (!observer) throw new Error("the live lane did not observe its width");
      act(() => observer.report(400));
      expect(bars(container)).toHaveLength(100);
      act(() => observer.report(200));
      expect(bars(container)).toHaveLength(50);
      unmount();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("voice-note compact and motion contract", () => {
  // Vitest runs from apps/mobile. This repo's jsdom source readers resolve from
  // process.cwd(); a file-URL read is the failure mode this environment hit
  // before, so the CSS contract uses the same absolute path as the others.
  const css = readFileSync(resolve(process.cwd(), "src/components/voiceNote.css"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\s+/g, " ").trim();
  /** The composer sheet this recorder shares geometry with, read the same way. */
  const composerCss = readFileSync(resolve(process.cwd(), "src/components/peerComposer.css"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\s+/g, " ").trim();

  /** Declarations of the one rule whose selector is exactly `selector`. */
  function ruleBody(selector: string, sheet = css): string | undefined {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|\\}\\s*)${escaped}\\s*\\{([^{}]*)\\}`).exec(sheet)?.[1];
  }

  /** One value for both inline edges of a `margin`/`padding` shorthand: the
   * second token when two or more are present, otherwise the single value.
   * Reading only the leading tokens keeps a trailing `max(...)` whole. */
  function inlineInset(shorthand: string | undefined): string | undefined {
    if (!shorthand) return undefined;
    const [first, second] = shorthand.trim().split(/\s+/);
    return second ?? first;
  }

  /** Every rule in the sheet. A whole match always fills both required groups;
   * the guard turns a parser miss into a failing test instead of an assertion
   * that silently skips. */
  function allRules(): Array<{ selector: string; body: string }> {
    return Array.from(css.matchAll(/([^{}]+)\{([^{}]*)\}/g), (match) => {
      const selector = match[1];
      const body = match[2];
      if (selector === undefined || body === undefined) {
        throw new Error("voice-note css parser: rule match without selector or body");
      }
      return { selector: selector.trim(), body };
    });
  }

  it("draws the delivered note as a 2px-bar waveform, not a flat progress track", () => {
    expect(ruleBody(".fb-chat-voice-bars")).toMatch(/gap:2px/);
    expect(ruleBody(".fb-chat-voice-bar")).toMatch(/width:2px/);
    expect(ruleBody(".fb-chat-voice-bar")).toMatch(/border-radius:2px/);
    expect(ruleBody(".fb-chat-voice-wave")).toMatch(/height:40px/);
    expect(ruleBody(".fb-chat-voice-bar.is-played")).toMatch(/background:var\(--fb-primary\)/);
    // The recorder draws the same track from the same classes: one bars rule,
    // one bar rule, and no parallel bar/waveform vocabulary.
    expect(css.match(/\.fb-chat-voice-bars \{/g)).toHaveLength(1);
    expect(css.match(/\.fb-chat-voice-bar \{/g)).toHaveLength(1);
    expect(css).not.toMatch(/fb-voice-panel-(bar|bars|waveform)\b/);
    // The old flat 3px delivered-note track is gone; only the paused preview keeps it.
    expect(css).not.toMatch(/fb-chat-voice-track|fb-chat-voice-cursor|fb-voice-capture-/);
  });

  it("lets the delivered track measure its lane and share the live 2px rhythm", () => {
    // The delivered lane grows into the space left after play, duration and
    // status instead of claiming a fixed 182px track.
    const wave = ruleBody(".fb-chat-voice-wave") ?? "";
    expect(wave).toMatch(/flex:1 1 auto/);
    expect(wave).toMatch(/min-width:0/);
    expect(wave).not.toMatch(/width:182px/);
    expect(ruleBody(".fb-chat-voice-wave-live")).toMatch(/flex:1 1 auto/);
    expect(ruleBody(".fb-voice-panel-wave")).toMatch(/flex:1 1 auto/);
    // Bars stay exactly 2px wide with 2px gaps in both tracks.
    expect(ruleBody(".fb-chat-voice-bar")).toMatch(/width:2px/);
    expect(ruleBody(".fb-chat-voice-bars")).toMatch(/gap:2px/);
    expect(ruleBody(".fb-chat-voice-bars")).toMatch(/justify-content:flex-start/);
  });

  it("keeps the delivered note on one 48px row with no second line of chrome", () => {
    expect(ruleBody(".fb-chat-voice-row")).toMatch(/min-height:48px/);
    expect(ruleBody(".fb-chat-voice-row")).not.toMatch(/flex-wrap:wrap/);
    expect(ruleBody(".fb-chat-voice")).toMatch(/max-width:100%/);
    expect(ruleBody(".fb-chat-voice")).not.toMatch(/width:260px/);
    // The visible band shrank; the seek input still owns a 48px press target.
    expect(ruleBody(".fb-chat-voice-seek")).toMatch(/height:48px/);
    expect(css).not.toMatch(/fb-chat-voice-state/);
  });

  it("draws the 36px play control and the 24px speed chip", () => {
    expect(ruleBody(".fb-chat-voice-toggle")).toMatch(/width:36px/);
    expect(ruleBody(".fb-chat-voice-toggle")).toMatch(/height:36px/);
    // The visible controls are small by design; the hit area still reaches 48px.
    expect(ruleBody(".fb-chat-voice-toggle::after")).toMatch(/inset:-6px/);
    expect(ruleBody(".fb-chat-voice-rate")).toMatch(/height:24px/);
    expect(ruleBody(".fb-chat-voice-rate::after")).toMatch(/inset:-12px/);
  });

  it("keeps the paused-preview scrub bar and the panel's 48px action targets", () => {
    expect(ruleBody(".fb-chat-voice-progress")).toMatch(/height:3px/);
    expect(ruleBody(".fb-chat-voice-progress-fill")).toMatch(/background:var\(--fb-primary\)/);
    const barRules = allRules()
      .filter(({ selector }) => /(^|[ .>])\.fb-chat-voice-progress(?![-\w])/.test(selector))
      .map(({ selector }) => selector);
    // Only review paints it; the live take's fill is the waveform.
    expect(barRules).toEqual([".fb-chat-voice-progress"]);
    for (const selector of [".fb-voice-panel-actions button", ".fb-chat-voice-draft button"]) {
      const control = ruleBody(selector) ?? "";
      expect(control).toMatch(/min-width:48px/);
      expect(control).toMatch(/min-height:48px/);
    }
    // The leading control stays the delivered note's own 36px toggle inside the
    // 48px action row, and the old 48px preview disc is gone.
    expect(ruleBody(".fb-voice-panel-actions .fb-chat-voice-toggle")).toMatch(/width:36px/);
    expect(css).not.toMatch(/fb-voice-panel-preview/);
  });

  it("keeps the recorder on the chat's content gutter and the bubble's corner", () => {
    const panel = ruleBody(".fb-chat-voice-panel") ?? "";
    expect(panel).not.toMatch(/max-width:300px|align-self:flex-start|calc\(100% - 1\.1rem\)/);
    expect(panel).toMatch(/align-self:stretch/);
    expect(panel).toMatch(/width:auto/);
    expect(panel).toMatch(/border-radius:1rem/);
    const panelInset = inlineInset(/(?:^|;)\s*margin\s*:\s*([^;]+)/.exec(panel)?.[1]);
    // The composer row pads by 4px inside its 48px attachment lane; the visible
    // message field and the message column sit on the chat's 12px gutter.
    const rowInset = inlineInset(/(?:^|;)\s*padding\s*:\s*([^;]+)/.exec(ruleBody(".fb-peer-composer-row", composerCss) ?? "")?.[1]);
    expect(panelInset).toBe(".75rem");
    expect(panelInset).not.toBe(rowInset);
    expect(css).not.toMatch(/18\.5rem|54px 44px|max-width:45%/);
  });

  it("keeps the countdown and the recorder labels as whole nowrap units", () => {
    expect(ruleBody(".fb-chat-voice-duration")).toMatch(/white-space:nowrap/);
    expect(ruleBody(".fb-chat-voice-time")).toMatch(/white-space:nowrap/);
    expect(ruleBody(".fb-chat-voice-remaining")).toMatch(/white-space:nowrap/);
    expect(ruleBody(".fb-voice-panel-clock")).toMatch(/flex-wrap:wrap/);
    expect(ruleBody(".fb-chat-message-voice .fb-chat-time")).toMatch(/white-space:nowrap/);
  });

  it("puts the voice timestamp and status in normal flow, never over the row", () => {
    const status = ruleBody(".fb-chat-message-voice .fb-chat-message-status") ?? "";
    expect(status).toMatch(/position:static/);
    expect(status).toMatch(/max-width:none/);
    expect(status).not.toMatch(/position:absolute|calc\(100% - 5rem\)/);
    // The delivered bubble spends its space on the transport, not on padding.
    expect(ruleBody(".fb-chat-message-voice")).toMatch(/padding:\.35rem \.5rem \.3rem/);
  });

  it("rides the time and receipt on the transport row, not on a second line", () => {
    const inline = ruleBody(".fb-chat-voice-row .fb-chat-message-status") ?? "";
    expect(inline).toMatch(/display:inline-flex/);
    expect(inline).toMatch(/align-items:center/);
    expect(inline).toMatch(/margin:0/);
    expect(inline).not.toMatch(/position:absolute|inset:/);
  });

  it("pulses the last-minute warning once, not on a loop, and holds the bar still under reduced motion", () => {
    expect(css).toContain("@media (prefers-reduced-motion:no-preference) { .fb-voice-panel-remaining { animation:fb-voice-warning .4s var(--ease-fb) 1; }");
    expect(css).toContain("@keyframes fb-voice-warning {");
    expect(css).not.toMatch(/fb-voice-warning[^;]*infinite/);
    expect(css).toContain("@media (prefers-reduced-motion:reduce) { .fb-chat-voice-progress-fill { transition:none; } }");
  });
});
