// The app opens instantly from its saved copy, which is refreshed in the background.
// workouts.csv is different: it's fetched first, so new workouts show up right away.
// With no signal, or after 2 seconds of a slow one, the saved copy is used.
const CACHE = "workouts-v5";
const FILES = ["./", "app.js", "style.css", "codes.js", "workouts.csv", "manifest.webmanifest", "font-500.woff2", "font-700.woff2", "icon-192.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  // Only clear this app's own old caches; the rest of the site may have some too.
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith("workouts-") && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener("fetch", e => {
  if (e.request.method !== "GET" || !e.request.url.startsWith(self.registration.scope)) return;
  e.respondWith(caches.open(CACHE).then(async cache => {
    const saved = await cache.match(e.request, { ignoreSearch: true });
    const fresh = fetch(e.request, { cache: "no-cache" }).then(r => {
      if (r.ok && !new URL(e.request.url).search) cache.put(e.request, r.clone());
      return r;
    });
    if (!saved) return fresh;
    e.waitUntil(fresh.catch(() => {}));
    if (!e.request.url.includes("workouts.csv")) return saved;
    const slow = new Promise(done => setTimeout(done, 2000, saved));
    return Promise.race([fresh.then(r => r.ok ? r : saved, () => saved), slow]);
  }));
});
