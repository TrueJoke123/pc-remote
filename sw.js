// sw.js — чтобы приложение открывалось как обычное, даже при слабой сети.
// После изменения файлов увеличьте номер версии, иначе телефон покажет старые.
const VERSION = "pcr-9";
const FILES = ["./", "index.html", "app.js", "proto.js", "live.js", "touchpad.js", "camera.js", "screen.js", "status.js", "pcstate.js", "app.css", "manifest.webmanifest", "icon-192.png", "icon-512.png", "jsqr.js"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((names) => Promise.all(names.filter((n) => n !== VERSION).map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

// Свои файлы: сначала из сети (чтобы обновления приходили), без сети — из кэша.
// Запросы к Supabase не трогаем.
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request)
      .then((r) => {
        const copy = r.clone();
        caches.open(VERSION).then((c) => c.put(e.request, copy));
        return r;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }))
  );
});
