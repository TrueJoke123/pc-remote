// sw.js — чтобы приложение открывалось как обычное, даже при слабой сети.
// После изменения файлов увеличьте номер версии, иначе телефон покажет старые.
const VERSION = "pcr-13";
const FILES = ["./", "index.html", "app.js", "proto.js", "live.js", "touchpad.js", "camera.js", "screen.js", "fullscreen.js", "status.js", "temps.js", "pcstate.js", "app.css", "manifest.webmanifest", "icon-192.png", "icon-512.png", "jsqr.js"];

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

// Уведомление от компьютера. Браузер уже расшифровал его ключом этого телефона.
self.addEventListener("push", (e) => {
  let m = {};
  try { m = e.data.json(); } catch {}
  e.waitUntil(self.registration.showNotification(m.title || "Мой ПК", {
    body: [m.body, m.pc].filter(Boolean).join("\n"), tag: m.tag, renotify: !!m.tag, icon: "icon-192.png",
    timestamp: m.t ? m.t * 1000 : Date.now(),
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window" }).then((all) => (all[0] ? all[0].focus() : self.clients.openWindow("./"))));
});
