// Caches self-hosted MediaPipe runtime files under vendor/mediapipe/0.10.21/ after the first visit.
// Camera frames stay strictly inside the page and never pass through this service worker.
const CACHE = "bf-ar-mediapipe-0.10.21-v1";
const CACHED = new URL("vendor/mediapipe/0.10.21/", self.location.href).href;

self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if (k.startsWith("bf-ar-mediapipe-") && k !== CACHE) {
        await caches.delete(k);
      }
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || !req.url.startsWith(CACHED)) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req);
    if (hit) return hit;
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  })());
});
