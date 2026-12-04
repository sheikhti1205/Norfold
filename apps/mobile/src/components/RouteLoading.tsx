import { BrandMark } from "./BrandMark";

/**
 * The boot surface, reused wherever a lazily loaded region is still arriving.
 *
 * Deliberately not <Splash>: Splash ends in a <Navigate> (Home when signed in,
 * onboarding/auth when not), so behind a dynamic import it would redirect the
 * navigation that is still loading. This paints the same mark and wordmark
 * without moving the reader.
 *
 * `fill` takes exactly the height of its pane (the shell's route outlet) so an
 * arriving page chunk cannot change the scroll height on the way in.
 */
export function RouteLoading({ fill = false }: { fill?: boolean }) {
  return (
    <div
      data-route-loading="true"
      className={`${fill ? "h-full" : "min-h-full"} flex flex-col items-center justify-center gap-4 bg-surface text-on-surface pt-[var(--fb-top-inset)] pb-[env(safe-area-inset-bottom)]`}
    >
      <BrandMark size={64} />
      <p className="text-sm text-on-surface-variant">Norfold</p>
    </div>
  );
}
