import {
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type Ref,
  type TouchEvent,
} from "react";
import {
  Calendar,
  CalendarGrid,
  CalendarGridHeader,
  CalendarHeaderCell,
  CalendarCell,
  CalendarGridBody,
  CalendarHeading,
  Button as AriaButton,
} from "react-aria-components";
import {
  parseDate,
  CalendarDate,
  CalendarDateTime,
  ZonedDateTime,
  today,
  getLocalTimeZone,
} from "@internationalized/date";
import { ChevronDown, ChevronLeft, ChevronRight, X, Check } from "lucide-react";
import { motion, useAnimationControls } from "framer-motion";
import { BottomSheet } from "./BottomSheet";
import { Button } from "./Button";
import { motionDurations, motionEasings, motionSprings, popoverVariants } from "./uiMotion";
import "./ReportDatePicker.css";

export interface DateSheetProps {
  open: boolean;
  onClose: () => void;
  /** ISO `yyyy-mm-dd` of the committed value; may be "" or undefined. */
  value?: string;
  /** Called with the ISO day when the user confirms. */
  onConfirm: (iso: string) => void;
  /** Inclusive ISO bounds. Applied EXACTLY as given — never clamped to UTC today. */
  minValue?: string;
  maxValue?: string;
  title?: string;
  description?: string;
  /** Default "Confirm". */
  confirmLabel?: string;
  /**
   * Shortcut row in the actions bar.
   * "today" (default) keeps the existing Today button.
   * "range" renders two shortcuts: `oldestLabel` -> minValue and `latestLabel` -> maxValue.
   * "none" hides the shortcut row.
   */
  shortcuts?: "today" | "range" | "none";
  oldestLabel?: string;   // default "Oldest"
  latestLabel?: string;   // default "Latest"
  /** Month to show when `value` is empty. Default: value's month, else UTC today. */
  initialFocus?: string;
  testIdPrefix?: string;
}

/** The visible month heading is also the jump control's accessible name. */
const MONTH_YEAR_FORMAT = new Intl.DateTimeFormat(undefined, {
  month: "long",
  year: "numeric",
});

const MONTH_NAME_FORMAT = new Intl.DateTimeFormat(undefined, { month: "long" });
const MONTH_SHORT_FORMAT = new Intl.DateTimeFormat(undefined, { month: "short" });

function parseISO(value: string): CalendarDate | null {
  try {
    return parseDate(value);
  } catch {
    return null;
  }
}

/**
 * Month labels for the jump grid. Day 15 (not the 1st) keeps the label on the
 * same month in every timezone once the date is formatted locally.
 */
const MONTHS = Array.from({ length: 12 }, (_, index) => {
  const label = new Date(2024, index, 15);
  return {
    month: index + 1,
    short: MONTH_SHORT_FORMAT.format(label),
    long: MONTH_NAME_FORMAT.format(label),
  };
});

/** Lowest year the jump panel offers, so the year stepper stays bounded. */
const MIN_JUMP_YEAR = 1900;

/** Years moved by Shift+Arrow inside the jump panel. */
const DECADE_STEP = 10;

/**
 * Year headroom for a sheet with no explicit ceiling. Large enough for any real
 * future bound while keeping the year stepper bounded.
 */
const FUTURE_JUMP_YEARS = 100;

/** Horizontal travel (px) that counts as a month swipe on the calendar grid. */
const SWIPE_THRESHOLD_PX = 40;
/** Horizontal travel must dominate vertical travel by this factor. */
const SWIPE_DOMINANCE = 1.3;
/** Day selections arriving within this window after a swipe are accidental. */
const SWIPE_SUPPRESS_MS = 400;

function asCalendarDate(date: CalendarDate | CalendarDateTime | ZonedDateTime): CalendarDate {
  return "day" in date && !("hour" in date) ? date : new CalendarDate(date.year, date.month, date.day);
}

/**
 * The month the sheet opens on: the committed value, else the caller's
 * initialFocus, else the server's UTC day. It never applies an implicit
 * ceiling — a chat with year-old history opens on that history, not on today.
 */
