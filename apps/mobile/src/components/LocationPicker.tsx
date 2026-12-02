import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import {
  ChevronDown,
  ChevronRight,
  Link2,
  LocateFixed,
  MapPin,
  Pencil,
  Search,
  TriangleAlert,
  X,
} from "lucide-react";
import { MapPickerSheet } from "./MapPickerSheet";
import {
  parseLocationInput,
  resolveShortLink,
  roundToApproximate,
} from "../utils/location";
import {
  accuracyReviewMessage,
  createProductionLocationAdapter,
  FIX_MICROCOPY,
  needsAccuracyReview,
  requestFixWithGeneration,
  type LocationAdapter,
} from "../services/locationAdapter";
import {
  attributionForSource,
  PlacesSearchSession,
  PLACES_SEARCH_MAX_RESULTS,
  PLACES_SEARCH_MIN_CHARS,
  type PlaceResult,
} from "../services/location/placesSearch";
// The example under the label is the same shared node as the report title's
// (`.fb-field-placeholder`); importing its stylesheet keeps the rules present
// on every surface that renders this picker, including chat.
import "./Fields.css";
import "./LocationPicker.css";

export interface LocationValue {
  label: string;
  latitude: number | null;
  longitude: number | null;
  /** Whether the stored coordinates are rounded to ~100 m or exact. */
  precision?: "APPROXIMATE" | "EXACT";
  /**
   * Unrounded coordinates kept alongside the published ones so the user can
   * toggle approximate ↔ exact without losing the precise fix. Local draft only.
   */
  preciseLatitude?: number | null;
  preciseLongitude?: number | null;
  /** Real device estimate, if this selection came from a fix; never fabricated. */
  accuracy?: number | null;
}

interface LocationPickerProps {
  value: LocationValue;
  onChange: (value: LocationValue) => void;
  maxLength?: number;
  locationAdapter?: LocationAdapter;
  disabled?: boolean;
  visibility?: "public" | "conversation";
}

const MANUAL_ENTRY_ID = "location-manual-entry";

/**
 * The example in the manual-entry field, measured against the field it sits in.
 *
 * At the owner's phone width the field is 360px wide: 392px viewport minus
 * 32px of screen padding. Its text box is 296px — 360px minus the 2px border,
 * 14px of start padding and the 48px LocationPicker.css reserves for the
 * in-field search control. This line is 37 characters and measures 259px in
 * Roboto 16px — 88% of the box — so it is read in full, with 44px of clear
 * space before the control. The previous example ("Place, decimal coords, or
 * a Google Maps link", 44 characters, 315px) overran the box and was cut
 * mid-word with no ellipsis.
 *
 * The field draws this through the same real node as the report title
 * (`.fb-field-placeholder`), so a raised text size ends in "…" instead of a
 * hard cut. Do not lengthen this string without re-measuring it.
 */
export const LOCATION_PLACEHOLDER = "Place, decimal coords, or a Maps link";

/** Idle: nothing submitted yet. Results/empty/error only after a settle. */
type SearchPhase = "idle" | "loading" | "results" | "empty" | "error";

/**
 * The UI locale the request should be answered in. A browser refuses a
 * custom User-Agent but honours `Accept-Language`, which is also the only
 * locale signal the app actually holds.
 */
function uiLanguage(): string {
  try {
    const declared = document.documentElement.lang.trim();
    if (declared) return declared;
    return navigator.language.trim() || "en";
  } catch {
    return "en";
  }
}

/**
 * `accept-language` on the one explicit search request. Kept at the transport
 * seam so the service and its endpoint stay the only search owner.
 */
const localeFetcher: typeof fetch = (input, init) => {
  const headers = new Headers(init?.headers);
  if (!headers.has("Accept-Language")) {
    headers.set("Accept-Language", uiLanguage());
  }
  return fetch(input, { ...init, headers });
};

