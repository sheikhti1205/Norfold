import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { parseDate, CalendarDate, today, getLocalTimeZone } from "@internationalized/date";
import { Calendar as CalendarIcon, ChevronRight } from "lucide-react";
import { DateSheet } from "./DateSheet";

interface ReportDatePickerProps {
  value: string;
  onChange: (value: string) => void;
  error?: string;
  id?: string;
  expected?: "LOST" | "FOUND";
  disabled?: boolean;
  "aria-describedby"?: string;
  /**
   * Accessible name for a picker that is not the report's event date. The
   * sheet title/description stay report-shaped unless overridden, so a filter
   * field never announces "When was it lost/found?".
   */
  label?: string;
  title?: string;
  description?: string;
  /** Empty-value copy. "Any date" reads as an absent filter bound. */
  placeholder?: string;
  /**
   * Inclusive ISO-day bounds. A maxValue is clamped to the past-only ceiling
   * unless `allowFuture` is set.
   */
  minValue?: string;
  maxValue?: string;
  /**
   * Opt in to days after today's UTC day. Report and filter dates are
   * past-only because the server rejects a future event_date, but a sanction
   * end date is necessarily ahead of it. Off by default: every existing
   * caller keeps the same ceiling, and an explicit maxValue still applies.
   */
  allowFuture?: boolean;
}

const DATE_FORMAT = new Intl.DateTimeFormat(undefined, {
  day: "numeric",
  month: "short",
  year: "numeric",
});

function formatDisplay(date: CalendarDate): string {
  return DATE_FORMAT.format(date.toDate(getLocalTimeZone()));
}

function parseISO(value: string): CalendarDate | null {
  try {
    return parseDate(value);
  } catch {
    return null;
  }
}

export function ReportDatePicker({
  disabled = false,
  value,
  onChange,
  error,
  id: providedId,
  expected,
  "aria-describedby": ariaDescribedBy,
  label,
  title,
  description = "Select the date from the calendar below.",
  placeholder = "Select date",
  minValue,
  maxValue,
  allowFuture = false,
}: ReportDatePickerProps) {
  const id = useId();
  const triggerId = providedId || `${id}-trigger`;
  const errorId = `${id}-error`;
  const descriptionId = `${id}-description`;

  const [isOpen, setIsOpen] = useState(false);
  useEffect(() => { if (disabled) setIsOpen(false); }, [disabled]);

  const triggerRef = useRef<HTMLButtonElement>(null);

  const todayDate = today("UTC");
  const parsedMax = maxValue ? parseISO(maxValue) : null;
  // Past-only fields cap on the server's UTC day; an opted-in future field
  // takes an explicit bound as-is and otherwise has no ceiling. DateSheet
  // applies whatever it is given literally, so the clamp stays here.
  const maxDate = allowFuture
    ? parsedMax
    : parsedMax && parsedMax.compare(todayDate) < 0
      ? parsedMax
      : todayDate;

  const openSheet = () => {
    if (disabled) return;
    setIsOpen(true);
  };

  const handleCancel = () => {
    setIsOpen(false);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Escape") {
      handleCancel();
    } else if ((event.key === "Enter" || event.key === " ") && !isOpen) {
      // A real <button> would fire click on Enter/Space; preventDefault keeps
      // control here, so opening the sheet must be explicit.
      event.preventDefault();
      openSheet();
    }
  };

  const displayValue = value ? parseISO(value) : null;
  const displayText = displayValue ? formatDisplay(displayValue) : placeholder;
  const hasError = Boolean(error);
  const fieldLabel = label ?? `Date of event${expected ? ` (${expected.toLowerCase()})` : ""}`;

  const describedBy = [
    ariaDescribedBy,
    hasError ? errorId : undefined,
    descriptionId,
  ].filter(Boolean).join(" ") || undefined;

  return (
    <div className="w-full">
      <button
        disabled={disabled}
        ref={triggerRef}
        id={triggerId}
        type="button"
        role="button"
        aria-haspopup="dialog"
        aria-expanded={isOpen && !disabled}
        aria-invalid={hasError || undefined}
        aria-describedby={describedBy}
        aria-label={`${fieldLabel}. ${displayText}`}
        className={`w-full min-h-[48px] flex items-center justify-between gap-3 rounded-m3-md border px-3.5 py-3 text-base text-on-surface bg-surface transition-colors ${
          disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"
        } ${
          hasError ? "border-error" : "border-outline-variant"
        } hover:border-on-surface focus:outline-none focus:ring-2 focus:ring-on-surface`}
        onClick={openSheet}
        onKeyDown={handleKeyDown}
      >
        <span className="flex items-center gap-2 min-w-0 flex-1 text-start">
          <CalendarIcon size={20} aria-hidden className="text-on-surface-variant shrink-0" />
          <span className="truncate">{displayText}</span>
        </span>
        <ChevronRight size={20} aria-hidden className="text-on-surface-variant shrink-0" />
      </button>

      {hasError && (
        <span id={errorId} className="mt-1 block text-xs text-error" role="alert">
          {error}
        </span>
      )}

      <div id={descriptionId} className="sr-only">
        Calendar for selecting the date. Use arrow keys to navigate days, Page Up/Down to change months, Enter to select, Escape to cancel. Activate the month and year heading to jump to another month.
      </div>

      <DateSheet
        open={isOpen && !disabled}
        onClose={handleCancel}
        value={value}
        onConfirm={onChange}
        minValue={minValue}
        maxValue={maxDate?.toString()}
        title={title ?? `When was it ${expected?.toLowerCase() || "lost/found"}?`}
        description={description}
      />
    </div>
  );
}
