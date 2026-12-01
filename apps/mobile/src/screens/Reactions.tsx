import { AppBar } from "../components/AppBar";

export function Reactions() {
  // This root is the route's scroll surface (AppBar included), so it is the
  // cutout edge: the shared route-scroller contract in index.css keeps the bar
  // below the camera at rest and lets it scroll under once the reader moves.
  return <div className="h-full overflow-y-auto fb-route-scroller">
    <AppBar title="Reactions" backTo="/" />
    <div className="space-y-6 px-4 py-5">
      <section aria-labelledby="liked-reports"><h2 id="liked-reports" className="text-lg font-semibold">Liked reports</h2><p>Your liked reports are not available here yet.</p></section>
      <section aria-labelledby="disliked-reports"><h2 id="disliked-reports" className="text-lg font-semibold">Disliked reports</h2><p>Your disliked reports are not available here yet.</p></section>
    </div>
  </div>;
}
