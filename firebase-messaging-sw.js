/* ============================================================================
   Guppa — Firebase Cloud Messaging background service worker (Fragment A)
   Deploy at the SITE ROOT next to index.html as:  firebase-messaging-sw.js
   (GitHub Pages: https://hamzachg740-code.github.io/talkbridge-beta/firebase-messaging-sw.js)
   It is registered by fragment-a.js with its own scope
   (./firebase-cloud-messaging-push-scope) so it never fights the PWA sw.js.

   OWNER/INTEGRATOR: fill FIREBASE_CONFIG below with the SAME public web
   config already used in js/config.js (window.TALKBRIDGE_CONFIG.firebase).
   These are public identifiers, not secrets — but they were not present in
   the v100 deploy pack, so they are placeholders here rather than invented.
   Until filled, background push cannot initialize (click handling still
   registers). Version matches index.html: firebase 10.14.1 compat.
   ========================================================================== */
"use strict";

importScripts("https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/10.14.1/firebase-messaging-compat.js");

var FIREBASE_CONFIG = {
  apiKey: "REPLACE_WITH_CONFIG_JS_API_KEY",
  authDomain: "talkbridge-beta.firebaseapp.com",
  projectId: "talkbridge-beta",
  messagingSenderId: "REPLACE_WITH_CONFIG_JS_MESSAGING_SENDER_ID",
  appId: "REPLACE_WITH_CONFIG_JS_APP_ID"
};

function configFilled() {
  return FIREBASE_CONFIG.apiKey.indexOf("REPLACE_") !== 0 &&
    FIREBASE_CONFIG.messagingSenderId.indexOf("REPLACE_") !== 0 &&
    FIREBASE_CONFIG.appId.indexOf("REPLACE_") !== 0;
}

if (configFilled()) {
  firebase.initializeApp(FIREBASE_CONFIG);
  var messaging = firebase.messaging();

  /* Background / closed-tab messages. Foreground messages are toasted by
     fragment-a.js onMessage instead (browser does not show a system
     notification while the page is focused). */
  messaging.onBackgroundMessage(function (payload) {
    var n = (payload && payload.notification) || {};
    var d = (payload && payload.data) || {};
    var title = n.title || d.title || "Guppa";
    var options = {
      body: n.body || d.body || "",
      icon: "icons/icon-192.png",
      badge: "icons/icon-192.png",
      tag: d.tag || "guppa",
      data: { url: d.url || "./" }
    };
    self.registration.showNotification(title, options);
  });
}

/* Tap on notification: focus an open Guppa tab if there is one, else open.
   Only same-origin paths are honoured (data.url comes from our own server,
   but never trust it blindly). */
self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var raw = (event.notification.data && event.notification.data.url) || "./";
  var target;
  try {
    target = new URL(raw, self.registration.scope);
    if (target.origin !== self.location.origin) target = new URL("./", self.registration.scope);
  } catch (e) {
    target = new URL("./", self.registration.scope);
  }
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) {
        var client = list[i];
        try {
          if (new URL(client.url).origin === self.location.origin && "focus" in client) {
            if ("navigate" in client) client.navigate(target.href).catch(function () {});
            return client.focus();
          }
        } catch (e) { /* keep looking */ }
      }
      if (clients.openWindow) return clients.openWindow(target.href);
      return null;
    })
  );
});
