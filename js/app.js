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
        localPhase2Cleanup();
        localPhase3Cleanup();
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
    ensurePublicProfile().catch(() => {});
    startOwnProfileListener();
    ensureWallet().then(() => startWalletListener()).catch(() => startWalletListener());
    startWeeklyGiftBoard();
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

  // ===== v87 Phase 1: Voice Rooms (party-room model, Guppa original) =====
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
  let currentTab = "video";
  function currentTabName() { return currentTab; }
  function showTab(which) {
    currentTab = which;
    videoTabEls().forEach(el => el.classList.toggle("hidden", which !== "video"));
    show(vEls.voiceSection, which === "voice");
    const momentsSection = $("momentsSection"), profileSection = $("profileSection");
    if (momentsSection) show(momentsSection, which === "moments");
    if (profileSection) show(profileSection, which === "profile");
    [["tabVideoBtn", "video"], ["tabVoiceBtn", "voice"],
     ["tabMomentsBtn", "moments"], ["tabProfileBtn", "profile"]].forEach(([id, name]) => {
      const btn = $(id);
      if (!btn) return;
      btn.classList.toggle("active", which === name);
      btn.setAttribute("aria-selected", String(which === name));
    });
    if (which === "voice" && user && db) { startVoiceRoomList(); startWeeklyGiftBoard(); }
    if (which === "moments" && user && db) startMomentsFeed();
  }
  if (vEls.tabVideoBtn) vEls.tabVideoBtn.onclick = () => showTab("video");
  if (vEls.tabVoiceBtn) vEls.tabVoiceBtn.onclick = () => showTab("voice");
  if ($("tabMomentsBtn")) $("tabMomentsBtn").onclick = () => showTab("moments");
  if ($("tabProfileBtn")) $("tabProfileBtn").onclick = () => showOwnProfile();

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
      const cover = document.createElement("div"); cover.className = "voice-room-cover";
      const topicEmoji = { "Urdu Gupshup": "💬", "English Practice": "🗣️", "Singing": "🎤", "Quiz": "🧠" };
      const coverEmoji = document.createElement("span"); coverEmoji.className = "voice-room-cover-emoji";
      if (topicEmoji[data.topic]) coverEmoji.textContent = topicEmoji[data.topic];
      else coverEmoji.innerHTML = '<svg class="ico cover-mic-svg" aria-hidden="true"><use href="#i-mic"></use></svg>';
      const livePill = document.createElement("span"); livePill.className = "voice-room-live";
      livePill.innerHTML = '<span class="live-dot" aria-hidden="true"></span>LIVE';
      cover.appendChild(coverEmoji); cover.appendChild(livePill);
      const h = document.createElement("h4"); h.textContent = data.title || "Voice room";
      const meta = document.createElement("p"); meta.className = "voice-room-meta";
      [data.topic || "General", data.language || "Urdu"].forEach(t => {
        const pill = document.createElement("span"); pill.className = "voice-pill"; pill.textContent = t;
        meta.appendChild(pill);
      });
      const line = document.createElement("span"); line.className = "voice-room-host";
      const n = Math.max(0, Number(data.listeners) || 0);
      line.textContent = "Host: ";
      const hostBtn = document.createElement("button");
      hostBtn.type = "button"; hostBtn.className = "moment-author";
      hostBtn.textContent = data.hostName || "Host";
      hostBtn.onclick = () => openProfile(data.hostUid, "voice");
      line.appendChild(hostBtn);
      meta.appendChild(line);
      const listeners = document.createElement("span"); listeners.className = "voice-pill voice-room-listeners";
      listeners.textContent = "👥 " + n + (n === 1 ? " person" : " people") + " in room";
      meta.appendChild(listeners);
      const join = document.createElement("button");
      join.type = "button"; join.className = "btn primary voice-join-btn";
      join.textContent = id === voiceRoomId ? "You are in this room" : "Join room";
      join.disabled = voiceJoining || id === voiceRoomId;
      join.onclick = () => joinVoiceRoom(id).catch(e => setVoiceStatus("Join error: " + e.message));
      card.appendChild(cover); card.appendChild(h); card.appendChild(meta); card.appendChild(join);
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
      subscribeRoomGifts(roomId);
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
    cleanupRoomGifts();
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
    try {
      // v88: same transaction as profile follow, keeps counts in sync.
      voiceFollowingHost = await toggleFollow(voiceRoomData.hostUid, voiceRoomData.hostName || "Host");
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
    const gp = document.getElementById("giftPanel");
    if (gp && !gp.classList.contains("hidden")) renderGiftPanelOptions();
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

  // ===== v88 Phase 2: Profiles + Moments =====
  // Public profile lives in publicProfiles/{uid} (no email ever). Follow counts
  // and like/comment counts are client-maintained transactions, beta-grade:
  // rules only allow +-1 count changes, but a modified client could repeat
  // them. Move counts server-side before public launch or payments.
  const pEls = {
    tabMomentsBtn: $("tabMomentsBtn"), tabProfileBtn: $("tabProfileBtn"),
    momentsSection: $("momentsSection"), momentsStatus: $("momentsStatus"),
    momentText: $("momentText"), momentImage: $("momentImage"),
    momentPostBtn: $("momentPostBtn"), momentsFeed: $("momentsFeed"),
    profileSection: $("profileSection"), profileBackBtn: $("profileBackBtn"),
    profileHeading: $("profileHeading"), profileStatus: $("profileStatus"),
    profileAvatar: $("profileAvatar"), profileName: $("profileName"),
    profileVerified: $("profileVerified"), profileMeta: $("profileMeta"),
    profileBio: $("profileBio"), profileFollowers: $("profileFollowers"),
    profileFollowing: $("profileFollowing"), profileGifts: $("profileGifts"),
    profileFollowBtn: $("profileFollowBtn"), profileEditCard: $("profileEditCard"),
    pfName: $("pfName"), pfCountry: $("pfCountry"), pfLanguage: $("pfLanguage"),
    pfBio: $("pfBio"), pfPhoto: $("pfPhoto"), pfSaveBtn: $("pfSaveBtn"),
    profileMomentsTitle: $("profileMomentsTitle"), profileMoments: $("profileMoments"),
    vrHostProfileBtn: $("vrHostProfileBtn")
  };
  let myPublicProfile = null, ownProfileUnsub = null, profileFormDirty = false;
  let viewingUid = null, viewingProfile = null, viewingFollowing = false, profileReturnTab = "video";
  let momentsUnsub = null, momentsDocs = [];
  const expandedMoments = new Set(), commentUnsubs = new Map(), likedMoments = new Set();

  function setMomentsStatus(t) { if (pEls.momentsStatus) pEls.momentsStatus.textContent = t || ""; }
  function setProfileStatus(t) { if (pEls.profileStatus) pEls.profileStatus.textContent = t || ""; }
  function validHttpsUrl(v) {
    const s = String(v || "").trim();
    if (!s) return "";
    try { const u = new URL(s); return u.protocol === "https:" ? s.slice(0, 500) : null; }
    catch (_) { return null; }
  }
  // Public name never comes from the email address.
  function publicDisplayName() {
    return (myPublicProfile && myPublicProfile.displayName) ||
      (user && user.displayName) || "Guppa user";
  }
  function publicPhotoURL() {
    return validHttpsUrl(myPublicProfile && myPublicProfile.photoURL) ||
      validHttpsUrl(user && user.photoURL) || "";
  }
  function avatarInto(el, name, photoURL) {
    el.textContent = "";
    const url = validHttpsUrl(photoURL);
    if (url) {
      const img = document.createElement("img");
      img.alt = "";
      img.onerror = () => { el.textContent = (name || "?").trim().charAt(0).toUpperCase() || "?"; };
      img.src = url;
      el.appendChild(img);
    } else {
      el.textContent = (name || "?").trim().charAt(0).toUpperCase() || "?";
    }
  }
  function timeText(ts) {
    if (ts && ts.toDate) return ts.toDate().toLocaleString();
    return "just now";
  }

  // --- Public profile: create on sign-in if missing, never overwrite edits ---
  async function ensurePublicProfile() {
    if (!user || !db) return;
    const ref = db.collection("publicProfiles").doc(user.uid);
    const snap = await ref.get();
    if (!snap.exists) {
      await ref.set({
        uid: user.uid,
        displayName: (user.displayName || "Guppa user").slice(0, 40),
        photoURL: validHttpsUrl(user.photoURL) || "",
        country: (els.country && els.country.value) || "Pakistan",
        language: "Urdu", bio: "",
        followersCount: 0, followingCount: 0, giftsReceived: 0,
        verifiedHost: false,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      });
      return;
    }
    // Fill only missing display fields; edited fields/counts/verified untouched.
    const d = snap.data() || {}, fill = {};
    if (d.displayName === undefined) fill.displayName = (user.displayName || "Guppa user").slice(0, 40);
    if (d.photoURL === undefined) fill.photoURL = validHttpsUrl(user.photoURL) || "";
    if (d.country === undefined) fill.country = (els.country && els.country.value) || "Pakistan";
    if (d.language === undefined) fill.language = "Urdu";
    if (d.bio === undefined) fill.bio = "";
    if (Object.keys(fill).length) {
      fill.updatedAt = firebase.firestore.FieldValue.serverTimestamp();
      await ref.update(fill).catch(() => {});
    }
  }
  function startOwnProfileListener() {
    if (!db || !user || ownProfileUnsub) return;
    ownProfileUnsub = db.collection("publicProfiles").doc(user.uid).onSnapshot((snap) => {
      myPublicProfile = snap.exists ? (snap.data() || {}) : null;
      if (viewingUid === user.uid) renderProfileCard(myPublicProfile, true);
      if (!profileFormDirty && myPublicProfile) fillProfileForm(myPublicProfile);
    }, () => {});
  }
  function fillProfileForm(d) {
    pEls.pfName.value = d.displayName || "";
    if (d.country) pEls.pfCountry.value = d.country;
    if (d.language) pEls.pfLanguage.value = d.language;
    pEls.pfBio.value = d.bio || "";
    pEls.pfPhoto.value = d.photoURL || "";
  }
  ["pfName", "pfCountry", "pfLanguage", "pfBio", "pfPhoto"].forEach(id => {
    if (pEls[id]) pEls[id].addEventListener("input", () => { profileFormDirty = true; });
  });
  if (pEls.pfSaveBtn) pEls.pfSaveBtn.onclick = async () => {
    if (!user || !db) return;
    const name = pEls.pfName.value.trim().slice(0, 40);
    if (!name) { setProfileStatus("Display name cannot be empty."); return; }
    const photo = validHttpsUrl(pEls.pfPhoto.value);
    if (photo === null) { setProfileStatus("Photo URL must start with https://"); return; }
    const fields = {
      displayName: name, country: pEls.pfCountry.value, language: pEls.pfLanguage.value,
      bio: pEls.pfBio.value.trim().slice(0, 160), photoURL: photo,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    pEls.pfSaveBtn.disabled = true;
    try {
      await db.collection("publicProfiles").doc(user.uid).update(fields);
      await db.collection("profiles").doc(user.uid).set({
        displayName: name, country: fields.country, language: fields.language,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      }, { merge: true }).catch(() => {});
      profileFormDirty = false;
      setProfileStatus("Profile saved.");
    } catch (e) { setProfileStatus("Save error: " + e.message); }
    finally { pEls.pfSaveBtn.disabled = false; }
  };

  // --- Profile view (own via tab, other via host/author tap) ---
  function renderProfileCard(d, isOwn) {
    d = d || {};
    const name = d.displayName || "Guppa user";
    avatarInto(pEls.profileAvatar, name, d.photoURL);
    pEls.profileName.textContent = name;
    show(pEls.profileVerified, d.verifiedHost === true);
    pEls.profileMeta.textContent = [d.country || "", d.language || ""].filter(Boolean).join(" · ");
    pEls.profileBio.textContent = d.bio || "";
    pEls.profileFollowers.textContent = String(Math.max(0, Number(d.followersCount) || 0));
    pEls.profileFollowing.textContent = String(Math.max(0, Number(d.followingCount) || 0));
    pEls.profileGifts.textContent = String(Math.max(0, Number(d.giftsReceived) || 0));
    pEls.profileHeading.textContent = isOwn ? "My Profile" : "Profile";
    pEls.profileMomentsTitle.textContent = isOwn ? "My moments" : name + "'s moments";
    show(pEls.profileEditCard, isOwn);
    const wc = document.getElementById("walletCard");
    if (wc) show(wc, isOwn);
    show(pEls.profileFollowBtn, !isOwn);
    if (!isOwn) pEls.profileFollowBtn.textContent = viewingFollowing ? "Following ✓" : "Follow";
  }
  async function loadProfileMoments(uid) {
    const box = pEls.profileMoments;
    box.textContent = "";
    try {
      // where-only query (no composite index needed); sorted here by time.
      const snap = await db.collection("moments").where("authorUid", "==", uid).limit(50).get();
      const docs = snap.docs.map(doc => ({ id: doc.id, data: doc.data() || {} }))
        .sort((a, b) => {
          const ta = a.data.createdAt && a.data.createdAt.toMillis ? a.data.createdAt.toMillis() : 0;
          const tb = b.data.createdAt && b.data.createdAt.toMillis ? b.data.createdAt.toMillis() : 0;
          return tb - ta;
        }).slice(0, 20);
      if (viewingUid !== uid) return; // user already moved on
      const mc = document.getElementById("profileMomentsCount");
      if (mc) mc.textContent = String(docs.length) + (docs.length >= 20 ? "+" : "");
      if (!docs.length) {
        const empty = document.createElement("div");
        empty.className = "voice-empty";
        empty.textContent = "No moments yet.";
        box.appendChild(empty);
        return;
      }
      docs.forEach(({ id, data }) => box.appendChild(momentCard(id, data)));
    } catch (e) { setProfileStatus("Moments error: " + e.message); }
  }
  async function openProfile(uid, returnTab) {
    if (!uid || !user || !db) return;
    if (returnTab) profileReturnTab = returnTab;
    viewingUid = uid;
    const isOwn = uid === user.uid;
    show(pEls.profileBackBtn, !isOwn || !!returnTab);
    showTab("profile");
    setProfileStatus("");
    if (isOwn) {
      viewingProfile = myPublicProfile;
      renderProfileCard(myPublicProfile, true);
      if (myPublicProfile && !profileFormDirty) fillProfileForm(myPublicProfile);
    } else {
      viewingFollowing = false;
      renderProfileCard({ displayName: "Loading…" }, false);
      try {
        const [snap, followSnap] = await Promise.all([
          db.collection("publicProfiles").doc(uid).get(),
          db.collection("follows").doc(user.uid).collection("following").doc(uid).get()
        ]);
        if (viewingUid !== uid) return;
        viewingProfile = snap.exists ? (snap.data() || {}) : { displayName: "Guppa user" };
        viewingFollowing = followSnap.exists;
        renderProfileCard(viewingProfile, false);
      } catch (e) { setProfileStatus("Profile error: " + e.message); }
    }
    loadProfileMoments(uid);
  }
  function showOwnProfile() {
    profileReturnTab = "video";
    show(pEls.profileBackBtn, false);
    if (user) openProfile(user.uid, null).then(() => show(pEls.profileBackBtn, false));
    else showTab("profile");
  }
  if (pEls.profileBackBtn) pEls.profileBackBtn.onclick = () => showTab(profileReturnTab || "video");
  if (pEls.vrHostProfileBtn) pEls.vrHostProfileBtn.onclick = () => {
    if (voiceRoomData && voiceRoomData.hostUid) openProfile(voiceRoomData.hostUid, "voice");
  };

  // --- Follow/unfollow with counts (one transaction, floor 0) ---
  // Returns the new following state. Used by voice-room and profile buttons.
  async function toggleFollow(targetUid, targetName) {
    if (!user || !db || !targetUid || targetUid === user.uid) return false;
    const followRef = db.collection("follows").doc(user.uid).collection("following").doc(targetUid);
    const targetRef = db.collection("publicProfiles").doc(targetUid);
    const myRef = db.collection("publicProfiles").doc(user.uid);
    return db.runTransaction(async (tx) => {
      const [followSnap, targetSnap, mySnap] = await Promise.all([
        tx.get(followRef), tx.get(targetRef), tx.get(myRef)
      ]);
      const delta = followSnap.exists ? -1 : 1;
      if (followSnap.exists) tx.delete(followRef);
      else tx.set(followRef, {
        hostUid: targetUid, hostName: targetName || "Host",
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
      });
      if (targetSnap.exists) {
        const n = Math.max(0, (Number(targetSnap.data().followersCount) || 0) + delta);
        tx.update(targetRef, { followersCount: n });
      }
      if (mySnap.exists) {
        const n = Math.max(0, (Number(mySnap.data().followingCount) || 0) + delta);
        tx.update(myRef, { followingCount: n });
      }
      return delta > 0;
    });
  }
  if (pEls.profileFollowBtn) pEls.profileFollowBtn.onclick = async () => {
    if (!viewingUid || viewingUid === (user && user.uid)) return;
    pEls.profileFollowBtn.disabled = true;
    try {
      viewingFollowing = await toggleFollow(viewingUid,
        (viewingProfile && viewingProfile.displayName) || "Guppa user");
      // Keep the voice-room button in sync when this is the current host.
      if (voiceRoomData && voiceRoomData.hostUid === viewingUid) {
        voiceFollowingHost = viewingFollowing; renderFollowBtn();
      }
      const snap = await db.collection("publicProfiles").doc(viewingUid).get();
      if (snap.exists) { viewingProfile = snap.data() || {}; }
      renderProfileCard(viewingProfile, false);
    } catch (e) { setProfileStatus("Follow error: " + e.message); }
    finally { pEls.profileFollowBtn.disabled = false; }
  };

  // --- Moments feed ---
  function startMomentsFeed() {
    if (!db || !user || momentsUnsub) return;
    momentsUnsub = db.collection("moments").orderBy("createdAt", "desc").limit(30)
      .onSnapshot((snap) => {
        momentsDocs = snap.docs.map(doc => ({ id: doc.id, data: doc.data() || {} }));
        renderMomentsFeed();
      }, (e) => setMomentsStatus("Moments error: " + e.message));
  }
  function renderMomentsFeed() {
    const feed = pEls.momentsFeed;
    if (!feed) return;
    feed.textContent = "";
    if (!momentsDocs.length) {
      const empty = document.createElement("div");
      empty.className = "voice-empty";
      empty.textContent = "No moments yet. Post the first moment.";
      feed.appendChild(empty);
      return;
    }
    momentsDocs.forEach(({ id, data }) => feed.appendChild(momentCard(id, data)));
  }
  function momentCard(id, data) {
    const card = document.createElement("div"); card.className = "moment-card";
    const head = document.createElement("div"); head.className = "moment-head";
    const avatar = document.createElement("div"); avatar.className = "moment-avatar";
    avatarInto(avatar, data.authorName, data.authorPhotoURL);
    const who = document.createElement("div");
    const authorBtn = document.createElement("button");
    authorBtn.type = "button"; authorBtn.className = "moment-author";
    authorBtn.textContent = data.authorName || "Guppa user";
    authorBtn.onclick = () => openProfile(data.authorUid, currentTabName());
    const time = document.createElement("div"); time.className = "moment-time";
    time.textContent = timeText(data.createdAt);
    who.appendChild(authorBtn); who.appendChild(time);
    head.appendChild(avatar); head.appendChild(who);
    card.appendChild(head);

    const text = document.createElement("p"); text.className = "moment-text";
    text.textContent = data.text || "";
    card.appendChild(text);

    const imgUrl = validHttpsUrl(data.imageURL);
    if (imgUrl) {
      const img = document.createElement("img");
      img.className = "moment-img"; img.alt = "Moment image"; img.loading = "lazy";
      img.onerror = () => img.remove();
      img.src = imgUrl;
      card.appendChild(img);
    }

    const actions = document.createElement("div"); actions.className = "moment-actions";
    const likeBtn = document.createElement("button");
    likeBtn.type = "button"; likeBtn.className = "btn" + (likedMoments.has(id) ? " liked" : "");
    const likeCount = Math.max(0, Number(data.likeCount) || 0);
    likeBtn.textContent = "♥ Like (" + likeCount + ")";
    likeBtn.onclick = () => toggleMomentLike(id, likeBtn).catch(e => setMomentsStatus("Like error: " + e.message));
    const commentBtn = document.createElement("button");
    commentBtn.type = "button"; commentBtn.className = "btn";
    commentBtn.textContent = "Comments (" + Math.max(0, Number(data.commentCount) || 0) + ")";
    actions.appendChild(likeBtn); actions.appendChild(commentBtn);
    if (user && data.authorUid === user.uid) {
      const delBtn = document.createElement("button");
      delBtn.type = "button"; delBtn.className = "btn danger"; delBtn.textContent = "Delete";
      delBtn.onclick = async () => {
        if (!confirm("Delete this moment?")) return;
        try {
          await db.collection("moments").doc(id).delete();
          expandedMoments.delete(id);
          if (viewingUid === user.uid) loadProfileMoments(user.uid);
        } catch (e) { setMomentsStatus("Delete error: " + e.message); }
      };
      actions.appendChild(delBtn);
    }
    card.appendChild(actions);

    const commentsBox = document.createElement("div");
    commentsBox.className = "moment-comments" + (expandedMoments.has(id) ? "" : " hidden");
    card.appendChild(commentsBox);
    commentBtn.onclick = () => {
      const open = commentsBox.classList.contains("hidden");
      commentsBox.classList.toggle("hidden", !open);
      if (open) { expandedMoments.add(id); subscribeMomentComments(id, commentsBox); }
      else expandedMoments.delete(id);
    };
    if (expandedMoments.has(id)) subscribeMomentComments(id, commentsBox); // keyed per container below
    // Reflect my like state (one small read per card, beta scale).
    if (user && !likedMoments.has(id)) {
      db.collection("moments").doc(id).collection("likes").doc(user.uid).get()
        .then(s => { if (s.exists) { likedMoments.add(id); likeBtn.classList.add("liked"); } })
        .catch(() => {});
    }
    return card;
  }
  async function toggleMomentLike(id, btn) {
    if (!user || !db) return;
    const momentRef = db.collection("moments").doc(id);
    const likeRef = momentRef.collection("likes").doc(user.uid);
    const liked = await db.runTransaction(async (tx) => {
      const [likeSnap, momentSnap] = await Promise.all([tx.get(likeRef), tx.get(momentRef)]);
      if (!momentSnap.exists) return false;
      const count = Math.max(0, Number(momentSnap.data().likeCount) || 0);
      if (likeSnap.exists) {
        tx.delete(likeRef);
        tx.update(momentRef, { likeCount: Math.max(0, count - 1) });
        return false;
      }
      tx.set(likeRef, { uid: user.uid, createdAt: firebase.firestore.FieldValue.serverTimestamp() });
      tx.update(momentRef, { likeCount: count + 1 });
      return true;
    });
    if (liked) likedMoments.add(id); else likedMoments.delete(id);
    if (btn) btn.classList.toggle("liked", liked);
  }
  function subscribeMomentComments(id, box) {
    // Same moment can show in feed and profile at once: key by container.
    const key = id + (box.closest && box.closest("#profileMoments") ? "#profile" : "#feed");
    if (commentUnsubs.has(key)) commentUnsubs.get(key)();
    const unsub = db.collection("moments").doc(id).collection("comments")
      .orderBy("createdAt", "asc").limitToLast(20)
      .onSnapshot((snap) => {
        box.textContent = "";
        if (snap.empty) {
          const none = document.createElement("div");
          none.className = "moment-time"; none.textContent = "No comments yet.";
          box.appendChild(none);
        }
        snap.forEach((doc) => {
          const c = doc.data() || {};
          const div = document.createElement("div"); div.className = "moment-comment";
          const author = document.createElement("span"); author.className = "msg-author";
          author.textContent = c.authorName || "Guppa user";
          const body = document.createElement("span"); body.textContent = c.text || "";
          div.appendChild(author); div.appendChild(body);
          if (user && c.authorUid === user.uid) {
            const del = document.createElement("button");
            del.type = "button"; del.className = "moment-comment-del"; del.textContent = "Delete comment";
            del.onclick = () => deleteMomentComment(id, doc.id)
              .catch(e => setMomentsStatus("Comment delete error: " + e.message));
            div.appendChild(document.createElement("br")); div.appendChild(del);
          }
          box.appendChild(div);
        });
        const row = document.createElement("div"); row.className = "moment-comment-row";
        const input = document.createElement("input");
        input.type = "text"; input.maxLength = 300; input.placeholder = "Write a comment…";
        input.autocomplete = "off";
        const send = document.createElement("button");
        send.type = "button"; send.className = "btn primary"; send.textContent = "Send";
        const doSend = () => addMomentComment(id, input)
          .catch(e => setMomentsStatus("Comment error: " + e.message));
        send.onclick = doSend;
        input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); doSend(); } });
        row.appendChild(input); row.appendChild(send);
        box.appendChild(row);
      }, (e) => setMomentsStatus("Comments error: " + e.message));
    commentUnsubs.set(key, unsub);
  }
  async function addMomentComment(id, input) {
    const text = input.value.trim().slice(0, 300);
    if (!text || !user || !db) return;
    input.value = "";
    const momentRef = db.collection("moments").doc(id);
    const commentRef = momentRef.collection("comments").doc();
    const batch = db.batch();
    batch.set(commentRef, {
      authorUid: user.uid, authorName: publicDisplayName().slice(0, 40), text,
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    });
    batch.update(momentRef, { commentCount: firebase.firestore.FieldValue.increment(1) });
    await batch.commit();
  }
  async function deleteMomentComment(id, commentId) {
    const momentRef = db.collection("moments").doc(id);
    await db.runTransaction(async (tx) => {
      const momentSnap = await tx.get(momentRef);
      tx.delete(momentRef.collection("comments").doc(commentId));
      if (momentSnap.exists) {
        const count = Math.max(0, Number(momentSnap.data().commentCount) || 0);
        tx.update(momentRef, { commentCount: Math.max(0, count - 1) });
      }
    });
  }
  if (pEls.momentPostBtn) pEls.momentPostBtn.onclick = async () => {
    if (!user || !db) { setMomentsStatus("Sign in first."); return; }
    const text = pEls.momentText.value.trim().slice(0, 500);
    if (!text) { setMomentsStatus("Write something first."); return; }
    const imageURL = validHttpsUrl(pEls.momentImage.value);
    if (imageURL === null) { setMomentsStatus("Image URL must start with https://"); return; }
    pEls.momentPostBtn.disabled = true;
    try {
      await db.collection("moments").add({
        authorUid: user.uid, authorName: publicDisplayName().slice(0, 40),
        authorPhotoURL: publicPhotoURL(), text, imageURL,
        likeCount: 0, commentCount: 0,
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
      });
      pEls.momentText.value = ""; pEls.momentImage.value = "";
      setMomentsStatus("Moment posted.");
    } catch (e) { setMomentsStatus("Post error: " + e.message); }
    finally { pEls.momentPostBtn.disabled = false; }
  };

  // ===== v89 Phase 3A: Free-coin gifts (test coins only, NO real money) =====
  // FREE test coins only. There is no buy flow; packs are disabled "Coming
  // soon". Balances are client-maintained Firestore transactions, beta-grade
  // and NOT safe for real money: rules restrict each write to catalog-shaped
  // deltas, but a modified client could repeat legal-shaped writes. A server
  // ledger (worker/Cloud Functions) is required before any paid coins (3B).
  // Test Diamonds have no cash value and cannot be withdrawn.
  const GIFTS = [
    { id: "rose", name: "Rose", emoji: "🌹", coins: 10 },
    { id: "chai", name: "Chai", emoji: "☕", coins: 20 },
    { id: "heart", name: "Heart", emoji: "❤️", coins: 50 },
    { id: "mic-star", name: "Mic Star", emoji: "⭐", coins: 100 },
    { id: "crown", name: "Crown", emoji: "👑", coins: 500 },
    { id: "bridge-trophy", name: "Bridge Trophy", emoji: "🏆", coins: 1000 }
  ];
  const gEls = {
    walletBar: $("walletBar"), walletPillCoins: $("walletPillCoins"),
    walletPillDiamonds: $("walletPillDiamonds"), walletCard: $("walletCard"),
    walletCoins: $("walletCoins"), walletDiamonds: $("walletDiamonds"),
    walletTotalGifted: $("walletTotalGifted"), walletTotalReceived: $("walletTotalReceived"),
    walletCheckinBtn: $("walletCheckinBtn"), walletStatus: $("walletStatus"),
    walletHistory: $("walletHistory"), weeklyGiftBoard: $("weeklyGiftBoard"),
    vrGiftBtn: $("vrGiftBtn"), giftPanel: $("giftPanel"),
    giftReceiver: $("giftReceiver"), giftGrid: $("giftGrid"),
    giftConfirmText: $("giftConfirmText"), giftSendBtn: $("giftSendBtn"),
    giftCancelBtn: $("giftCancelBtn"), giftAnimation: $("giftAnimation"),
    giftAnimationEmoji: $("giftAnimationEmoji"), giftAnimationText: $("giftAnimationText"),
    roomGiftBoard: $("roomGiftBoard"), vrGiftFeed: $("vrGiftFeed")
  };
  let myWallet = null, walletUnsub = null, ledgerUnsub = null;
  let weeklyGiftUnsub = null, roomGiftUnsub = null, roomGiftDocs = [];
  let giftSelectedId = "rose", giftSending = false, giftAnimTimer = null;
  let roomGiftFirstSnap = true;
  const seenGiftEventIds = new Set();

  function setWalletStatus(t) { if (gEls.walletStatus) gEls.walletStatus.textContent = t || ""; }
  function giftById(id) { return GIFTS.find(g => g.id === id) || GIFTS[0]; }
  function todayPKT() {
    try {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Karachi", year: "numeric", month: "2-digit", day: "2-digit"
      }).format(new Date());
    } catch (_) {
      const d = new Date();
      return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") +
        "-" + String(d.getDate()).padStart(2, "0");
    }
  }
  function startOfTodayPKTms() {
    const parts = todayPKT().split("-").map(Number);
    return Date.UTC(parts[0], parts[1] - 1, parts[2]) - 5 * 60 * 60 * 1000; // PKT = UTC+5
  }
  function eventMs(d) {
    const c = d && d.createdAt;
    if (c && c.toMillis) return c.toMillis();
    return 0;
  }

  // --- Wallet: create with 100 welcome free coins + ledger entry ---
  async function ensureWallet() {
    if (!user || !db) return;
    const ref = db.collection("wallets").doc(user.uid);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) return;
      tx.set(ref, {
        uid: user.uid, coins: 100, diamonds: 0, lastCheckinDate: "",
        totalGifted: 0, totalReceived: 0,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      });
      tx.set(ref.collection("ledger").doc("welcome"), {
        delta: 100, currency: "coins", reason: "welcome", giftId: "", otherUid: "",
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
      });
    });
  }
  function renderWallet() {
    const w = myWallet || {};
    const coins = Math.max(0, Number(w.coins) || 0);
    const diamonds = Math.max(0, Number(w.diamonds) || 0);
    if (gEls.walletPillCoins) gEls.walletPillCoins.innerHTML = '<svg class="ico coin-ico" aria-hidden="true"><use href="#i-coin"></use></svg> ' + coins + " free coins";
    if (gEls.walletPillDiamonds) gEls.walletPillDiamonds.innerHTML = '<svg class="ico diamond-ico" aria-hidden="true"><use href="#i-diamond"></use></svg> ' + diamonds + " test Diamonds";
    if (gEls.walletCoins) gEls.walletCoins.textContent = String(coins);
    if (gEls.walletDiamonds) gEls.walletDiamonds.textContent = String(diamonds);
    if (gEls.walletTotalGifted) gEls.walletTotalGifted.textContent =
      String(Math.max(0, Number(w.totalGifted) || 0));
    if (gEls.walletTotalReceived) gEls.walletTotalReceived.textContent =
      String(Math.max(0, Number(w.totalReceived) || 0));
    if (gEls.walletCheckinBtn) {
      const claimed = w.lastCheckinDate === todayPKT();
      gEls.walletCheckinBtn.disabled = claimed;
      gEls.walletCheckinBtn.textContent = claimed
        ? "Daily check-in claimed ✓" : "Daily check-in +5 free coins";
    }
    renderGiftConfirm();
  }
  function startWalletListener() {
    if (!db || !user || walletUnsub) return;
    walletUnsub = db.collection("wallets").doc(user.uid).onSnapshot((snap) => {
      myWallet = snap.exists ? (snap.data() || {}) : null;
      renderWallet();
    }, () => {});
    if (!ledgerUnsub) {
      ledgerUnsub = db.collection("wallets").doc(user.uid).collection("ledger")
        .orderBy("createdAt", "desc").limit(20)
        .onSnapshot((snap) => renderWalletHistory(snap), () => {});
    }
  }
  function ledgerReasonText(e) {
    if (e.reason === "welcome") return "Welcome free coins";
    if (e.reason === "daily-checkin") return "Daily check-in";
    if (e.reason === "gift-sent") return "Gift sent";
    if (e.reason === "gift-received") return "Gift received (test Diamonds)";
    return e.reason || "Transaction";
  }
  function renderWalletHistory(snap) {
    const box = gEls.walletHistory;
    if (!box) return;
    box.textContent = "";
    if (!snap || snap.empty) {
      const empty = document.createElement("div");
      empty.className = "voice-empty"; empty.textContent = "No transactions yet.";
      box.appendChild(empty); return;
    }
    snap.forEach((doc) => {
      const e = doc.data() || {};
      const row = document.createElement("div"); row.className = "wallet-history-row";
      const left = document.createElement("span");
      left.textContent = ledgerReasonText(e) + " · " + timeText(e.createdAt);
      const right = document.createElement("strong");
      const delta = Number(e.delta) || 0;
      right.innerHTML = (delta > 0 ? "+" : "") + delta + " " +
        (e.currency === "diamonds" ? '<svg class="ico diamond-ico" aria-hidden="true"><use href="#i-diamond"></use></svg> ' : '<svg class="ico coin-ico" aria-hidden="true"><use href="#i-coin"></use></svg> ');
      right.className = delta > 0 ? "wallet-plus" : "wallet-minus";
      row.appendChild(left); row.appendChild(right);
      box.appendChild(row);
    });
  }
  async function dailyCheckin() {
    if (!user || !db) return;
    const today = todayPKT();
    const ref = db.collection("wallets").doc(user.uid);
    if (gEls.walletCheckinBtn) gEls.walletCheckinBtn.disabled = true;
    try {
      const claimed = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) throw new Error("Wallet not ready. Reopen Guppa.");
        const w = snap.data() || {};
        if (w.lastCheckinDate === today) return false;
        tx.update(ref, {
          coins: (Number(w.coins) || 0) + 5, lastCheckinDate: today,
          updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        tx.set(ref.collection("ledger").doc("checkin_" + today), {
          delta: 5, currency: "coins", reason: "daily-checkin", giftId: "", otherUid: "",
          createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        return true;
      });
      setWalletStatus(claimed ? "+5 free coins added." : "Already claimed today.");
    } catch (e) { setWalletStatus("Check-in error: " + e.message); }
    renderWallet();
  }
  if (gEls.walletCheckinBtn) gEls.walletCheckinBtn.onclick = () => dailyCheckin();

  // --- Gift panel: receiver (host + seated, not self) + catalog + confirm ---
  function giftReceivers() {
    const data = voiceRoomData || {};
    const out = [], seen = new Set();
    const add = (uid, name, tag) => {
      if (!uid || !user || uid === user.uid || seen.has(uid)) return;
      seen.add(uid);
      out.push({ uid, name: (name || "User").slice(0, 40), tag });
    };
    add(data.hostUid, data.hostName || "Host", "Host");
    (Array.isArray(data.seats) ? data.seats : []).forEach(seat => {
      if (seat && seat.uid) add(seat.uid, seat.name || "Speaker", "Speaker");
    });
    return out;
  }
  function renderGiftPanelOptions() {
    if (!gEls.giftReceiver || !gEls.giftGrid) return;
    const receivers = giftReceivers();
    const keep = gEls.giftReceiver.value;
    gEls.giftReceiver.textContent = "";
    receivers.forEach(r => {
      const opt = document.createElement("option");
      opt.value = r.uid; opt.textContent = r.name + " (" + r.tag + ")";
      opt.setAttribute("data-name", r.name);
      gEls.giftReceiver.appendChild(opt);
    });
    if (receivers.some(r => r.uid === keep)) gEls.giftReceiver.value = keep;
    gEls.giftGrid.textContent = "";
    GIFTS.forEach(g => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "gift-choice" + (g.id === giftSelectedId ? " selected" : "");
      const emoji = document.createElement("span"); emoji.className = "gift-choice-emoji";
      emoji.textContent = g.emoji;
      const name = document.createElement("span"); name.className = "gift-choice-name"; name.textContent = g.name;
      const cost = document.createElement("small"); cost.className = "gift-choice-cost"; cost.innerHTML = '<svg class="ico coin-ico" aria-hidden="true"><use href="#i-coin"></use></svg> ' + g.coins + " free coins";
      btn.appendChild(emoji); btn.appendChild(name); btn.appendChild(cost);
      btn.onclick = () => { giftSelectedId = g.id; renderGiftPanelOptions(); };
      gEls.giftGrid.appendChild(btn);
    });
    renderGiftConfirm();
  }
  function selectedReceiver() {
    const uid = gEls.giftReceiver ? gEls.giftReceiver.value : "";
    return giftReceivers().find(r => r.uid === uid) || null;
  }
  function renderGiftConfirm() {
    if (!gEls.giftConfirmText || !gEls.giftPanel ||
        gEls.giftPanel.classList.contains("hidden")) return;
    const gift = giftById(giftSelectedId);
    const receiver = selectedReceiver();
    const coins = Math.max(0, Number(myWallet && myWallet.coins) || 0);
    if (!receiver) {
      gEls.giftConfirmText.textContent = "No one to gift yet — host/seated users only.";
    } else if (coins < gift.coins) {
      gEls.giftConfirmText.textContent = "Not enough free coins: " + gift.name +
        " costs " + gift.coins + ", your balance is " + coins + ".";
    } else {
      gEls.giftConfirmText.textContent = "Send " + gift.name + " " + gift.emoji +
        " (" + gift.coins + " free coins) to " + receiver.name +
        "? Balance after: " + (coins - gift.coins) + " free coins.";
    }
    if (gEls.giftSendBtn) {
      gEls.giftSendBtn.disabled = giftSending || !receiver || coins < gift.coins;
    }
  }
  if (gEls.vrGiftBtn) gEls.vrGiftBtn.onclick = () => {
    if (!voiceRoomId) { setRoomStatus("Join a room first."); return; }
    const open = gEls.giftPanel.classList.contains("hidden");
    show(gEls.giftPanel, open);
    if (open) renderGiftPanelOptions();
  };
  if (gEls.giftCancelBtn) gEls.giftCancelBtn.onclick = () => show(gEls.giftPanel, false);
  if (gEls.giftReceiver) gEls.giftReceiver.addEventListener("change", renderGiftConfirm);

  // --- Send gift: one transaction, idempotent giftId, no partial changes ---
  async function sendGift() {
    if (!user || !db || !voiceRoomId || giftSending) return;
    const gift = giftById(giftSelectedId);
    const receiver = selectedReceiver();
    if (!receiver) { setRoomStatus("Choose a receiver first."); return; }
    const diamonds = Math.floor(gift.coins * 0.4);
    const giftId = user.uid + "_" + Date.now() + "_" +
      Math.random().toString(36).slice(2, 10);
    const senderWalletRef = db.collection("wallets").doc(user.uid);
    const receiverWalletRef = db.collection("wallets").doc(receiver.uid);
    const receiverProfileRef = db.collection("publicProfiles").doc(receiver.uid);
    const eventRef = db.collection("giftEvents").doc(giftId);
    giftSending = true; renderGiftConfirm();
    try {
      await db.runTransaction(async (tx) => {
        const [senderSnap, receiverSnap, profileSnap, eventSnap] = await Promise.all([
          tx.get(senderWalletRef), tx.get(receiverWalletRef),
          tx.get(receiverProfileRef), tx.get(eventRef)
        ]);
        if (eventSnap.exists) return; // idempotent: already sent
        if (!senderSnap.exists) throw new Error("Your wallet is not ready. Reopen Guppa.");
        if (!receiverSnap.exists) throw new Error("Receiver wallet not ready — ask them to reopen Guppa.");
        if (!profileSnap.exists) throw new Error("Receiver profile not ready — ask them to reopen Guppa.");
        const sw = senderSnap.data() || {}, rw = receiverSnap.data() || {};
        const coins = Number(sw.coins) || 0;
        if (coins < gift.coins) throw new Error("Not enough free coins.");
        const now = firebase.firestore.FieldValue.serverTimestamp();
        tx.update(senderWalletRef, {
          coins: coins - gift.coins,
          totalGifted: (Number(sw.totalGifted) || 0) + gift.coins, updatedAt: now
        });
        tx.update(receiverWalletRef, {
          diamonds: (Number(rw.diamonds) || 0) + diamonds,
          totalReceived: (Number(rw.totalReceived) || 0) + gift.coins, updatedAt: now
        });
        tx.update(receiverProfileRef, {
          giftsReceived: (Number(profileSnap.data().giftsReceived) || 0) + gift.coins
        });
        tx.set(eventRef, {
          roomId: voiceRoomId, senderUid: user.uid,
          senderName: publicDisplayName().slice(0, 40),
          receiverUid: receiver.uid, receiverName: receiver.name,
          giftId: gift.id, giftName: gift.name, coins: gift.coins, diamonds,
          createdAt: now
        });
        tx.set(senderWalletRef.collection("ledger").doc(giftId), {
          delta: -gift.coins, currency: "coins", reason: "gift-sent",
          giftId, otherUid: receiver.uid, createdAt: now
        });
        tx.set(receiverWalletRef.collection("ledger").doc(giftId), {
          delta: diamonds, currency: "diamonds", reason: "gift-received",
          giftId, otherUid: user.uid, createdAt: now
        });
      });
      show(gEls.giftPanel, false);
      setRoomStatus(gift.name + " " + gift.emoji + " sent to " + receiver.name + ".");
    } catch (e) {
      setRoomStatus("Gift error: " + e.message);
    } finally {
      giftSending = false; renderGiftConfirm();
    }
  }
  if (gEls.giftSendBtn) gEls.giftSendBtn.onclick = () => sendGift();

  // --- Room gift feed + animation + room leaderboard (today) ---
  function giftEmoji(giftId) { return giftById(giftId).emoji; }
  function playGiftAnimation(e) {
    if (!gEls.giftAnimation) return;
    gEls.giftAnimationEmoji.textContent = giftEmoji(e.giftId);
    gEls.giftAnimationText.textContent = (e.senderName || "User") + " sent " +
      (e.giftName || "a gift") + " to " + (e.receiverName || "Host");
    show(gEls.giftAnimation, true);
    gEls.giftAnimation.classList.remove("play");
    void gEls.giftAnimation.offsetWidth; // restart CSS animation
    gEls.giftAnimation.classList.add("play");
    if (giftAnimTimer) clearTimeout(giftAnimTimer);
    giftAnimTimer = setTimeout(() => show(gEls.giftAnimation, false), 2600);
  }
  function renderRoomGiftFeed() {
    const feed = gEls.vrGiftFeed;
    if (!feed) return;
    feed.textContent = "";
    const latest = roomGiftDocs.slice()
      .sort((a, b) => eventMs(b.data) - eventMs(a.data)).slice(0, 20);
    latest.forEach(({ data }) => {
      const line = document.createElement("div"); line.className = "gift-feed-line";
      line.innerHTML = '<svg class="ico gift-ico" aria-hidden="true"><use href="#i-gift"></use></svg> ';
      line.appendChild(document.createTextNode((data.senderName || "User") + " sent " +
        (data.giftName || "a gift") + " " + giftEmoji(data.giftId) +
        " to " + (data.receiverName || "Host")));
      feed.appendChild(line);
    });
    feed.classList.toggle("hidden", !latest.length);
  }
  function renderBoard(box, rows, emptyText) {
    if (!box) return;
    box.textContent = "";
    if (!rows.length) {
      const empty = document.createElement("div");
      empty.className = "voice-empty"; empty.textContent = emptyText;
      box.appendChild(empty); return;
    }
    rows.forEach((r, i) => {
      const row = document.createElement("div");
      row.className = "gift-board-row" + (i < 3 ? " gift-board-top gift-board-rank-" + (i + 1) : "");
      const left = document.createElement("span"); left.className = "gift-board-who";
      const medal = document.createElement("span"); medal.className = "gift-board-medal";
      medal.textContent = ["🥇", "🥈", "🥉"][i] || String(i + 1) + ".";
      const bAvatar = document.createElement("span"); bAvatar.className = "gift-board-avatar";
      bAvatar.textContent = (r.name || "H").trim().charAt(0).toUpperCase() || "H";
      const bName = document.createElement("span"); bName.className = "gift-board-name";
      bName.textContent = r.name;
      left.appendChild(medal); left.appendChild(bAvatar); left.appendChild(bName);
      const right = document.createElement("strong");
      right.innerHTML = '<svg class="ico gift-ico" aria-hidden="true"><use href="#i-gift"></use></svg> ' + r.coins + " free coins";
      row.appendChild(left); row.appendChild(right);
      box.appendChild(row);
    });
  }
  function aggregateReceivers(docs) {
    const byUid = new Map();
    docs.forEach(({ data }) => {
      if (!data.receiverUid) return;
      const cur = byUid.get(data.receiverUid) ||
        { name: data.receiverName || "Host", coins: 0 };
      cur.name = data.receiverName || cur.name;
      cur.coins += Number(data.coins) || 0;
      byUid.set(data.receiverUid, cur);
    });
    return Array.from(byUid.values()).sort((a, b) => b.coins - a.coins).slice(0, 5);
  }
  function renderRoomGiftBoard() {
    const start = startOfTodayPKTms();
    const today = roomGiftDocs.filter(({ data }) => eventMs(data) >= start);
    renderBoard(gEls.roomGiftBoard, aggregateReceivers(today),
      "No gifts in this room today yet.");
  }
  function subscribeRoomGifts(roomId) {
    cleanupRoomGifts();
    roomGiftDocs = []; roomGiftFirstSnap = true; seenGiftEventIds.clear();
    renderRoomGiftFeed(); renderRoomGiftBoard();
    // where-only query (no composite index); sorted/filtered here.
    roomGiftUnsub = db.collection("giftEvents").where("roomId", "==", roomId).limit(100)
      .onSnapshot((snap) => {
        roomGiftDocs = snap.docs.map(doc => ({ id: doc.id, data: doc.data() || {} }));
        renderRoomGiftFeed(); renderRoomGiftBoard();
        if (roomGiftFirstSnap) {
          // Do not replay animation for gifts sent before joining.
          roomGiftDocs.forEach(({ id }) => seenGiftEventIds.add(id));
          roomGiftFirstSnap = false;
          return;
        }
        snap.docChanges().forEach((change) => {
          if (change.type !== "added" || seenGiftEventIds.has(change.doc.id)) return;
          seenGiftEventIds.add(change.doc.id);
          playGiftAnimation(change.doc.data() || {});
        });
      }, (e) => setRoomStatus("Gift feed error: " + e.message));
  }
  function cleanupRoomGifts() {
    if (roomGiftUnsub) { roomGiftUnsub(); roomGiftUnsub = null; }
    if (giftAnimTimer) { clearTimeout(giftAnimTimer); giftAnimTimer = null; }
    if (gEls.giftAnimation) show(gEls.giftAnimation, false);
    if (gEls.giftPanel) show(gEls.giftPanel, false);
    roomGiftDocs = [];
  }

  // --- Weekly top hosts (last 7 days, real gifts only) ---
  function startWeeklyGiftBoard() {
    if (!db || !user || weeklyGiftUnsub) return;
    const since = firebase.firestore.Timestamp.fromMillis(
      Date.now() - 7 * 24 * 60 * 60 * 1000);
    weeklyGiftUnsub = db.collection("giftEvents")
      .where("createdAt", ">=", since).orderBy("createdAt", "desc").limit(300)
      .onSnapshot((snap) => {
        const docs = snap.docs.map(doc => ({ id: doc.id, data: doc.data() || {} }));
        renderBoard(gEls.weeklyGiftBoard, aggregateReceivers(docs),
          "No gifts yet this week.");
      }, () => {
        renderBoard(gEls.weeklyGiftBoard, [], "No gifts yet this week.");
      });
  }

  function localPhase3Cleanup() {
    cleanupRoomGifts();
    if (walletUnsub) { walletUnsub(); walletUnsub = null; }
    if (ledgerUnsub) { ledgerUnsub(); ledgerUnsub = null; }
    if (weeklyGiftUnsub) { weeklyGiftUnsub(); weeklyGiftUnsub = null; }
    myWallet = null; seenGiftEventIds.clear();
    renderWallet();
    if (gEls.walletHistory) gEls.walletHistory.textContent = "";
  }

  function localPhase2Cleanup() {
    if (ownProfileUnsub) { ownProfileUnsub(); ownProfileUnsub = null; }
    if (momentsUnsub) { momentsUnsub(); momentsUnsub = null; }
    commentUnsubs.forEach(u => { try { u(); } catch (_) {} });
    commentUnsubs.clear(); expandedMoments.clear(); likedMoments.clear();
    myPublicProfile = null; viewingUid = null; viewingProfile = null;
    momentsDocs = []; profileFormDirty = false;
  }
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

  // ===== v91 Safepay SANDBOX checkout test (TEST MODE, no real money) =====
  const PAY_API = "https://talkbridge-pay.hamzachg740.workers.dev";
  let sandboxLoadedFor = null;
  async function refreshSandboxCoins() {
    if (!user) return null;
    const idToken = await user.getIdToken();
    const res = await fetch(PAY_API + "/balance", { headers: { Authorization: "Bearer " + idToken } });
    if (!res.ok) throw new Error("balance " + res.status);
    const data = await res.json();
    const el = document.getElementById("sandboxCoins");
    if (el) el.textContent = String(data.sandboxCoins || 0);
    return data;
  }
  document.querySelectorAll(".sandbox-pack").forEach(btn => {
    btn.onclick = async () => {
      if (!user) { setWalletStatus("Sign in first to test sandbox buying."); return; }
      btn.disabled = true; setWalletStatus("Starting Safepay sandbox checkout (test mode, no real money)…");
      try {
        const idToken = await user.getIdToken();
        const res = await fetch(PAY_API + "/checkout", { method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + idToken },
          body: JSON.stringify({ packId: btn.dataset.pack }) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.checkoutUrl) throw new Error(data.error || ("checkout " + res.status));
        window.location.href = data.checkoutUrl;
      } catch (e) { setWalletStatus("Sandbox checkout error: " + e.message); btn.disabled = false; }
    };
  });
  // Refresh sandbox balance once signed in; poll after returning from checkout.
  setInterval(async () => {
    if (!user || sandboxLoadedFor === user.uid) return;
    sandboxLoadedFor = user.uid;
    const payment = new URLSearchParams(location.search).get("payment");
    try {
      const before = await refreshSandboxCoins();
      if (payment === "success") {
        setWalletStatus("Payment received — waiting for confirmation…");
        for (let i = 0; i < 5; i++) {
          await new Promise(r => setTimeout(r, 3000));
          const now = await refreshSandboxCoins();
          if (now && before && now.sandboxCoins > before.sandboxCoins) break;
          if (now && now.orders && now.orders[0] && now.orders[0].status === "paid") break;
        }
        const final = await refreshSandboxCoins();
        setWalletStatus(final && final.orders && final.orders[0] && final.orders[0].status === "paid"
          ? "Payment received — sandbox coins credited (test only)."
          : "Waiting for confirmation — reopen wallet in a minute.");
      } else if (payment === "cancelled") setWalletStatus("Sandbox checkout cancelled. No charge (test mode).");
    } catch (e) { if (payment) setWalletStatus("Sandbox balance check: " + e.message); }
  }, 2000);

  // --- v96 mobile app shell wiring (UI only; no auth/matching/wallet logic) ---
  (function () {
    var nav = document.getElementById("guppaBottomNav");
    if (!nav) return;
    var tabFor = { video: "tabVideoBtn", voice: "tabVoiceBtn", moments: "tabMomentsBtn", profile: "tabProfileBtn" };
    var SECTION_IDS = ["pricing", "terms", "refund", "privacy-policy", "contact", "rules", "safety"];
    function isMobile() { return window.matchMedia("(max-width:760px)").matches; }
    function setActive(name) {
      nav.querySelectorAll(".gbn-btn").forEach(function (b) {
        b.classList.toggle("active", b.getAttribute("data-nav") === name);
      });
    }
    function closeMobileSections() {
      SECTION_IDS.forEach(function (id) {
        var s = document.getElementById(id);
        if (s) s.classList.remove("mobile-open");
      });
    }
    function hideMessage() {
      var m = document.getElementById("messageSection");
      if (m) m.classList.add("hidden");
    }
    function showMessage() {
      closeMobileSections();
      // Hide every other panel the way showTab does, without touching its state.
      var app = document.getElementById("appCard");
      if (app) app.querySelectorAll(".stage,.startnotice,.tiles4,.small-controls,.side").forEach(function (el) { el.classList.add("hidden"); });
      ["voiceSection", "momentsSection", "profileSection", "homeTop"].forEach(function (id) {
        var el = document.getElementById(id);
        if (el) el.classList.add("hidden");
      });
      Object.keys(tabFor).forEach(function (name) {
        var t = document.getElementById(tabFor[name]);
        if (t) { t.classList.remove("active"); t.setAttribute("aria-selected", "false"); }
      });
      var m = document.getElementById("messageSection");
      if (m) m.classList.remove("hidden");
      setActive("message");
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
    function goTab(name) {
      hideMessage();
      closeMobileSections();
      var t = document.getElementById(tabFor[name]);
      if (t) t.click();
      var homeTop = document.getElementById("homeTop");
      if (homeTop) homeTop.classList.toggle("hidden", name !== "video");
      setActive(name);
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
    nav.querySelectorAll(".gbn-btn").forEach(function (btn) {
      btn.onclick = function () {
        var name = btn.getAttribute("data-nav");
        if (name === "message") { showMessage(); return; }
        goTab(name);
      };
    });
    // Sync active state when top tabs used (desktop); any real tab hides Message + open section.
    Object.keys(tabFor).forEach(function (name) {
      var t = document.getElementById(tabFor[name]);
      if (t) t.addEventListener("click", function () { hideMessage(); closeMobileSections(); setActive(name); });
    });
    // Home top: Recommend stays Home, Following opens Moments, chips open Chatroom.
    var rec = document.getElementById("homeRecommendBtn");
    var fol = document.getElementById("homeFollowingBtn");
    if (rec) rec.onclick = function () { rec.classList.add("active"); if (fol) fol.classList.remove("active"); goTab("video"); };
    if (fol) fol.onclick = function () { fol.classList.add("active"); if (rec) rec.classList.remove("active"); goTab("moments"); };
    document.querySelectorAll(".hot-chip").forEach(function (chip) {
      chip.onclick = function () { goTab("voice"); };
    });
    // Message notice rows: real destinations only.
    document.querySelectorAll("[data-msg-action]").forEach(function (row) {
      row.onclick = function () {
        var action = row.getAttribute("data-msg-action");
        if (action === "chatroom") { goTab("voice"); return; }
        if (action === "wallet") {
          goTab("profile");
          setTimeout(function () {
            var w = document.getElementById("walletCard");
            if (w) w.scrollIntoView({ behavior: "smooth", block: "start" });
          }, 350);
        }
      };
    });
    // Website sections: on mobile they open one at a time (Me menu / rules links),
    // with a Back button; desktop keeps normal anchor behaviour.
    SECTION_IDS.forEach(function (id) {
      var s = document.getElementById(id);
      if (!s || s.querySelector(".mobile-sec-close")) return;
      var back = document.createElement("button");
      back.type = "button";
      back.className = "mobile-sec-close";
      back.textContent = "← Back";
      back.onclick = function () {
        closeMobileSections();
        var app = document.getElementById("appCard");
        if (app && !app.classList.contains("hidden")) { goTab("profile"); }
        else window.scrollTo({ top: 0, behavior: "smooth" });
      };
      s.insertBefore(back, s.firstChild);
    });
    document.querySelectorAll('a[href^="#"]').forEach(function (a) {
      var id = (a.getAttribute("href") || "").slice(1);
      if (SECTION_IDS.indexOf(id) === -1) return;
      a.addEventListener("click", function (e) {
        if (!isMobile()) return;
        e.preventDefault();
        closeMobileSections();
        var s = document.getElementById(id);
        if (s) {
          s.classList.add("mobile-open");
          setTimeout(function () { s.scrollIntoView({ behavior: "smooth", block: "start" }); }, 30);
        }
      });
    });
    var giftQuick = document.getElementById("vrGiftQuickBtn");
    if (giftQuick) giftQuick.onclick = function () {
      var g = document.getElementById("vrGiftBtn"); if (g) g.click();
      setTimeout(function () {
        var panel = document.getElementById("giftPanel");
        if (panel && !panel.classList.contains("hidden")) panel.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 150);
    };
    setInterval(function () {
      var app = document.getElementById("appCard");
      nav.classList.toggle("hidden", !app || app.classList.contains("hidden"));
      // Home top shows only on the Home (video) tab.
      var stage = app ? app.querySelector(".stage") : null;
      var homeTop = document.getElementById("homeTop");
      if (homeTop) homeTop.classList.toggle("hidden", !stage || stage.classList.contains("hidden"));
      var meta = document.getElementById("vrBannerMeta");
      var listeners = document.getElementById("vrListeners");
      var vrMeta = document.getElementById("vrMeta");
      if (meta && listeners) {
        meta.textContent = "🟢 " + (listeners.textContent || "0") + " in room" +
          (vrMeta && vrMeta.textContent ? " • " + vrMeta.textContent : "");
      }
    }, 1000);
  })();
})();
