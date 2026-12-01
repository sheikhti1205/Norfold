/**
 * How this build is distributed, and whether it may update itself.
 *
 * `SELF_UPDATE_ENABLED` is a Gradle buildConfigField, not a runtime guess:
 * the direct build compiles `true`, the Play build compiles `false`. The
 * native side exposes that constant through the always-registered
 * `NorfoldDistribution` plugin, so the web layer branches on the build fact
 * instead of on plugin availability.
 *
 * Play policy 9888379: an app distributed via Google Play may not modify,
 * replace, or update itself using any method other than Google Play's update
 * mechanism. Policy 16558241 forbids using REQUEST_INSTALL_PACKAGES for self
 * updates.
 */
import { Capacitor, registerPlugin } from "@capacitor/core";
import { useEffect, useState } from "react";

/** "web" is the browser build: nothing to install, nothing to update. */
export type UpdateDistribution = "play" | "direct" | "web";

export interface DistributionFacts {
  readonly distribution: UpdateDistribution;
  /** True only when this build may download and install its own updates. */
  readonly selfUpdateEnabled: boolean;
}

/** Google Play listing for the one application id both flavours carry. */
export const PLAY_STORE_MARKET_URL = "market://details?id=com.norfold.app";
export const PLAY_STORE_WEB_URL =
  "https://play.google.com/store/apps/details?id=com.norfold.app";

interface NativeDistributionBridge {
  getDistribution(): Promise<{ distribution?: string; selfUpdateEnabled?: boolean }>;
}

const WEB_FACTS: DistributionFacts = Object.freeze({
  distribution: "web",
  selfUpdateEnabled: false,
});

/**
 * Interpret the native build facts.
 *
 * A native build without the bridge predates the play/direct split, i.e. it is
 * a direct build; keeping self-update preserves that build's behaviour instead
 * of silently disabling updates. `play` can never report self-update enabled,
 * even if the flag and the label disagreed.
 */
export function resolveDistribution(raw: unknown, native: boolean): DistributionFacts {
  if (!native) return WEB_FACTS;
  if (typeof raw !== "object" || raw === null) {
    return { distribution: "direct", selfUpdateEnabled: true };
  }
  const value = raw as { distribution?: unknown; selfUpdateEnabled?: unknown };
  const distribution: UpdateDistribution =
    value.distribution === "play" ? "play" : "direct";
  return {
    distribution,
    selfUpdateEnabled: distribution === "direct" && value.selfUpdateEnabled === true,
  };
}

let bridge: NativeDistributionBridge | null = null;
let cached: DistributionFacts | null = null;

function distributionBridge(): NativeDistributionBridge {
  return (bridge ??= registerPlugin<NativeDistributionBridge>("NorfoldDistribution"));
}

/** Read (and cache) the build's distribution facts. Never throws. */
export async function readDistribution(): Promise<DistributionFacts> {
  if (cached !== null) return cached;
  if (!Capacitor.isNativePlatform()) return (cached = WEB_FACTS);
  let raw: unknown = null;
  try {
    raw = await distributionBridge().getDistribution();
  } catch {
    // An old build or an unavailable bridge: resolveDistribution fails closed
    // to the direct behaviour those builds actually shipped with.
    raw = null;
  }
  return (cached = resolveDistribution(raw, true));
}

/** Test-only reset so each test file starts from a clean cache. */
export function resetDistributionForTests(): void {
  cached = null;
  bridge = null;
}

/**
 * The build's distribution facts, or null until the native bridge answers.
 * Callers must not poll, download or install before this resolves.
 */
export function useDistribution(): DistributionFacts | null {
  const [facts, setFacts] = useState<DistributionFacts | null>(null);
  useEffect(() => {
    let live = true;
    void readDistribution().then((value) => {
      if (live) setFacts(value);
    });
    return () => {
      live = false;
    };
  }, []);
  return facts;
}

/**
 * Open the Play listing, preferring the Play Store app and falling back to the
 * web listing when the store cannot be resolved (no Play Store, emulator).
 * The app never installs anything itself in this path.
 *
 * The launcher plugin is imported lazily: importing this module (the runtime
 * and the Updates screen do) must not load a native bridge. Capacitor's
 * `openUrl` reports `{ completed: false }` instead of rejecting when no
 * activity handles the URL, so both outcomes fall through to the web listing.
 */
export async function openPlayListing(
  open?: (url: string) => Promise<unknown>,
): Promise<void> {
  const opener = open ?? (async (url: string) => {
    const { AppLauncher } = await import("@capacitor/app-launcher");
    return AppLauncher.openUrl({ url });
  });
  try {
    const result = await opener(PLAY_STORE_MARKET_URL) as { completed?: boolean } | undefined;
    if (result?.completed !== false) return;
  } catch {
    // Bridge unavailable: try the web listing below.
  }
  await opener(PLAY_STORE_WEB_URL);
}
