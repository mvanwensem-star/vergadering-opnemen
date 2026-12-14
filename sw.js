// Service worker: de app-bestanden offline beschikbaar maken.
// Alleen bestanden van deze site worden in de cache gezet; verzoeken naar Microsoft gaan altijd direct.
var VERSION = "vo-1.0.0";
var SHELL = [
  "./", "index.html", "manifest.webmanifest", "css/app.css",
  "js/app.js", "js/auth.js", "js/config.js", "js/db.js", "js/recorder.js", "js/uploader.js", "js/util.js",
  "vendor/msal-browser.min.js",
  "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png"
];

self.addEventListener("install", function (e) {
  e.waitUntil(caches.open(VERSION).then(function (c) { return c.addAll(SHELL); }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener("activate", function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k !== VERSION; }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

// Eerst uit de cache (snel en offline), op de achtergrond verversen.
self.addEventListener("fetch", function (e) {
  var req = e.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  e.respondWith(
    caches.open(VERSION).then(function (cache) {
      return cache.match(req, { ignoreSearch: true }).then(function (hit) {
        var net = fetch(req).then(function (res) {
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        }).catch(function () { return hit || (req.mode === "navigate" ? cache.match("index.html") : undefined); });
        return hit || net;
      });
    })
  );
});
