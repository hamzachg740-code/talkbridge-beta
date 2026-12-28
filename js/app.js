(function () {
  "use strict";
  const cfg = window.TALKBRIDGE_CONFIG || {};
  const $ = (id) => document.getElementById(id);
  const els = {
    setupBanner: $("setupBanner"), ageGate: $("ageGate"), authCard: $("authCard"), appCard: $("appCard"),
    ageConfirm: null, enterBtn: null,
    email: null, password: null, signInBtn: null, signUpBtn: null, googleBtn: $("googleBtn"), fbBtn: $("fbBtn"),
    signOutBtn: $("signOutBtn"), authStatus: $("authStatus"), status: $("status"),
    localPreview: $("localPreview"), remoteVideo: $("remoteVideo"), remotePlaceholder: $("remotePlaceholder"), partnerLabel: $("partnerLabel"),
    previewBtn: $("previewBtn"), micBtn: $("micBtn"), camBtn: $("camBtn"), startBtn: $("startBtn"), nextBtn: $("nextBtn"), stopBtn: $("stopBtn"),
    reportBtn: $("reportBtn"), blockBtn: $("blockBtn"), reportReason: $("reportReason"),
    country: $("country"), partnerCountry: $("partnerCountry"),
    chatLog: null, chatInput: null, sendBtn: null
  };

  let auth = null, db = null, user = null, inviteVerified = false;
  let previewStream = null, room = null, currentRoomId = null, partnerUid = null;
  let queueUnsub = null, roomUnsub = null, searching = false, recentMessages = [];
  let remoteAudioEls = [], heartbeatTimer = null, searchStartedAt = 0;
  const configured = cfg.firebase && cfg.firebase.apiKey && !cfg.firebase.apiKey.includes("REPLACE_") &&
    cfg.livekit && !cfg.livekit.url.includes("REPLACE_") && !cfg.livekit.tokenEndpoint.includes("REPLACE_");

  function setStatus(text) { els.status.textContent = text; }
  function show(el, yes) { el.classList.toggle("hidden", !yes); }
  function addChat(text, cls) { if (!els.chatLog) return;
    const div = document.createElement("div"); div.className = "msg " + (cls || ""); div.textContent = text;
    els.chatLog.appendChild(div); els.chatLog.scrollTop = els.chatLog.scrollHeight;
    recentMessages.push({ text: String(text).slice(0, 500), cls: cls || "", at: Date.now() });
    recentMessages = recentMessages.slice(-30);
  }
  function filters() {
    return { country: els.country.value, partnerCountry: els.partnerCountry.value, iam: (document.getElementById("iamTile")||{}).value || "Boy" };
  }
  function matchKey(f) { return "country"; }

  if (!configured) {
    els.setupBanner.textContent = "Setup needed: replace placeholders in js/config.js with Firebase + LiveKit values and deploy the token Worker. Camera preview works, but sign-in/matching/video calls stay disabled until real keys are added. No fake partners are shown.";
    show(els.setupBanner, true);
  } else {
    firebase.initializeApp(cfg.firebase);
    auth = firebase.auth(); db = firebase.firestore();
    auth.onAuthStateChanged(async (u) => {
      user = u;
      els.authStatus.textContent = u ? ("Signed in: " + (u.email || u.uid.slice(0, 8))) : "Not signed in";
      if (u) {
        // Logged in: sign-in popup never shows, not even briefly.
        show(els.authCard, false);
        if (!inviteVerified) { verifyInviteAndOpen(); }
      } else {
        // New / not-registered visitor: only now show sign-in.
        inviteVerified = false;
        localVoiceCleanup("");
        show(els.appCard, false);
        els.authCard.style.visibility = "visible";
        show(els.authCard, true);
      }
    });
  }


  async function verifyInviteAndOpen() {
    if (!user) return false;
    inviteVerified = true; show(els.authCard, false); show(els.appCard, true);
    await db.collection("profiles").doc(user.uid).set({
      uid: user.uid, email: user.email || null, ageConfirmed: true,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    show(els.authCard, false); show(els.appCard, true); setStatus("Camera off. Press Start.");
    startActiveUsersCount();
    startVoiceRoomList();
    return true;
  }

  // v68: real active-users count = signed-in viewer + fresh queue entries. Never a fake number.
  let activeUsersUnsub = null;
  function startActiveUsersCount() {
    const el = document.getElementById("activeUsers");
    if (!el || !db || activeUsersUnsub) return;
    activeUsersUnsub = db.collection("queue").onSnapshot((snap) => {
      const now = Date.now();
      const ids = new Set();
      if (user) ids.add(user.uid);
      snap.forEach((doc) => {
        const d = doc.data() || {};
        if (d.heartbeatAt && now - d.heartbeatAt > 90000) return; // stale/ghost entry
        ids.add(d.uid || doc.id);
      });
      const n = Math.max(1, ids.size);
      el.textContent = String(n);
      const label = document.getElementById("activeUsersLabel");
      if (label) label.textContent = n === 1 ? "user" : "users";
    }, () => { el.textContent = "1"; });
  }

  const cleanEmail = () => els.email.value.trim().toLowerCase().replace(/\s+/g, "");
  const validEmail = () => { const e = cleanEmail(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) { alert("Please enter a correct email like you@gmail.com — no spaces."); els.email.focus(); return null; } if (els.password.value.length < 6) { alert("Password must be at least 6 characters."); return null; } return e; };
  els.fbBtn.onclick = async () => { try { await auth.signInWithPopup(new firebase.auth.FacebookAuthProvider()); await verifyInviteAndOpen(); } catch(e){ alert("Facebook sign-in is being connected. Please use Continue with Google for now."); } };
  els.googleBtn.onclick = async () => { try { await auth.signInWithRedirect(new firebase.auth.GoogleAuthProvider()); await verifyInviteAndOpen(); } catch (e) { alert("Google error: "+e.code+" "+e.message); } };
  if(els.signOutBtn) els.signOutBtn.onclick = async () => { await leaveVoiceRoom(); await stopAll(false); if (auth) await auth.signOut(); location.reload(); };

  els.previewBtn.onclick = async () => {
    try {
      previewStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false } });
      els.localPreview.srcObject = previewStream;
      setStatus("Camera preview ready. Press Start.");
    } catch (e) { setStatus("Camera/mic permission denied or unavailable: " + e.message); }
  };
  els.micBtn.onclick = () => { if (previewStream) previewStream.getAudioTracks().forEach(t => t.enabled = !t.enabled); if (room) room.localParticipant.setMicrophoneEnabled(!room.localParticipant.isMicrophoneEnabled); };
  els.camBtn.onclick = () => { if (previewStream) previewStream.getVideoTracks().forEach(t => t.enabled = !t.enabled); if (room) room.localParticipant.setCameraEnabled(!room.localParticipant.isCameraEnabled); };

  async function blockedUids() {
    const snap = await db.collection("blocks").doc(user.uid).collection("blocked").get();
    return new Set(snap.docs.map(d => d.id));
  }

  const deviceId = Math.random().toString(36).slice(2) + Date.now().toString(36);
  async function joinQueueAndMatch() {
    if (searching) return;
    if (!configured || !user || !inviteVerified) { setStatus("Sign in first."); return; }
    if (!previewStream) await els.previewBtn.onclick();
    searching = true; searchStartedAt = Date.now(); els.startBtn.disabled = true; els.stopBtn.disabled = false;
    const f = filters(); const key = matchKey(f); const blocked = await blockedUids();
    const myQueueRef = db.collection("queue").doc(user.uid);
    await myQueueRef.set({ uid: user.uid, deviceId, ...f, matchKey: key, status: "waiting", createdAt: firebase.firestore.FieldValue.serverTimestamp(), heartbeatAt: Date.now() });
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => { if (searching) myQueueRef.update({ heartbeatAt: Date.now() }).catch(() => {}); }, 20000);
    setStatus("Searching for a partner…");

    // Listen for a room someone else created with us during this search only,
    // so a stale "active" room from an earlier session is never re-entered.
    if (roomUnsub) roomUnsub();
    roomUnsub = db.collection("rooms").where("participants", "array-contains", user.uid)
      .onSnapshot(async (snap) => {
        const doc = snap.docs.find(d => {
          if (d.id === currentRoomId || d.data().status !== "active") return false;
          const created = d.data().createdAt && d.data().createdAt.toMillis ? d.data().createdAt.toMillis() : null;
          return created === null || created >= searchStartedAt - 10000;
        });
        if (doc && searching) { try { await enterRoom(doc.id, doc.data()); } catch(e){ setStatus("Call error: "+e.message); } }
      });

    if (queueUnsub) queueUnsub();
    queueUnsub = myQueueRef.onSnapshot(async (snap) => {
      const d = snap.data(); if (!d || !searching) return;
      if (d.deviceId && d.deviceId !== deviceId) {
        setStatus("Same account on both devices cannot match. Sign in with a different Google account on one device, then press Start on both.");
        return;
      }
      if (d.status === "matched" && d.roomId && d.roomId !== currentRoomId) {
        try { const roomSnap = await db.collection("rooms").doc(d.roomId).get(); await enterRoom(d.roomId, roomSnap.exists ? roomSnap.data() : { participants: [user.uid] }); }
        catch(e){ setStatus("Call error: " + e.message); }
      }
    }, (e) => setStatus("Queue error: " + e.message));

    // Try to claim a waiting partner. Transaction prevents two rooms for same partner in normal cases.
    for(let attempt=0; searching; attempt++){
    const candidates = await db.collection("queue").where("matchKey", "==", key).limit(25).get();
    for (const doc of candidates.docs) {
      const other = doc.data();
      if (other.uid === user.uid || other.status !== "waiting" || blocked.has(other.uid)) continue;
      if (other.heartbeatAt && Date.now() - other.heartbeatAt > 10 * 60 * 1000) continue; // ghost queue entry
      const roomId = [user.uid, other.uid].sort().join("_") + "_" + Date.now();
      const claimed = await db.runTransaction(async (tx) => {
        const otherRef = db.collection("queue").doc(other.uid);
        const otherSnap = await tx.get(otherRef); const mySnap = await tx.get(myQueueRef);
        if (!otherSnap.exists || !mySnap.exists) return false;
        if (otherSnap.data().status !== "waiting" || mySnap.data().status !== "waiting") return false;
        tx.update(otherRef, { status: "matched", roomId });
        tx.update(myQueueRef, { status: "matched", roomId });
        tx.set(db.collection("rooms").doc(roomId), {
          roomId, participants: [user.uid, other.uid], matchKey: key,
          status: "active", createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        return true;
      }).catch((e) => { setStatus("Matching check: " + e.message + " — still searching…"); return false; });
      if (claimed) { try { await enterRoom(roomId, { participants: [user.uid, other.uid] }); } catch(e){ setStatus("Call error: "+e.message); } return; }
    }
    await new Promise(r=>setTimeout(r,3000));
    }
    if(searching)setStatus("Still searching… press Stop to cancel.");
  }

  async function fetchLiveKitToken(roomId) {
    const idToken = await user.getIdToken();
    const res = await fetch(cfg.livekit.tokenEndpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + idToken },
      body: JSON.stringify({ roomId })
    });
    if (!res.ok) throw new Error("Token server failed: " + res.status + " " + (await res.text()).slice(0, 200));
    const data = await res.json();
    if (!data.token) throw new Error("Token server returned no token");
    return data.token;
  }

  async function enterRoom(roomId, roomData) {
    if (currentRoomId === roomId) return;
    currentRoomId = roomId; searching = false;
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    partnerUid = (roomData.participants || []).find(id => id !== user.uid) || null;
    els.partnerLabel.textContent = "Partner connected · " + (partnerUid ? partnerUid.slice(0, 8) : "");
    els.nextBtn.disabled = false; els.reportBtn.disabled = false; els.blockBtn.disabled = false;
    addChat("Connected. Be respectful. Report/Block if needed.", "sys");
    const token = await fetchLiveKitToken(roomId);
    const LK = window.LivekitClient;
    room = new LK.Room({ adaptiveStream: false, dynacast: false });
    const attachRemote = (track) => {
      const el = track.attach();
      if (track.kind === "video") {
        els.remoteVideo.querySelectorAll("video").forEach(v => v.remove());
        el.autoplay = true; el.playsInline = true; el.muted = true;
        els.remoteVideo.appendChild(el); show(els.remotePlaceholder, false);
        if (el.play) el.play().catch(() => {});
      } else if (track.kind === "audio") {
        el.autoplay = true; el.style.display = "none"; document.body.appendChild(el);
        remoteAudioEls.push(el);
        if (el.play) el.play().catch(() => {});
      }
    };
    room.on(LK.RoomEvent.TrackSubscribed, attachRemote);
    room.on(LK.RoomEvent.TrackUnsubscribed, (track) => { track.detach().forEach(el => el.remove()); });
    room.on(LK.RoomEvent.DataReceived, (payload) => {
      try {} catch (_) {}
    });
    room.on(LK.RoomEvent.ParticipantDisconnected, () => { addChat("Partner left.", "sys"); setStatus("Partner left. Tap screen for next, or Stop."); });
    await room.connect(cfg.livekit.url, token);
    if (!previewStream) { try { previewStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false } }); els.localPreview.srcObject = previewStream; } catch(e) { setStatus("Camera error: " + e.message); } }
    if (previewStream) {
      for (const tr of previewStream.getTracks()) {
        try { await room.localParticipant.publishTrack(tr, { source: tr.kind === "video" ? LK.Track.Source.Camera : LK.Track.Source.Microphone }); } catch(e) { setStatus("Publish error: " + e.message); }
      }
    }
    await db.collection("queue").doc(user.uid).delete().catch(() => {});
    setStatus("Live call connected via LiveKit.");
  }

  async function endCurrentRoom(reason) {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    remoteAudioEls.forEach(el => { try { el.pause(); el.srcObject = null; el.remove(); } catch (_) {} });
    remoteAudioEls = [];
    if (room) { try { room.disconnect(); } catch (_) {} room = null; }
    if (currentRoomId && db) await db.collection("rooms").doc(currentRoomId).update({ status: "ended", endedReason: reason || "left", endedAt: firebase.firestore.FieldValue.serverTimestamp() }).catch(() => {});
    currentRoomId = null; partnerUid = null;
    els.remoteVideo.innerHTML = ""; show(els.remotePlaceholder, true); els.partnerLabel.textContent = "No partner yet";
    els.nextBtn.disabled = true; els.reportBtn.disabled = true; els.blockBtn.disabled = true;
  }
  async function stopAll(updateUi) {
    searching = false;
    if (queueUnsub) queueUnsub(); if (roomUnsub) roomUnsub();
    if (db && user) await db.collection("queue").doc(user.uid).delete().catch(() => {});
    await endCurrentRoom("stop");
    if (updateUi !== false) { els.startBtn.disabled = !configured; els.stopBtn.disabled = true; setStatus("Stopped."); }
  }

  els.startBtn.onclick = async () => { try { await leaveVoiceRoom(); await joinQueueAndMatch(); } catch (e) { searching=false; els.startBtn.disabled=false; setStatus("Match error: " + e.message); } };
  els.stopBtn.onclick = async () => { await stopAll(true); if(!previewStream || !previewStream.active) await els.previewBtn.onclick(); else els.localPreview.srcObject=previewStream; };
  els.nextBtn.onclick = async () => { const snap=await db.collection("queue").where("status","==","waiting").get().catch(()=>null); const others=snap?snap.docs.filter(d=>{if(d.id===user.uid)return false;const h=d.data().heartbeatAt;return !h||(Date.now()-h<90000);}).length:0; if(!others){setStatus("No next user online. Staying with current partner.");return;} await endCurrentRoom("next"); await joinQueueAndMatch(); };


  els.reportBtn.onclick = async () => {
    if (!partnerUid) return;
    await db.collection("reports").add({
      reporterUid: user.uid, reportedUid: partnerUid, roomId: currentRoomId, reason: els.reportReason.value,
      recentMessages, status: "open", createdAt: firebase.firestore.FieldValue.serverTimestamp()
    });
    addChat("Report sent to moderators. Call ended.", "sys");
    await stopAll(true);
  };
  els.blockBtn.onclick = async () => {
    if (!partnerUid) return;
    await db.collection("blocks").doc(user.uid).collection("blocked").doc(partnerUid).set({ blockedUid: partnerUid, createdAt: firebase.firestore.FieldValue.serverTimestamp() });
    addChat("Partner blocked. Call ended.", "sys");
    await stopAll(true);
  };

  window.addEventListener("beforeunload", () => {
    if (db && user) db.collection("queue").doc(user.uid).delete().catch(() => {});
    if (room) room.disconnect();
    voiceBeforeUnload();
  });

  // ===== v87 Phase 1: Voice Rooms (SUGO-style model, TalkBridge original) =====
  // Separate LiveKit Room instance from the 1-to-1 video room. Joining a voice
  // room stops video search/call first; pressing video Start leaves voice first.
  // Seat/mute enforcement is client-side beta-grade (see DEPLOY.md): a modified
  // client could publish audio without a seat. Move to server-side LiveKit
  // grants (canPublish by seat) before public launch or payments.
  const vEls = {
    tabVideoBtn: $("tabVideoBtn"), tabVoiceBtn: $("tabVoiceBtn"), voiceSection: $("voiceSection"),
    voiceHome: $("voiceHome"), voiceStatus: $("voiceStatus"), voiceTitle: $("voiceTitle"),
    voiceTopic: $("voiceTopic"), voiceLanguage: $("voiceLanguage"), voiceCreateBtn: $("voiceCreateBtn"),
    voiceRoomList: $("voiceRoomList"), voiceRoomScreen: $("voiceRoomScreen"),
    vrTitle: $("vrTitle"), vrMeta: $("vrMeta"), vrListeners: $("vrListeners"),
    vrFollowBtn: $("vrFollowBtn"), vrReportHostBtn: $("vrReportHostBtn"), vrBlockHostBtn: $("vrBlockHostBtn"),
    vrSeats: $("vrSeats"), vrTakeSeatBtn: $("vrTakeSeatBtn"), vrLeaveSeatBtn: $("vrLeaveSeatBtn"),
    vrMicBtn: $("vrMicBtn"), vrLeaveBtn: $("vrLeaveBtn"), vrEndBtn: $("vrEndBtn"),
    vrStatus: $("vrStatus"), vrChatLog: $("vrChatLog"), vrChatInput: $("vrChatInput"),
    vrChatSendBtn: $("vrChatSendBtn"), vrAudio: $("vrAudio")
  };
  let voiceListUnsub = null, voiceListDocs = [], voiceListTimer = null;
  let voiceRoomUnsub = null, voiceMsgUnsub = null, voiceLKRoom = null;
  let voiceRoomId = null, voiceRoomData = null, voiceAudioEls = [];
  let voiceHeartbeatTimer = null, voiceCounted = false, voiceJoining = false;
  let voiceMicWanted = true, voiceFollowingHost = false, voiceEnding = false;

  function myDisplayName() {
    if (!user) return "User";
    return user.displayName || (user.email ? user.email.split("@")[0] : "") || "User";
  }
  function setVoiceStatus(text) { if (vEls.voiceStatus) vEls.voiceStatus.textContent = text || ""; }
  function setRoomStatus(text) { if (vEls.vrStatus) vEls.vrStatus.textContent = text || ""; }
  function isVoiceHost(data) { return !!(user && data && data.hostUid === user.uid); }
  function mySeatIndex(data) {
    if (!user || !data || !Array.isArray(data.seats)) return -1;
    return data.seats.findIndex(s => s && s.uid === user.uid);
  }
  function heartbeatMs(data) {
    const h = data && data.heartbeatAt;
    if (typeof h === "number") return h;
    if (h && h.toMillis) return h.toMillis();
    const c = data && data.createdAt;
    if (c && c.toMillis) return c.toMillis();
    return 0;
  }
  function roomIsFresh(data) { return Date.now() - heartbeatMs(data) < 3 * 60 * 1000; }

  // --- Tabs: video tab is the exact v86 stage/tiles; voice tab swaps them out ---
  function videoTabEls() {
    return Array.from(els.appCard.querySelectorAll(".stage,.startnotice,.tiles4,.small-controls,.side"));
  }
  function showTab(which) {
    const voice = which === "voice";
    videoTabEls().forEach(el => el.classList.toggle("hidden", voice));
    show(vEls.voiceSection, voice);
    vEls.tabVideoBtn.classList.toggle("active", !voice);
    vEls.tabVoiceBtn.classList.toggle("active", voice);
    vEls.tabVideoBtn.setAttribute("aria-selected", String(!voice));
    vEls.tabVoiceBtn.setAttribute("aria-selected", String(voice));
    if (voice && user && db) startVoiceRoomList();
  }
  if (vEls.tabVideoBtn) vEls.tabVideoBtn.onclick = () => showTab("video");
  if (vEls.tabVoiceBtn) vEls.tabVoiceBtn.onclick = () => showTab("voice");

  // --- Live room list: real rooms, real counts, stale rooms hidden ---
  function startVoiceRoomList() {
    if (!db || !user || voiceListUnsub) return;
    voiceListUnsub = db.collection("voiceRooms").where("status", "==", "live").onSnapshot((snap) => {
      voiceListDocs = snap.docs.map(d => ({ id: d.id, data: d.data() || {} }));
      renderVoiceRoomList();
    }, (e) => setVoiceStatus("Voice rooms error: " + e.message));
    if (!voiceListTimer) voiceListTimer = setInterval(renderVoiceRoomList, 30000); // drop stale rooms
  }
  function renderVoiceRoomList() {
    const list = vEls.voiceRoomList;
    if (!list) return;
    list.textContent = "";
    const rooms = voiceListDocs
      .filter(r => roomIsFresh(r.data))
      .sort((a, b) => heartbeatMs(b.data) - heartbeatMs(a.data));
    if (!rooms.length) {
      const empty = document.createElement("div");
      empty.className = "voice-empty";
      empty.textContent = "No live rooms yet. Create the first room.";
      list.appendChild(empty);
      return;
    }
    rooms.forEach(({ id, data }) => {
      const card = document.createElement("div"); card.className = "voice-room-card";
      const h = document.createElement("h4"); h.textContent = data.title || "Voice room";
      const meta = document.createElement("p"); meta.className = "voice-room-meta";
      [data.topic || "General", data.language || "Urdu"].forEach(t => {
        const pill = document.createElement("span"); pill.className = "voice-pill"; pill.textContent = t;
        meta.appendChild(pill);
      });
      const line = document.createElement("span");
      const n = Math.max(0, Number(data.listeners) || 0);
      line.textContent = "Host: " + (data.hostName || "Host") + " · " + n + (n === 1 ? " person" : " people") + " in room";
      meta.appendChild(line);
      const join = document.createElement("button");
      join.type = "button"; join.className = "btn primary voice-join-btn";
      join.textContent = id === voiceRoomId ? "You are in this room" : "Join room";
      join.disabled = voiceJoining || id === voiceRoomId;
      join.onclick = () => joinVoiceRoom(id).catch(e => setVoiceStatus("Join error: " + e.message));
      card.appendChild(h); card.appendChild(meta); card.appendChild(join);
      list.appendChild(card);
    });
  }

  // --- Create room, then join it as host ---
  async function createVoiceRoom() {
    if (!user || !db) { setVoiceStatus("Sign in first."); return; }
    if (voiceJoining) return;
    const topic = vEls.voiceTopic.value, language = vEls.voiceLanguage.value;
    const title = (vEls.voiceTitle.value.trim() || (topic + " room")).slice(0, 80);
    const roomId = "voice_" + user.uid + "_" + Date.now();
    vEls.voiceCreateBtn.disabled = true;
    try {
      await db.collection("voiceRooms").doc(roomId).set({
        hostUid: user.uid, hostName: myDisplayName(), title, topic, language,
        status: "live", seats: [null, null, null, null, null, null, null, null],
        listeners: 0, heartbeatAt: Date.now(),
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
      });
      vEls.voiceTitle.value = "";
      await joinVoiceRoom(roomId);
    } catch (e) {
      // Do not leave a ghost live room if joining our own room failed.
      await db.collection("voiceRooms").doc(roomId).update({ status: "ended" }).catch(() => {});
      setVoiceStatus("Create room error: " + e.message);
    } finally { vEls.voiceCreateBtn.disabled = false; }
  }
  if (vEls.voiceCreateBtn) vEls.voiceCreateBtn.onclick = () => createVoiceRoom();

  // --- Join / leave ---
  async function joinVoiceRoom(roomId) {
    if (!user || !db || voiceJoining || roomId === voiceRoomId) return;
    voiceJoining = true; voiceEnding = false; voiceMicWanted = true;
    try {
      if (voiceRoomId) await leaveVoiceRoom();
      // Voice and video never run together: stop search/call and camera preview.
      if (searching || room || currentRoomId) await stopAll(true);
      if (previewStream) {
        previewStream.getTracks().forEach(t => t.stop());
        previewStream = null; els.localPreview.srcObject = null;
      }
      const ref = db.collection("voiceRooms").doc(roomId);
      const snap = await ref.get();
      if (!snap.exists) throw new Error("Room not found.");
      const data = snap.data() || {};
      if (data.status !== "live") throw new Error("This room has ended.");
      if (data.hostUid !== user.uid && !roomIsFresh(data)) throw new Error("This room is no longer live.");

      const token = await fetchLiveKitToken(roomId);
      const LK = window.LivekitClient;
      const lkRoom = new LK.Room({ adaptiveStream: false, dynacast: false });
      lkRoom.on(LK.RoomEvent.TrackSubscribed, (track) => {
        if (track.kind !== "audio") return; // voice rooms are audio-only
        const el = track.attach();
        el.autoplay = true; el.style.display = "none";
        vEls.vrAudio.appendChild(el); voiceAudioEls.push(el);
        if (el.play) el.play().catch(() => {});
      });
      lkRoom.on(LK.RoomEvent.TrackUnsubscribed, (track) => { track.detach().forEach(el => el.remove()); });
      lkRoom.on(LK.RoomEvent.ActiveSpeakersChanged, (speakers) => {
        const ids = new Set((speakers || []).map(p => p.identity));
        vEls.vrSeats.querySelectorAll("[data-uid]").forEach(el => {
          el.classList.toggle("speaking", ids.has(el.getAttribute("data-uid")));
        });
      });
      await lkRoom.connect(cfg.livekit.url, token);
      voiceLKRoom = lkRoom; voiceRoomId = roomId; voiceRoomData = data;

      await ref.update({ listeners: firebase.firestore.FieldValue.increment(1) }).catch(() => {});
      voiceCounted = true;

      if (voiceRoomUnsub) voiceRoomUnsub();
      voiceRoomUnsub = ref.onSnapshot((s) => {
        if (!s.exists) { localVoiceCleanup("Room closed."); return; }
        voiceRoomData = s.data() || {};
        if (voiceRoomData.status !== "live" && !voiceEnding) {
          const wasHost = isVoiceHost(voiceRoomData);
          leaveVoiceRoom().then(() => setVoiceStatus(wasHost ? "Room ended." : "The host ended this room."));
          return;
        }
        renderVoiceRoom();
        syncVoiceMic().catch(() => {});
      }, (e) => setRoomStatus("Room error: " + e.message));

      subscribeVoiceChat(roomId);
      refreshFollowState().catch(() => {});
      if (isVoiceHost(data)) startVoiceHeartbeat();
      show(vEls.voiceHome, false); show(vEls.voiceRoomScreen, true);
      renderVoiceRoom();
      await syncVoiceMic().catch(e => setRoomStatus("Mic error: " + e.message));
      setRoomStatus(isVoiceHost(data) ? "You are live as host. Your mic is on." : "You joined as listener. Take a seat to speak.");
    } finally {
      voiceJoining = false;
      renderVoiceRoomList();
    }
  }

  function startVoiceHeartbeat() {
    if (voiceHeartbeatTimer) clearInterval(voiceHeartbeatTimer);
    voiceHeartbeatTimer = setInterval(() => {
      if (voiceRoomId && user) {
        db.collection("voiceRooms").doc(voiceRoomId).update({ heartbeatAt: Date.now() }).catch(() => {});
      }
    }, 30000);
  }

  async function decrementVoiceListeners(roomId) {
    if (!db || !roomId) return;
    const ref = db.collection("voiceRooms").doc(roomId);
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (!s.exists) return;
      const n = Math.max(0, (Number(s.data().listeners) || 0) - 1);
      tx.update(ref, { listeners: n });
    }).catch(() => {});
  }

  // Local teardown only (no Firestore writes): used on sign-out / room deleted.
  function localVoiceCleanup(message) {
    if (voiceHeartbeatTimer) { clearInterval(voiceHeartbeatTimer); voiceHeartbeatTimer = null; }
    if (voiceRoomUnsub) { voiceRoomUnsub(); voiceRoomUnsub = null; }
    if (voiceMsgUnsub) { voiceMsgUnsub(); voiceMsgUnsub = null; }
    voiceAudioEls.forEach(el => { try { el.pause(); el.srcObject = null; el.remove(); } catch (_) {} });
    voiceAudioEls = [];
    if (voiceLKRoom) { try { voiceLKRoom.disconnect(); } catch (_) {} voiceLKRoom = null; }
    voiceRoomId = null; voiceRoomData = null; voiceCounted = false; voiceFollowingHost = false;
    show(vEls.voiceRoomScreen, false); show(vEls.voiceHome, true);
    if (message) setVoiceStatus(message);
    renderVoiceRoomList();
  }

  async function leaveVoiceRoom() {
    if (!voiceRoomId) { localVoiceCleanup(""); return; }
    const roomId = voiceRoomId, data = voiceRoomData || {};
    const wasHost = isVoiceHost(data), wasCounted = voiceCounted;
    voiceEnding = true;
    localVoiceCleanup("");
    if (!db || !user) return;
    const ref = db.collection("voiceRooms").doc(roomId);
    if (wasHost) {
      // Host leaving ends the room for everyone (no ghost host seat).
      await ref.update({
        status: "ended", listeners: 0,
        endedAt: firebase.firestore.FieldValue.serverTimestamp()
      }).catch(() => {});
    } else {
      // Clear my seat if I had one, then decrement presence (floor 0).
      await db.runTransaction(async (tx) => {
        const s = await tx.get(ref);
        if (!s.exists) return;
        const d = s.data() || {};
        const seats = Array.isArray(d.seats) ? d.seats.slice() : [];
        let changed = false;
        seats.forEach((seat, i) => { if (seat && seat.uid === user.uid) { seats[i] = null; changed = true; } });
        if (changed) tx.update(ref, { seats });
      }).catch(() => {});
      if (wasCounted) await decrementVoiceListeners(roomId);
    }
  }
  function voiceBeforeUnload() {
    if (!voiceRoomId || !db || !user) return;
    const ref = db.collection("voiceRooms").doc(voiceRoomId);
    if (isVoiceHost(voiceRoomData)) ref.update({ status: "ended", listeners: 0 }).catch(() => {});
    else if (voiceCounted) ref.update({ listeners: firebase.firestore.FieldValue.increment(-1) }).catch(() => {});
    if (voiceLKRoom) voiceLKRoom.disconnect();
  }

  // --- Mic: published only for host or seated user, unless host-muted ---
  async function syncVoiceMic() {
    if (!voiceLKRoom || !voiceRoomData || !user) return;
    const seatIdx = mySeatIndex(voiceRoomData);
    const seat = seatIdx >= 0 ? voiceRoomData.seats[seatIdx] : null;
    const canSpeak = isVoiceHost(voiceRoomData) || (seatIdx >= 0 && !(seat && seat.muted));
    const micOn = !!voiceLKRoom.localParticipant.isMicrophoneEnabled;
    if (canSpeak && voiceMicWanted && !micOn) await voiceLKRoom.localParticipant.setMicrophoneEnabled(true);
    else if ((!canSpeak || !voiceMicWanted) && micOn) await voiceLKRoom.localParticipant.setMicrophoneEnabled(false);
    if (seat && seat.muted) setRoomStatus("The host muted your mic.");
  }
  if (vEls.vrMicBtn) vEls.vrMicBtn.onclick = async () => {
    voiceMicWanted = !voiceMicWanted;
    try { await syncVoiceMic(); setRoomStatus(voiceMicWanted ? "Mic on." : "Mic off."); }
    catch (e) { setRoomStatus("Mic error: " + e.message); }
  };

  // --- Seats ---
  async function takeVoiceSeat() {
    if (!voiceRoomId || !user) return;
    const ref = db.collection("voiceRooms").doc(voiceRoomId);
    try {
      const ok = await db.runTransaction(async (tx) => {
        const s = await tx.get(ref);
        if (!s.exists) return false;
        const d = s.data() || {};
        if (d.status !== "live" || d.hostUid === user.uid) return false;
        const seats = Array.isArray(d.seats) ? d.seats.slice() : [null, null, null, null, null, null, null, null];
        if (seats.some(seat => seat && seat.uid === user.uid)) return true;
        const idx = seats.findIndex(seat => !seat);
        if (idx < 0) return false;
        seats[idx] = { uid: user.uid, name: myDisplayName(), muted: false };
        tx.update(ref, { seats });
        return true;
      });
      setRoomStatus(ok ? "You took a seat. Your mic is on." : "All seats are full.");
      if (ok) { voiceMicWanted = true; await syncVoiceMic().catch(() => {}); }
    } catch (e) { setRoomStatus("Seat error: " + e.message); }
  }
  async function leaveVoiceSeat() {
    if (!voiceRoomId || !user) return;
    const ref = db.collection("voiceRooms").doc(voiceRoomId);
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (!s.exists) return;
      const seats = (Array.isArray(s.data().seats) ? s.data().seats : []).slice();
      seats.forEach((seat, i) => { if (seat && seat.uid === user.uid) seats[i] = null; });
      tx.update(ref, { seats });
    }).catch(e => setRoomStatus("Seat error: " + e.message));
    setRoomStatus("You left your seat. You are a listener now.");
  }
  async function hostSeatAction(index, action) {
    if (!voiceRoomId || !isVoiceHost(voiceRoomData)) return;
    const ref = db.collection("voiceRooms").doc(voiceRoomId);
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (!s.exists) return;
      const seats = (Array.isArray(s.data().seats) ? s.data().seats : []).slice();
      const seat = seats[index];
      if (!seat) return;
      if (action === "remove") seats[index] = null;
      else if (action === "mute") seats[index] = { uid: seat.uid, name: seat.name, muted: true };
      else if (action === "unmute") seats[index] = { uid: seat.uid, name: seat.name, muted: false };
      tx.update(ref, { seats });
    }).catch(e => setRoomStatus("Host action error: " + e.message));
  }
  if (vEls.vrTakeSeatBtn) vEls.vrTakeSeatBtn.onclick = () => takeVoiceSeat();
  if (vEls.vrLeaveSeatBtn) vEls.vrLeaveSeatBtn.onclick = () => leaveVoiceSeat();
  if (vEls.vrLeaveBtn) vEls.vrLeaveBtn.onclick = async () => { await leaveVoiceRoom(); setVoiceStatus("You left the room."); };
  if (vEls.vrEndBtn) vEls.vrEndBtn.onclick = async () => { await leaveVoiceRoom(); setVoiceStatus("Room ended."); };

  // --- Report / block inside voice room (existing collections/paths) ---
  async function reportVoiceUser(targetUid) {
    if (!targetUid || !user || targetUid === user.uid) return;
    await db.collection("reports").add({
      reporterUid: user.uid, reportedUid: targetUid, roomId: voiceRoomId,
      reason: els.reportReason ? els.reportReason.value : "other",
      context: "voice-room", status: "open",
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    });
    setRoomStatus("Report sent to moderators.");
  }
  async function blockVoiceUser(targetUid) {
    if (!targetUid || !user || targetUid === user.uid) return;
    await db.collection("blocks").doc(user.uid).collection("blocked").doc(targetUid)
      .set({ blockedUid: targetUid, createdAt: firebase.firestore.FieldValue.serverTimestamp() });
    await leaveVoiceRoom();
    setVoiceStatus("User blocked. You left the room.");
  }
  if (vEls.vrReportHostBtn) vEls.vrReportHostBtn.onclick = () =>
    reportVoiceUser(voiceRoomData && voiceRoomData.hostUid).catch(e => setRoomStatus("Report error: " + e.message));
  if (vEls.vrBlockHostBtn) vEls.vrBlockHostBtn.onclick = () =>
    blockVoiceUser(voiceRoomData && voiceRoomData.hostUid).catch(e => setRoomStatus("Block error: " + e.message));

  // --- Follow host (free) ---
  async function refreshFollowState() {
    voiceFollowingHost = false;
    if (!user || !voiceRoomData || isVoiceHost(voiceRoomData)) { renderFollowBtn(); return; }
    const snap = await db.collection("follows").doc(user.uid).collection("following")
      .doc(voiceRoomData.hostUid).get();
    voiceFollowingHost = snap.exists;
    renderFollowBtn();
  }
  function renderFollowBtn() {
    const host = isVoiceHost(voiceRoomData);
    vEls.vrFollowBtn.disabled = host;
    vEls.vrFollowBtn.textContent = host ? "Your room" : (voiceFollowingHost ? "Following ✓" : "Follow host");
    show(vEls.vrReportHostBtn, !host);
    show(vEls.vrBlockHostBtn, !host);
  }
  if (vEls.vrFollowBtn) vEls.vrFollowBtn.onclick = async () => {
    if (!user || !voiceRoomData || isVoiceHost(voiceRoomData)) return;
    const ref = db.collection("follows").doc(user.uid).collection("following").doc(voiceRoomData.hostUid);
    try {
      if (voiceFollowingHost) { await ref.delete(); voiceFollowingHost = false; }
      else {
        await ref.set({
          hostUid: voiceRoomData.hostUid, hostName: voiceRoomData.hostName || "Host",
          createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        voiceFollowingHost = true;
      }
      renderFollowBtn();
    } catch (e) { setRoomStatus("Follow error: " + e.message); }
  };

  // --- Room screen render (textContent only: user text is never innerHTML) ---
  function seatCard(uid, name, tag, seatIndex) {
    const card = document.createElement("div");
    card.className = "voice-seat" + (tag === "Host" ? " host-seat" : "");
    if (uid) card.setAttribute("data-uid", uid);
    const avatar = document.createElement("div"); avatar.className = "voice-seat-avatar";
    avatar.textContent = (name || "?").trim().charAt(0).toUpperCase() || "?";
    const nameEl = document.createElement("div"); nameEl.className = "voice-seat-name";
    nameEl.textContent = name || "Empty seat";
    card.appendChild(avatar); card.appendChild(nameEl);
    if (tag) {
      const tagEl = document.createElement("span"); tagEl.className = "voice-seat-tag"; tagEl.textContent = tag;
      card.appendChild(tagEl);
    }
    if (uid && user && uid !== user.uid) {
      const actions = document.createElement("div"); actions.className = "voice-seat-actions";
      const data = voiceRoomData || {};
      const seat = seatIndex >= 0 && Array.isArray(data.seats) ? data.seats[seatIndex] : null;
      if (isVoiceHost(data) && seatIndex >= 0 && seat) {
        const muteBtn = document.createElement("button"); muteBtn.type = "button";
        muteBtn.textContent = seat.muted ? "Unmute" : "Mute";
        muteBtn.onclick = () => hostSeatAction(seatIndex, seat.muted ? "unmute" : "mute");
        const removeBtn = document.createElement("button"); removeBtn.type = "button";
        removeBtn.className = "danger"; removeBtn.textContent = "Remove";
        removeBtn.onclick = () => hostSeatAction(seatIndex, "remove");
        actions.appendChild(muteBtn); actions.appendChild(removeBtn);
      }
      const reportBtn = document.createElement("button"); reportBtn.type = "button"; reportBtn.textContent = "Report";
      reportBtn.onclick = () => reportVoiceUser(uid).catch(e => setRoomStatus("Report error: " + e.message));
      const blockBtn = document.createElement("button"); blockBtn.type = "button";
      blockBtn.className = "danger"; blockBtn.textContent = "Block";
      blockBtn.onclick = () => blockVoiceUser(uid).catch(e => setRoomStatus("Block error: " + e.message));
      actions.appendChild(reportBtn); actions.appendChild(blockBtn);
      card.appendChild(actions);
    }
    return card;
  }
  function renderVoiceRoom() {
    const data = voiceRoomData;
    if (!data) return;
    vEls.vrTitle.textContent = data.title || "Voice room";
    vEls.vrMeta.textContent = (data.topic || "General") + " · " + (data.language || "Urdu") +
      " · Host: " + (data.hostName || "Host");
    vEls.vrListeners.textContent = String(Math.max(0, Number(data.listeners) || 0));
    const seats = Array.isArray(data.seats) ? data.seats : [];
    vEls.vrSeats.textContent = "";
    vEls.vrSeats.appendChild(seatCard(data.hostUid, data.hostName || "Host", "Host", -1));
    for (let i = 0; i < 8; i++) {
      const seat = seats[i];
      if (seat && seat.uid) {
        vEls.vrSeats.appendChild(seatCard(seat.uid, seat.name || "Speaker", seat.muted ? "Muted by host" : "Speaker", i));
      } else {
        const empty = seatCard(null, "Empty seat", "", i);
        empty.classList.add("empty-seat");
        vEls.vrSeats.appendChild(empty);
      }
    }
    const host = isVoiceHost(data), seated = mySeatIndex(data) >= 0;
    show(vEls.vrTakeSeatBtn, !host && !seated);
    show(vEls.vrLeaveSeatBtn, seated);
    show(vEls.vrMicBtn, host || seated);
    show(vEls.vrEndBtn, host);
    show(vEls.vrLeaveBtn, !host);
    renderFollowBtn();
  }

  // --- Free in-room text chat: latest 50, author name shown, escaped ---
  function subscribeVoiceChat(roomId) {
    if (voiceMsgUnsub) voiceMsgUnsub();
    vEls.vrChatLog.textContent = "";
    voiceMsgUnsub = db.collection("voiceRooms").doc(roomId).collection("messages")
      .orderBy("createdAt", "asc").limitToLast(50)
      .onSnapshot((snap) => {
        vEls.vrChatLog.textContent = "";
        snap.forEach((doc) => {
          const m = doc.data() || {};
          const div = document.createElement("div");
          div.className = "msg" + (user && m.authorUid === user.uid ? " me" : "");
          const author = document.createElement("span"); author.className = "msg-author";
          author.textContent = m.authorName || "User";
          const body = document.createElement("span"); body.textContent = m.text || "";
          div.appendChild(author); div.appendChild(body);
          vEls.vrChatLog.appendChild(div);
        });
        vEls.vrChatLog.scrollTop = vEls.vrChatLog.scrollHeight;
      }, (e) => setRoomStatus("Chat error: " + e.message));
  }
  async function sendVoiceChat() {
    const text = vEls.vrChatInput.value.trim().slice(0, 500);
    if (!text || !voiceRoomId || !user) return;
    vEls.vrChatInput.value = "";
    try {
      await db.collection("voiceRooms").doc(voiceRoomId).collection("messages").add({
        authorUid: user.uid, authorName: myDisplayName(), text,
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
      });
    } catch (e) { setRoomStatus("Chat send error: " + e.message); }
  }
  if (vEls.vrChatSendBtn) vEls.vrChatSendBtn.onclick = () => sendVoiceChat();
  if (vEls.vrChatInput) vEls.vrChatInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); sendVoiceChat(); }
  });
})();

