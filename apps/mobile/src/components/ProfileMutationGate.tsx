import { createContext, useCallback, useContext, useRef, type ReactNode } from "react";

/** Queue one profile write behind the previous one on the same surface. */
type ProfileMutation = <T>(work: () => Promise<T>) => Promise<T>;

const identityMutation: ProfileMutation = (work) => work();

const ProfileMutationContext = createContext<ProfileMutation | null>(null);

/**
 * Serialises the identity save and the portrait write on one Profile surface.
 *
 * Both end with `fetchMe()` and publish the whole `PublicUser` into auth state.
 * Running them at the same time lets the later response carry the other field's
 * pre-write value and quietly roll the UI back to it. A short queue makes each
 * read happen after the previous write committed, so display name/bio/location
 * and avatarUrl all survive. The queue lives in the Profile subtree and is
 * keyed by account, so one account never waits on another's write.
 *
 * The queue never rejects: a failed write settles it for the next one, and the
 * caller still receives its own rejection for the normal error copy.
 */
export function ProfileMutationGate({ children }: { children: ReactNode }) {
  const tail = useRef<Promise<unknown>>(Promise.resolve());
  const run = useCallback(<T,>(work: () => Promise<T>): Promise<T> => {
    const result = tail.current.then(work, work);
    tail.current = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }, []);
  return <ProfileMutationContext.Provider value={run}>{children}</ProfileMutationContext.Provider>;
}

/** The shared queue; without a gate (unit mounts, fixtures) run directly. */
export function useProfileMutation(): ProfileMutation {
  return useContext(ProfileMutationContext) ?? identityMutation;
}
