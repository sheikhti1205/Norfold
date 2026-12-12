import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Capacitor } from "@capacitor/core";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  MapPin,
  Minus,
  Plus,
} from "lucide-react";
import { BottomSheet } from "./BottomSheet";
import { Button } from "./Button";
import { GoogleMapCanvas } from "./GoogleMapCanvas";
import { RasterTileMosaic } from "./RasterTileMosaic";
import { formatAccuracy, type LocationFailureReason } from "./locationPermission";
import {
  createProductionLocationAdapter,
  requestFixWithGeneration,
} from "../services/locationAdapter";
import {
  RASTER_ATTRIBUTION,
  RASTER_TILE_SIZE_PX,
  clampRasterZoom,
  nudgeCenter,
  rasterTilesForCenter,
} from "../services/location/rasterTiles";
import { mapProviderFallbackNotice, resolveMapProvider } from "../services/location/mapProvider";
import type { GoogleMapsAuthFailureReason } from "../services/location/googleMapsLoader";
import { PIN_ZOOM, isValidCenter, type MapCenter } from "../services/location/mapPickerState";
import {
  isNativeLocationServicesAvailable,
  requestEnableDeviceLocation,
} from "../services/locationServices";
import "./SendLocationSheet.css";

export interface SendLocationPayload {
  latitude: number;
  longitude: number;
  accuracyMeters?: number;
  label?: string;
}

export interface SendLocationSheetProps {
  open: boolean;
  onCancel: () => void;
  onConfirm: (payload: SendLocationPayload) => void;
  /** Optional starting centre; defaults to the device's current position. */
  initialCenter?: { latitude: number; longitude: number } | null;
  /** Optional accessible title override, product vocabulary. */
  title?: string;
}

type FixPhase = "locating" | "ready" | "denied" | "error";

/** Precision kept in the payload (~0.1 m); the readout shows five decimals. */
const PAYLOAD_DECIMALS = 6;
const READOUT_DECIMALS = 5;

/**
 * Sheet-specific failure copy. The shared `locationFailureMessage` strings end
 * with "type a place instead", which is wrong here: this sheet has no place
 * field by design, so the only truthful next step is a retry.
 */
const FAILURE_COPY: Record<LocationFailureReason, string> = {
  denied:
    "Location access is off for Norfold. Allow location in your device settings, then try again.",
  disabled: "Device location is off. Turn it on, then try again.",
  timeout: "We couldn't get your location in time. Try again.",
  unavailable: "Location isn't available right now. Try again.",
  unsupported: "This device can't report a location. Try again later.",
};

function roundCoordinate(value: number): number {
  const factor = 10 ** PAYLOAD_DECIMALS;
  return Math.round(value * factor) / factor;
}

/** The optional starting centre, validated; anything unusable is ignored. */
function startCenterOf(
  initialCenter: SendLocationSheetProps["initialCenter"],
): MapCenter | null {
  if (!initialCenter) return null;
  const candidate = { lat: initialCenter.latitude, lng: initialCenter.longitude };
  return isValidCenter(candidate) ? candidate : null;
}

interface NudgeControlsProps {
  className?: string;
  onNudge: (dxTiles: number, dyTiles: number) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
}

/**
 * Move pad + zoom pair, matching MapPickerSheet's picking controls: the same
 * labels, the same 48px boxes, and the same 3x3 nudge layout, so both map
 * pickers are one interaction rather than two.
 */
function NudgeControls({
  className,
  onNudge,
  onZoomIn,
  onZoomOut,
}: NudgeControlsProps) {
  const buttonClass =
    "inline-flex min-h-[48px] min-w-[48px] items-center justify-center rounded-m3-sm border border-outline bg-surface text-on-surface";
  return (
    <div className={`pointer-events-none flex justify-between ${className ?? ""}`}>
      <div className="pointer-events-auto">
        <div role="group" aria-label="Move pin" className="grid grid-cols-3 gap-0.5">
          <span />
          <button
            type="button"
            aria-label="Move pin north"
            onClick={() => onNudge(0, -1)}
            className={buttonClass}
          >
            <ChevronUp size={16} aria-hidden />
          </button>
          <span />
          <button
            type="button"
            aria-label="Move pin west"
            onClick={() => onNudge(-1, 0)}
            className={buttonClass}
          >
            <ChevronLeft size={16} aria-hidden />
          </button>
          <button
            type="button"
            aria-label="Move pin south"
            onClick={() => onNudge(0, 1)}
            className={buttonClass}
          >
            <ChevronDown size={16} aria-hidden />
          </button>
          <button
            type="button"
            aria-label="Move pin east"
            onClick={() => onNudge(1, 0)}
            className={buttonClass}
          >
            <ChevronRight size={16} aria-hidden />
          </button>
        </div>
      </div>
      <div className="pointer-events-auto">
        <div role="group" aria-label="Map zoom" className="flex gap-1">
          <button
            type="button"
            aria-label="Zoom in"
            onClick={onZoomIn}
            className={`${buttonClass} px-2`}
          >
            <Plus size={16} aria-hidden />
          </button>
          <button
            type="button"
            aria-label="Zoom out"
            onClick={onZoomOut}
            className={`${buttonClass} px-2`}
          >
            <Minus size={16} aria-hidden />
          </button>
        </div>
      </div>
    </div>
  );
}

