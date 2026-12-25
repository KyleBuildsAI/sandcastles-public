// SandCastles service worker.
//
// VERSION is replaced at build time (vite stampServiceWorker plugin) with a hash
// of index.html, so every deploy yields a byte-changed worker the browser
// detects and activates. On activation it claims clients and the app reloads via
// the `controllerchange` listener in main.tsx, so a fresh deploy is picked up
// automatically instead of serving a stale cached bundle. The shell is
// network-first (never cache-pinned); only hashed /assets/* are cache-first,
// which is safe because their filenames change every build.
const VERSION = "__BUILD__";
const CACHE_NAME = "sc-shell-" + VERSION;
const PRECACHE = ["/", "/manifest.json", "/sc-icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Lets a waiting worker activate immediately on demand.
self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);

  // API + health: network-first, fall back to cache so the app degrades offline.
  if (url.pathname.startsWith("/v1/") || url.pathname === "/health") {
    event.respondWith(fetch(event.request).catch(() => caches.match(event.request)));
    return;
  }

  // Hashed, content-addressed build assets: cache-first (filenames change per
  // build, so a stale entry can never shadow a new deploy).
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.match(event.request).then(
        (cached) =>
          cached ||
          fetch(event.request).then((res) => {
            const clone = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
            return res;
          })
      )
    );
    return;
  }

  // Navigation / shell (index.html and any SPA route): NETWORK-FIRST so a fresh
  // deploy is always served; fall back to the cached shell only when offline.
  event.respondWith(fetch(event.request).catch(() => caches.match("/")));
});

self.addEventListener("push", (event) => {
  const data = event.data ? event.data.json() : { title: "SandCastles", body: "Notification" };
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: "/sc-icon.svg",
      badge: "/sc-icon.svg",
      data: { url: data.url || "/" },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url || "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window" }).then((clients) => {
      for (const client of clients) {
        if (client.url.includes(self.location.origin) && "focus" in client) {
          client.navigate(url);
          return client.focus();
        }
      }
      return self.clients.openWindow(url);
    })
  );
});