/** Nominatim returns one comma-joined string; the row shows two lines. */
function splitPlaceName(displayName: string): { title: string; subtitle: string } {
  const [first, ...rest] = displayName.split(",");
  return {
    title: (first ?? "").trim() || displayName,
    subtitle: rest.join(",").trim(),
  };
}

/**
 * One-time approximate location: a primary "Choose on map" row that opens the
 * map picker sheet for search, GPS preview and map selection. The optional
 * place/coordinate/Maps-link field stays available behind a disclosure. No
 * tracking.
 *
 * The field offers place suggestions, but never as keystroke autocomplete:
 * Nominatim's usage policy forbids a client-side auto-complete service, so a
 * request happens only on an explicit submit (Enter or the search control),
 * at most once per second, with settled rows cached for the session.
 */
export function LocationPicker({ value, onChange, maxLength, locationAdapter, disabled = false, visibility = "public" }: LocationPickerProps) {
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const [defaultAdapter] = useState(createProductionLocationAdapter);
  const adapter = locationAdapter ?? defaultAdapter;
  const [parseError, setParseError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [mapOpen, setMapOpen] = useState(false);
  // A place label with no pin can only have come from manual entry, so that
  // draft reopens with its field visible instead of hiding the user's text.
  const [manualOpen, setManualOpen] = useState(
    () => value.label.trim().length > 0 && value.latitude == null && value.longitude == null,
  );
  const [sourceText, setSourceText] = useState(value.label);
  // Guards a short-link A resolving after the user replaced it with link B.
  const resolveSeq = useRef(0);
  // The last value this picker emitted, so an external reset (discard draft)
  // can be told apart from the echo of our own onChange.
  const emittedRef = useRef(value);
  // One session per field: its cache, its ≤1 req/s floor, its in-flight abort.
  const [searchSession] = useState(
    () => new PlacesSearchSession({ fetcher: localeFetcher, maxResults: PLACES_SEARCH_MAX_RESULTS }),
  );
  const [searchPhase, setSearchPhase] = useState<SearchPhase>("idle");
  const [searchResults, setSearchResults] = useState<PlaceResult[]>([]);
  const [searchedQuery, setSearchedQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [listOpen, setListOpen] = useState(false);
  // Polite status text, set only after a response settles — never per keystroke.
  const [searchStatus, setSearchStatus] = useState("");
  // One-shot GPS: true only between an explicit tap and its settled outcome.
  const [locating, setLocating] = useState(false);
  // A coarse fix is shown, but never allowed to pass as a precise one.
  const [fixNotice, setFixNotice] = useState<string | null>(null);
  const searchSeq = useRef(0);
  // A bump discards the fix of a superseded tap, unmount or disable.
  const fixGeneration = useRef(0);
  const retryTimer = useRef<number | null>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const fieldId = useId();
  const listId = useId();
  const exampleId = useId();

  // Rows stay on screen while a same-query retry runs (the list dims instead
  // of being replaced by a spinner); a new query clears them first.
  const options = searchPhase === "empty" || searchPhase === "error" ? [] : searchResults;
  const listVisible = listOpen && (options.length > 0 || searchPhase === "empty" || searchPhase === "error");
  const activeOptionId = activeIndex >= 0 && options[activeIndex] ? `${listId}-${activeIndex}` : undefined;
  const searchEnabled = !disabled && isSearchable(sourceText);
  const showActions = listVisible === false && sourceText.trim() === "";
  // The example is a stand-in for empty, so it leaves as soon as there is text.
  const showExample = sourceText === "";

  useEffect(() => {
    if (!disabled) return;
    resolveSeq.current += 1;
    setResolving(false);
    setMapOpen(false);
    searchSeq.current += 1;
    searchSession.cancel();
    fixGeneration.current += 1;
    setLocating(false);
    setFixNotice(null);
    setSearchPhase("idle");
    setListOpen(false);
    setActiveIndex(-1);
  }, [disabled, searchSession]);

  useEffect(() => {
    if (value === emittedRef.current) return;
    emittedRef.current = value;
    setSourceText(value.label);
    setParseError(null);
    setFixNotice(null);
    // A docked or restored draft with a place label but no pin keeps its text
    // in view rather than losing it behind the collapsed manual entry.
    if (value.label.trim() && value.latitude == null && value.longitude == null) {
      setManualOpen(true);
    }
  }, [value]);

  useEffect(() => () => {
    resolveSeq.current += 1;
    searchSeq.current += 1;
    fixGeneration.current += 1;
    searchSession.cancel();
    if (retryTimer.current != null) window.clearTimeout(retryTimer.current);
  }, [searchSession]);

  function emit(next: LocationValue) {
    if (disabledRef.current) return;
    emittedRef.current = next;
    onChange(next);
  }

  function setCoords(
    label: string,
    lat: number | null,
    lng: number | null,
    precision: "APPROXIMATE" | "EXACT",
    accuracy?: number | null,
  ) {
    if (disabledRef.current) return;
    if (lat == null || lng == null) {
      emit({ label, latitude: lat, longitude: lng, precision: "APPROXIMATE", preciseLatitude: null, preciseLongitude: null });
      return;
    }
    if (precision === "EXACT") {
      emit({ label, latitude: lat, longitude: lng, precision: "EXACT", preciseLatitude: lat, preciseLongitude: lng,
        ...(visibility === "conversation" && accuracy !== undefined ? { accuracy } : {}) });
      return;
    }
    const rounded = roundToApproximate(lat, lng);
    emit({ label, latitude: rounded.lat, longitude: rounded.lng, precision: "APPROXIMATE", preciseLatitude: lat, preciseLongitude: lng,
      ...(visibility === "conversation" && accuracy !== undefined ? { accuracy } : {}) });
  }

  /** Only plain place text is searchable: coordinates, geo URIs and Maps links
   * keep their existing parse/commit path and never spend a request. */
  function isSearchable(input: string): boolean {
    if (input.trim().length < PLACES_SEARCH_MIN_CHARS) return false;
    const parsed = parseLocationInput(input);
    return !parsed.fromUrl && !parsed.needsResolve && parsed.latitude == null && parsed.error == null;
  }

  function clearRetry() {
    if (retryTimer.current == null) return;
    window.clearTimeout(retryTimer.current);
    retryTimer.current = null;
  }

  function closeList() {
    clearRetry();
    setListOpen(false);
    setActiveIndex(-1);
    setSearchStatus("");
  }

  function handleInput(raw: string) {
    if (disabledRef.current) return;
    resolveSeq.current += 1;
    setResolving(false);
    // Typing is local: it aborts an in-flight submit but never issues one.
    searchSeq.current += 1;
    searchSession.cancel();
    // A pending fix must never overwrite text the user is now typing.
    fixGeneration.current += 1;
    setLocating(false);
    setFixNotice(null);
    setSearchPhase("idle");
    closeList();
    setSourceText(raw);
    const parsed = parseLocationInput(raw);
    setParseError(parsed.error);
    if (parsed.needsResolve) {
      const seq = ++resolveSeq.current;
      setResolving(true);
      void resolveShortLink(raw)
        .then((finalUrl) => {
          if (seq !== resolveSeq.current || disabledRef.current) return;
          const resolved = parseLocationInput(finalUrl);
          setCoords(resolved.label, resolved.latitude, resolved.longitude, "APPROXIMATE");
          setParseError(resolved.error);
        })
        .catch((err: unknown) => {
          if (seq !== resolveSeq.current || disabledRef.current) return;
          setParseError(err instanceof Error ? err.message : "Could not resolve the map link.");
        })
        .finally(() => {
          if (seq === resolveSeq.current) setResolving(false);
        });
      return;
    }
    if (parsed.latitude != null && parsed.longitude != null) {
      setCoords(parsed.label, parsed.latitude, parsed.longitude, "APPROXIMATE");
      return;
    }
    emit({
      label: parsed.label,
      latitude: parsed.latitude,
      longitude: parsed.longitude,
      precision: "APPROXIMATE",
      preciseLatitude: null,
      preciseLongitude: null,
    });
  }

  /** One explicit submit: same path for Enter, the search control and retry. */
  async function submitSearch() {
    if (disabledRef.current || !isSearchable(sourceText)) return;
    const query = sourceText.trim();
    const request = searchSession.search(query);
    // A too-short query, a cached hit or the client floor refuses here; the
    // submit then leaves whatever is on screen untouched.
    if (!request) return;
    if (query !== searchedQuery) setSearchResults([]);
    setSearchedQuery(query);
    setSearchPhase("loading");
    const seq = ++searchSeq.current;
    try {
      const places = await request;
      if (seq !== searchSeq.current || disabledRef.current) return;
      setSearchResults(places);
      setSearchPhase(places.length === 0 ? "empty" : "results");
      setActiveIndex(-1);
      setListOpen(true);
      setSearchStatus(places.length === 0
        ? "No places found"
        : `${places.length} ${places.length === 1 ? "result" : "results"}`);
    } catch (error) {
      if (seq !== searchSeq.current || disabledRef.current) return;
      // An aborted request is our own cancel, not a failure to report.
      if ((error as { name?: string } | null)?.name === "AbortError") return;
      setSearchPhase("error");
      setActiveIndex(-1);
      setListOpen(true);
      setSearchStatus("Search unavailable");
    }
  }

  /**
   * The error row's retry (and Enter while it is showing). A tap inside the
   * client floor waits the remainder out instead of doing nothing, so the one
   * request still respects ≤1 req/s.
   */
  function retrySearch() {
    if (disabledRef.current) return;
    const wait = searchSession.retryAfterMs();
    if (wait > 0) {
      clearRetry();
      retryTimer.current = window.setTimeout(() => {
        retryTimer.current = null;
        void submitSearch();
      }, wait);
      return;
    }
    void submitSearch();
  }

  /** Same commit path as a confirmed map pin: label + centre through setCoords. */
  function acceptPlace(place: PlaceResult) {
    if (disabledRef.current) return;
    setSourceText(place.displayName);
    setParseError(null);
    setFixNotice(null);
    closeList();
    setSearchPhase("idle");
    setCoords(place.displayName, place.latitude, place.longitude, "APPROXIMATE");
    fieldRef.current?.focus();
  }

  function handleFieldKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape") {
      // First Escape closes the suggestions, the second clears the field.
      if (listOpen) {
        event.preventDefault();
        event.stopPropagation();
        closeList();
        return;
      }
      if (sourceText !== "" || value.latitude != null) {
        event.preventDefault();
        event.stopPropagation();
        clearLocation();
      }
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!listOpen || options.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((current) => {
        if (current < 0) return step > 0 ? 0 : options.length - 1;
        return (current + step + options.length) % options.length;
      });
      return;
    }
    if (event.key === "Enter") {
      if (listOpen && activeIndex >= 0 && options[activeIndex]) {
        event.preventDefault();
        event.stopPropagation();
        acceptPlace(options[activeIndex]);
        return;
      }
      if (isSearchable(sourceText)) {
        event.preventDefault();
        event.stopPropagation();
        if (searchPhase === "error") retrySearch();
        else void submitSearch();
      }
    }
  }

  function handleMapConfirm(next: LocationValue) {
    if (disabledRef.current) return;
    // The sheet already commits through the same approximate-by-default path;
    // re-enter via setCoords so approximate state stays in sync, and show the
    // confirmed label in the text field.
    setSourceText(next.label);
    setParseError(null);
    setFixNotice(null);
    setCoords(
      next.label,
      next.preciseLatitude ?? next.latitude,
      next.preciseLongitude ?? next.longitude,
      next.precision ?? "APPROXIMATE",
      next.accuracy,
    );
  }

  /**
   * "Use my location": the one explicit tap runs the shared one-shot fix
   * (coarse, bounded, permission-aware) and drops the pin straight from the
   * returned coordinates — the same approximate commit path as a confirmed map
   * pin, so the reader never has to tap twice.
   */
  function useMyLocation() {
    if (disabledRef.current) return;
    const generation = ++fixGeneration.current;
    setLocating(true);
    setParseError(null);
    setFixNotice(null);
    void requestFixWithGeneration(adapter, {
      generation: () => fixGeneration.current,
    }).then((outcome) => {
      if (generation !== fixGeneration.current || disabledRef.current) return;
      setLocating(false);
      if (outcome.kind === "fix") {
        if (!Number.isFinite(outcome.lat) || !Number.isFinite(outcome.lng)) {
          setParseError(FIX_MICROCOPY.unavailable);
          return;
        }
        // The label is the published pair, exactly what the readout shows.
        const label = `${outcome.lat.toFixed(3)}, ${outcome.lng.toFixed(3)}`;
        setSourceText(label);
        closeList();
        setSearchPhase("idle");
        setFixNotice(
          needsAccuracyReview(outcome.accuracy)
            ? accuracyReviewMessage(outcome.accuracy)
            : null,
        );
        setCoords(label, outcome.lat, outcome.lng, "APPROXIMATE", outcome.accuracy);
        return;
      }
      // Progress states never reach a caller; a settled failure has its copy.
      if (outcome.kind === "idle" || outcome.kind === "requesting-permission" || outcome.kind === "locating") {
        return;
      }
      setParseError(outcome.message);
    });
  }

  function clearLocation() {
    if (disabledRef.current) return;
    resolveSeq.current += 1;
    searchSeq.current += 1;
    searchSession.cancel();
    fixGeneration.current += 1;
    setLocating(false);
    setFixNotice(null);
    setResolving(false);
    setSearchPhase("idle");
    closeList();
    setSourceText("");
    setParseError(null);
    emit({
      label: "",
      latitude: null,
      longitude: null,
      precision: "APPROXIMATE",
      preciseLatitude: null,
      preciseLongitude: null,
    });
  }

  const hasCoords = value.latitude != null && value.longitude != null;
  const approx = value.precision !== "EXACT";
  const readout = hasCoords
    ? approx
      // The readout must not imply more precision than the mode holds:
      // approximate pins show the 3 decimals they were rounded to.
      ? `${value.latitude!.toFixed(3)}, ${value.longitude!.toFixed(3)}`
      : `${value.latitude}, ${value.longitude}`
    : null;
  const locationTitle = hasCoords ? value.label || "Pinned location" : "Choose on map";
  const locationDetail = value.label.trim() || "Set a location for this report";
  const exactWarning = visibility === "conversation"
    ? "Exact pin will be shared in this chat"
    : "Exact pin will be public";

  /** One suggestion row: 56px with a subtitle, 54px without. */
  function renderPlaceRow(place: PlaceResult, index: number) {
    const { title, subtitle } = splitPlaceName(place.displayName);
    const active = index === activeIndex;
    return (
      <li
        key={`${index}-${place.latitude}-${place.longitude}`}
        id={`${listId}-${index}`}
        role="option"
        aria-selected={active}
        className={subtitle ? "lp-row" : "lp-row lp-row--compact"}
        // Keeps DOM focus in the combobox: a row is never a tab stop.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => acceptPlace(place)}
      >
        <span className="lp-tile" aria-hidden="true">
          <MapPin size={15} />
        </span>
        <span className="lp-text">
          <span className="lp-title">{title}</span>
          {subtitle && <span className="lp-subtitle">{subtitle}</span>}
        </span>
      </li>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex w-full items-stretch gap-2">
        <button
          type="button"
          data-testid="location-row"
          onClick={() => setMapOpen(true)}
          disabled={disabled}
          aria-label={hasCoords
            ? `Choose on map. ${locationTitle}. ${readout}`
            : `Choose on map. ${locationDetail}`}
          className="flex min-h-[48px] min-w-0 flex-1 items-center gap-3 rounded-m3-sm border border-primary-container bg-primary-container px-3.5 py-2 text-left text-on-primary-container focus:border-on-surface focus:outline-none disabled:cursor-not-allowed disabled:opacity-40"
        >
          <MapPin size={18} aria-hidden className="shrink-0" />
          <span className="min-w-0 flex-1">
            <span className="block text-sm font-medium">Choose on map</span>
            <span data-testid="location-detail" className="block break-words text-xs">
              {hasCoords ? (
                <>
                  <span>{locationTitle}</span>
                  <span aria-hidden="true"> · </span>
                  <span>{readout}</span>
                </>
              ) : (
                locationDetail
              )}
            </span>
          </span>
        </button>
        {hasCoords && (
          <button
            type="button"
            aria-label="Clear location"
            onClick={clearLocation}
            disabled={disabled}
            className="inline-flex min-h-[48px] min-w-[48px] shrink-0 items-center justify-center rounded-m3-sm border border-outline-variant bg-surface text-on-surface-variant hover:bg-surface-container focus:outline-none disabled:cursor-not-allowed disabled:opacity-40"
          >
            <X size={18} aria-hidden />
          </button>
        )}
      </div>

      {hasCoords && !approx && (
        <p data-testid="exact-warning" className="flex items-start gap-1.5 text-xs font-medium text-error">
          <TriangleAlert size={14} aria-hidden className="mt-0.5 shrink-0" />
          <span>{exactWarning}</span>
        </p>
      )}

      <button
        type="button"
        aria-expanded={manualOpen}
        aria-controls={MANUAL_ENTRY_ID}
        onClick={() => setManualOpen((open) => !open)}
        disabled={disabled}
        className="flex min-h-[48px] w-full flex-wrap items-center justify-between gap-x-2 gap-y-1 rounded-m3-sm px-1 py-1 text-left text-sm font-medium text-on-surface-variant hover:bg-surface-container focus:outline-none disabled:cursor-not-allowed disabled:opacity-40"
      >
        <span className="inline-flex min-w-0 items-center gap-2">
          <Pencil size={16} aria-hidden className="shrink-0" />
          <span className="break-words">Enter location</span>
        </span>
        <ChevronDown
          size={16}
          aria-hidden
          className={`shrink-0 transition-transform ${manualOpen ? "rotate-180" : ""}`}
        />
      </button>
      {/* A native hidden attribute takes the whole field out of layout and the
          tab order. It stays mounted so a collapse never discards typed text,
          and the display class is only added while open so no utility class can
          override the hidden state. */}
      <div id={MANUAL_ENTRY_ID} hidden={!manualOpen} className={manualOpen ? "flex flex-col gap-2" : undefined}>
        <label htmlFor={fieldId} className="block text-sm font-medium text-on-surface">
          Approximate location
        </label>
        <div className="lp-field">
          <input
            ref={fieldRef}
            id={fieldId}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={listVisible}
            aria-controls={listVisible ? listId : undefined}
            aria-activedescendant={activeOptionId}
            aria-describedby={showExample ? exampleId : undefined}
            disabled={disabled}
            value={sourceText}
            onChange={(e) => handleInput(e.target.value)}
            onKeyDown={handleFieldKeyDown}
            aria-busy={resolving || locating || searchPhase === "loading" || undefined}
            className="w-full rounded-m3-sm border border-outline-variant bg-surface px-3.5 py-3 text-base placeholder:text-on-surface-variant focus:border-on-surface focus:outline-none"
            maxLength={maxLength}
          />
          {/* Chrome ignores overflow/text-overflow on ::placeholder, so a native
              example would be cut mid-word. This is the same real node the
              report title uses: it elides, it describes the field, and it
              takes no pointer events, so taps still reach the input. */}
          {showExample ? (
            <span
              id={exampleId}
              className={`fb-field-placeholder${disabled ? " opacity-50" : ""}`}
            >
              <span className="fb-field-placeholder-text">{LOCATION_PLACEHOLDER}</span>
            </span>
          ) : null}
          <button
            type="button"
            className="lp-search-button"
            aria-label="Search places"
            disabled={!searchEnabled}
            onClick={() => void submitSearch()}
          >
            <Search size={18} aria-hidden />
          </button>
        </div>
        {searchPhase === "loading" && (
          <div className="lp-progress" data-testid="location-search-progress" aria-hidden="true">
            <span />
          </div>
        )}
        {locating && (
          <p className="text-xs text-on-surface-variant">Finding your location…</p>
        )}
        {fixNotice && (
          <p className="text-xs text-on-surface-variant">{fixNotice}</p>
        )}
        {value.label && value.label !== sourceText && (
          <p className="text-xs text-on-surface-variant">Parsed: {value.label}</p>
        )}
        <p className="text-xs text-on-surface-variant">
          Press Enter to search, or paste coordinates or a Maps link. The map sets the pin.
        </p>

        {/* No query yet: the field's own actions, never an empty list. */}
        {showActions && (
          <div className="lp-actions">
            <button
              type="button"
              className="lp-row lp-row--trailing"
              disabled={disabled}
              aria-busy={locating || undefined}
              onClick={useMyLocation}
            >
              <span className="lp-tile" aria-hidden="true"><LocateFixed size={15} /></span>
              <span className="lp-text"><span className="lp-title">Use my location</span></span>
              <ChevronRight size={16} aria-hidden className="lp-trailing" />
            </button>
            <button
              type="button"
              className="lp-row"
              disabled={disabled}
              onClick={() => fieldRef.current?.focus()}
            >
              <span className="lp-tile" aria-hidden="true"><Link2 size={15} /></span>
              <span className="lp-text"><span className="lp-title">Paste a Google Maps link</span></span>
            </button>
            <button
              type="button"
              className="lp-row lp-row--trailing"
              disabled={disabled}
              onClick={() => setMapOpen(true)}
            >
              <span className="lp-tile" aria-hidden="true"><MapPin size={15} /></span>
              <span className="lp-text"><span className="lp-title">Drop a pin on the map</span></span>
              <ChevronRight size={16} aria-hidden className="lp-trailing" />
            </button>
          </div>
        )}

        {listVisible && (
          <div className="lp-list" data-loading={searchPhase === "loading" ? "true" : undefined}>
            <ul
              id={listId}
              role="listbox"
              aria-label="Place suggestions"
              className="lp-options"
            >
              {options.map(renderPlaceRow)}
              {searchPhase === "empty" && (
                <li role="option" aria-disabled="true" aria-selected="false" className="lp-row lp-row--compact">
                  <span className="lp-tile lp-tile--quiet" aria-hidden="true"><Search size={15} /></span>
                  <span className="lp-text">
                    <span className="lp-title">No places found for “{searchedQuery}”</span>
                    <span className="lp-subtitle">Check the spelling, or paste coordinates</span>
                  </span>
                </li>
              )}
              {searchPhase === "error" && (
                <li
                  role="option"
                  aria-disabled="true"
                  aria-selected="false"
                  className="lp-row lp-row--compact"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => retrySearch()}
                >
                  <span className="lp-tile lp-tile--warning" aria-hidden="true"><TriangleAlert size={15} /></span>
                  <span className="lp-text">
                    <span className="lp-title">Search unavailable</span>
                    <span className="lp-subtitle">Tap to retry</span>
                  </span>
                </li>
              )}
            </ul>
            {options.length > 0 && <p className="lp-attribution">{attributionForSource()}</p>}
          </div>
        )}

        {/* Announced only when a response settles, never per keystroke. */}
        <p role="status" aria-live="polite" className="sr-only">{searchStatus}</p>
      </div>

      {resolving && (
        <p className="text-xs text-on-surface-variant">Resolving map link…</p>
      )}
      {parseError && (
        <p role="alert" className="text-xs text-error">{parseError}</p>
      )}

      <MapPickerSheet
        open={mapOpen && !disabled}
        onClose={() => setMapOpen(false)}
        value={value}
        onConfirm={handleMapConfirm}
        locationAdapter={adapter}
        visibility={visibility}
      />
    </div>
  );
}
