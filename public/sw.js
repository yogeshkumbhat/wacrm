/* Service worker — Web Push only.
 *
 * Deliberately NOT a caching/offline worker. A CRM showing a stale
 * cached inbox is worse than one that says it is offline, and an
 * install-time precache is a whole class of "why am I seeing an old
 * build" bugs. This file exists so the browser has somewhere to
 * deliver push events, nothing more.
 *
 * Served from /sw.js so its scope is the whole origin.
 */

// Take over immediately rather than waiting for every tab to close —
// otherwise enabling notifications appears to do nothing until the
// user quits the browser.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  // A push with no data still has to show SOMETHING: browsers punish
  // (and may unsubscribe) a worker that receives a push and renders no
  // notification.
  let payload = { title: "New message", body: "", url: "/inbox", tag: "wacrm" };
  try {
    if (event.data) payload = { ...payload, ...event.data.json() };
  } catch {
    if (event.data) payload.body = event.data.text();
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      // `tag` collapses repeats from one conversation into a single
      // notification instead of a stack of six.
      tag: payload.tag,
      renotify: true,
      icon: "/icons/192",
      badge: "/icons/192",
      data: { url: payload.url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = event.notification.data?.url || "/inbox";

  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      // Prefer focusing a tab that is already open — opening a second
      // window on every tap is how people end up with fifteen.
      for (const client of all) {
        if (new URL(client.url).origin === self.location.origin) {
          await client.focus();
          if ("navigate" in client) await client.navigate(target);
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
