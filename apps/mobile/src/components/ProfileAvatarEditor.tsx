import { useEffect, useRef, useState } from "react";
import { Camera } from "lucide-react";
import { useAuth } from "../auth";
import { ApiError } from "../services/session";
import { removeAvatar, uploadAvatar, type AvatarSource } from "../services/avatar";
import { normalizeImage } from "../services/image";
import { chooseNativeImage, isNativeMediaIntakeAvailable } from "../services/media/nativeMedia";
import { UserAvatar } from "./UserAvatar";
import { useHoverLabel } from "./HoverLabel";
import { useProfileMutation } from "./ProfileMutationGate";

/**
 * The portrait editor on the Profile surface.
 *
 * The camera sits on the portrait and opens the canonical media picker
 * directly: the native permissionless picker (`chooseNativeImage`, EXIF and
 * location stripped on-device) on Android, the file picker + `normalizeImage`
 * on web. Upload and URL persistence still go through the avatar service
 * (ownership-scoped `avatars/{uid}/…` prefix, self-only avatar RPC), and the
 * reloaded profile is pushed into auth state so every avatar surface refreshes.
 *
 * The chosen photo is previewed beside the portrait while the upload runs, and
 * the previous avatar is kept if it fails. Picker cancellation resolves to "no
 * change" (never an error). Removal stays a compact control under the portrait.
 */
export interface ProfileAvatarEditorProps {
  size?: number;
}

