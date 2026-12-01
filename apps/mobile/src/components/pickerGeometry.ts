import { useEffect, useState } from "react";

/**
 * Remembered picker geometry, one entry per account and per screen.
 *
 * The docked palette has a fixed inline size (420px, centred) but its height is
 * whatever the composer band happens to be, and that band is a different number
 * in portrait, in landscape, in split screen and after a window resize. One
 * remembered height for every screen is wrong on all but the screen it was
 * chosen on, so the memory is keyed by a quantised viewport bucket: rotation
 * changes both axes and therefore the bucket, a small resize stays inside the
 * same bucket, and a genuinely different screen gets its own entry instead of
 * inheriting a height that does not fit.
 *
 * Storage is device-local and account-scoped, like `chatDock`'s dismissed set:
 * one `localStorage` key per account holding a small bucket map. Nothing here
 * throws: a refused storage (private mode, a full quota), absent JSON or a
 * corrupt entry all read as "no memory".
 */

export interface PickerGeometry {
  heightPx: number;
  widthPx: number;
}

/** Enough buckets for portrait/landscape at a few sizes, without unbounded growth. */
export const PICKER_GEOMETRY_MAX_BUCKETS = 12;

/** Each axis is quantised to this grid, so a 3px resize keeps one memory. */
export const PICKER_GEOMETRY_BUCKET_PX = 40;

export const PICKER_GEOMETRY_KEY_PREFIX = "norfold.pickerGeometry.v1:";

/**
 * Used when no account id reaches the pane. The memory still works on this
 * device; it is simply shared by every account until the caller passes one.
 */
export const PICKER_GEOMETRY_LOCAL_ACCOUNT = "local";

/**
 * The pane's floor: three full 42px rows with their 4px gutters is 134px of
 * grid, plus the 48px chrome row, plus rounding. Below this the grid degenerates
 * into the sliver this work exists to remove.
 */
export const PICKER_MIN_HEIGHT_PX = 190;

export interface PickerGeometryStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function safeStorage(): PickerGeometryStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function quantise(axis: number): number {
  if (!Number.isFinite(axis) || axis <= 0) return 0;
  return Math.max(
    PICKER_GEOMETRY_BUCKET_PX,
    Math.round(axis / PICKER_GEOMETRY_BUCKET_PX) * PICKER_GEOMETRY_BUCKET_PX,
  );
}

/** The screen's memory key: both axes on a 40px grid, e.g. `"360x800"`. */
export function pickerBucket(viewportWidth: number, viewportHeight: number): string {
  return `${quantise(viewportWidth)}x${quantise(viewportHeight)}`;
}

export function pickerGeometryStorageKey(accountId: string | null | undefined): string {
  const id = (accountId ?? "").trim();
  return `${PICKER_GEOMETRY_KEY_PREFIX}${id || PICKER_GEOMETRY_LOCAL_ACCOUNT}`;
}

/**
 * The floor and ceiling the pane is allowed, as one ordered pair.
 *
 * The ceiling is a safety rule for the conversation above the composer, so on a
 * viewport short enough for 55% to fall under 190px the floor yields to it: an
 * ordered pair keeps the separator's `aria-valuemin`/`aria-valuemax` honest.
 */
export function pickerHeightBounds(ceilingPx: number): { min: number; max: number } {
  const max = Number.isFinite(ceilingPx) && ceilingPx > 0 ? Math.round(ceilingPx) : PICKER_MIN_HEIGHT_PX;
  return { min: Math.min(PICKER_MIN_HEIGHT_PX, max), max };
}

export function clampPickerHeight(heightPx: number, ceilingPx: number): number {
  const { min, max } = pickerHeightBounds(ceilingPx);
  if (!Number.isFinite(heightPx)) return min;
  return Math.round(Math.min(max, Math.max(min, heightPx)));
}

function validGeometry(value: unknown): PickerGeometry | null {
  if (typeof value !== "object" || value === null) return null;
  const { heightPx, widthPx } = value as { heightPx?: unknown; widthPx?: unknown };
  if (typeof heightPx !== "number" || !Number.isFinite(heightPx) || heightPx <= 0) return null;
  const width = typeof widthPx === "number" && Number.isFinite(widthPx) && widthPx > 0 ? widthPx : 0;
  return { heightPx, widthPx: width };
}

type StoredMap = Record<string, PickerGeometry>;

function readMap(accountId: string | null | undefined, storage: PickerGeometryStorage | null): StoredMap {
  try {
    const raw = storage?.getItem(pickerGeometryStorageKey(accountId));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const map: StoredMap = {};
    for (const [bucket, value] of Object.entries(parsed as Record<string, unknown>)) {
      const geometry = validGeometry(value);
      if (geometry) map[bucket] = geometry;
    }
    return map;
  } catch {
    return {};
  }
}

export function readPickerGeometry(
  accountId: string | null | undefined,
  bucket: string,
  storage: PickerGeometryStorage | null = safeStorage(),
): PickerGeometry | null {
  if (!bucket) return null;
  return readMap(accountId, storage)[bucket] ?? null;
}

/**
 * Remember one bucket. Writing is a commit, not a sample: the pane calls this
 * when a drag ends or a keyboard resize settles, never per frame.
 */
export function writePickerGeometry(
  accountId: string | null | undefined,
  bucket: string,
  geometry: PickerGeometry,
  storage: PickerGeometryStorage | null = safeStorage(),
): void {
  if (!bucket || !storage) return;
  const valid = validGeometry(geometry);
  if (!valid) return;
  const map = readMap(accountId, storage);
  // Re-inserting moves the bucket to the end of the serialised map, so the
  // first key is always the least recently used one.
  delete map[bucket];
  map[bucket] = valid;
  const buckets = Object.keys(map);
  for (const stale of buckets.slice(0, Math.max(0, buckets.length - PICKER_GEOMETRY_MAX_BUCKETS))) {
    delete map[stale];
  }
  try {
    storage.setItem(pickerGeometryStorageKey(accountId), JSON.stringify(map));
  } catch {
    // A refused write (private mode, a full quota) costs this one memory.
  }
}

function currentBucket(): string {
  if (typeof window === "undefined") return "";
  return pickerBucket(window.innerWidth, window.innerHeight);
}

/** The screen's bucket, re-read on every resize and orientation change. */
export function usePickerBucket(): string {
  const [bucket, setBucket] = useState(currentBucket);
  useEffect(() => {
    const update = () => setBucket(currentBucket());
    window.addEventListener("resize", update);
    window.addEventListener("orientationchange", update);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("orientationchange", update);
    };
  }, []);
  return bucket;
}
