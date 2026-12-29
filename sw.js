/* Guppa v99 service worker.
   Cache-first for the same-origin app shell only (index/css/js/icons/
   manifest). Cross-origin traffic — Firebase, LiveKit, workers.dev token
   and payment endpoints — is never intercepted or cached. */
"use strict";

var CACHE_NAME = "guppa-v117";
var SHELL = [
  "./",
  "./index.html",
  "./css/styles.css",
  "./js/app.js",
  "./manifest.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png"
];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      /* One missing file must not fail the whole install. */
      return Promise.all(SHELL.map(function (url) {
        return cache.add(url).catch(function () { /* skip missing shell file */ });
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        return key === CACHE_NAME ? null : caches.delete(key);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

function isShellRequest(url) {
  if (url.origin !== self.location.origin) return false;
  var path = url.pathname;
  return path.endsWith("/") ||
    path.endsWith("/index.html") ||
    path.endsWith("/css/styles.css") ||
    path.endsWith("/js/app.js") ||
    path.endsWith("/manifest.json") ||
    path.endsWith("/icons/icon-192.png") ||
    path.endsWith("/icons/icon-512.png");
}

self.addEventListener("fetch", function (event) {
  var request = event.request;
  if (request.method !== "GET") return;
  var url;
  try { url = new URL(request.url); } catch (e) { return; }
  /* Never touch cross-origin (firebase/livekit/workers.dev) requests. */
  if (url.origin !== self.location.origin) return;
  if (!isShellRequest(url) && request.mode !== "navigate") return;

  event.respondWith(
    caches.match(request, { ignoreSearch: true }).then(function (cached) {
      var network = fetch(request).then(function (response) {
        if (response && response.ok && isShellRequest(url)) {
          var copy = response.clone();
          caches.open(CACHE_NAME).then(function (cache) {
            /* Store without the ?v= query so the shell stays one entry. */
            cache.put(url.origin + url.pathname, copy);
          }).catch(function () { /* cache write is best-effort */ });
        }
        return response;
      });
      if (cached) {
        /* Cache-first; refresh in the background for the next visit. */
        network.catch(function () { /* offline: cached shell already served */ });
        return cached;
      }
      return network.catch(function () {
        if (request.mode === "navigate") {
          return caches.match("./index.html", { ignoreSearch: true });
        }
        throw new Error("Offline and not cached: " + url.pathname);
      });
    })
  );
});
