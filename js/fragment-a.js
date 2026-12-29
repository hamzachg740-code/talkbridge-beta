/* ============================================================================
   Guppa v101 — Fragment A
   1) Facebook login   2) Multi-video party rooms (max 4 tiles)   3) Push (FCM)

   LOAD ORDER (see NOTES-A.md — this matters):
     firebase-app/auth/firestore-compat 10.14.1
     firebase-messaging-compat 10.14.1          <-- NEW script tag (fragment-a.html)
     livekit-client@2 UMD
     js/config.js
     js/fragment-a.js                            <-- THIS FILE, before app.js
     js/app.js?v=101
   Loading before app.js lets this fragment capture LiveKit Room instances,
   because v100 app.js keeps auth/db/user/voiceLKRoom inside a closure and
   exposes NO globals. Firebase handles are re-acquired lazily from the
   compat global (firebase.auth()/firestore() return the same instances
   app.js initialized). If the integrator adds the 3-line GuppaBridge patch
   from NOTES-A.md, that is used first and load order stops being critical
   for the voice room (still keep this order).

   Everything is guarded: missing Firebase / LiveKit / DOM nodes degrade to a
   toast or a no-op, never a thrown error that breaks app.js.
   ========================================================================== */
(function () {
  "use strict";
  if (window.__guppaFragmentA) return;
  window.__guppaFragmentA = true;

  /* ---- Owner-filled config -------------------------------------------------
     Paste the Web Push certificate key pair (VAPID public key) here, or set
     window.GUPPA_VAPID_KEY before this script. Empty = push button shows
     "owner setup pending" and does nothing else. Steps in NOTES-A.md. */
  var GUPPA_VAPID_KEY = (typeof window.GUPPA_VAPID_KEY === "string" && window.GUPPA_VAPID_KEY) || "";

  /* Camera publish gate: mirror the v100 mic rule (host or seated user only,
     app.js syncVoiceMic). Set false to let any listener turn camera on. */
  var REQUIRE_SEAT_FOR_CAMERA = true;
  var MAX_VIDEO_TILES = 4;

  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  /* ---- Toast (v100 has no toast helper; this is fragment-local) ---------- */
  var toastTimer = null;
  function toast(msg, ms) {
    try {
      var el = $("guppaToastA");
      if (!el) {
        el = document.createElement("div");
        el.id = "guppaToastA";
        el.className = "guppa-toast-a";
        el.setAttribute("role", "status");
        el.setAttribute("aria-live", "polite");
        document.body.appendChild(el);
      }
      el.textContent = msg;
      el.classList.add("show");
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = setTimeout(function () { el.classList.remove("show"); }, ms || 4200);
    } catch (_) { /* never break the app for a toast */ }
  }
  function setRoomStatusA(msg) {
    var el = $("vrStatus");
    if (el) el.textContent = msg;
  }

  /* ---- Lazy Firebase handles (app.js closure vars are unreachable) ------ */
  function fbReady() {
    return typeof window.firebase !== "undefined" && window.firebase &&
      Array.isArray(window.firebase.apps) && window.firebase.apps.length > 0;
  }
  function fbAuth() { try { return fbReady() ? window.firebase.auth() : null; } catch (_) { return null; } }
  function fbDb() { try { return fbReady() ? window.firebase.firestore() : null; } catch (_) { return null; } }
  function currentUser() { var a = fbAuth(); return a ? a.currentUser : null; }

  /* ==========================================================================
     1) FACEBOOK LOGIN
     v100 app.js line 104 already tries FacebookAuthProvider but swallows
     every error into "being connected… use Google". This fragment intercepts
     the click in the CAPTURE phase on document (a capture listener on the
     button itself would NOT reliably beat the onclick property handler —
     at-target listeners fire in registration order), stops it reaching the
     old handler, and runs a proper flow with real error messages.
     No app.js edit needed; NOTES-A.md also gives the replacement line if the
     integrator prefers editing app.js and dropping this interceptor.
     Sign-in completion needs no extra call: app.js onAuthStateChanged fires
     and opens the app (verifyInviteAndOpen) exactly as for Google.
     ========================================================================== */
  var fbBusy = false;

  function fbErrorMessage(e) {
    var code = (e && e.code) || "";
    if (code === "auth/operation-not-allowed" || code === "auth/configuration-not-found") {
      return "Facebook login is not switched on yet by the Guppa owner. Please use Continue with Google for now.";
    }
    if (code === "auth/unauthorized-domain") {
      return "Facebook login is not allowed on this web address yet (owner setup). Please use Continue with Google for now.";
    }
    if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request" ||
        code === "auth/user-cancelled") {
      return "Facebook sign-in was cancelled.";
    }
    if (code === "auth/network-request-failed") {
      return "Network problem during Facebook sign-in. Check your connection and try again.";
    }
    if (code === "auth/account-exists-with-different-credential") {
      return null; // handled specially below (needs the email + existing methods)
    }
    return "Facebook sign-in failed" + (code ? " (" + code + ")" : "") +
      ". Please try again or use Continue with Google.";
  }

  function handleFbError(e, auth) {
    if (e && e.code === "auth/account-exists-with-different-credential") {
      var email = e.email || (e.customData && e.customData.email) || "";
      var done = function (methods) {
        var via = "the sign-in method you used before";
        if (methods && methods.indexOf("google.com") !== -1) via = "Continue with Google";
        else if (methods && methods.indexOf("password") !== -1) via = "your email and password";
        toast("An account already exists" + (email ? " for " + email : "") +
          " with a different sign-in method. Please sign in with " + via +
          " using the same email.", 8000);
      };
      if (email && auth && typeof auth.fetchSignInMethodsForEmail === "function") {
        auth.fetchSignInMethodsForEmail(email).then(done).catch(function () { done(null); });
      } else { done(null); }
      return;
    }
    var msg = fbErrorMessage(e);
    if (msg) toast(msg, 6500);
  }

  function facebookProvider() {
    var provider = new window.firebase.auth.FacebookAuthProvider();
    provider.addScope("email");
    provider.addScope("public_profile");
    try { provider.setCustomParameters({ display: "popup" }); } catch (_) {}
    return provider;
  }

  function startFacebookLogin() {
    if (fbBusy) return;
    var auth = fbAuth();
    if (!auth || !window.firebase.auth.FacebookAuthProvider) {
      toast("Sign-in is still loading. Wait a moment and try again.");
      return;
    }
    if (auth.currentUser) return; // already signed in; app.js hides the card anyway
    fbBusy = true;
    var btn = $("fbBtn");
    if (btn) btn.disabled = true;
    var finish = function () { fbBusy = false; if (btn) btn.disabled = false; };
    /* signInWithPopup must be called synchronously inside the click gesture
       or browsers block the popup — nothing is awaited before this line. */
    auth.signInWithPopup(facebookProvider())
      .then(function () { finish(); /* onAuthStateChanged in app.js opens the app */ })
      .catch(function (e) {
        if (e && e.code === "auth/popup-blocked") {
          /* Popup blocked: fall back to full-page redirect. The result is
             picked up by checkRedirectResult() on the next page load. */
          auth.signInWithRedirect(facebookProvider()).catch(function (e2) {
            finish(); handleFbError(e2, auth);
          });
          return;
        }
        finish();
        handleFbError(e, auth);
      });
  }

  document.addEventListener("click", function (ev) {
    var t = ev.target;
    var btn = t && t.closest ? t.closest("#fbBtn") : null;
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
    startFacebookLogin();
  }, true);

  /* Pick up a redirect-fallback result (and surface its errors) once auth
     is initialized by app.js. Polls briefly; harmless if never ready. */
  var redirectChecked = false;
  function checkRedirectResult() {
    if (redirectChecked) return;
    var auth = fbAuth();
    if (!auth || typeof auth.getRedirectResult !== "function") return;
    redirectChecked = true;
    auth.getRedirectResult().catch(function (e) { handleFbError(e, auth); });
  }

  /* ==========================================================================
     2) MULTI-VIDEO PARTY ROOMS (inside the existing voice room)
     v100 voice room: separate LiveKit Room in closure var voiceLKRoom
     (app.js:307), created app.js:474, audio-only TrackSubscribed handler
     app.js:475-481, mic via localParticipant.setMicrophoneEnabled
     (app.js:601). Camera uses the same pattern: setCameraEnabled.
     Room discovery, in order:
       a) window.GuppaBridge.getVoiceRoom()  (3-line app.js patch, NOTES-A)
       b) Room instances captured by wrapping LivekitClient.Room below
          (needs this fragment loaded BEFORE app.js) whose connected room
          name starts with "voice_" (room ids are "voice_<uid>_<ts>",
          app.js:432; the 1-to-1 room name never starts with voice_).
     Camera is OFF by default; nothing publishes until the button is tapped.
     ========================================================================== */
  var capturedRooms = [];
  (function captureLiveKitRooms() {
    try {
      var LK = window.LivekitClient;
      if (!LK || typeof LK.Room !== "function" || LK.Room.__guppaWrappedA) return;
      var OrigRoom = LK.Room;
      function WrappedRoom() {
        var args = Array.prototype.slice.call(arguments);
        var room = new (Function.prototype.bind.apply(OrigRoom, [null].concat(args)))();
        capturedRooms.push(room);
        return room;
      }
      WrappedRoom.prototype = OrigRoom.prototype;
      Object.keys(OrigRoom).forEach(function (k) { try { WrappedRoom[k] = OrigRoom[k]; } catch (_) {} });
      WrappedRoom.__guppaWrappedA = true;
      LK.Room = WrappedRoom;
    } catch (_) { /* bridge route still available */ }
  })();

  function bridgeVoiceRoom() {
    try {
      if (window.GuppaBridge && typeof window.GuppaBridge.getVoiceRoom === "function") {
        return window.GuppaBridge.getVoiceRoom() || null;
      }
    } catch (_) {}
    return null;
  }
  function bridgeVoiceRoomId(room) {
    try {
      if (window.GuppaBridge && typeof window.GuppaBridge.getVoiceRoomId === "function") {
        var id = window.GuppaBridge.getVoiceRoomId();
        if (id) return id;
      }
    } catch (_) {}
    return (room && room.name) || null;
  }
  function findVoiceRoom() {
    var bridged = bridgeVoiceRoom();
    if (bridged) return bridged;
    for (var i = capturedRooms.length - 1; i >= 0; i--) {
      var r = capturedRooms[i];
      if (r && typeof r.name === "string" && r.name.indexOf("voice_") === 0 &&
          r.state !== "disconnected") return r;
    }
    return null;
  }
  function lkEvent(name, fallback) {
    try {
      var LK = window.LivekitClient;
      if (LK && LK.RoomEvent && LK.RoomEvent[name]) return LK.RoomEvent[name];
    } catch (_) {}
    return fallback;
  }

  /* ---- Party-video DOM (created if fragment-a.html blocks were not pasted) */
  function ensurePartyDom() {
    var screen = $("voiceRoomScreen");
    if (!screen) return false;
    if (!$("vrVideoGridA")) {
      var grid = document.createElement("div");
      grid.id = "vrVideoGridA";
      grid.className = "vr-video-grid-a hidden";
      grid.setAttribute("aria-label", "Party room cameras");
      grid.setAttribute("data-count", "0");
      var banner = screen.querySelector(".vr-banner");
      if (banner && banner.nextSibling) screen.insertBefore(grid, banner.nextSibling);
      else screen.insertBefore(grid, screen.firstChild);
    }
    if (!$("vrCamBtnA")) {
      var controls = screen.querySelector(".voice-controls");
      if (controls) {
        var btn = document.createElement("button");
        btn.id = "vrCamBtnA";
        btn.type = "button";
        btn.className = "btn vr-cam-btn-a";
        btn.textContent = "📷 Camera on";
        btn.setAttribute("aria-pressed", "false");
        var micBtn = $("vrMicBtn");
        if (micBtn && micBtn.nextSibling) controls.insertBefore(btn, micBtn.nextSibling);
        else controls.appendChild(btn);
      }
    }
    return true;
  }

  var party = {
    room: null,          // LiveKit room we attached handlers to
    tiles: {},           // key (identity|"local") -> tile element
    trackKeys: {},       // track sid -> tile key
    camWanted: false,
    camBusy: false
  };

  function tileCount() { return Object.keys(party.tiles).length; }
  function refreshGrid() {
    var grid = $("vrVideoGridA");
    if (!grid) return;
    var n = tileCount();
    grid.setAttribute("data-count", String(n));
    grid.classList.toggle("hidden", n === 0);
    var btn = $("vrCamBtnA");
    if (btn) {
      var on = !!(party.room && party.room.localParticipant &&
        party.room.localParticipant.isCameraEnabled);
      btn.textContent = on ? "📷 Camera off" : "📷 Camera on";
      btn.setAttribute("aria-pressed", String(on));
      btn.classList.toggle("cam-on-a", on);
      btn.disabled = party.camBusy;
    }
  }

  function addTile(key, track, label, isLocal) {
    var grid = $("vrVideoGridA");
    if (!grid || !track || typeof track.attach !== "function") return;
    if (party.tiles[key]) { refreshGrid(); return; }
    if (tileCount() >= MAX_VIDEO_TILES) {
      setRoomStatusA("Camera grid is full (4 cameras). Extra cameras are not shown.");
      return;
    }
    var tile = document.createElement("div");
    tile.className = "vr-video-tile-a" + (isLocal ? " is-local-a" : "");
    tile.setAttribute("data-key", key);
    var el = track.attach();
    el.autoplay = true;
    el.playsInline = true;
    el.muted = true; /* video tiles never carry audio; room audio is separate */
    if (isLocal) el.classList.add("mirror-a");
    tile.appendChild(el);
    var tag = document.createElement("span");
    tag.className = "vr-video-name-a";
    tag.textContent = label || "Guest";
    tile.appendChild(tag);
    grid.appendChild(tile);
    party.tiles[key] = tile;
    if (track.sid) party.trackKeys[track.sid] = key;
    if (el.play) el.play().catch(function () {});
    refreshGrid();
  }

  function removeTile(key) {
    var tile = party.tiles[key];
    if (!tile) return;
    tile.querySelectorAll("video").forEach(function (v) {
      try { v.pause(); v.srcObject = null; } catch (_) {}
    });
    tile.remove();
    delete party.tiles[key];
    Object.keys(party.trackKeys).forEach(function (sid) {
      if (party.trackKeys[sid] === key) delete party.trackKeys[sid];
    });
    refreshGrid();
  }
  function clearTiles() { Object.keys(party.tiles).forEach(removeTile); refreshGrid(); }

  function participantLabel(p, isLocal) {
    if (isLocal) return "You";
    var name = (p && (p.name || p.identity)) || "Guest";
    return String(name).slice(0, 24);
  }

  function scanExistingVideo(room) {
    /* Cameras already on when we attach (joined late / fragment reloaded). */
    try {
      var remotes = room.remoteParticipants;
      var list = [];
      if (remotes && typeof remotes.forEach === "function") remotes.forEach(function (p) { list.push(p); });
      else if (remotes) Object.keys(remotes).forEach(function (k) { list.push(remotes[k]); });
      list.forEach(function (p) {
        var pubs = p && (p.videoTrackPublications || p.trackPublications);
        var add = function (pub) {
          if (pub && pub.track && pub.kind === "video" && pub.isSubscribed !== false) {
            addTile(p.identity || pub.trackSid || "remote", pub.track, participantLabel(p), false);
          }
        };
        if (pubs && typeof pubs.forEach === "function") pubs.forEach(add);
        else if (pubs) Object.keys(pubs).forEach(function (k) { add(pubs[k]); });
      });
    } catch (_) {}
    try {
      var lp = room.localParticipant;
      if (lp && lp.isCameraEnabled && typeof lp.getTrackPublication === "function") {
        var LK = window.LivekitClient;
        var source = LK && LK.Track && LK.Track.Source ? LK.Track.Source.Camera : "camera";
        var pub = lp.getTrackPublication(source);
        if (pub && pub.track) addTile("local", pub.track, "You", true);
      }
    } catch (_) {}
  }

  function attachToRoom(room) {
    if (!room || party.room === room) return;
    detachFromRoom(false);
    party.room = room;
    party.camWanted = false;
    ensurePartyDom();
    clearTiles();

    room.on(lkEvent("TrackSubscribed", "trackSubscribed"), function (track, publication, participant) {
      if (!track || track.kind !== "video") return; /* audio stays with app.js handler */
      var key = (participant && participant.identity) || track.sid || "remote";
      addTile(key, track, participantLabel(participant), false);
    });
    room.on(lkEvent("TrackUnsubscribed", "trackUnsubscribed"), function (track) {
      var key = track && track.sid ? party.trackKeys[track.sid] : null;
      if (key) removeTile(key);
    });
    room.on(lkEvent("LocalTrackPublished", "localTrackPublished"), function (publication) {
      if (publication && publication.kind === "video" && publication.track) {
        addTile("local", publication.track, "You", true);
      }
      refreshGrid();
    });
    room.on(lkEvent("LocalTrackUnpublished", "localTrackUnpublished"), function (publication) {
      if (publication && publication.kind === "video") removeTile("local");
      refreshGrid();
    });
    room.on(lkEvent("ParticipantDisconnected", "participantDisconnected"), function (participant) {
      if (participant && participant.identity) removeTile(participant.identity);
    });
    room.on(lkEvent("TrackMuted", "trackMuted"), function (publication, participant) {
      if (publication && publication.kind === "video" && participant && participant.identity) {
        var t = party.tiles[participant.identity];
        if (t) t.classList.add("cam-muted-a");
      }
    });
    room.on(lkEvent("TrackUnmuted", "trackUnmuted"), function (publication, participant) {
      if (publication && publication.kind === "video" && participant && participant.identity) {
        var t = party.tiles[participant.identity];
        if (t) t.classList.remove("cam-muted-a");
      }
    });
    room.on(lkEvent("Disconnected", "disconnected"), function () {
      party.camWanted = false;
      clearTiles();
      if (party.room === room) party.room = null;
      refreshGrid();
    });

    scanExistingVideo(room);
    refreshGrid();
  }

  function detachFromRoom(stopCamera) {
    if (stopCamera && party.room && party.room.localParticipant &&
        typeof party.room.localParticipant.setCameraEnabled === "function") {
      try {
        var p = party.room.localParticipant.setCameraEnabled(false);
        if (p && p.catch) p.catch(function () {});
      } catch (_) {}
    }
    party.camWanted = false;
    clearTiles();
    party.room = null;
    refreshGrid();
  }

  /* Seat gate mirrors syncVoiceMic: host or seated (and not host-muted is a
     mic-only rule; camera only needs host/seat). Read is best-effort: if the
     room doc cannot be read we fail OPEN with a status note rather than
     breaking cameras for everyone — server grant is the real enforcement
     (see backend diff in NOTES-A.md). */
  function cameraAllowed(room) {
    if (!REQUIRE_SEAT_FOR_CAMERA) return Promise.resolve(true);
    var db = fbDb(), user = currentUser(), roomId = bridgeVoiceRoomId(room);
    if (!db || !user || !roomId) return Promise.resolve(true);
    return db.collection("voiceRooms").doc(roomId).get().then(function (snap) {
      if (!snap.exists) return true;
      var d = snap.data() || {};
      if (d.hostUid === user.uid) return true;
      var seats = Array.isArray(d.seats) ? d.seats : [];
      return seats.some(function (s) { return s && s.uid === user.uid; });
    }).catch(function () { return true; });
  }

  function toggleCamera() {
    var room = party.room || findVoiceRoom();
    if (room && party.room !== room) attachToRoom(room);
    if (!room || !room.localParticipant ||
        typeof room.localParticipant.setCameraEnabled !== "function") {
      toast("Camera is available inside a live party room. Join a room first.");
      return;
    }
    if (party.camBusy) return;
    var turningOn = !room.localParticipant.isCameraEnabled;
    party.camBusy = true;
    refreshGrid();
    var done = function () { party.camBusy = false; refreshGrid(); };

    var apply = function () {
      var opts = turningOn
        ? { facingMode: "user", resolution: { width: 640, height: 480, frameRate: 24 } }
        : undefined;
      var attempt;
      try { attempt = room.localParticipant.setCameraEnabled(turningOn, opts); }
      catch (_) { attempt = room.localParticipant.setCameraEnabled(turningOn); }
      Promise.resolve(attempt).then(function () {
        party.camWanted = turningOn;
        if (turningOn) {
          scanExistingVideo(room); /* local tile if LocalTrackPublished raced us */
          setRoomStatusA("Your camera is on.");
        } else {
          removeTile("local");
          setRoomStatusA("Your camera is off.");
        }
        done();
      }).catch(function (e) {
        done();
        var msg = (e && e.message) || String(e || "");
        if (/permission|notallowed|denied/i.test(msg) || (e && e.name === "NotAllowedError")) {
          toast("Camera permission was denied. Allow camera in your browser to use party video.", 6500);
        } else if (/publish|permission|grant/i.test(msg)) {
          toast("Camera could not start in this room. The room may not allow video publishing yet.", 6500);
        } else {
          toast("Camera error: " + msg, 6500);
        }
      });
    };

    if (!turningOn) { apply(); return; }
    cameraAllowed(room).then(function (ok) {
      if (!ok) {
        done();
        toast("Take a seat first — host and seated members can turn camera on.", 5500);
        return;
      }
      apply();
    });
  }

  /* Camera button + leave/end: stop publishing BEFORE app.js disconnects. */
  document.addEventListener("click", function (ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest("#vrCamBtnA")) { ev.preventDefault(); toggleCamera(); return; }
    if (t.closest("#vrLeaveBtn") || t.closest("#vrEndBtn")) {
      detachFromRoom(true); /* do not preventDefault: app.js leave flow runs */
    }
  });
  window.addEventListener("beforeunload", function () { detachFromRoom(true); });

  /* Poll for room join/leave. app.js gives no join/leave event, and the
     room screen's .hidden class is the visible truth. 900ms is cheap. */
  function partyPoll() {
    ensurePartyDom();
    var screen = $("voiceRoomScreen");
    var inRoomUi = !!(screen && !screen.classList.contains("hidden"));
    var room = findVoiceRoom();
    if (inRoomUi && room && party.room !== room) attachToRoom(room);
    if (!inRoomUi && party.room) detachFromRoom(true);
    if (party.room && party.room.state === "disconnected") detachFromRoom(false);
    if (inRoomUi) refreshGrid();
  }

  /* ==========================================================================
     3) PUSH NOTIFICATIONS (FCM web)
     Needs: firebase-messaging-compat script tag, firebase-messaging-sw.js at
     the site root (next to index.html), a VAPID key above, and a users/{uid}
     Firestore rule (NOTES-A.md). Sending needs a server — design in NOTES.
     Token is saved to users/{uid}.fcmTokens (private doc), NEVER to the
     public profiles/{uid} doc.
     ========================================================================== */
  var pushBusy = false;
  var foregroundBound = false;

  function ensurePushDom() {
    if ($("pushBtnA")) return true;
    var profile = $("profileSection");
    if (!profile) return false;
    var card = document.createElement("div");
    card.id = "pushCardA";
    card.className = "wallet-card card push-card-a";
    card.innerHTML =
      "<h3>🔔 Notifications</h3>" +
      "<p class=\"voice-sub\">Get notified about Guppa rooms and messages on this device.</p>" +
      "<button id=\"pushBtnA\" class=\"btn primary\" type=\"button\">Turn on notifications</button>" +
      "<p id=\"pushStatusA\" class=\"voice-status\" role=\"status\"></p>";
    var menu = profile.querySelector(".profile-menu");
    if (menu) profile.insertBefore(card, menu);
    else profile.appendChild(card);
    return true;
  }
  function setPushStatus(msg) {
    var el = $("pushStatusA");
    if (el) el.textContent = msg || "";
  }
  function refreshPushBtn() {
    var btn = $("pushBtnA");
    if (!btn) return;
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      btn.textContent = "Notifications on ✓ (tap to refresh this device)";
    } else if (typeof Notification !== "undefined" && Notification.permission === "denied") {
      btn.textContent = "Notifications blocked in browser settings";
    } else {
      btn.textContent = "Turn on notifications";
    }
    btn.disabled = pushBusy;
  }

  function messagingOrNull() {
    try {
      if (!fbReady() || typeof window.firebase.messaging !== "function") return null;
      return window.firebase.messaging();
    } catch (_) { return null; }
  }

  function bindForegroundPush() {
    if (foregroundBound) return;
    var messaging = messagingOrNull();
    if (!messaging || typeof messaging.onMessage !== "function") return;
    foregroundBound = true;
    messaging.onMessage(function (payload) {
      var n = (payload && payload.notification) || {};
      var d = (payload && payload.data) || {};
      var title = n.title || d.title || "Guppa";
      var body = n.body || d.body || "";
      toast(title + (body ? " — " + body : ""), 7000);
    });
  }

  function enablePush() {
    if (pushBusy) return;
    if (!GUPPA_VAPID_KEY) {
      toast("Notifications setup is pending from the Guppa owner. This button will work after setup.", 6500);
      setPushStatus("Owner setup pending (VAPID key not added yet).");
      return;
    }
    var user = currentUser();
    if (!user) { toast("Sign in first, then turn on notifications."); return; }
    if (!("serviceWorker" in navigator) || typeof Notification === "undefined") {
      toast("Notifications are not supported in this browser.", 6000);
      return;
    }
    var messaging = messagingOrNull();
    if (!messaging || typeof messaging.getToken !== "function") {
      toast("Notifications are still loading. Wait a moment and try again.");
      return;
    }
    var supported = (typeof window.firebase.messaging.isSupported === "function")
      ? window.firebase.messaging.isSupported() : Promise.resolve(true);
    pushBusy = true;
    refreshPushBtn();
    var done = function () { pushBusy = false; refreshPushBtn(); };

    Promise.resolve(supported).then(function (ok) {
      if (!ok) throw new Error("unsupported");
      return Notification.requestPermission();
    }).then(function (permission) {
      if (permission !== "granted") {
        setPushStatus("Notification permission was not granted.");
        toast("Notifications were not allowed. You can enable them in browser site settings.", 6500);
        done();
        return null;
      }
      /* Explicit registration with a RELATIVE path: on GitHub Pages project
         sites (/talkbridge-beta/) Firebase's default absolute
         /firebase-messaging-sw.js would 404. Separate scope so it never
         fights the existing PWA sw.js (scope ./). */
      return navigator.serviceWorker.register("firebase-messaging-sw.js", {
        scope: "./firebase-cloud-messaging-push-scope"
      });
    }).then(function (registration) {
      if (!registration) return null;
      return messaging.getToken({ vapidKey: GUPPA_VAPID_KEY, serviceWorkerRegistration: registration });
    }).then(function (token) {
      if (!token) {
        if (Notification.permission === "granted") {
          setPushStatus("No notification token was returned. Try again.");
        }
        done();
        return null;
      }
      var db = fbDb();
      if (!db) throw new Error("db-unavailable");
      return db.collection("users").doc(user.uid).set({
        uid: user.uid,
        fcmTokens: window.firebase.firestore.FieldValue.arrayUnion(token),
        fcmUpdatedAt: window.firebase.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    }).then(function (saved) {
      if (saved === null) return; /* earlier branch already finished */
      setPushStatus("Notifications are on for this device.");
      toast("Notifications are on for this device.");
      bindForegroundPush();
      done();
    }).catch(function (e) {
      done();
      var msg = (e && e.message) || String(e || "");
      if (msg === "unsupported") {
        toast("Notifications are not supported in this browser. On iPhone, install Guppa to the home screen first.", 7000);
      } else if (/permission|denied/i.test(msg)) {
        toast("Notifications were blocked. Enable them in browser site settings, then try again.", 6500);
      } else if (/messaging\/|token|vapid|service.?worker|registration/i.test(msg)) {
        toast("Notifications could not be set up on this device yet. Owner setup may be incomplete.", 6500);
        setPushStatus("Setup incomplete: " + msg.slice(0, 140));
      } else {
        toast("Notifications error: " + msg.slice(0, 160), 6500);
      }
    });
  }

  document.addEventListener("click", function (ev) {
    var t = ev.target;
    if (t && t.closest && t.closest("#pushBtnA")) { ev.preventDefault(); enablePush(); }
  });

  /* ---- Boot ---------------------------------------------------------------- */
  function boot() {
    ensurePartyDom();
    ensurePushDom();
    refreshPushBtn();
    checkRedirectResult();
    bindForegroundPush();
    partyPoll();
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
  /* app.js initializes Firebase after this fragment loads, and profile/room
     DOM is static in index.html, so a light poll covers late init + joins. */
  setInterval(function () {
    checkRedirectResult();
    bindForegroundPush();
    ensurePushDom();
    partyPoll();
  }, 900);

  /* Small public surface for integrator/debug (no secrets). */
  window.GuppaFragmentA = {
    toast: toast,
    facebookLogin: startFacebookLogin,
    toggleCamera: toggleCamera,
    enablePush: enablePush,
    _esc: esc
  };
})();