export function ProfileAvatarEditor({ size = 104 }: ProfileAvatarEditorProps) {
  const { user, setUser } = useAuth();
  const [uploading, setUploading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewRef = useRef<string | null>(null);
  const alive = useRef(true);
  const busy = useRef(false);
  // The account this instance's in-flight work belongs to. A late upload for a
  // previous account must never become the current account's photo.
  const currentUser = useRef(user);
  currentUser.current = user;
  const { hoverLabel } = useHoverLabel();
  const runMutation = useProfileMutation();

  function releasePreview(): void {
    const url = previewRef.current;
    previewRef.current = null;
    if (url && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(url);
    }
  }

  function clearPreview(): void {
    releasePreview();
    setPreviewUrl(null);
  }

  function showPreview(source: Blob): void {
    releasePreview();
    if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return;
    const url = URL.createObjectURL(source);
    previewRef.current = url;
    setPreviewUrl(url);
  }

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      // Unmount: release the object URL without a state write.
      const url = previewRef.current;
      previewRef.current = null;
      if (url && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(url);
      }
    };
  }, []);

  if (!user) return null;

  async function run(label: "update" | "remove", work: () => Promise<boolean | void>) {
    if (busy.current) return;
    busy.current = true;
    setActionError(null);
    setStatus(null);
    setUploading(true);
    try {
      const changed = await work();
      if (!alive.current) return;
      // Picker cancellation resolves to "no change": settle silently, never
      // a success notice and never an error.
      if (changed === false) return;
      setStatus(label === "update" ? "Profile photo updated." : "Profile photo removed.");
    } catch (err) {
      if (!alive.current) return;
      setActionError(
        err instanceof ApiError
          ? err.message
          : err instanceof Error && err.message
            ? err.message
            : "Could not update your profile photo. Check your connection and try again.",
      );
    } finally {
      busy.current = false;
      if (alive.current) {
        setUploading(false);
        clearPreview();
      } else {
        releasePreview();
      }
    }
  }

  async function prepareNativeSource(): Promise<AvatarSource | null> {
    const picked = await chooseNativeImage({ source: "photos", fileName: "avatar.jpg" });
    if (!picked) return null;
    const bytes = picked.derivative.bytes;
    return {
      blob: new Blob([bytes as unknown as BlobPart], { type: picked.derivative.mimeType }),
      mimeType: picked.derivative.mimeType,
      fileName: picked.fileName,
    };
  }

  /**
   * The account this run belongs to is still the live one. `alive` is the
   * fence that matters after an account switch: the old instance is unmounted,
   * so its `currentUser` ref never updates and cannot be trusted on its own.
   */
  function stillOwned(accountId: string): boolean {
    return alive.current && currentUser.current?.id === accountId;
  }

  async function onChangeClick() {
    const current = user;
    if (!current || busy.current) return;
    if (isNativeMediaIntakeAvailable()) {
      const accountId = current.id;
      await run("update", async () => {
        const source = await prepareNativeSource();
        if (!source) return false;
        // The picker can stay open across an account switch; fence before any
        // upload is started.
        if (!stillOwned(accountId)) return false;
        showPreview(source.blob);
        const updated = await runMutation(async () => {
          // Re-check when the queued write actually starts: an unmounted
          // instance's refs are frozen, so `alive` is the account fence.
          if (!stillOwned(accountId)) return null;
          const profile = await uploadAvatar(source, current.avatarUrl);
          return stillOwned(accountId) ? profile : null;
        });
        if (!updated || !alive.current) return false;
        setUser(updated);
        return true;
      });
      return;
    }
    fileInputRef.current?.click();
  }

  async function onFileSelected(file: File) {
    const current = user;
    if (!current || busy.current) return;
    const accountId = current.id;
    await run("update", async () => {
      showPreview(file);
      const normalized = await normalizeImage(file);
      // Normalization is async like the picker: fence before the upload.
      if (!stillOwned(accountId)) return false;
      const updated = await runMutation(async () => {
        if (!stillOwned(accountId)) return null;
        const profile = await uploadAvatar(
          { blob: normalized.blob, mimeType: normalized.mimeType, fileName: file.name },
          current.avatarUrl,
        );
        return stillOwned(accountId) ? profile : null;
      });
      if (!updated || !alive.current) return false;
      setUser(updated);
      return true;
    });
  }

  async function onRemoveClick() {
    const current = user;
    if (!current || busy.current) return;
    const accountId = current.id;
    await run("remove", async () => {
      const updated = await runMutation(async () => {
        if (!stillOwned(accountId)) return null;
        const profile = await removeAvatar(current.avatarUrl);
        return stillOwned(accountId) ? profile : null;
      });
      if (!updated || !alive.current) return false;
      setUser(updated);
      return true;
    });
  }

  const shownAvatar = previewUrl ?? user.avatarUrl;
  const cameraLabel = user.avatarUrl ? "Change profile photo" : "Add profile photo";

  return (
    <div className="fb-profile-portrait-editor">
      <div className="fb-profile-portrait">
        <UserAvatar
          avatarUrl={shownAvatar}
          username={user.username}
          size={size}
          // The preview is this component's own object URL for the chosen
          // file, not profile data.
          allowObjectUrl={previewUrl !== null}
        />
        <button
          type="button"
          className="fb-profile-portrait-edit"
          aria-label={cameraLabel}
          aria-busy={uploading || undefined}
          disabled={uploading}
          onClick={() => void onChangeClick()}
          {...hoverLabel(cameraLabel)}
        >
          <Camera size={16} aria-hidden="true" />
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          aria-label="Choose profile photo"
          className="sr-only"
          tabIndex={-1}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void onFileSelected(file);
          }}
        />
      </div>
      {(uploading || actionError || status || user.avatarUrl) && (
        <div className="fb-profile-portrait-status">
          {uploading && <p role="status" className="fb-profile-portrait-note">Updating your photo…</p>}
          {actionError && <p role="alert" className="fb-profile-portrait-error">{actionError}</p>}
          {!uploading && status && <p role="status" className="fb-profile-portrait-note">{status}</p>}
          {!uploading && user.avatarUrl && (
            <button
              type="button"
              className="fb-profile-portrait-remove"
              disabled={uploading}
              onClick={() => void onRemoveClick()}
            >
              Remove photo
            </button>
          )}
        </div>
      )}
    </div>
  );
}