function resolveFocusedDate(value?: string, initialFocus?: string): CalendarDate {
  const parsedValue = value ? parseISO(value) : null;
  if (parsedValue) return parsedValue;
  const parsedFocus = initialFocus ? parseISO(initialFocus) : null;
  if (parsedFocus) return parsedFocus;
  const now = today("UTC");
  return new CalendarDate(now.year, now.month, now.day);
}

export function DateSheet({
  open,
  onClose,
  value,
  onConfirm,
  minValue,
  maxValue,
  title = "Choose a date",
  description = "Select the date from the calendar below.",
  confirmLabel = "Confirm",
  shortcuts = "today",
  oldestLabel = "Oldest",
  latestLabel = "Latest",
  initialFocus,
  testIdPrefix,
}: DateSheetProps): JSX.Element {
  const id = useId();
  const calendarId = `${id}-calendar`;
  const jumpPanelId = `${id}-jump-panel`;

  const testId = (suffix: string): string => `${testIdPrefix ?? "calendar"}-${suffix}`;

  const [displayedValue, setDisplayedValue] = useState<CalendarDate | null>(() =>
    value ? parseISO(value) : null,
  );
  // The visible month follows focus, not selection: react-aria keeps its own
  // focused date, so shortcuts that set the selection must also move focus or
  // the calendar stays on the old month. Controlled from the first render to
  // match the mount behavior.
  const [focusedDate, setFocusedDate] = useState<CalendarDate>(() =>
    resolveFocusedDate(value, initialFocus),
  );
  // Year shown by the jump panel. Kept apart from focusedDate so browsing
  // years never touches the selected day or the committed value.
  const [jumpYear, setJumpYear] = useState(() => focusedDate.year);
  const [isJumpOpen, setIsJumpOpen] = useState(false);
  const [isYearGridOpen, setIsYearGridOpen] = useState(false);

  // Read the latest props when the sheet opens without making the reset effect
  // rerun while it is open (a confirm that updates `value` must not fight the
  // user's in-flight selection).
  const latestPropsRef = useRef({ value, initialFocus });
  latestPropsRef.current = { value, initialFocus };

  useEffect(() => {
    if (!open) return;
    const latest = latestPropsRef.current;
    const parsed = latest.value ? parseISO(latest.value) : null;
    const focus = resolveFocusedDate(latest.value, latest.initialFocus);
    setDisplayedValue(parsed);
    setFocusedDate(focus);
    setJumpYear(focus.year);
    setIsJumpOpen(false);
    setIsYearGridOpen(false);
  }, [open]);

  const prevMonthRef = useRef<HTMLButtonElement>(null);
  const nextMonthRef = useRef<HTMLButtonElement>(null);
  const monthYearRef = useRef<HTMLButtonElement>(null);
  const yearButtonRef = useRef<HTMLButtonElement>(null);
  const yearGridRef = useRef<HTMLDivElement>(null);
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const suppressDaySelectUntilRef = useRef(0);
  useEffect(() => {
    if (isYearGridOpen) yearGridRef.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
  }, [isYearGridOpen]);

  // Drives the month-travel slide only; the entrance above stays declarative.
  const monthControls = useAnimationControls();
  const travelMonth = (direction: 1 | -1) => {
    monthControls.start({
      x: [direction * 16, 0],
      transition: { duration: motionDurations.fast, ease: motionEasings.out },
    });
  };

  // Bounds are applied literally. There is no implicit UTC "today" ceiling
  // here: the report field clamps its own prop before passing it down, while a
  // chat boundary may legitimately sit in the future.
  const todayDate = today("UTC");
  const maxDate = maxValue ? parseISO(maxValue) : null;
  const minDate = minValue ? parseISO(minValue) : null;
  const isBeforeMin = (date: CalendarDate | CalendarDateTime | ZonedDateTime): boolean =>
    minDate !== null && asCalendarDate(date).compare(minDate) < 0;
  const isAfterMax = (date: CalendarDate | CalendarDateTime | ZonedDateTime): boolean =>
    maxDate !== null && asCalendarDate(date).compare(maxDate) > 0;
  const isOutOfRange = (date: CalendarDate | CalendarDateTime | ZonedDateTime): boolean =>
    isAfterMax(date) || isBeforeMin(date);

  // What the header already shows (react-aria clamps its focused date to
  // maxValue, so the label must clamp the same way).
  const headingDate = maxDate !== null && focusedDate.compare(maxDate) > 0 ? maxDate : focusedDate;
  const monthYearText = MONTH_YEAR_FORMAT.format(headingDate.toDate(getLocalTimeZone()));

  /**
   * Horizontal month swipe on the calendar grid only. One confirmed gesture
   * fires a single prev/next transaction through the real header buttons, so
   * keyboard controls, focus, bound capping and onConfirm semantics are
   * preserved (a swipe toward a forbidden month hits the disabled button and
   * is a no-op). Never calls preventDefault: vertical movement still belongs
   * to the sheet drag/scroll, and taps still select days.
   */
  const handleGridTouchStart = (event: TouchEvent) => {
    const touch = event.touches[0];
    swipeStartRef.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
  };

  const handleGridTouchEnd = (event: TouchEvent) => {
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start) return;
    const touch = event.changedTouches[0];
    if (!touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dx) <= SWIPE_THRESHOLD_PX || Math.abs(dx) <= SWIPE_DOMINANCE * Math.abs(dy)) {
      return;
    }
    // Swiping left advances forward; flip for RTL layouts.
    const rtl = typeof document !== "undefined" && document.dir === "rtl";
    const forward = dx < 0 !== rtl;
    const target = forward ? nextMonthRef.current : prevMonthRef.current;
    if (!target || target.disabled) return;
    // The swipe's own touchend can synthesize a click on the cell under the
    // finger; ignore day selections that arrive in its immediate wake.
    suppressDaySelectUntilRef.current = Date.now() + SWIPE_SUPPRESS_MS;
    target.click();
  };

  const selectDay = (next: CalendarDate): void => {
    setDisplayedValue(next);
    // Keep focus (hence the visible month) aligned with the selection, as
    // the uncontrolled calendar does internally.
    setFocusedDate(next);
  };

  const handleCalendarChange = (next: CalendarDate | null) => {
    if (Date.now() < suppressDaySelectUntilRef.current) return;
    setDisplayedValue(next);
    if (next) setFocusedDate(next);
  };

  /**
   * A month outside the sheet's domain is a dead target. With no explicit
   * bound there is no limit on that side.
   */
  const isMonthUnavailable = (year: number, month: number): boolean => {
    const afterMax =
      maxDate !== null &&
      (year > maxDate.year || (year === maxDate.year && month > maxDate.month));
    const beforeMin =
      minDate !== null &&
      (year < minDate.year || (year === minDate.year && month < minDate.month));
    return afterMax || beforeMin;
  };

  const minYear = minDate?.year ?? MIN_JUMP_YEAR;
  const maxJumpYear = maxDate?.year ?? todayDate.year + FUTURE_JUMP_YEARS;
  const clampJumpYear = (year: number): number =>
    Math.min(Math.max(year, minYear), maxJumpYear);

  const stepJumpYear = (delta: number): void => {
    setJumpYear((year) => clampJumpYear(year + delta));
  };

  const closeJumpPanel = (): void => {
    setIsJumpOpen(false);
    setIsYearGridOpen(false);
  };

  const openJumpPanel = (): void => {
    setJumpYear(clampJumpYear(headingDate.year));
    setIsYearGridOpen(false);
    setIsJumpOpen(true);
  };

  const toggleJumpPanel = (): void => {
    if (isJumpOpen) closeJumpPanel();
    else openJumpPanel();
  };

  /**
   * Moves the focused (visible) month only. displayedValue — and therefore the
   * committed date — stays untouched until a day is picked, so jumping around
   * and cancelling leaves value exactly as it was.
   */
  const chooseMonth = (month: number): void => {
    if (isMonthUnavailable(jumpYear, month)) return;
    setFocusedDate(new CalendarDate(jumpYear, month, 1));
    setIsJumpOpen(false);
    monthYearRef.current?.focus();
  };

  /**
   * Escape belongs to the panel while it is open: close the panel and hand
   * focus back to the month-year button instead of dismissing the sheet. The
   * stopPropagation keeps the sheet's document-level Escape handler out of it.
   */
  const handleJumpPanelKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (isYearGridOpen) {
        setIsYearGridOpen(false);
        yearButtonRef.current?.focus();
        return;
      }
      setIsJumpOpen(false);
      monthYearRef.current?.focus();
      return;
    }
    if (event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      stepJumpYear(event.key === "ArrowLeft" ? -DECADE_STEP : DECADE_STEP);
    }
  };

  /** Focus rests on the toggle right after opening, so Escape works there too. */
  const handleMonthYearKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== "Escape" || !isJumpOpen) return;
    event.preventDefault();
    event.stopPropagation();
    closeJumpPanel();
  };

  const handleCancel = (): void => {
    closeJumpPanel();
    onClose();
  };

  const handleConfirm = (): void => {
    if (!displayedValue || isOutOfRange(displayedValue)) return;
    onConfirm(displayedValue.toString());
    closeJumpPanel();
    onClose();
  };

  return (
    <BottomSheet
      open={open}
      onClose={handleCancel}
      title={title}
      description={description}
      height="large"
      floating
      dismissible={true}
      closeLabel="Close"
    >
      <motion.div
        data-testid={testId("surface")}
        variants={popoverVariants}
        initial="hidden"
        animate="visible"
        transition={{ duration: motionDurations.standard, ease: motionEasings.out }}
        className="w-full"
      >
      <motion.div data-testid={testId("month")} animate={monthControls} className="w-full">
      <Calendar
        id={calendarId}
        value={displayedValue}
        onChange={handleCalendarChange}
        focusedValue={focusedDate}
        onFocusChange={setFocusedDate}
        maxValue={maxDate ?? undefined}
        minValue={minDate ?? undefined}
        isDateUnavailable={isOutOfRange}
        selectionMode="single"
        autoFocus
        className="w-full"
      >
        <header className="flex items-center justify-between gap-2 mb-2">
          <AriaButton
            ref={prevMonthRef as Ref<HTMLButtonElement>}
            slot="previous"
            className="flex min-h-[48px] min-w-[48px] items-center justify-center rounded-m3-sm text-on-surface-variant hover:bg-surface-container transition-colors"
            aria-label="Previous month"
            onClick={() => travelMonth(-1)}
          >
            <ChevronLeft size={24} aria-hidden />
          </AriaButton>
          {/*
            The visible month/year label is a real disclosure button. Its
            accessible name is stated explicitly because react-aria hides the
            visible heading from assistive tech (it announces the same text
            through a visually hidden heading).
          */}
          <button
            ref={monthYearRef}
            type="button"
            aria-expanded={isJumpOpen}
            aria-controls={jumpPanelId}
            aria-label={`${monthYearText}, choose month and year`}
            onClick={toggleJumpPanel}
            onKeyDown={handleMonthYearKeyDown}
            className="flex min-h-[48px] min-w-0 flex-1 items-center justify-center gap-1 rounded-m3-sm px-1 text-on-surface transition-colors hover:bg-surface-container focus:outline-none focus:ring-2 focus:ring-on-surface"
          >
            <CalendarHeading className="min-w-0 truncate text-base font-semibold text-on-surface" />
            <ChevronDown
              size={16}
              aria-hidden
              className={`shrink-0 text-on-surface-variant transition-transform ${isJumpOpen ? "rotate-180" : ""}`}
            />
          </button>
          <AriaButton
            ref={nextMonthRef as Ref<HTMLButtonElement>}
            slot="next"
            className="flex min-h-[48px] min-w-[48px] items-center justify-center rounded-m3-sm text-on-surface-variant hover:bg-surface-container transition-colors"
            aria-label="Next month"
            onClick={() => travelMonth(1)}
          >
            <ChevronRight size={24} aria-hidden />
          </AriaButton>
        </header>

        {/*
          Inline jump panel: not a dialog, no focus trap, rendered directly
          above the day grid so the calendar keeps its own focus state. Every
          control here is a plain button, in DOM order.
        */}
        {isJumpOpen && (
          <div
            id={jumpPanelId}
            data-testid={testId("jump-panel")}
            role="group"
            aria-label="Jump to month and year"
            onKeyDown={handleJumpPanelKeyDown}
            className="mb-3 rounded-m3-md border border-outline-variant bg-surface-container p-2"
          >
            <div className="flex items-center justify-between gap-1">
              <button
                type="button"
                aria-label="Previous year"
                disabled={jumpYear <= minYear}
                onClick={() => stepJumpYear(-1)}
                className="flex min-h-[48px] min-w-[48px] items-center justify-center rounded-m3-sm text-on-surface-variant transition-colors hover:bg-surface-container-high disabled:cursor-not-allowed disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-on-surface"
              >
                <ChevronLeft size={20} aria-hidden />
              </button>
              <button ref={yearButtonRef} type="button" data-testid={testId("jump-year")} aria-label={`Choose year, ${jumpYear}`}
                aria-expanded={isYearGridOpen} onClick={() => setIsYearGridOpen(open => !open)}
                className="min-h-[48px] rounded-m3-sm px-2 text-sm font-semibold tabular-nums text-on-surface focus:ring-2 focus:ring-on-surface">
                {jumpYear}
              </button>
              <button
                type="button"
                aria-label="Next year"
                disabled={jumpYear >= maxJumpYear}
                onClick={() => stepJumpYear(1)}
                className="flex min-h-[48px] min-w-[48px] items-center justify-center rounded-m3-sm text-on-surface-variant transition-colors hover:bg-surface-container-high disabled:cursor-not-allowed disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-on-surface"
              >
                <ChevronRight size={20} aria-hidden />
              </button>
            </div>

            {isYearGridOpen ? <div ref={yearGridRef} className="mt-1 grid grid-cols-3 gap-1" role="group" aria-label="Choose year">
              {Array.from({ length: 12 }, (_, index) => Math.floor(jumpYear / 10) * 10 - 1 + index).map(year =>
                <button key={year} type="button" disabled={year < minYear || year > maxJumpYear}
                  aria-pressed={year === jumpYear}
                  onClick={() => { setJumpYear(year); setIsYearGridOpen(false); yearButtonRef.current?.focus(); }}
                  className="min-h-[48px] rounded-m3-sm text-sm text-on-surface hover:bg-surface-container-high disabled:opacity-40 focus:ring-2 focus:ring-on-surface">
                  {year}
                </button>,
              )}
            </div> : <div className="mt-1 grid grid-cols-3 gap-1">
              {MONTHS.map(({ month, short, long }) => {
                const isVisibleMonth = jumpYear === headingDate.year && month === headingDate.month;
                return (
                  <button
                    key={month}
                    type="button"
                    aria-label={`${long} ${jumpYear}`}
                    disabled={isMonthUnavailable(jumpYear, month)}
                    onClick={() => chooseMonth(month)}
                    className={`min-h-[48px] min-w-0 rounded-m3-sm text-sm text-on-surface transition-colors hover:bg-surface-container-high disabled:cursor-not-allowed disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-on-surface ${
                      isVisibleMonth ? "bg-surface-container-high font-medium" : ""
                    }`}
                  >
                    {short}
                  </button>
                );
              })}
            </div>}
          </div>
        )}

        {/* The day grid alone bleeds 8px into the sheet's horizontal padding:
            seven columns otherwise miss the 48px floor by 1.4px at 390dp.
            Every other row keeps the sheet padding, and the columns are
            unchanged, so the numerals stay centred in their cells. */}
        <div
          data-testid={testId("swipe-zone")}
          className="-mx-[8px]"
          onTouchStart={handleGridTouchStart}
          onTouchEnd={handleGridTouchEnd}
        >
        <CalendarGrid className="w-full">
          <CalendarGridHeader className="mb-1">
            {(day) => (
              <CalendarHeaderCell className="text-xs font-medium text-on-surface-variant py-1">
                {day}
              </CalendarHeaderCell>
            )}
          </CalendarGridHeader>

          <CalendarGridBody>
            {(date) => {
              const isSelectedDay = Boolean(displayedValue && date.compare(displayedValue) === 0);
              return (
              <CalendarCell
                key={date.toString()}
                date={date}
                className={({ isSelected, isToday, isUnavailable, isOutsideVisibleRange, isDisabled }: {
                  isSelected: boolean;
                  isToday: boolean;
                  isUnavailable: boolean;
                  isOutsideVisibleRange: boolean;
                  isDisabled: boolean;
                }) =>
                  [
                    "relative flex items-center justify-center min-h-[48px] w-full rounded-full transition-colors",
                    isOutsideVisibleRange && "text-on-surface-variant/30",
                    isUnavailable && "text-on-surface-variant/30 line-through",
                    isDisabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer",
                    isSelected && "text-surface font-medium",
                    isToday && !isSelected && "ring-2 ring-on-surface",
                    isToday && isSelected && "ring-2 ring-on-surface",
                  ]
                    .filter(Boolean)
                    .join(" ")
                }
              >
                {/* The disc is the selected state itself: springy across days,
                    identity at rest (initial={false} never blinks on mount). */}
                <motion.span
                  aria-hidden="true"
                  data-day-disc
                  className="absolute inset-0 rounded-full bg-on-surface"
                  initial={false}
                  animate={{ scale: isSelectedDay ? 1 : 0, opacity: isSelectedDay ? 1 : 0 }}
                  transition={motionSprings.snappy}
                />
                <span className="relative">{date.day}</span>
              </CalendarCell>
              );
            }}
          </CalendarGridBody>
        </CalendarGrid>
        </div>

        <div className="fb-date-actions flex flex-wrap items-center justify-between gap-y-2 mt-4 pt-4 border-t border-outline-variant">
          <div className="flex flex-wrap gap-2">
            {shortcuts === "today" && (
              <Button
                type="button"
                variant="text"
                size="md"
                disabled={isOutOfRange(todayDate)}
                onClick={() => {
                  // Server-aligned "today" (UTC) so the shortcut can never pick
                  // a date the validator rejects at the local/UTC day boundary.
                  // Focus moves too, so the visible month follows the selection.
                  selectDay(todayDate);
                }}
                className="text-on-surface-variant hover:text-on-surface"
              >
                Today
              </Button>
            )}
            {shortcuts === "range" && (
              <>
                <Button
                  type="button"
                  variant="text"
                  size="md"
                  disabled={minDate === null || isOutOfRange(minDate)}
                  onClick={() => { if (minDate) selectDay(minDate); }}
                  className="text-on-surface-variant hover:text-on-surface"
                >
                  {oldestLabel}
                </Button>
                <Button
                  type="button"
                  variant="text"
                  size="md"
                  disabled={maxDate === null || isOutOfRange(maxDate)}
                  onClick={() => { if (maxDate) selectDay(maxDate); }}
                  className="text-on-surface-variant hover:text-on-surface"
                >
                  {latestLabel}
                </Button>
              </>
            )}
          </div>
          <div className="flex gap-2">
            <Button type="button" variant="outline" size="md" onClick={handleCancel}>
              <X size={16} aria-hidden className="mr-1" />
              Cancel
            </Button>
            <Button type="button" variant="primary" size="md" onClick={handleConfirm} disabled={!displayedValue || isOutOfRange(displayedValue)}>
              <Check size={16} aria-hidden className="mr-1" />
              {confirmLabel}
            </Button>
          </div>
        </div>
      </Calendar>
      </motion.div>
      </motion.div>
    </BottomSheet>
  );
}
