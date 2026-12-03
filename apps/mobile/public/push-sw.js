/**
 * Norfold background push worker.
 *
 * Deliberately does two things and nothing else: it shows a notification for a
 * push the server sent, and it opens the right screen when that notification is
 * tapped. It never caches app assets, never proxies fetches and never runs when
 * the site has not been opted in.
 *
 * A connected-conversation wake names its sender and previews the message, the
 * same as the Android lane, so the notification is not anonymous. A message
 * request stays content-free: it is always titled "Message request" and never
 * renders any sender or text, even if a malformed payload carries them.
 *
 * The payload is bounded and sanitised here too: the worker is a separate trust
 * boundary from the server that built it.
 */
/* global self, URL */

/** Bounded single-line display text, or "" when blank, oversized or multi-line. */
function boundedSingleLine(value, max) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return "";
  if (trimmed.includes("\n") || trimmed.includes("\r")) return "";
  return trimmed;
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  const conversationId = typeof payload.conversationId === "string" ? payload.conversationId : "";
  const wakeId = typeof payload.notificationId === "string" ? payload.notificationId : "";
  const request = payload.type === "CHAT_REQUEST";
  const sender = boundedSingleLine(payload.sender, 64);
  const preview = boundedSingleLine(payload.preview, 200);
  const title = request ? "Message request" : (sender || "New message");
  const body = request
    ? "Open Norfold to view your requests."
    : (preview || "Open Norfold to read it.");
  event.waitUntil(self.registration.showNotification(
    title,
    {
      body,
      tag: `norfold-chat-${conversationId || wakeId || "message"}`,
      icon: "/icons/norfold-192.png",
      badge: "/icons/norfold-192.png",
      // Replacing rather than stacking is what makes a burst readable.
      renotify: false,
      data: { conversationId, wakeId },
    },
  ));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  // The route is an ordinary path now, so a cold open lands on the
  // conversation directly; an app that is already open reads the same address.
  const target = data.conversationId
    ? `/chats/${encodeURIComponent(data.conversationId)}`
    : "/chats";
  event.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of open) {
      if (new URL(client.url).origin !== self.location.origin) continue;
      client.postMessage({ type: "norfold:chat-notification", ...data });
      if ("focus" in client) { await client.focus(); return; }
    }
    await self.clients.openWindow(target);
  })());
});
