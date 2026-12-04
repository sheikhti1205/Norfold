/**
 * Dependency-free avatar URL policy shared by profile uploads
 * (`services/avatar.ts`) and the device-local remembered-account projection.
 *
 * The app's write paths produce exactly two public shapes: an object in the
 * public media bucket under `avatars/{owner-uid}/`, and the Google profile
 * photo a social sign-in seeded. The Supabase check binds a single-label
 * `<project-ref>.supabase.co` host, the same rule `update_my_avatar_by_key`
 * enforces server-side; it is not tied to one deployment's project ref.
 *
 * No auth, storage, or network imports may be added here: a consumer that only
 * presents a photo (the signed-out chooser) must be able to validate one
 * without loading the session stack.
 */

/** Public bucket for profile/avatar objects (the `IMAGES_BUCKET` of the upload
 *  stack, repeated here so this module stays free of that dependency chain). */
export const AVATAR_BUCKET = "norfold-images";
export const AVATAR_PREFIX = "avatars";
export const MAX_AVATAR_URL_LENGTH = 2048;

/** Supabase Storage public-object path marker (same as commentBodyMedia). */
export const AVATAR_STORAGE_PUBLIC_MARKER = "/storage/v1/object/public/";

/**
 * True when `url` is an https URL into the public bucket's `avatars/{uid}/`
 * prefix for the given uid. FBX-022 exact-host bind (the same discipline as
 * `commentBodyMedia.commentMediaProvenance`): the host must be a single-label
 * `<project-ref>.supabase.co` and the path must start (position 0) with
 * `/storage/v1/object/public/norfold-images/avatars/{uid}/` followed by an
 * object name. Lookalike hosts, subdomain/suffix tricks, foreign buckets,
 * other uids, bare prefixes, and traversal shapes all fail. Client-side fast
 * path only — the RPC re-checks server-side (fail closed), so a mismatch
 * here never reaches the backend.
 */
export function isAvatarStorageUrl(url: string, uid: string): boolean {
  const trimmed = url.trim();
  if (!trimmed || !uid || trimmed.length > MAX_AVATAR_URL_LENGTH) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (!host.endsWith(".supabase.co")) return false;
  // Single-label project ref only: `evil.supabase.co.evil.com` (caught
  // above) and `a.b.supabase.co` never reach the path checks.
  const projectRef = host.slice(0, -".supabase.co".length);
  if (projectRef === "" || projectRef.includes(".")) return false;
  const prefix = `${AVATAR_STORAGE_PUBLIC_MARKER}${AVATAR_BUCKET}/${AVATAR_PREFIX}/${uid}/`;
  if (!parsed.pathname.startsWith(prefix)) return false;
  // An object name must follow the prefix — the bare prefix is not a URL.
  if (parsed.pathname.length <= prefix.length) return false;
  if (parsed.pathname.includes("..")) return false;
  // Encoded dots decode server-side — reject them here too.
  if (parsed.pathname.toLowerCase().includes("%2e")) return false;
  return true;
}

/**
 * A public avatar address safe to render: either an object in the public media
 * bucket under `avatars/{uid}/` on any single-label Supabase project host, or
 * the Google profile picture a social sign-in seeded. Those are the only two
 * shapes the write paths ever produce, so discovery can reject anything else
 * without inventing a third policy.
 *
 * The previous discovery filter accepted only an object *key*, which silently
 * erased every real profile picture (a Google URL or an app-hosted public URL)
 * and rendered colorless initials beside a person who had a photo.
 */
export function isDisplayableAvatarUrl(url: string, uid: string): boolean {
  if (isAvatarStorageUrl(url, uid)) return true;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > MAX_AVATAR_URL_LENGTH) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  return host === "googleusercontent.com" || host.endsWith(".googleusercontent.com");
}

/**
 * True when a URL carries no userinfo, query, or fragment. The canonical app
 * and Google picture shapes are plain paths; anything else is a signed,
 * tokenized, or credential-bearing reference that must not be written to
 * persistent device storage.
 */
export function isCredentialFreeAvatarUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  return parsed.username === "" && parsed.password === "" && parsed.search === "" && parsed.hash === "";
}
