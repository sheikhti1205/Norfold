import { Profile } from "./Profile";

/**
 * `/profile/edit` compatibility route.
 *
 * The address is bookmarked and carried through the auth return path, so it
 * keeps working. It no longer replaces Profile with a second form: it opens the
 * same inline editor on the Profile surface, in the standalone app and inside
 * the floating Settings window.
 */
export function ProfileEdit() {
  return <Profile startEditing />;
}
