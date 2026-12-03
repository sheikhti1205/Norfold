/**
 * Norfold background push worker.
 *
 * Shows a notification for a push the server sent, answers a message request
 * straight from that notification when the payload carries what is needed, and
 * opens the right screen when the notification body is tapped. It never caches
 * app assets, never proxies fetches and never runs when the site has not been
 * opted in.
 *
 * A connected-conversation wake names its sender and previews the message, the
 * same as the Android lane, so the notification is not anonymous. A message
 * request names the sender too and says it is a request; its message text stays
 * withheld. When the server supplied a request action token, the epoch it binds
 * to and a valid chat-reply URL, the request notification also offers Accept and
 * Decline, answered in the background without opening the app.
 *
 * The payload is bounded and sanitised here too: the worker is a separate trust
 * boundary from the server that built it.
 */
/* global self, URL, fetch */

/** Bounded single-line display text, or "" when blank, oversized or multi-line. */
function boundedSingleLine(value, max) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return "";
  if (trimmed.includes("\n") || trimmed.includes("\r")) return "";
  return trimmed;
}

/**
 * The action endpoint is only usable when it is https and its pathname is the
 * chat-reply function. Validity is checked here rather than trusted from the
 * payload, exactly like every other field.
 */
function safeActionUrl(value) {
  if (typeof value !== "string") return "";
  let url;
  try {
    url = new URL(value);
  } catch {
    return "";
  }
  if (url.protocol !== "https:") return "";
  if (!url.pathname.endsWith("/chat-reply")) return "";
  return url.toString();
}

/** POST one Accept/Decline tap; true only on a 2xx. Never throws. */
async function answerRequest(rawUrl, token, epoch, action) {
  const url = safeActionUrl(rawUrl);
  if (!url || !token || !epoch) return false;
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, action, expectedEpoch: epoch }),
    });
    return response.ok;
  } catch {
    return false;
  }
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
  const requestActionToken = request ? boundedSingleLine(payload.requestActionToken, 64) : "";
  const expectedEpoch = request ? boundedSingleLine(payload.expectedEpoch, 128) : "";
  const actionUrl = request ? safeActionUrl(payload.actionUrl) : "";
  const canAnswer = Boolean(requestActionToken && expectedEpoch && actionUrl);
  const title = request ? (sender || "Message request") : (sender || "New message");
  const body = request
    ? "Wants to message you."
    : (preview || "Open Norfold to read it.");
  // A connected wake keeps exactly the data it always carried; a request adds
  // only what its actions need.
  const data = request
    ? { conversationId, wakeId, requestActionToken, expectedEpoch, actionUrl }
    : { conversationId, wakeId };
  const options = {
    body,
    tag: `norfold-chat-${conversationId || wakeId || "message"}`,
    icon: "/icons/norfold-192.png",
    badge: "/icons/norfold-192.png",
    // Replacing rather than stacking is what makes a burst readable.
    renotify: false,
    data,
  };
  // Actions appear only when the server gave everything the tap needs.
  if (canAnswer) {
    options.actions = [
      { action: "accept", title: "Accept" },
      { action: "decline", title: "Decline" },
    ];
  }
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  const data = event.notification.data || {};
  if (event.action === "accept" || event.action === "decline") {
    event.notification.close();
    // The request is answered in the background; a tap never opens a window.
    event.waitUntil((async () => {
      const answered = await answerRequest(
        data.actionUrl,
        data.requestActionToken,
        data.expectedEpoch,
        event.action === "accept" ? "ACCEPT" : "DECLINE",
      );
      if (!answered) {
        // A refused or unreachable tap must not vanish silently.
        await self.registration.showNotification("Request not answered.", {
          body: "Open Norfold to try again.",
          tag: event.notification.tag,
          icon: "/icons/norfold-192.png",
          badge: "/icons/norfold-192.png",
          data,
        });
      }
    })());
    return;
  }
  event.notification.close();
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