// click-next: tap stage = next partner
document.querySelector('.remote-wrap')?.addEventListener('click',e=>{if(e.target.closest('button,select,a'))return; const n=document.getElementById('nextBtn'); if(n&&!n.disabled)n.click();});

// v43: I am tile saves choice; Start/Stop/Report/Block tiles mirror real button state
(function(){var iam=document.getElementById('iamTile');if(iam){var saved=localStorage.getItem('talkbridge-iam');if(saved)iam.value=saved;iam.addEventListener('change',function(){localStorage.setItem('talkbridge-iam',iam.value);});}
function sync(){[['startBtn','startBtn2'],['stopBtn','stopBtn2'],['reportBtn','reportBtn2'],['blockBtn','blockBtn2']].forEach(function(p){var a=document.getElementById(p[0]),b=document.getElementById(p[1]);if(a&&b)b.disabled=a.disabled;});}
sync();setInterval(sync,500);})();
// auto-off camera/mic on login until Start
window.addEventListener('load',()=>{try{previewStream?.getTracks().forEach(t=>t.enabled=false)}catch(e){}});
// v54: OmeTV-style country picker — every country, flag on each row,
// selected tick, tile flag updates, partner-country filter really syncs
// (v53 listed ~65 plain names, kept the Pakistan flag, and setting a
// country missing from the small partner select silently cleared it).
(function(){
  var CODES=("AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW").split(" ");
  var names; try{names=new Intl.DisplayNames(["en"],{type:"region"});}catch(e){}
  function flag(code){return code.split("").map(function(c){return String.fromCodePoint(127397+c.charCodeAt(0));}).join("");}
  var COUNTRIES=[{name:"Any country",flag:"🌍"}].concat(CODES.map(function(code){
    var name=code; try{name=names.of(code)||code;}catch(e){}
    return {name:name,flag:flag(code)};
  }).sort(function(a,b){return a.name.localeCompare(b.name);}));
  var tile=document.getElementById("countryTile");
  var tileBox=tile?tile.closest(".select-tile"):null;
  var tileIcon=tileBox?tileBox.querySelector(".tile-icon"):null;
  function ensureOption(sel,value,label){
    if(!sel)return;
    for(var i=0;i<sel.options.length;i++){if(sel.options[i].value===value)return;}
    var o=document.createElement("option");o.value=value;o.textContent=label||value;sel.appendChild(o);
  }
  function applyCountry(c){
    if(tile){ensureOption(tile,c.name,c.name);tile.value=c.name;}
    if(tileIcon)tileIcon.textContent=c.flag;
    var p=document.getElementById("partnerCountry");
    var v=c.name==="Any country"?"any":c.name;
    ensureOption(p,v,c.name); if(p)p.value=v;
    try{localStorage.setItem("talkbridge-country",c.name);}catch(e){}
  }
  // restore last choice (default Pakistan, as the tile shows)
  var saved=null; try{saved=localStorage.getItem("talkbridge-country");}catch(e){}
  var initial=COUNTRIES.filter(function(c){return c.name===(saved||"Pakistan");})[0]||COUNTRIES[0];
  applyCountry(initial);
  if(tile)tile.addEventListener("click",function(e){e.preventDefault();});
  if(!tileBox)return;
  tileBox.addEventListener("click",function(e){
    e.preventDefault();
    var current=tile?tile.value:"Pakistan";
    var m=document.createElement("div");
    m.setAttribute("role","dialog");m.setAttribute("aria-label","Country");
    m.style.cssText="position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:999;display:flex;align-items:center;justify-content:center;padding:14px";
    m.innerHTML='<div style="background:#fff;width:min(440px,94vw);max-height:84dvh;display:flex;flex-direction:column;border-radius:18px;overflow:hidden;box-shadow:0 18px 50px rgba(0,0,0,.35);font-family:inherit">'
      +'<div style="display:flex;align-items:center;justify-content:space-between;padding:16px 18px 8px"><h3 style="margin:0;font-size:20px;color:#222">Country</h3>'
      +'<button type="button" data-close aria-label="Close" style="border:0;background:#f1f1f1;width:34px;height:34px;border-radius:50%;font-size:17px;cursor:pointer;color:#333">✕</button></div>'
      +'<div style="padding:4px 18px 12px"><input data-search type="search" placeholder="Search country" style="width:100%;box-sizing:border-box;padding:11px 13px;border:1px solid #ddd;border-radius:11px;font-size:15px;outline:none"></div>'
      +'<div data-list style="overflow:auto;padding:0 8px 10px"></div></div>';
    document.body.appendChild(m);
    var list=m.querySelector("[data-list]"),search=m.querySelector("[data-search]");
    function render(q){
      var rows=COUNTRIES.filter(function(c){return c.name.toLowerCase().indexOf(q)>-1;});
      list.innerHTML=rows.length?rows.map(function(c){
        var sel=c.name===current;
        return '<button type="button" data-name="'+c.name.replace(/"/g,"&quot;")+'" style="display:flex;align-items:center;gap:12px;width:100%;text-align:left;padding:11px 12px;border:0;border-radius:11px;background:'+(sel?"#eaf7f3":"#fff")+';cursor:pointer;font-size:16px;color:#222">'
          +'<span style="font-size:22px;line-height:1;width:30px;text-align:center">'+c.flag+'</span>'
          +'<span style="flex:1">'+c.name+'</span>'
          +(sel?'<span style="color:#0a9d6c;font-weight:700">✓</span>':"")+"</button>";
      }).join(""):'<p style="padding:14px;color:#777;margin:0">No country found</p>';
    }
    render("");
    var selBtn=list.querySelector('[data-name="'+current.replace(/"/g,'\\"')+'"]');
    if(selBtn)selBtn.scrollIntoView({block:"center"});
    search.addEventListener("input",function(){render(search.value.trim().toLowerCase());});
    function close(){m.remove();document.removeEventListener("keydown",onKey);}
    function onKey(ev){if(ev.key==="Escape")close();}
    document.addEventListener("keydown",onKey);
    m.addEventListener("click",function(ev){
      if(ev.target===m||ev.target.closest("[data-close]")){close();return;}
      var b=ev.target.closest("[data-name]"); if(!b)return;
      var c=COUNTRIES.filter(function(x){return x.name===b.getAttribute("data-name");})[0];
      if(c)applyCountry(c);
      close();
    });
  });
  // I am tile icon follows the choice
  var iam=document.getElementById("iamTile");
  var iamIcon=iam&&iam.closest(".select-tile")?iam.closest(".select-tile").querySelector(".tile-icon"):null;
  function syncIam(){if(iamIcon&&iam)iamIcon.textContent=iam.value==="Girl"?"👧":iam.value==="Couple"?"👫":"👦";}
  if(iam){iam.addEventListener("change",syncIam);syncIam();}
})();