interface DragOrigin {
  pointerId: number;
  startX: number;
  startY: number;
  /** Pixels per raster tile for the box the gesture started in. */
  tilePx: number;
}

/**
 * One raster tile in screen pixels.
 *
 * `RasterTileMosaic` sizes its 3x3 square to the frame's longest edge, so a
 * tile is a third of that. A frame with no layout (closed sheet, test DOM)
 * falls back to the tile's natural size — the mosaic's own convention.
 */
function tilePixelsFor(element: HTMLElement): number {
  const rect = element.getBoundingClientRect();
  const side = Math.ceil(Math.max(rect.width, rect.height));
  return side > 0 ? side / 3 : RASTER_TILE_SIZE_PX;
}

interface RasterPickSurfaceProps {
  center: MapCenter;
  zoom: number;
  onCenterChange: (center: MapCenter) => void;
}

/**
 * Keyless picking surface: the same 3x3 OSM mosaic MapPickerSheet renders,
 * under the same fixed center pin, with a drag layer on top. The layer tracks
 * the finger 1:1 and commits the equivalent center on release — so nothing is
 * reported until the gesture ends, and the buttons remain the keyboard path.
 */
function RasterPickSurface({ center, zoom, onCenterChange }: RasterPickSurfaceProps) {
  const tiles = rasterTilesForCenter(center, zoom);
  const dragRef = useRef<DragOrigin | null>(null);
  const [offset, setOffset] = useState<{ dx: number; dy: number } | null>(null);

  function beginDrag(event: ReactPointerEvent<HTMLDivElement>): void {
    // A right/middle mouse press is not a pan.
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const element = event.currentTarget;
    try {
      element.setPointerCapture?.(event.pointerId);
    } catch {
      // Capture is a nicety: the gesture still works inside the box.
    }
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      tilePx: tilePixelsFor(element),
    };
    setOffset({ dx: 0, dy: 0 });
  }

  function moveDrag(event: ReactPointerEvent<HTMLDivElement>): void {
    const origin = dragRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    setOffset({
      dx: event.clientX - origin.startX,
      dy: event.clientY - origin.startY,
    });
  }

  function finishDrag(
    event: ReactPointerEvent<HTMLDivElement>,
    commit: boolean,
  ): void {
    const origin = dragRef.current;
    if (!origin || origin.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setOffset(null);
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      // Already released (or never captured).
    }
    if (!commit) return;
    const dx = event.clientX - origin.startX;
    const dy = event.clientY - origin.startY;
    if (dx === 0 && dy === 0) return;
    // Dragging the map right moves the visible center west, so the tile offset
    // is the negated pixel travel. nudgeCenter takes fractional tiles.
    onCenterChange(
      nudgeCenter(center, zoom, -dx / origin.tilePx, -dy / origin.tilePx),
    );
  }

  return (
    <div
      data-testid="send-location-map"
      role="region"
      aria-label="Map. Drag to move the pin."
      className="fb-send-location-map"
    >
      <div
        className="fb-send-location-map-layer"
        style={offset ? { transform: `translate3d(${offset.dx}px, ${offset.dy}px, 0)` } : undefined}
        aria-hidden="true"
      >
        <RasterTileMosaic tiles={tiles} />
      </div>
      <div
        data-testid="send-location-drag-layer"
        aria-hidden="true"
        className="fb-send-location-drag"
        onPointerDown={beginDrag}
        onPointerMove={moveDrag}
        onPointerUp={(event) => finishDrag(event, true)}
        onPointerCancel={(event) => finishDrag(event, false)}
      />
    </div>
  );
}

/**
 * Map-first "Send location" sheet for private chat.
 *
 * Opened from a composer action, it resolves the current position once (no fix
 * is requested while `open` is false), shows it under a fixed center pin, and
 * hands back the pin's coordinates only on Confirm. The pin is the map center:
 * a drag, a nudge or a pinch moves the pin rather than auto-sending anything,
 * and moving it away from the fix drops the fix's accuracy claim.
 *
 * There is deliberately no place search and no geocoding: a "nearby places"
 * list needs a Places key and backend the project has not authorised, so the
 * sheet offers the current location plus a movable pin and nothing else.
 */
