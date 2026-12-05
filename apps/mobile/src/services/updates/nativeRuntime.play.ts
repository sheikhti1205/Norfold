import type { AppUpdateState, NativeUpdatePort } from "./native";

const idle: AppUpdateState = { kind: "idle", revision: 0 };
const ignore = async (): Promise<void> => {};

export const nativeUpdates = {
  download: ignore,
  install: ignore,
  cancel: ignore,
  openPermission: ignore,
};

export function useNativeUpdateState(): AppUpdateState {
  return idle;
}

export function NativeUpdateLifecycle() {
  return null;
}

export function nativeUpdateBridge(): NativeUpdatePort {
  throw new Error("Google Play manages updates for this build.");
}