export function SendLocationSheet({
  open,
  onCancel,
  onConfirm,
  initialCenter,
  title = "Send location",
}: SendLocationSheetProps) {
  const [adapter] = useState(createProductionLocationAdapter);
  const generation = useRef(0);
  useEffect(
    () => () => {
      generation.current += 1;
    },
    [],
  );

  const [phase, setPhase] = useState<FixPhase>(() =>
    startCenterOf(initialCenter) ? "ready" : "locating",
  );
  const [center, setCenter] = useState<MapCenter | null>(() =>
    startCenterOf(initialCenter),
  );
  const [accuracyMeters, setAccuracyMeters] = useState<number | null>(null);
  const [failure, setFailure] = useState<LocationFailureReason | null>(null);
  const [zoom, setZoom] = useState(PIN_ZOOM);
  // Provider and platform are fixed for the life of the mount: a build-time
  // key cannot change under a session, and the Google JS API is web-only.
  const [mapProvider] = useState(resolveMapProvider);
  const [mapFailure, setMapFailure] = useState<GoogleMapsAuthFailureReason | null>(null);
  const googleSurface =
    mapProvider === "google" && !Capacitor.isNativePlatform() && mapFailure == null;
  const [enablingServices, setEnablingServices] = useState(false);

  function requestCurrentLocation(): void {
    generation.current += 1;
    setPhase("locating");
    setFailure(null);
    void requestFixWithGeneration(adapter, { generation }).then((outcome) => {
      if (outcome.kind === "idle") return;
      if (outcome.kind === "requesting-permission" || outcome.kind === "locating") return;
      if (outcome.kind === "fix") {
        if (!isValidCenter({ lat: outcome.lat, lng: outcome.lng })) {
          setFailure("unavailable");
          setPhase("error");
          return;
        }
        setCenter({ lat: outcome.lat, lng: outcome.lng });
        setAccuracyMeters(
          outcome.accuracy != null && Number.isFinite(outcome.accuracy) && outcome.accuracy > 0
            ? outcome.accuracy
            : null,
        );
        setZoom(PIN_ZOOM);
        setPhase("ready");
        return;
      }
      const reason: LocationFailureReason =
        outcome.kind === "services-off" ? "disabled" : outcome.kind;
      setFailure(reason);
      setPhase(reason === "denied" ? "denied" : "error");
    });
  }

  // One resolution per open. A start centre that is already known needs no fix
  // at all, so an explicitly placed pin never triggers a permission prompt.
  useEffect(() => {
    if (!open) {
      // A closed sheet must never keep a fix alive: the late result would
      // populate the next open with a coordinate nobody asked for.
      generation.current += 1;
      setPhase("locating");
      setCenter(null);
      setAccuracyMeters(null);
      setFailure(null);
      setZoom(PIN_ZOOM);
      setMapFailure(null);
      return;
    }
    const start = startCenterOf(initialCenter);
    if (start) {
      generation.current += 1;
      setPhase("ready");
      setCenter(start);
      setAccuracyMeters(null);
      setFailure(null);
      setZoom(PIN_ZOOM);
      setMapFailure(null);
      return;
    }
    requestCurrentLocation();
    // The centre is read through its primitives: a fresh object literal on
    // every parent render must not restart the fix.
  }, [open, initialCenter?.latitude, initialCenter?.longitude]);

  /** The pin is the map center, so any move replaces both. */
  function handleCenterChange(next: MapCenter): void {
    if (!isValidCenter(next)) return;
    // The fix no longer describes this point.
    setAccuracyMeters(null);
    setCenter(next);
  }

  function handleNudge(dxTiles: number, dyTiles: number): void {
    if (!center) return;
    handleCenterChange(nudgeCenter(center, zoom, dxTiles, dyTiles));
  }

  async function enableServicesAndRetry(): Promise<void> {
    if (enablingServices) return;
    setEnablingServices(true);
    try {
      if (await requestEnableDeviceLocation()) requestCurrentLocation();
    } finally {
      setEnablingServices(false);
    }
  }

  function handleConfirm(): void {
    if (phase !== "ready" || !center) return;
    const latitude = roundCoordinate(center.lat);
    const longitude = roundCoordinate(center.lng);
    onConfirm({
      latitude,
      longitude,
      ...(accuracyMeters != null ? { accuracyMeters } : {}),
      // No geocoding runs here, so the label is the coordinate pair the user
      // is looking at — never a fabricated place name.
      label: `${latitude.toFixed(READOUT_DECIMALS)}, ${longitude.toFixed(READOUT_DECIMALS)}`,
    });
  }

  const payloadPoint = center
    ? { latitude: roundCoordinate(center.lat), longitude: roundCoordinate(center.lng) }
    : null;
  const readout = payloadPoint
    ? `${payloadPoint.latitude.toFixed(READOUT_DECIMALS)}, ${payloadPoint.longitude.toFixed(READOUT_DECIMALS)}`
    : null;
  const canSend = phase === "ready" && center != null;

  return (
    <BottomSheet
      open={open}
      onClose={onCancel}
      title={title}
      description="The pin marks the centre of the map. Drag the map to move it, then send."
      height="large"
    >
      <div className="flex flex-col gap-3">
        <div className="relative h-56 w-full overflow-hidden rounded-m3-md border border-outline-variant bg-surface-container">
          {phase === "locating" ? (
            <div className="absolute inset-0">
              <div
                aria-hidden="true"
                className="absolute inset-0 animate-pulse bg-surface-container-high opacity-60"
              />
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center">
                <span
                  aria-hidden="true"
                  className="h-8 w-8 animate-spin rounded-full border-2 border-outline border-t-transparent"
                />
                <p role="status" className="text-sm text-on-surface-variant">
                  Finding your location…
                </p>
              </div>
            </div>
          ) : null}

          {phase !== "locating" && center ? (
            googleSurface ? (
              <GoogleMapCanvas
                latitude={center.lat}
                longitude={center.lng}
                zoom={zoom}
                className="absolute inset-0"
                label="Map. Drag, or use the move and zoom buttons, to position the pin."
                picking
                onCenterChange={handleCenterChange}
                onZoomChange={(next) => setZoom(clampRasterZoom(next))}
                onFailure={(reason) => setMapFailure(reason)}
              />
            ) : (
              <RasterPickSurface
                center={center}
                zoom={zoom}
                onCenterChange={handleCenterChange}
              />
            )
          ) : null}

          {center ? (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 z-[2] flex items-center justify-center"
            >
              <MapPin
                data-testid="send-location-pin"
                size={32}
                className="text-on-surface drop-shadow"
              />
            </div>
          ) : null}

          {phase !== "locating" && !center && failure ? (
            <div className="absolute inset-0 flex items-center justify-center px-6">
              <p role="alert" className="text-center text-sm text-on-surface-variant">
                {FAILURE_COPY[failure]}
              </p>
            </div>
          ) : null}

          {center && phase === "ready" ? (
            <NudgeControls
              className={
                googleSurface
                  // Google draws its logo bottom-left, so the controls sit at
                  // the top there; both surfaces keep them off the centre pin.
                  ? "absolute inset-x-2 top-2 z-10 items-start"
                  : "absolute inset-x-2 bottom-2 z-10 items-end"
              }
              onNudge={handleNudge}
              onZoomIn={() => setZoom((current) => clampRasterZoom(current + 1))}
              onZoomOut={() => setZoom((current) => clampRasterZoom(current - 1))}
            />
          ) : null}

          {mapFailure ? (
            <p
              role="status"
              className="absolute inset-x-2 top-2 z-20 rounded-m3-sm bg-surface px-2 py-1 text-[11px] text-on-surface-variant"
            >
              {mapProviderFallbackNotice(mapFailure)}
            </p>
          ) : null}
        </div>

        {!googleSurface && center && phase === "ready" ? (
          <p className="text-xs text-on-surface-variant">{RASTER_ATTRIBUTION}</p>
        ) : null}

        {phase === "ready" && readout ? (
          <p
            data-testid="send-location-readout"
            className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-on-surface-variant"
          >
            <span className="min-w-0 break-words">{readout}</span>
            {accuracyMeters != null ? (
              <span className="min-w-0 break-words">
                Accurate to {formatAccuracy(accuracyMeters)}
              </span>
            ) : null}
          </p>
        ) : null}

        {phase === "denied" || phase === "error" ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="md" onClick={requestCurrentLocation}>
              Try again
            </Button>
            {failure === "disabled" && isNativeLocationServicesAvailable() ? (
              <Button
                type="button"
                variant="outline"
                size="md"
                loading={enablingServices}
                onClick={() => void enableServicesAndRetry()}
              >
                Turn on location
              </Button>
            ) : null}
          </div>
        ) : null}

        <div className="flex flex-wrap items-stretch gap-2">
          <Button
            type="button"
            variant="outline"
            size="lg"
            className="min-w-[8rem] flex-1"
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="primary"
            size="lg"
            className="min-w-[8rem] flex-1"
            disabled={!canSend}
            onClick={handleConfirm}
          >
            Send location
          </Button>
        </div>
      </div>
    </BottomSheet>
  );
}
