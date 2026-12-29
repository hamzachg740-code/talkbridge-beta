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
  var meLogout=$("meLogoutBtn"); if(meLogout) meLogout.onclick=async()=>{try{await leaveVoiceRoom();}catch(e){} try{await stopAll(false);}catch(e){} if(auth) await auth.signOut(); location.reload();}; if(els.signOutBtn) els.signOutBtn.onclick = async () => { await leaveVoiceRoom(); await stopAll(false); if (auth) await auth.signOut(); location.reload(); };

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
  window.GuppaBridge={getVoiceRoom:()=>voiceLKRoom,getVoiceRoomId:()=>voiceRoomId,getUser:()=>user};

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
      const lockCode = ($("voiceLockCode") ? $("voiceLockCode").value.trim() : "").slice(0, 12);
      await db.collection("voiceRooms").doc(roomId).set({
        hostUid: user.uid, hostName: myDisplayName(), title, topic, language,
        lockCodeHash: lockCode ? G99.hashCode(lockCode) : "", admins: [],
        status: "live", seats: [null, null, null, null, null, null, null, null],
        listeners: 0, heartbeatAt: Date.now(),
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
      });
      vEls.voiceTitle.value = ""; if ($("voiceLockCode")) $("voiceLockCode").value = "";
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
      if (data.lockCodeHash && data.hostUid !== user.uid) {
        const code = prompt("This is a locked room. Enter lock code:");
        if (!code || G99.hashCode(code.trim()) !== data.lockCodeHash) throw new Error("Wrong lock code.");
      }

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
      G99.markTask("join-room");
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
  function isRoomAdmin(data) {
    return !!(user && data && Array.isArray(data.admins) && data.admins.includes(user.uid));
  }
  async function hostSeatAction(index, action) {
    if (!voiceRoomId || !(isVoiceHost(voiceRoomData) || isRoomAdmin(voiceRoomData))) return;
    const ref = db.collection("voiceRooms").doc(voiceRoomId);
    await db.runTransaction(async (tx) => {
      const s = await tx.get(ref);
      if (!s.exists) return;
      const seats = (Array.isArray(s.data().seats) ? s.data().seats : []).slice();
      const seat = seats[index];
      if (!seat) return;
      if (action === "admin") {
        if (!isVoiceHost(voiceRoomData)) return;
        const admins = Array.isArray(s.data().admins) ? s.data().admins.slice() : [];
        const at = admins.indexOf(seat.uid);
        if (at >= 0) admins.splice(at, 1); else admins.push(seat.uid);
        tx.update(ref, { admins });
        return;
      }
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
    if (uid && G99.vipBadgeText) {
      const vipText = G99.vipBadgeText(G99.profileCache.get(uid));
      if (vipText) {
        const vipEl = document.createElement("span"); vipEl.className = "voice-seat-vip"; vipEl.textContent = vipText;
        card.appendChild(vipEl);
      }
    }
    if (uid && user && uid !== user.uid) {
      const actions = document.createElement("div"); actions.className = "voice-seat-actions";
      const data = voiceRoomData || {};
      const seat = seatIndex >= 0 && Array.isArray(data.seats) ? data.seats[seatIndex] : null;
      if ((isVoiceHost(data) || isRoomAdmin(data)) && seatIndex >= 0 && seat) {
        const muteBtn = document.createElement("button"); muteBtn.type = "button";
        muteBtn.textContent = seat.muted ? "Unmute" : "Mute";
        muteBtn.onclick = () => hostSeatAction(seatIndex, seat.muted ? "unmute" : "mute");
        const removeBtn = document.createElement("button"); removeBtn.type = "button";
        removeBtn.className = "danger"; removeBtn.textContent = "Remove";
        removeBtn.onclick = () => hostSeatAction(seatIndex, "remove");
        actions.appendChild(muteBtn); actions.appendChild(removeBtn);
        if (isVoiceHost(data)) {
          const adminBtn = document.createElement("button"); adminBtn.type = "button";
          const isAdmin = Array.isArray(data.admins) && data.admins.includes(uid);
          adminBtn.textContent = isAdmin ? "Remove admin" : "Make admin";
          adminBtn.onclick = () => hostSeatAction(seatIndex, "admin");
          actions.appendChild(adminBtn);
        }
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
        const adminTag = Array.isArray(data.admins) && data.admins.includes(seat.uid) ? "Admin" : "Speaker";
        vEls.vrSeats.appendChild(seatCard(seat.uid, seat.name || "Speaker", seat.muted ? "Muted by host" : adminTag, i));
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
          div.className = "msg" + (user && m.authorUid === user.uid ? " me" : "") + (m.type === "topic" ? " topic" : m.type === "system" ? " system" : "");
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
    const text = (window.guppaCleanText?window.guppaCleanText(vEls.vrChatInput.value.trim().slice(0, 500)):vEls.vrChatInput.value.trim().slice(0, 500));
    if (!text || !voiceRoomId || !user) return;
    vEls.vrChatInput.value = "";
    if (G99.quizCheck && await G99.quizCheck(text)) return;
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
    const dmBtn = $("profileDmBtn"); if (dmBtn) show(dmBtn, !isOwn);
    ["hostCard", "tasksCard", "installCard"].forEach(id => { const c = $(id); if (c) show(c, isOwn); });
    if (G99.renderProfileExtras) G99.renderProfileExtras(d, isOwn);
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
    }).then(nowFollowing => { if (nowFollowing) G99.markTask("follow-user"); return nowFollowing; });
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

    if (typeof data.imageData === "string" && data.imageData.startsWith("data:image/")) {
      const pimg = document.createElement("img");
      pimg.className = "moment-img"; pimg.alt = "Moment photo"; pimg.loading = "lazy";
      pimg.onerror = () => pimg.remove(); pimg.src = data.imageData;
      card.appendChild(pimg);
    }
    if (typeof data.audioData === "string" && data.audioData.startsWith("data:audio/")) {
      const audio = document.createElement("audio");
      audio.className = "moment-audio"; audio.controls = true; audio.src = data.audioData;
      card.appendChild(audio);
    }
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
    const text = (window.guppaCleanText?window.guppaCleanText(input.value.trim().slice(0, 300)):input.value.trim().slice(0, 300));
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
    const media = window.__guppaMomentMedia || {};
    let text = (window.guppaCleanText?window.guppaCleanText(pEls.momentText.value.trim().slice(0, 500)):pEls.momentText.value.trim().slice(0, 500));
    if (!text && (media.imageData || media.audioData)) text = media.audioData ? "🎤 Voice moment" : "📷 Photo moment";
    if (!text) { setMomentsStatus("Write something first."); return; }
    const imageURL = validHttpsUrl(pEls.momentImage.value);
    if (imageURL === null) { setMomentsStatus("Image URL must start with https://"); return; }
    pEls.momentPostBtn.disabled = true;
    try {
      await db.collection("moments").add({
        authorUid: user.uid, authorName: publicDisplayName().slice(0, 40),
        authorPhotoURL: publicPhotoURL(), text, imageURL,
        imageData: media.imageData || "", audioData: media.audioData || "",
        audioSecs: Number(media.audioSecs) || 0,
        likeCount: 0, commentCount: 0,
        createdAt: firebase.firestore.FieldValue.serverTimestamp()
      });
      pEls.momentText.value = ""; pEls.momentImage.value = "";
      if (G99.clearMomentMedia) G99.clearMomentMedia();
      G99.markTask("post-moment");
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
    { id: "bridge-trophy", name: "Bridge Trophy", emoji: "🏆", coins: 1000 },
    { id: "rocket", name: "Rocket", emoji: "🚀", coins: 1000, big: true },
    { id: "sports-car", name: "Sports Car", emoji: "🏎️", coins: 2000, big: true },
    { id: "dream-castle", name: "Dream Castle", emoji: "🏰", coins: 5000, big: true }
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
    if (e.reason === "daily-task") return "Daily task reward";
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
      G99.markTask("send-gift");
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
    gEls.giftAnimation.classList.toggle("big", !!giftById(e.giftId).big);
    show(gEls.giftAnimation, true);
    if (G99.onGiftShown) G99.onGiftShown(e);
    gEls.giftAnimation.classList.remove("play");
    void gEls.giftAnimation.offsetWidth; // restart CSS animation
    gEls.giftAnimation.classList.add("play");
    if (giftAnimTimer) clearTimeout(giftAnimTimer);
    giftAnimTimer = setTimeout(() => show(gEls.giftAnimation, false), giftById(e.giftId).big ? 4500 : 2600);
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

  // ===== v99: DM, Recommend, VIP, PK, games, host, tasks, media, PWA =====
  const G99 = { profileCache: new Map(), following: new Set(), feedMode: "recommend",
    markTask: function () {}, vipBadgeText: function () { return ""; } };

  // --- fragments/a-dm-recommend-vip.js ---
  // =====================================================================
  // Guppa v99 fragment A: free DM + Recommend/Following feed + VIP/medals
  // + VIP room-entry banner.
  //
  // INTEGRATION CONTRACT (integrator, please keep):
  // - This fragment is inserted INSIDE the main IIFE of js/app.js, after
  //   the scope vars user, db, $, show, publicDisplayName, publicPhotoURL,
  //   openProfile(uid, tab), toggleFollow(uid, name) -> Promise<bool>,
  //   avatarInto(el, name, photo), timeText, voiceRoomId, voiceRoomData,
  //   myPublicProfile, viewingUid are declared.
  // - Integrator defines BEFORE the fragments:
  //     const G99 = { profileCache: new Map(), following: new Set(),
  //                   markTask: function () {}, feedMode: "recommend" };
  // - Integrator polls after the fragments and calls G99.initA() once when
  //   user + db are ready, and G99.cleanupA() on sign-out. initA is also
  //   idempotent per uid, so an accidental second call is harmless.
  // - HTML ids used (already in index.html): recommendTitle,
  //   recommendStatus, recommendFeed, homeRecommendBtn, homeFollowingBtn,
  //   dmStatus, dmList, dmThread, dmBackBtn, dmTitle, dmLog, dmInput,
  //   dmSendBtn, dmReportBtn, dmBlockBtn, dmBadge, profileVip,
  //   profileMedals, profileDmBtn, entryBanner.
  // - homeRecommendBtn / homeFollowingBtn: this fragment only adds
  //   addEventListener("click", ...) to set G99.feedMode + re-render.
  //   It never sets onclick, so it does not clobber other wiring
  //   (integrator edits the old v96 "Following goes to Moments" onclick).
  // - profileDmBtn visibility is the integrator's (renderProfileCard);
  //   this fragment only wires its click.
  // - G99.openDm(uid, name) opens the thread UI only; callers that are
  //   not already on the Message tab must also switch tabs (this
  //   fragment does that for profileDmBtn and Recommend Message buttons
  //   by clicking [data-nav="message"]).
  // - G99.onRoomSeatsChanged(prevUids, curSeats, hostUid): prevUids is an
  //   array/Set of uids present before the change, curSeats is an array
  //   of { uid, name }, hostUid is separate. Pass prevUids = null on the
  //   first poll after joining a room to set a baseline (no banner for
  //   people who were already there); pass a real (possibly empty) array
  //   for later changes so genuine new joiners get the banner.
  //
  // FIRESTORE (real data only, no fake counts/names):
  // - publicProfiles/{uid}          read, limit 50 -> G99.profileCache
  //     fields used: displayName, photoURL, country, language,
  //     followersCount, giftsReceived, verifiedHost
  // - follows/{me}/following/{uid}  read -> G99.following (doc id = uid,
  //     hostName kept locally as a name fallback)
  // - dms/{pairId}                  pairId = the two uids sorted, joined "_"
  //     { participants: [a, b], names: { uid: name }, lastText, lastAt
  //       (serverTimestamp), lastSenderUid, unread: { uid: 0 } }
  // - dms/{pairId}/messages/{id}    { authorUid, authorName, text, createdAt }
  // - reports/{id}                  { reporterUid, reportedUid,
  //     context: "dm", status: "open", createdAt }
  // - blocks/{me}/blocked/{uid}     { blockedUid, createdAt }
  // DM is free: no coin/wallet check anywhere in this fragment.
  // =====================================================================

  // Defensive defaults in case the integrator's G99 literal changes shape.
  if (!(G99.profileCache instanceof Map)) G99.profileCache = new Map();
  if (!(G99.following instanceof Set)) G99.following = new Set();
  if (G99.feedMode !== "following") G99.feedMode = "recommend";

  // --- Fragment-local state (g99a prefix: no collisions inside the IIFE) ---
  let g99aInitUid = null;          // uid listeners are currently bound to
  let g99aWired = false;           // static buttons wired exactly once
  let g99aProfilesUnsub = null;
  let g99aFollowingUnsub = null;
  let g99aDmsUnsub = null;
  let g99aThreadUnsub = null;
  let g99aProfilesLoaded = false;  // first publicProfiles snapshot seen
  let g99aFollowingLoaded = false; // first following snapshot seen
  let g99aDmDocs = [];             // [{ id, data }] for my conversations
  let g99aFollowingNames = new Map(); // uid -> hostName from follows docs
  let g99aActivePairId = null;     // open thread, or null on the list
  let g99aActiveOtherUid = null;
  let g99aActiveOtherName = "";
  let g99aSending = false;
  let g99aUnreadResetInFlight = new Set();
  let g99aEntryQueue = [];         // [{ uid, text }] VIP entry banners
  let g99aEntryTimer = null;

  const G99A_VIP_THRESHOLDS = [100, 500, 1000, 3000, 10000, 25000, 50000, 100000, 250000, 500000];

  function g99aServerTs() {
    return firebase.firestore.FieldValue.serverTimestamp();
  }
  function g99aMyUid() { return user && user.uid ? user.uid : null; }
  function g99aProfile(uid) {
    return (uid && G99.profileCache.get(uid)) || null;
  }
  function g99aProfileName(uid, fallback) {
    const p = g99aProfile(uid);
    return (p && p.displayName) || fallback || g99aFollowingNames.get(uid) || "Guppa user";
  }
  function g99aPairId(a, b) { return [a, b].sort().join("_"); }
  function g99aTsMillis(ts) {
    if (!ts) return 0;
    if (typeof ts.toMillis === "function") return ts.toMillis();
    if (typeof ts.toDate === "function") return ts.toDate().getTime();
    if (typeof ts === "number") return ts;
    if (typeof ts.seconds === "number") return ts.seconds * 1000;
    return 0;
  }
  function g99aSetDmStatus(text) {
    const el = $("dmStatus");
    if (el) el.textContent = text || "";
  }
  function g99aSetRecommendStatus(text) {
    const el = $("recommendStatus");
    if (el) el.textContent = text || "";
  }
  function g99aGoMessageTab() {
    const btn = document.querySelector('[data-nav="message"]');
    if (btn) btn.click();
  }
  function g99aEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = text;
    return el;
  }

  // =====================================================================
  // VIP + medals (pure functions of the real public profile)
  // =====================================================================
  G99.vipLevel = function (profile) {
    const coins = Math.max(0, Number(profile && profile.giftsReceived) || 0);
    let level = 0;
    for (let i = 0; i < G99A_VIP_THRESHOLDS.length; i++) {
      if (coins >= G99A_VIP_THRESHOLDS[i]) level = i + 1;
    }
    return level;
  };

  G99.vipBadgeText = function (profile) {
    const level = G99.vipLevel(profile);
    return level >= 1 ? "👑 VIP Lv." + level : "";
  };

  // Fills #profileVip / #profileMedals on the profile card. Every medal is
  // earned from real profile fields only; nothing is shown unearned.
  G99.renderProfileExtras = function (profile, isOwn) {
    const vipEl = $("profileVip");
    const medalsEl = $("profileMedals");
    const d = profile || {};
    const badge = G99.vipBadgeText(d);
    if (vipEl) {
      vipEl.textContent = badge;
      show(vipEl, !!badge);
    }
    if (!medalsEl) return;
    medalsEl.textContent = "";
    const gifts = Math.max(0, Number(d.giftsReceived) || 0);
    const followers = Math.max(0, Number(d.followersCount) || 0);
    const medals = [];
    if (gifts > 0) medals.push(["🎁 First Gift", "Received gift coins from other users"]);
    if (followers >= 10) medals.push(["⭐ Popular", "10 or more followers"]);
    if (d.verifiedHost === true) medals.push(["🎙️ Host", "Verified host"]);
    if (gifts >= 10000) medals.push(["👑 Super Host", "Received 10,000 or more gift coins"]);
    medals.forEach(function (m) {
      const chip = g99aEl("span", "medal-chip", m[0]);
      chip.title = m[1];
      medalsEl.appendChild(chip);
    });
    show(medalsEl, medals.length > 0);
  };

  // =====================================================================
  // VIP room-entry banner
  // =====================================================================
  function g99aShowNextEntryBanner() {
    if (g99aEntryTimer) return; // one banner at a time
    const banner = $("entryBanner");
    const next = g99aEntryQueue.shift();
    if (!banner || !next) { g99aEntryQueue = []; return; }
    banner.textContent = next.text;
    banner.classList.remove("hidden", "entry-banner-show");
    void banner.offsetWidth; // restart the slide animation
    banner.classList.add("entry-banner-show");
    g99aEntryTimer = setTimeout(function () {
      g99aEntryTimer = null;
      banner.classList.add("hidden");
      banner.classList.remove("entry-banner-show");
      g99aShowNextEntryBanner();
    }, 3500);
  }

  // Called by the integrator poll when the seat/host uid set changes.
  // Only genuine new joiners (not me, VIP Lv.1+) get a banner. VIP level
  // comes from the real cached profile; an uncached uid is skipped rather
  // than guessed.
  G99.onRoomSeatsChanged = function (prevUids, curSeats, hostUid) {
    if (prevUids === null || prevUids === undefined) return; // baseline poll
    const prev = new Set(prevUids);
    const me = g99aMyUid();
    const current = [];
    (Array.isArray(curSeats) ? curSeats : []).forEach(function (seat) {
      if (!seat) return;
      if (typeof seat === "string") current.push({ uid: seat, name: "" });
      else if (seat.uid) current.push({ uid: seat.uid, name: seat.name || "" });
    });
    if (hostUid && !current.some(function (s) { return s.uid === hostUid; })) {
      const hostName = (voiceRoomData && voiceRoomData.hostUid === hostUid && voiceRoomData.hostName) || "";
      current.push({ uid: hostUid, name: hostName });
    }
    current.forEach(function (entry) {
      if (!entry.uid || entry.uid === me || prev.has(entry.uid)) return;
      const level = G99.vipLevel(g99aProfile(entry.uid));
      if (level < 1) return;
      if (g99aEntryQueue.some(function (q) { return q.uid === entry.uid; })) return;
      if (g99aEntryQueue.length >= 5) return; // never spam the room
      const name = entry.name || g99aProfileName(entry.uid);
      g99aEntryQueue.push({
        uid: entry.uid,
        text: "👑 VIP Lv." + level + " " + name + " entered the room"
      });
    });
    g99aShowNextEntryBanner();
  };

  // =====================================================================
  // Recommend / Following feed
  // =====================================================================
  function g99aSortedProfiles(profiles) {
    return profiles.slice().sort(function (a, b) {
      const fa = Math.max(0, Number(a.followersCount) || 0);
      const fb = Math.max(0, Number(b.followersCount) || 0);
      if (fb !== fa) return fb - fa;
      const ga = Math.max(0, Number(a.giftsReceived) || 0);
      const gb = Math.max(0, Number(b.giftsReceived) || 0);
      if (gb !== ga) return gb - ga;
      return String(a.displayName || "").localeCompare(String(b.displayName || ""));
    });
  }

  function g99aRecommendCard(profile) {
    const uid = profile.uid;
    const name = profile.displayName || g99aFollowingNames.get(uid) || "Guppa user";
    const card = g99aEl("article", "rec-card"); try{card.dataset.uid=p.uid||p.id||"";}catch(e){}

    const main = g99aEl("button", "rec-main");
    main.type = "button";
    main.title = "Open profile";
    const avatar = g99aEl("span", "rec-avatar");
    avatarInto(avatar, name, profile.photoURL || "");
    const info = g99aEl("span", "rec-info");
    const nameRow = g99aEl("span", "rec-name-row");
    nameRow.appendChild(g99aEl("strong", "rec-name", name));
    const badge = G99.vipBadgeText(profile);
    if (badge) nameRow.appendChild(g99aEl("span", "vip-badge", badge));
    info.appendChild(nameRow);
    const meta = [profile.country || "", profile.language || ""].filter(Boolean).join(" · ");
    info.appendChild(g99aEl("span", "rec-meta", meta || "Guppa member"));
    const followers = Math.max(0, Number(profile.followersCount) || 0);
    info.appendChild(g99aEl("span", "rec-followers",
      followers + (followers === 1 ? " follower" : " followers")));
    main.appendChild(avatar);
    main.appendChild(info);
    main.addEventListener("click", function () { openProfile(uid, "video"); });
    card.appendChild(main);

    const actions = g99aEl("div", "rec-actions");
    const isFollowing = G99.following.has(uid);
    const followBtn = g99aEl("button", "btn rec-follow-btn" + (isFollowing ? " is-following" : ""),
      isFollowing ? "Following ✓" : "Follow");
    followBtn.type = "button";
    followBtn.addEventListener("click", async function () {
      followBtn.disabled = true;
      try {
        const nowFollowing = await toggleFollow(uid, name);
        if (nowFollowing) G99.following.add(uid); else G99.following.delete(uid);
        g99aRenderFeed();
      } catch (e) {
        followBtn.disabled = false;
        g99aSetRecommendStatus("Follow error: " + (e && e.message ? e.message : e));
      }
    });
    const msgBtn = g99aEl("button", "btn rec-msg-btn", "💬 Message");
    msgBtn.type = "button";
    msgBtn.addEventListener("click", function () {
      G99.openDm(uid, name);
      g99aGoMessageTab();
    });
    actions.appendChild(followBtn);
    actions.appendChild(msgBtn);
    card.appendChild(actions);
    return card;
  }

  function g99aRenderFeed() {
    const feed = $("recommendFeed");
    const title = $("recommendTitle");
    const recBtn = $("homeRecommendBtn");
    const folBtn = $("homeFollowingBtn");
    const followingMode = G99.feedMode === "following";
    if (recBtn) recBtn.classList.toggle("active", !followingMode);
    if (folBtn) folBtn.classList.toggle("active", followingMode);
    if (title) title.textContent = followingMode ? "Following" : "Recommend for you";
    if (!feed) return;
    feed.textContent = "";
    const me = g99aMyUid();

    if (!followingMode) {
      const profiles = [];
      G99.profileCache.forEach(function (p, uid) {
        if (uid && uid !== me && p) profiles.push(Object.assign({}, p, { uid: uid }));
      });
      const sorted = g99aSortedProfiles(profiles);
      if (!g99aProfilesLoaded) {
        g99aSetRecommendStatus("Loading real Guppa profiles…");
      } else if (!sorted.length) {
        g99aSetRecommendStatus("");
        feed.appendChild(g99aEl("p", "rec-empty",
          "No other Guppa profiles yet. When real people join, they will appear here — following and messages are free."));
      } else {
        g99aSetRecommendStatus(sorted.length + (sorted.length === 1 ? " real profile" : " real profiles") +
          " — follow free, message free.");
        sorted.forEach(function (p) { feed.appendChild(g99aRecommendCard(p)); });
      }
      return;
    }

    // Following mode: real followed profiles + an honest note.
    g99aSetRecommendStatus("People you follow — tap Message for a free DM.");
    feed.appendChild(g99aEl("p", "rec-note",
      "These are the real people you follow. Tap a name to open their profile, or Message to chat free."));
    if (!g99aFollowingLoaded && !G99.following.size) {
      feed.appendChild(g99aEl("p", "rec-empty", "Loading who you follow…"));
      return;
    }
    if (!G99.following.size) {
      feed.appendChild(g99aEl("p", "rec-empty",
        "You are not following anyone yet. Tap Recommend and follow someone — it is free."));
      return;
    }
    const profiles = [];
    G99.following.forEach(function (uid) {
      if (!uid || uid === me) return;
      const p = g99aProfile(uid);
      // A followed uid outside the cached 50 still gets an honest card
      // with the real name saved on the follow doc; counts stay unknown
      // (shown as the profile defaults) until the profile is cached.
      profiles.push(p ? Object.assign({}, p, { uid: uid })
        : { uid: uid, displayName: g99aFollowingNames.get(uid) || "Guppa user" });
    });
    g99aSortedProfiles(profiles).forEach(function (p) {
      feed.appendChild(g99aRecommendCard(p));
    });
  }

  // =====================================================================
  // Free DM: list, thread, send, report, block, unread badge
  // =====================================================================
  function g99aUpdateDmBadge() {
    const badge = $("dmBadge");
    if (!badge) return;
    const me = g99aMyUid();
    let total = 0;
    if (me) {
      g99aDmDocs.forEach(function (doc) {
        total += Math.max(0, Number(doc.data.unread && doc.data.unread[me]) || 0);
      });
    }
    badge.textContent = total > 99 ? "99+" : String(total);
    show(badge, total > 0);
  }

  function g99aDmRow(uid, name, subText, time, unread, startPill) {
    const profile = g99aProfile(uid);
    const row = g99aEl("button", "dm-row" + (unread > 0 ? " has-unread" : ""));
    row.type = "button";
    const avatar = g99aEl("span", "dm-avatar");
    avatarInto(avatar, name, (profile && profile.photoURL) || "");
    const main = g99aEl("span", "dm-main");
    const nameRow = g99aEl("span", "dm-name-row");
    nameRow.appendChild(g99aEl("strong", "dm-name", name));
    const badge = G99.vipBadgeText(profile);
    if (badge) nameRow.appendChild(g99aEl("span", "vip-badge", badge));
    main.appendChild(nameRow);
    main.appendChild(g99aEl("span", "dm-last", subText));
    row.appendChild(avatar);
    row.appendChild(main);
    const side = g99aEl("span", "dm-side");
    if (time) side.appendChild(g99aEl("span", "dm-time", time));
    if (unread > 0) side.appendChild(g99aEl("span", "dm-unread", unread > 99 ? "99+" : String(unread)));
    if (startPill) side.appendChild(g99aEl("span", "dm-start-pill", "Chat ›"));
    row.appendChild(side);
    row.addEventListener("click", function () { G99.openDm(uid, name); });
    return row;
  }

  function g99aRenderDmList() {
    const list = $("dmList");
    if (!list) return;
    list.textContent = "";
    const me = g99aMyUid();
    if (!me) {
      list.appendChild(g99aEl("p", "dm-empty", "Sign in to see your free messages."));
      return;
    }

    const chats = g99aDmDocs.map(function (doc) {
      const participants = Array.isArray(doc.data.participants) ? doc.data.participants : [];
      const otherUid = participants.filter(function (uid) { return uid && uid !== me; })[0] || "";
      return { id: doc.id, data: doc.data, otherUid: otherUid };
    }).filter(function (c) { return !!c.otherUid; })
      .sort(function (a, b) {
        // Pending serverTimestamp (just sent) sorts as newest.
        const ta = g99aTsMillis(a.data.lastAt) || (a.data.lastText ? Date.now() : 0);
        const tb = g99aTsMillis(b.data.lastAt) || (b.data.lastText ? Date.now() : 0);
        return tb - ta;
      });

    list.appendChild(g99aEl("h4", "dm-list-head", "Your chats"));
    if (!chats.length) {
      list.appendChild(g99aEl("p", "dm-empty",
        "No chats yet. Start a free chat with a real Guppa member below."));
    } else {
      chats.forEach(function (chat) {
        const names = chat.data.names || {};
        const name = g99aProfileName(chat.otherUid, names[chat.otherUid]);
        const unread = Math.max(0, Number(chat.data.unread && chat.data.unread[me]) || 0);
        const last = chat.data.lastText
          ? ((chat.data.lastSenderUid === me ? "You: " : "") + chat.data.lastText)
          : "Start chatting — messages are free";
        const time = chat.data.lastAt ? timeText(chat.data.lastAt) : "";
        list.appendChild(g99aDmRow(chat.otherUid, name, last, time, unread, false));
      });
    }

    // Start-new-chat: real cached profiles only, excluding me and people
    // I already have a conversation with (they are in "Your chats").
    const inChats = new Set(chats.map(function (c) { return c.otherUid; }));
    const starters = [];
    G99.profileCache.forEach(function (p, uid) {
      if (uid && uid !== me && p && !inChats.has(uid)) {
        starters.push(Object.assign({}, p, { uid: uid }));
      }
    });
    list.appendChild(g99aEl("h4", "dm-list-head", "Start new chat — free"));
    if (!g99aProfilesLoaded) {
      list.appendChild(g99aEl("p", "dm-empty", "Loading real Guppa members…"));
    } else if (!starters.length) {
      list.appendChild(g99aEl("p", "dm-empty",
        "No other Guppa members to message yet. Real members will appear here as they join."));
    } else {
      g99aSortedProfiles(starters).forEach(function (p) {
        const meta = [p.country || "", p.language || ""].filter(Boolean).join(" · ");
        list.appendChild(g99aDmRow(p.uid, p.displayName || "Guppa user",
          meta || "Guppa member", "", 0, true));
      });
    }
  }

  function g99aShowDmList() {
    const list = $("dmList");
    const thread = $("dmThread");
    if (list) show(list, true);
    if (thread) show(thread, false);
  }
  function g99aShowDmThread() {
    const list = $("dmList");
    const thread = $("dmThread");
    if (list) show(list, false);
    if (thread) show(thread, true);
  }

  function g99aCloseThread() {
    if (g99aThreadUnsub) { g99aThreadUnsub(); g99aThreadUnsub = null; }
    g99aActivePairId = null;
    g99aActiveOtherUid = null;
    g99aActiveOtherName = "";
    g99aShowDmList();
    g99aRenderDmList();
  }

  // Create the parent doc if needed (transaction, so two people opening
  // at once cannot wipe each other's unread counts).
  async function g99aEnsureDmParent(pairId, otherUid, otherName) {
    const me = g99aMyUid();
    const ref = db.collection("dms").doc(pairId);
    await db.runTransaction(async function (tx) {
      const snap = await tx.get(ref);
      const names = {};
      names[me] = publicDisplayName();
      names[otherUid] = otherName || g99aProfileName(otherUid);
      if (!snap.exists) {
        const unread = {};
        unread[me] = 0;
        unread[otherUid] = 0;
        tx.set(ref, {
          participants: [me, otherUid].sort(),
          names: names,
          lastText: "",
          lastAt: g99aServerTs(),
          lastSenderUid: "",
          unread: unread
        });
      } else {
        const data = snap.data() || {};
        tx.update(ref, { names: Object.assign({}, data.names || {}, names) });
      }
    });
    return ref;
  }

  async function g99aResetMyUnread(pairId) {
    const me = g99aMyUid();
    if (!me || !db || !pairId || g99aUnreadResetInFlight.has(pairId)) return;
    g99aUnreadResetInFlight.add(pairId);
    try {
      const ref = db.collection("dms").doc(pairId);
      await db.runTransaction(async function (tx) {
        const snap = await tx.get(ref);
        if (!snap.exists) return;
        const data = snap.data() || {};
        const unread = Object.assign({}, data.unread || {});
        if (!unread[me]) return;
        unread[me] = 0;
        tx.update(ref, { unread: unread });
      });
    } catch (e) { /* badge self-corrects on the next snapshot */ }
    finally { g99aUnreadResetInFlight.delete(pairId); }
  }

  function g99aRenderThreadMessages(docs) {
    const log = $("dmLog");
    if (!log) return;
    const me = g99aMyUid();
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 140;
    log.textContent = "";
    if (!docs.length) {
      log.appendChild(g99aEl("div", "msg sys",
        "No messages yet. Say hello — messages on Guppa are always free."));
    } else {
      docs.forEach(function (doc) {
        const d = doc.data || {};
        const mine = d.authorUid === me;
        const bubble = g99aEl("div", "msg" + (mine ? " me" : ""));
        if (!mine && d.authorName) {
          bubble.appendChild(g99aEl("span", "msg-author", d.authorName));
        }
        bubble.appendChild(g99aEl("span", "dm-msg-text", d.text || ""));
        if (d.createdAt) bubble.appendChild(g99aEl("span", "dm-msg-time", timeText(d.createdAt)));
        log.appendChild(bubble);
      });
    }
    if (nearBottom || docs.length <= 1) log.scrollTop = log.scrollHeight;
  }

  // Opens (creating if needed) the free DM thread with uid. Callers off
  // the Message tab must switch tabs themselves (see header contract).
  G99.openDm = async function (uid, name) {
    const me = g99aMyUid();
    if (!me || !db || !uid || uid === me) return;
    const otherName = name || g99aProfileName(uid);
    const pairId = g99aPairId(me, uid);
    g99aActivePairId = pairId;
    g99aActiveOtherUid = uid;
    g99aActiveOtherName = otherName;
    const title = $("dmTitle");
    if (title) {
      const badge = G99.vipBadgeText(g99aProfile(uid));
      title.textContent = otherName + (badge ? "  " + badge : "");
    }
    g99aSetDmStatus("");
    g99aShowDmThread();
    const log = $("dmLog");
    if (log) {
      log.textContent = "";
      log.appendChild(g99aEl("div", "msg sys", "Loading messages…"));
    }
    if (g99aThreadUnsub) { g99aThreadUnsub(); g99aThreadUnsub = null; }
    try {
      const parentRef = await g99aEnsureDmParent(pairId, uid, otherName);
      if (g99aActivePairId !== pairId) return; // user already moved on
      await g99aResetMyUnread(pairId);
      g99aThreadUnsub = parentRef.collection("messages")
        .orderBy("createdAt", "asc").limitToLast(50)
        .onSnapshot(function (snap) {
          if (g99aActivePairId !== pairId) return;
          g99aRenderThreadMessages(snap.docs.map(function (doc) {
            return { id: doc.id, data: doc.data() || {} };
          }));
        }, function (e) {
          if (g99aActivePairId === pairId) {
            g99aSetDmStatus("Messages could not load: " + (e && e.message ? e.message : e));
          }
        });
      const input = $("dmInput");
      if (input) input.focus();
    } catch (e) {
      g99aSetDmStatus("Chat could not open: " + (e && e.message ? e.message : e));
    }
  };

  async function g99aSendDm() {
    const me = g99aMyUid();
    const input = $("dmInput");
    const sendBtn = $("dmSendBtn");
    if (!me || !db || !input || g99aSending) return;
    if (!g99aActivePairId || !g99aActiveOtherUid) return;
    const text = (window.guppaCleanText?window.guppaCleanText(input.value.trim().slice(0, 500)):input.value.trim().slice(0, 500));
    if (!text) return;
    const pairId = g99aActivePairId;
    const otherUid = g99aActiveOtherUid;
    const otherName = g99aActiveOtherName || g99aProfileName(otherUid);
    g99aSending = true;
    if (sendBtn) sendBtn.disabled = true;
    try {
      const parentRef = db.collection("dms").doc(pairId);
      const msgRef = parentRef.collection("messages").doc();
      await db.runTransaction(async function (tx) {
        const snap = await tx.get(parentRef);
        const data = snap.exists ? (snap.data() || {}) : {};
        const unread = Object.assign({}, data.unread || {});
        unread[otherUid] = Math.max(0, Number(unread[otherUid]) || 0) + 1;
        unread[me] = 0;
        const names = Object.assign({}, data.names || {});
        names[me] = publicDisplayName();
        if (!names[otherUid]) names[otherUid] = otherName;
        const parent = {
          participants: [me, otherUid].sort(),
          names: names,
          lastText: text.slice(0, 200),
          lastAt: g99aServerTs(),
          lastSenderUid: me,
          unread: unread
        };
        if (snap.exists) tx.update(parentRef, parent);
        else tx.set(parentRef, parent);
        tx.set(msgRef, {
          authorUid: me,
          authorName: publicDisplayName(),
          text: text,
          createdAt: g99aServerTs()
        });
      });
      input.value = "";
      g99aSetDmStatus("");
    } catch (e) {
      // Keep the typed text so the user can retry; never lose a message.
      g99aSetDmStatus("Message could not send: " + (e && e.message ? e.message : e));
    } finally {
      g99aSending = false;
      if (sendBtn) sendBtn.disabled = false;
    }
  }

  async function g99aReportDm() {
    const me = g99aMyUid();
    const btn = $("dmReportBtn");
    if (!me || !db || !g99aActiveOtherUid) return;
    if (btn) btn.disabled = true;
    try {
      await db.collection("reports").add({
        reporterUid: me,
        reportedUid: g99aActiveOtherUid,
        context: "dm",
        status: "open",
        createdAt: g99aServerTs()
      });
      g99aSetDmStatus("Report sent to moderators. Thank you.");
    } catch (e) {
      g99aSetDmStatus("Report error: " + (e && e.message ? e.message : e));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function g99aBlockDm() {
    const me = g99aMyUid();
    const btn = $("dmBlockBtn");
    if (!me || !db || !g99aActiveOtherUid) return;
    const otherUid = g99aActiveOtherUid;
    const otherName = g99aActiveOtherName || g99aProfileName(otherUid);
    if (!window.confirm("Block " + otherName + "? They will not be able to message you.")) return;
    if (btn) btn.disabled = true;
    try {
      await db.collection("blocks").doc(me).collection("blocked").doc(otherUid).set({
        blockedUid: otherUid,
        createdAt: g99aServerTs()
      });
      g99aCloseThread();
      g99aSetDmStatus(otherName + " blocked.");
    } catch (e) {
      g99aSetDmStatus("Block error: " + (e && e.message ? e.message : e));
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // =====================================================================
  // Static wiring (once) + init / cleanup
  // =====================================================================
  function g99aWireOnce() {
    if (g99aWired) return;
    g99aWired = true;

    const recBtn = $("homeRecommendBtn");
    if (recBtn) recBtn.addEventListener("click", function () {
      G99.feedMode = "recommend";
      g99aRenderFeed();
    });
    const folBtn = $("homeFollowingBtn");
    if (folBtn) folBtn.addEventListener("click", function () {
      G99.feedMode = "following";
      g99aRenderFeed();
    });

    const backBtn = $("dmBackBtn");
    if (backBtn) backBtn.addEventListener("click", function () {
      g99aSetDmStatus("");
      g99aCloseThread();
    });
    const sendBtn = $("dmSendBtn");
    if (sendBtn) sendBtn.addEventListener("click", function () { g99aSendDm(); });
    const input = $("dmInput");
    if (input) input.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); g99aSendDm(); }
    });
    const reportBtn = $("dmReportBtn");
    if (reportBtn) reportBtn.addEventListener("click", function () { g99aReportDm(); });
    const blockBtn = $("dmBlockBtn");
    if (blockBtn) blockBtn.addEventListener("click", function () { g99aBlockDm(); });

    const profileDmBtn = $("profileDmBtn");
    if (profileDmBtn) profileDmBtn.addEventListener("click", function () {
      const me = g99aMyUid();
      if (!viewingUid || viewingUid === me) return;
      G99.openDm(viewingUid, g99aProfileName(viewingUid));
      g99aGoMessageTab();
    });
  }

  function g99aStopListeners() {
    [g99aProfilesUnsub, g99aFollowingUnsub, g99aDmsUnsub, g99aThreadUnsub]
      .forEach(function (unsub) { if (unsub) unsub(); });
    g99aProfilesUnsub = null;
    g99aFollowingUnsub = null;
    g99aDmsUnsub = null;
    g99aThreadUnsub = null;
    g99aInitUid = null;
  }

  G99.initA = function () {
    const me = g99aMyUid();
    if (!me || !db) return;
    if (g99aInitUid === me) return; // already running for this user
    if (g99aInitUid) g99aStopListeners(); // different user: rebind cleanly
    g99aInitUid = me;
    g99aWireOnce();
    g99aRenderFeed();
    g99aRenderDmList();
    g99aUpdateDmBadge();

    g99aProfilesUnsub = db.collection("publicProfiles").limit(50)
      .onSnapshot(function (snap) {
        snap.docChanges().forEach(function (change) {
          if (change.type === "removed") G99.profileCache.delete(change.doc.id);
          else G99.profileCache.set(change.doc.id,
            Object.assign({}, change.doc.data() || {}, { uid: change.doc.id }));
        });
        g99aProfilesLoaded = true;
        g99aRenderFeed();
        g99aRenderDmList();
      }, function (e) {
        g99aProfilesLoaded = true;
        g99aSetRecommendStatus("Profiles could not load: " + (e && e.message ? e.message : e));
        g99aRenderFeed();
      });

    g99aFollowingUnsub = db.collection("follows").doc(me).collection("following")
      .onSnapshot(function (snap) {
        G99.following.clear();
        g99aFollowingNames.clear();
        snap.docs.forEach(function (doc) {
          G99.following.add(doc.id);
          const d = doc.data() || {};
          if (d.hostName) g99aFollowingNames.set(doc.id, d.hostName);
        });
        g99aFollowingLoaded = true;
        g99aRenderFeed();
      }, function (e) {
        g99aFollowingLoaded = true;
        g99aSetRecommendStatus("Following list could not load: " + (e && e.message ? e.message : e));
      });

    // No orderBy here (avoids a composite index); sorted client-side.
    g99aDmsUnsub = db.collection("dms").where("participants", "array-contains", me)
      .onSnapshot(function (snap) {
        g99aDmDocs = snap.docs.map(function (doc) {
          return { id: doc.id, data: doc.data() || {} };
        });
        g99aUpdateDmBadge();
        g99aRenderDmList();
        // A message arriving in the open thread is already read.
        if (g99aActivePairId) {
          const active = g99aDmDocs.filter(function (d) { return d.id === g99aActivePairId; })[0];
          if (active && Math.max(0, Number(active.data.unread && active.data.unread[me]) || 0) > 0) {
            g99aResetMyUnread(g99aActivePairId);
          }
        }
      }, function (e) {
        g99aSetDmStatus("Messages could not load: " + (e && e.message ? e.message : e));
      });
  };

  G99.cleanupA = function () {
    g99aStopListeners();
    g99aProfilesLoaded = false;
    g99aFollowingLoaded = false;
    g99aDmDocs = [];
    g99aFollowingNames.clear();
    g99aActivePairId = null;
    g99aActiveOtherUid = null;
    g99aActiveOtherName = "";
    g99aEntryQueue = [];
    if (g99aEntryTimer) { clearTimeout(g99aEntryTimer); g99aEntryTimer = null; }
    const banner = $("entryBanner");
    if (banner) { banner.classList.add("hidden"); banner.classList.remove("entry-banner-show"); }
    G99.profileCache.clear();
    G99.following.clear();
    G99.feedMode = "recommend";
    g99aSetDmStatus("");
    g99aUpdateDmBadge();
    g99aShowDmList();
    g99aRenderDmList();
    g99aRenderFeed();
  };


  // --- fragments/b-room-gifts-pk.js ---
  // ===== v99 fragment B: PK battle, hourly TOP, room games/quiz, gift combo,
  // big-gift overlay handling, room lock-code hash =====
  // Inserted INSIDE the main IIFE. Relies on scope: user, db, $, show,
  // publicDisplayName, voiceRoomId, voiceRoomData, roomGiftDocs, eventMs,
  // aggregateReceivers, renderBoard, setRoomStatus, isVoiceHost, mySeatIndex,
  // myDisplayName. Integrator defines G99 before this fragment, calls
  // G99.initB() once signed in, G99.cleanupB() on sign-out, G99.tickB()
  // every 1s, and G99.onGiftShown(e) from playGiftAnimation (which also adds
  // the 'big' class for big gifts). Wrapped in its own IIFE so no local name
  // can collide with other fragments; outer `let` bindings stay live.
  (function () {
    var b99 = (typeof G99 !== "undefined" && G99 && typeof G99 === "object")
      ? G99 : (globalThis.G99 = {});

    var b99HourlyUnsub = null;
    var b99HourlyDocs = [];
    var b99HourlySig = "";
    var b99Combo = { key: "", count: 0, atMs: 0 };
    var b99AnsweredQuizAtMs = 0;
    var b99LastPick = { topic: -1, truth: -1, quiz: -1 };
    var b99PkStatusCache = null;

    var B99_BIG_GIFT_IDS = { "rocket": true, "sports-car": true, "dream-castle": true };
    var B99_PK_MS = 5 * 60 * 1000;
    var B99_COMBO_WINDOW_MS = 8000;
    var B99_DEFAULT_PK_STATUS = "Host can start a 5-minute PK. Gifts to Team A " +
      "(host + seats 1,3,5,7) vs Team B (seats 2,4,6,8) fill the bar.";

    // Own family-friendly lists (Urdu/English mix).
    var B99_TOPICS = [
      "Aaj ka din kaisa guzra? / How was your day?",
      "Apki sab se pasandeeda chai ya coffee? / Your favourite chai or coffee?",
      "Bachpan ka sab se mazaydar khel konsa tha? / Best childhood game?",
      "Agar aik din ki chutti milay to kahan jao gay? / One free day, where to?",
      "Apka favourite khana aur kyun? / Favourite food, and why?",
      "Konsi film ya drama bar bar dekh saktay ho? / A film you can rewatch?",
      "Barish mein sab se achi cheez kya lagti hai? / Best thing about rain?",
      "Apnay shehar ki sab se achi jagah konsi hai? / Best place in your city?",
      "Subah jaldi uthna ya dair tak sona? / Early bird or night owl?",
      "Konsa gana aj kal zehan mein ghoom raha hai? / Song stuck in your head?",
      "Agar superpower milay to konsi logay? / Which superpower would you pick?",
      "Doston ke sath sab se yaadgar lamha? / Best memory with friends?"
    ];
    var B99_TRUTHS = [
      "Sach batao: sab se zyada kis khanay par control nahi hota?",
      "Truth: woh konsi choti si cheez hai jo tumhein foran khush kar deti hai?",
      "Sach batao: bachpan ka favourite cartoon konsa tha?",
      "Truth: agar kal chutti ho to sab se pehle kya karo gay?",
      "Sach batao: chai zyada pasand hai ya coffee?",
      "Truth: konsi jagah dekhna tumhara sapna hai?",
      "Sach batao: mobile mein sab se zyada konsi app khulti hai?",
      "Truth: konsa gana tumhein hamesha purani yaadon mein le jata hai?",
      "Sach batao: ghar mein sab se zyada kis ke hath ka khana pasand hai?",
      "Truth: woh konsa kaam hai jo tum kal par taal detay ho?",
      "Sach batao: barish mein pakoray ya samosay?",
      "Truth: agar aik wish milay to kya mango gay?"
    ];
    // One-word answers only, so chat answers can match exactly.
    var B99_QUIZ = [
      { q: "Pakistan ka darulhukumat (capital) konsa shehar hai? One word.", a: "islamabad" },
      { q: "Pakistan ki sab se bari nadi (largest river) konsi hai? One word.", a: "indus" },
      { q: "Pakistan ki qaumi zuban (national language) konsi hai? One word.", a: "urdu" },
      { q: "Quaid-e-Azam ka surname kya tha? One word.", a: "jinnah" },
      { q: "Pakistan ki currency ka naam kya hai? One word.", a: "rupee" },
      { q: "Pakistan ka sab se bara shehar (largest city) konsa hai? One word.", a: "karachi" },
      { q: "Pakistan ka qaumi janwar (national animal) konsa hai? One word.", a: "markhor" },
      { q: "Pakistan ka qaumi phool (national flower) konsa hai? One word.", a: "jasmine" },
      { q: "Pakistan mein kitnay soobay (provinces) hain? Number in words.", a: "four" },
      { q: "Duniya ki dusri unchi choti (second-highest mountain) konsi hai?", a: "k2" },
      { q: "Pakistan ka qaumi khel (national sport) konsa hai? One word.", a: "hockey" },
      { q: "Pakistan ke parcham ka sab se bara rang (main flag colour) konsa hai? One word.", a: "green" }
    ];

    function b99El(id) {
      try { return (typeof $ === "function") ? $(id) : document.getElementById(id); }
      catch (_) { return null; }
    }
    function b99Show(el, yes) {
      if (!el) return;
      if (typeof show === "function") show(el, !!yes);
      else if (el.classList) el.classList.toggle("hidden", !yes);
    }
    function b99Status(text) {
      try { if (typeof setRoomStatus === "function") setRoomStatus(text || ""); }
      catch (_) {}
    }
    function b99ServerTs() {
      try {
        if (typeof firebase !== "undefined" && firebase.firestore &&
            firebase.firestore.FieldValue) {
          return firebase.firestore.FieldValue.serverTimestamp();
        }
      } catch (_) {}
      return null;
    }
    function b99Pick(list, kind) {
      if (!list || !list.length) return null;
      var i = Math.floor(Math.random() * list.length);
      if (list.length > 1 && i === b99LastPick[kind]) i = (i + 1) % list.length;
      b99LastPick[kind] = i;
      return list[i];
    }
    function b99InRoom() { return !!(user && db && voiceRoomId); }

    // --- Lock code hash -----------------------------------------------------
    // Simple non-crypto hash, BETA ONLY: a short code hashed this way can be
    // brute-forced by anyone who can read the room doc. It only keeps the
    // plain code out of the database; real private rooms need a server check.
    // Empty/blank code -> "" so public rooms store a falsy lockCodeHash.
    b99.hashCode = function (str) {
      var s = String(str == null ? "" : str).trim();
      if (!s) return "";
      var input = "guppa-beta:" + s;
      var h1 = 0x811c9dc5; // FNV-1a 32-bit
      var h2 = 5381;       // djb2
      for (var i = 0; i < input.length; i++) {
        var c = input.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193);
        h2 = (Math.imul(h2, 33) ^ c) | 0;
      }
      return "g99_" + (h1 >>> 0).toString(16) + "_" + (h2 >>> 0).toString(16) +
        "_" + s.length;
    };

    // --- Room chat posts (topic / truth / quiz / system) --------------------
    function b99PostRoomMessage(text, type) {
      if (!b99InRoom()) {
        b99Status("Join a room first.");
        return Promise.reject(new Error("not in a room"));
      }
      return db.collection("voiceRooms").doc(voiceRoomId)
        .collection("messages").add({
          authorUid: user.uid,
          authorName: "Guppa Topic",
          text: String(text || "").slice(0, 500),
          type: type || "topic",
          createdAt: b99ServerTs()
        });
    }
    function b99GameClick(btn, run) {
      if (!b99InRoom()) { b99Status("Join a room first."); return; }
      if (btn) btn.disabled = true;
      Promise.resolve()
        .then(run)
        .catch(function (e) {
          b99Status("Room game error: " + ((e && e.message) || e || "try again"));
        })
        .then(function () { if (btn) btn.disabled = false; });
    }
    function b99OnTopic() {
      var q = b99Pick(B99_TOPICS, "topic");
      if (!q) return;
      b99GameClick(b99El("topicBtn"), function () {
        return b99PostRoomMessage("💬 Topic: " + q, "topic");
      });
    }
    function b99OnTruth() {
      var q = b99Pick(B99_TRUTHS, "truth");
      if (!q) return;
      // type "topic" so existing topic styling applies to both game posts.
      b99GameClick(b99El("truthBtn"), function () {
        return b99PostRoomMessage("🎲 Truth: " + q, "topic");
      });
    }
    function b99OnQuiz() {
      var item = b99Pick(B99_QUIZ, "quiz");
      if (!item) return;
      b99GameClick(b99El("quizBtn"), function () {
        if (!b99InRoom()) throw new Error("Join a room first.");
        var roomId = voiceRoomId;
        // Store the quiz first so nobody answers a question that is not live.
        return db.collection("voiceRooms").doc(roomId).update({
          quiz: {
            answer: String(item.a).toLowerCase(),
            askedBy: user.uid,
            atMs: Date.now()
          }
        }).then(function () {
          return b99PostRoomMessage(
            "🧠 Quiz: " + item.q + " (answer in chat!)", "topic");
        });
      });
    }

    // Called by the integrator in sendVoiceChat before sending. Returns true
    // (swallow the chat text) only on an exact correct answer.
    b99.quizCheck = function (text) {
      try {
        var data = voiceRoomData || {};
        var quiz = data.quiz;
        if (!quiz || !quiz.answer || !b99InRoom()) return false;
        var guess = String(text == null ? "" : text).trim().toLowerCase();
        if (!guess || guess !== String(quiz.answer).trim().toLowerCase()) return false;
        var atMs = Number(quiz.atMs) || 0;
        if (atMs && atMs === b99AnsweredQuizAtMs) return true; // already claimed here
        b99AnsweredQuizAtMs = atMs;
        var name = "";
        try { name = (typeof publicDisplayName === "function" && publicDisplayName()) || ""; }
        catch (_) {}
        if (!name) {
          try { name = (typeof myDisplayName === "function" && myDisplayName()) || ""; }
          catch (_) {}
        }
        name = String(name || "User").slice(0, 40);
        var roomId = voiceRoomId;
        // Post the win and clear the quiz; attempt both even if one fails.
        b99PostRoomMessage(
          "🎉 " + name + " answered correctly: " + quiz.answer, "system"
        ).catch(function (e) {
          b99Status("Quiz result error: " + ((e && e.message) || e));
        });
        db.collection("voiceRooms").doc(roomId).update({ quiz: null })
          .catch(function (e) {
            b99Status("Quiz clear error: " + ((e && e.message) || e));
          });
        return true;
      } catch (_) {
        return false;
      }
    };

    // --- PK battle ------------------------------------------------------------
    function b99OnPkStart() {
      if (!b99InRoom()) { b99Status("Join a room first."); return; }
      if (!(typeof isVoiceHost === "function" && isVoiceHost(voiceRoomData))) {
        b99Status("Only the host can start PK.");
        return;
      }
      var pk = voiceRoomData && voiceRoomData.pk;
      if (pk && Number(pk.endsAtMs) > Date.now()) {
        b99Status("PK is already running.");
        return;
      }
      var btn = b99El("pkStartBtn");
      var now = Date.now();
      if (btn) btn.disabled = true;
      db.collection("voiceRooms").doc(voiceRoomId).update({
        pk: { startedAtMs: now, endsAtMs: now + B99_PK_MS, hostUid: user.uid }
      }).then(function () {
        b99Status("PK started — 5 minutes. Gifts fill the bar.");
        b99.tickB();
      }).catch(function (e) {
        b99Status("PK start error: " + ((e && e.message) || e));
      }).then(function () { if (btn) btn.disabled = false; });
    }

    function b99TeamUids(data, pk) {
      var teamA = {}, teamB = {};
      var hostUid = (data && data.hostUid) || (pk && pk.hostUid) || "";
      if (hostUid) teamA[hostUid] = true;
      var seats = (data && Array.isArray(data.seats)) ? data.seats : [];
      for (var i = 0; i < 8; i++) {
        var seat = seats[i];
        if (!seat || !seat.uid) continue;
        if (i % 2 === 0) teamA[seat.uid] = true;
        else teamB[seat.uid] = true;
      }
      return { a: teamA, b: teamB };
    }

    function b99RenderPk() {
      var panel = b99El("pkPanel");
      var timerEl = b99El("pkTimer");
      var startBtn = b99El("pkStartBtn");
      var barA = b99El("pkBarA");
      var barB = b99El("pkBarB");
      var statusEl = b99El("pkStatus");
      if (!panel && !timerEl && !startBtn && !barA && !barB && !statusEl) return;

      var data = voiceRoomData || null;
      var host = !!(data && typeof isVoiceHost === "function" && isVoiceHost(data));
      b99Show(startBtn, host);

      var pk = data && data.pk;
      var startedAtMs = pk ? Number(pk.startedAtMs) : 0;
      var endsAtMs = pk ? Number(pk.endsAtMs) : 0;
      var hasPk = !!(pk && startedAtMs > 0 && endsAtMs > startedAtMs);

      if (!hasPk) {
        if (timerEl) timerEl.textContent = "";
        if (barA) barA.style.width = "50%";
        if (barB) barB.style.width = "50%";
        if (startBtn) {
          startBtn.disabled = false;
          if (startBtn.textContent !== "Start PK 5 min") {
            startBtn.textContent = "Start PK 5 min";
          }
        }
        if (statusEl && b99PkStatusCache !== B99_DEFAULT_PK_STATUS) {
          b99PkStatusCache = B99_DEFAULT_PK_STATUS;
          statusEl.textContent = B99_DEFAULT_PK_STATUS;
        }
        return;
      }

      var now = Date.now();
      var ended = now >= endsAtMs;
      var teams = b99TeamUids(data, pk);
      var totalA = 0, totalB = 0;
      var docs = Array.isArray(roomGiftDocs) ? roomGiftDocs : [];
      docs.forEach(function (entry) {
        var d = entry && entry.data;
        if (!d || !d.receiverUid) return;
        var atMs = 0;
        try { atMs = (typeof eventMs === "function") ? eventMs(d) : 0; }
        catch (_) { atMs = 0; }
        // Real giftEvents in the PK window only; gifts after the end do not
        // change the result.
        if (!atMs || atMs < startedAtMs || atMs > endsAtMs) return;
        var coins = Math.max(0, Number(d.coins) || 0);
        if (teams.a[d.receiverUid]) totalA += coins;
        else if (teams.b[d.receiverUid]) totalB += coins;
      });

      var total = totalA + totalB;
      var pctA = total > 0 ? Math.round((totalA / total) * 100) : 50;
      if (barA) barA.style.width = pctA + "%";
      if (barB) barB.style.width = (100 - pctA) + "%";

      if (timerEl) {
        var remainSec = Math.max(0, Math.ceil((endsAtMs - now) / 1000));
        var mm = String(Math.floor(remainSec / 60)).padStart(2, "0");
        var ss = String(remainSec % 60).padStart(2, "0");
        timerEl.textContent = mm + ":" + ss;
      }
      if (startBtn) {
        startBtn.disabled = !ended;
        var label = ended ? "Start PK 5 min" : "PK running…";
        if (startBtn.textContent !== label) startBtn.textContent = label;
      }

      var mine = "";
      if (host) mine = " · You: Team A";
      else if (typeof mySeatIndex === "function") {
        var idx = -1;
        try { idx = mySeatIndex(data); } catch (_) {}
        if (idx >= 0) mine = " · You: Team " + (idx % 2 === 0 ? "A" : "B");
      }

      var text;
      if (ended) {
        if (totalA > totalB) text = "🏆 Team A wins PK " + totalA + "–" + totalB + " free coins.";
        else if (totalB > totalA) text = "🏆 Team B wins PK " + totalB + "–" + totalA + " free coins.";
        else text = "🤝 PK tied " + totalA + "–" + totalB + " free coins.";
      } else if (totalA > totalB) {
        text = "Team A " + totalA + " · Team B " + totalB + " free coins — Team A leading.";
      } else if (totalB > totalA) {
        text = "Team A " + totalA + " · Team B " + totalB + " free coins — Team B leading.";
      } else {
        text = "Team A " + totalA + " · Team B " + totalB + " free coins — tied.";
      }
      text += mine;
      if (statusEl && b99PkStatusCache !== text) {
        b99PkStatusCache = text;
        statusEl.textContent = text;
      }
    }

    // --- Hourly TOP hosts -----------------------------------------------------
    function b99RenderHourly() {
      var box = b99El("hourlyGiftBoard");
      if (!box || typeof renderBoard !== "function" ||
          typeof aggregateReceivers !== "function") return;
      var sinceMs = Date.now() - 60 * 60 * 1000;
      var fresh = b99HourlyDocs.filter(function (entry) {
        var atMs = 0;
        try { atMs = (typeof eventMs === "function") ? eventMs(entry && entry.data) : 0; }
        catch (_) { atMs = 0; }
        return atMs >= sinceMs;
      });
      var sig = fresh.map(function (entry) {
        var d = entry.data || {};
        return entry.id + ":" + (d.receiverUid || "") + ":" + (Number(d.coins) || 0);
      }).join("|");
      if (sig === b99HourlySig) return; // tickB runs every 1s; avoid DOM churn
      b99HourlySig = sig;
      renderBoard(box, aggregateReceivers(fresh),
        "No gifts in the last hour yet.");
    }

    function b99StartHourly() {
      if (!db || !user || b99HourlyUnsub) return;
      if (typeof firebase === "undefined" || !firebase.firestore ||
          !firebase.firestore.Timestamp) return;
      // Single-field range + orderBy on the same field: no composite index.
      var since = firebase.firestore.Timestamp.fromMillis(
        Date.now() - 60 * 60 * 1000);
      b99HourlyUnsub = db.collection("giftEvents")
        .where("createdAt", ">=", since)
        .orderBy("createdAt", "desc")
        .limit(300)
        .onSnapshot(function (snap) {
          b99HourlyDocs = (snap && snap.docs ? snap.docs : []).map(function (doc) {
            return { id: doc.id, data: doc.data() || {} };
          });
          b99HourlySig = "";
          b99RenderHourly();
        }, function () {
          b99HourlyDocs = [];
          b99HourlySig = "";
          var box = b99El("hourlyGiftBoard");
          if (box && typeof renderBoard === "function") {
            renderBoard(box, [], "Hourly gifts unavailable right now.");
          }
        });
    }

    // --- Gift combo + big overlay ---------------------------------------------
    // Integrator sets emoji/text, adds 'big' for big gifts, then calls this.
    // We append " xN" for repeats of the same sender+gift within 8s and make
    // sure 'big' never sticks onto the next (small) gift.
    b99.onGiftShown = function (e) {
      try {
        var data = e || {};
        var now = Date.now();
        var key = String(data.senderUid || data.senderName || "") + "|" +
          String(data.giftId || data.giftName || "");
        if (key && key === b99Combo.key && now - b99Combo.atMs <= B99_COMBO_WINDOW_MS) {
          b99Combo.count += 1;
        } else {
          b99Combo.key = key;
          b99Combo.count = 1;
        }
        b99Combo.atMs = now;

        var anim = b99El("giftAnimation");
        var textEl = b99El("giftAnimationText");
        var isBig = !!B99_BIG_GIFT_IDS[String(data.giftId || "")];
        if (anim && anim.classList) {
          anim.classList.toggle("big", isBig);
          anim.classList.toggle("combo", b99Combo.count >= 2);
        }
        if (textEl) {
          if (textEl.classList) {
            textEl.classList.toggle("gift-combo", b99Combo.count >= 2);
          }
          if (b99Combo.count >= 2) {
            var suffix = " x" + b99Combo.count;
            if (!String(textEl.textContent || "").endsWith(suffix)) {
              textEl.textContent = String(textEl.textContent || "") + suffix;
            }
          }
        }
        return b99Combo.count;
      } catch (_) {
        return 1;
      }
    };

    // --- Lifecycle --------------------------------------------------------------
    function b99Bind() {
      var pkBtn = b99El("pkStartBtn");
      if (pkBtn && pkBtn.onclick !== b99OnPkStart) pkBtn.onclick = b99OnPkStart;
      var topicBtn = b99El("topicBtn");
      if (topicBtn && topicBtn.onclick !== b99OnTopic) topicBtn.onclick = b99OnTopic;
      var truthBtn = b99El("truthBtn");
      if (truthBtn && truthBtn.onclick !== b99OnTruth) truthBtn.onclick = b99OnTruth;
      var quizBtn = b99El("quizBtn");
      if (quizBtn && quizBtn.onclick !== b99OnQuiz) quizBtn.onclick = b99OnQuiz;
    }

    b99.initB = function () {
      try {
        b99Bind();
        b99StartHourly();
        b99.tickB();
      } catch (_) {}
    };

    b99.cleanupB = function () {
      try {
        if (b99HourlyUnsub) { b99HourlyUnsub(); b99HourlyUnsub = null; }
      } catch (_) {}
      b99HourlyDocs = [];
      b99HourlySig = "";
      b99Combo = { key: "", count: 0, atMs: 0 };
      b99AnsweredQuizAtMs = 0;
      b99PkStatusCache = null;
      var box = b99El("hourlyGiftBoard");
      if (box) box.textContent = "";
      b99Show(b99El("pkStartBtn"), false);
      var anim = b99El("giftAnimation");
      if (anim && anim.classList) anim.classList.remove("big", "combo");
      var textEl = b99El("giftAnimationText");
      if (textEl && textEl.classList) textEl.classList.remove("gift-combo");
    };

    // Polled every 1s by the integrator: PK countdown/bar, host-only start
    // button, and hourly board expiry as the 1-hour window slides.
    b99.tickB = function () {
      try {
        b99Bind();
        b99RenderPk();
        b99RenderHourly();
      } catch (_) {}
    };
  })();


  // --- fragments/c-host-tasks-media-pwa.js ---
  /* ===== v99 fragment C: host programme, daily tasks, moment media, PWA =====
     Inserted INSIDE the main IIFE. Scope provided by integrator:
     user, db, $, show, publicDisplayName, myWallet, myPublicProfile,
     todayPKT, setWalletStatus, setMomentsStatus, voiceRoomId.
     Integrator defines G99 = { markTask(){} } before fragments; this
     fragment replaces G99.markTask with the real implementation and adds
     G99.initC() / G99.cleanupC() / G99.renderHostTasks() /
     G99.clearMomentMedia(). Moment media is handed to the post handler via
     window.__guppaMomentMedia = { imageData, audioData, audioSecs }. */

  var C_MEDIA_LIMIT = 380000; /* chars of base64 data URL, per media field */
  var C_TASKS = [
    { id: "join-room", label: "Join a voice room", hint: "Tap Join on any live room" },
    { id: "send-gift", label: "Send a gift", hint: "Send any gift in a room" },
    { id: "post-moment", label: "Post a moment", hint: "Share a post, photo or voice moment" },
    { id: "follow-user", label: "Follow someone", hint: "Follow a host or user" }
  ];
  var cInterval = null;
  var cHostApplication = null; /* cached hostApplications/{uid} data or null */
  var cHostApplying = false;
  var cClaiming = {};          /* taskId -> true while a claim is in flight */
  var cDeferredInstall = null; /* beforeinstallprompt event */
  var cRecorder = null, cRecordStream = null, cRecordChunks = [];
  var cRecordTimer = null, cRecordStartedAt = 0;

  function cServerTime() {
    try { return firebase.firestore.FieldValue.serverTimestamp(); }
    catch (e) { return new Date(); }
  }
  function cSetText(id, text) { var el = $(id); if (el) el.textContent = text || ""; }
  function cMedia() {
    if (!window.__guppaMomentMedia || typeof window.__guppaMomentMedia !== "object") {
      window.__guppaMomentMedia = { imageData: "", audioData: "", audioSecs: 0 };
    }
    return window.__guppaMomentMedia;
  }
  function cMediaStatus(text) {
    cSetText("momentMediaStatus", text);
    if (text && typeof setMomentsStatus === "function") setMomentsStatus(text);
  }

  /* ---------------- Daily tasks ---------------- */
  function cTaskKey() {
    return user ? "guppa-tasks-" + user.uid + "-" + todayPKT() : "";
  }
  function cTaskDoneMap() {
    try {
      var raw = cTaskKey() ? localStorage.getItem(cTaskKey()) : null;
      var parsed = raw ? JSON.parse(raw) : {};
      return (parsed && typeof parsed === "object") ? parsed : {};
    } catch (e) { return {}; }
  }
  function cSaveTaskDoneMap(map) {
    try { if (cTaskKey()) localStorage.setItem(cTaskKey(), JSON.stringify(map)); }
    catch (e) { /* private mode etc: task still claimable this session via render */ }
  }

  G99.markTask = function (taskId) {
    if (!user) return;
    var known = C_TASKS.some(function (t) { return t.id === taskId; });
    if (!known) return;
    var done = cTaskDoneMap();
    if (!done[taskId]) { done[taskId] = true; cSaveTaskDoneMap(done); }
    G99.renderHostTasks();
  };

  function cClaimTask(taskId, btn) {
    if (!user || !db || cClaiming[taskId]) return;
    var today = todayPKT();
    var claimKey = today + "_" + taskId;
    cClaiming[taskId] = true;
    if (btn) { btn.disabled = true; btn.textContent = "Claiming…"; }
    cSetText("tasksStatus", "Claiming +5 free coins…");
    var walletRef = db.collection("wallets").doc(user.uid);
    db.runTransaction(function (tx) {
      return tx.get(walletRef).then(function (snap) {
        if (!snap.exists) throw new Error("Wallet not ready yet. Open My wallet once, then claim.");
        var w = snap.data() || {};
        var claims = (w.taskClaims && typeof w.taskClaims === "object") ? w.taskClaims : {};
        if (claims[claimKey]) return false; /* already claimed */
        var nextClaims = {};
        Object.keys(claims).forEach(function (k) { nextClaims[k] = claims[k]; });
        nextClaims[claimKey] = true;
        var update = {};
        update.coins = (Number(w.coins) || 0) + 5;
        update.taskClaims = nextClaims;
        update.updatedAt = cServerTime();
        tx.update(walletRef, update);
        tx.set(walletRef.collection("ledger").doc("task_" + today + "_" + taskId), {
          delta: 5, currency: "coins", reason: "daily-task",
          giftId: "", otherUid: "", createdAt: cServerTime()
        });
        return true;
      });
    }).then(function (claimed) {
      cSetText("tasksStatus", claimed
        ? "+5 free coins claimed. Nice work!"
        : "Already claimed today.");
      if (claimed && typeof setWalletStatus === "function") {
        setWalletStatus("+5 free coins added (daily task).");
      }
    }).catch(function (e) {
      cSetText("tasksStatus", "Claim error: " + (e && e.message ? e.message : e));
    }).then(function () {
      delete cClaiming[taskId];
      G99.renderHostTasks();
    });
  }

  function cRenderTasks() {
    var list = $("tasksList");
    if (!list) return;
    list.textContent = "";
    if (!user) {
      var p = document.createElement("p");
      p.className = "voice-sub";
      p.textContent = "Sign in to see today's tasks.";
      list.appendChild(p);
      return;
    }
    var done = cTaskDoneMap();
    var claims = (myWallet && myWallet.taskClaims && typeof myWallet.taskClaims === "object")
      ? myWallet.taskClaims : {};
    var today = todayPKT();
    C_TASKS.forEach(function (task) {
      var isDone = !!done[task.id];
      var isClaimed = !!claims[today + "_" + task.id];
      var row = document.createElement("div");
      row.className = "task-row" + (isClaimed ? " task-claimed" : isDone ? " task-done" : "");
      var main = document.createElement("span");
      main.className = "task-main";
      var label = document.createElement("strong");
      label.textContent = (isClaimed || isDone ? "✓ " : "• ") + task.label;
      var hint = document.createElement("small");
      hint.textContent = isClaimed ? "Reward claimed today"
        : isDone ? "Done — claim your +5 free coins" : task.hint;
      main.appendChild(label);
      main.appendChild(hint);
      row.appendChild(main);
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn task-claim-btn" + (isDone && !isClaimed ? " primary" : "");
      if (isClaimed) {
        btn.textContent = "Claimed";
        btn.disabled = true;
      } else if (isDone) {
        btn.textContent = cClaiming[task.id] ? "Claiming…" : "Claim +5";
        btn.disabled = !!cClaiming[task.id];
        btn.onclick = function () { cClaimTask(task.id, btn); };
      } else {
        btn.textContent = "Pending";
        btn.disabled = true;
      }
      row.appendChild(btn);
      list.appendChild(row);
    });
  }

  /* ---------------- Host programme ---------------- */
  function cRenderHost() {
    var w = myWallet || {};
    var profile = myPublicProfile || {};
    var verified = profile.verifiedHost === true;
    cSetText("hostDiamonds", String(Math.max(0, Number(w.diamonds) || 0)));
    cSetText("hostEarnings", String(Math.max(0, Number(w.totalReceived) || 0)));
    var appStatus = cHostApplication && cHostApplication.status;
    if (verified) {
      cSetText("hostStatusText", "✓ You are a verified Guppa host. Host rooms and receive gifts.");
    } else if (appStatus === "approved") {
      cSetText("hostStatusText", "Your host application is approved. Your verified badge will appear after the admin check.");
    } else if (appStatus === "pending") {
      cSetText("hostStatusText", "Host application pending — Guppa admin will review it.");
    } else if (appStatus === "rejected") {
      cSetText("hostStatusText", "Your last host application was not approved. You can apply again.");
    } else {
      cSetText("hostStatusText", "Host voice rooms, receive gifts, earn test Diamonds.");
    }
    var btn = $("hostApplyBtn");
    if (btn) {
      if (verified) {
        btn.textContent = "✓ Verified host";
        btn.disabled = true;
      } else if (appStatus === "pending") {
        btn.textContent = "Application pending";
        btn.disabled = true;
      } else if (appStatus === "approved") {
        btn.textContent = "Application approved";
        btn.disabled = true;
      } else {
        btn.textContent = cHostApplying ? "Applying…" : "Apply to become host";
        btn.disabled = cHostApplying || !user;
      }
    }
    if (appStatus === "pending") cSetText("hostApplyStatus", "Status: pending review.");
    else if (appStatus === "approved") cSetText("hostApplyStatus", "Status: approved.");
    else if (appStatus === "rejected") cSetText("hostApplyStatus", "Status: rejected — you may re-apply.");
  }

  function cLoadHostApplication() {
    if (!user || !db) return Promise.resolve();
    return db.collection("hostApplications").doc(user.uid).get().then(function (snap) {
      cHostApplication = snap.exists ? (snap.data() || {}) : null;
      cRenderHost();
    }).catch(function (e) {
      cSetText("hostApplyStatus", "Could not load host status: " + (e && e.message ? e.message : e));
    });
  }

  function cApplyHost() {
    if (!user || !db || cHostApplying) return;
    if (cHostApplication && (cHostApplication.status === "pending" ||
        cHostApplication.status === "approved")) return;
    cHostApplying = true;
    cRenderHost();
    cSetText("hostApplyStatus", "Sending your host application…");
    var now = cServerTime();
    db.collection("hostApplications").doc(user.uid).set({
      uid: user.uid,
      name: String(publicDisplayName() || "Guppa user").slice(0, 40),
      status: "pending",
      createdAt: now,
      updatedAt: now
    }, { merge: true }).then(function () {
      cHostApplication = { uid: user.uid, status: "pending" };
      cSetText("hostApplyStatus", "Application sent. Status: pending review.");
    }).catch(function (e) {
      cSetText("hostApplyStatus", "Apply error: " + (e && e.message ? e.message : e));
    }).then(function () {
      cHostApplying = false;
      cRenderHost();
    });
  }

  G99.renderHostTasks = function () {
    cRenderHost();
    cRenderTasks();
  };

  /* ---------------- Moments media: photo ---------------- */
  function cRenderMediaPreview() {
    var box = $("momentMediaPreview");
    if (!box) return;
    box.textContent = "";
    var media = cMedia();
    if (media.imageData) {
      var img = document.createElement("img");
      img.className = "moment-media-img";
      img.alt = "Moment photo preview";
      img.src = media.imageData;
      box.appendChild(img);
    }
    if (media.audioData) {
      var audio = document.createElement("audio");
      audio.className = "moment-media-audio";
      audio.controls = true;
      audio.src = media.audioData;
      box.appendChild(audio);
      var note = document.createElement("p");
      note.className = "voice-sub";
      note.textContent = "Voice moment ready" +
        (media.audioSecs ? " (" + media.audioSecs + "s)" : "") + ".";
      box.appendChild(note);
    }
    if (media.imageData || media.audioData) {
      var clear = document.createElement("button");
      clear.type = "button";
      clear.className = "btn moment-media-clear";
      clear.textContent = "Remove media";
      clear.onclick = function () { G99.clearMomentMedia(); };
      box.appendChild(clear);
    }
  }

  function cDrawToDataUrl(source, width, height) {
    var scale = Math.min(1, 800 / Math.max(width, height));
    var canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    var ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.72);
  }

  function cHandlePhotoFile(file) {
    if (!file) return;
    if (file.type && file.type.indexOf("image/") !== 0) {
      cMediaStatus("Please choose an image file.");
      return;
    }
    cMediaStatus("Preparing photo…");
    var finish = function (dataUrl) {
      if (!dataUrl || dataUrl.length > C_MEDIA_LIMIT) {
        cMediaStatus("Photo is too large even after resizing (limit about 380 KB). " +
          "Please choose a smaller photo.");
        return;
      }
      cMedia().imageData = dataUrl;
      cRenderMediaPreview();
      cMediaStatus("Photo ready. Add a caption (optional) and tap Post moment.");
    };
    var fail = function () {
      cMediaStatus("Could not read that photo. Please try another image.");
    };
    if (window.createImageBitmap) {
      createImageBitmap(file).then(function (bitmap) {
        try {
          finish(cDrawToDataUrl(bitmap, bitmap.width, bitmap.height));
        } catch (e) { fail(); }
        if (bitmap.close) bitmap.close();
      }).catch(function () { cPhotoViaImageTag(file, finish, fail); });
    } else {
      cPhotoViaImageTag(file, finish, fail);
    }
  }

  function cPhotoViaImageTag(file, finish, fail) {
    var url = URL.createObjectURL(file);
    var img = new Image();
    img.onload = function () {
      try { finish(cDrawToDataUrl(img, img.naturalWidth, img.naturalHeight)); }
      catch (e) { fail(); }
      URL.revokeObjectURL(url);
    };
    img.onerror = function () { URL.revokeObjectURL(url); fail(); };
    img.src = url;
  }

  /* ---------------- Moments media: voice ---------------- */
  function cStopRecordTracks() {
    if (cRecordStream) {
      cRecordStream.getTracks().forEach(function (t) { t.stop(); });
      cRecordStream = null;
    }
    if (cRecordTimer) { clearInterval(cRecordTimer); cRecordTimer = null; }
  }
  function cSetVoiceBtn(recording, secsLeft) {
    var btn = $("momentVoiceBtn");
    if (!btn) return;
    btn.classList.toggle("recording", !!recording);
    btn.textContent = recording
      ? "⏹ Stop recording (" + secsLeft + "s left)"
      : "🎤 Voice moment";
  }

  function cFinishRecording() {
    var secs = Math.max(1, Math.min(30,
      Math.round((Date.now() - cRecordStartedAt) / 1000)));
    var type = (cRecorder && cRecorder.mimeType) || "audio/webm";
    var blob = new Blob(cRecordChunks, { type: type });
    cRecorder = null;
    cRecordChunks = [];
    cStopRecordTracks();
    cSetVoiceBtn(false);
    if (!blob.size) { cMediaStatus("No voice was recorded. Please try again."); return; }
    var reader = new FileReader();
    reader.onload = function () {
      var dataUrl = String(reader.result || "");
      if (dataUrl.length > C_MEDIA_LIMIT) {
        cMediaStatus("Voice note is too large (limit about 380 KB). " +
          "Please record a shorter voice moment.");
        return;
      }
      var media = cMedia();
      media.audioData = dataUrl;
      media.audioSecs = secs;
      cRenderMediaPreview();
      cMediaStatus("Voice moment ready (" + secs + "s). Tap Post moment to share it.");
    };
    reader.onerror = function () { cMediaStatus("Could not save that voice note. Please try again."); };
    reader.readAsDataURL(blob);
  }

  function cToggleVoice() {
    if (cRecorder && cRecorder.state === "recording") {
      try { cRecorder.stop(); } catch (e) { /* onstop still fires or cleanup below */ }
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia ||
        typeof MediaRecorder === "undefined") {
      cMediaStatus("Voice moments are not supported in this browser. " +
        "Try Chrome on Android, or post a photo/text moment.");
      return;
    }
    cMediaStatus("Asking for microphone permission…");
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      cRecordStream = stream;
      cRecordChunks = [];
      var mime = "";
      ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]
        .some(function (m) {
          if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) {
            mime = m; return true;
          }
          return false;
        });
      try {
        cRecorder = mime ? new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 32000 })
                         : new MediaRecorder(stream);
      } catch (e) {
        cRecorder = new MediaRecorder(stream);
      }
      cRecorder.ondataavailable = function (ev) {
        if (ev.data && ev.data.size) cRecordChunks.push(ev.data);
      };
      cRecorder.onstop = cFinishRecording;
      cRecorder.onerror = function () {
        cRecorder = null; cRecordChunks = [];
        cStopRecordTracks(); cSetVoiceBtn(false);
        cMediaStatus("Recording failed. Please try again.");
      };
      cRecordStartedAt = Date.now();
      cRecorder.start();
      cSetVoiceBtn(true, 30);
      cMediaStatus("Recording… tap Stop when finished (max 30 seconds).");
      cRecordTimer = setInterval(function () {
        var elapsed = Math.floor((Date.now() - cRecordStartedAt) / 1000);
        var left = Math.max(0, 30 - elapsed);
        cSetVoiceBtn(true, left);
        if (left <= 0 && cRecorder && cRecorder.state === "recording") {
          try { cRecorder.stop(); } catch (e) { /* ignore */ }
        }
      }, 250);
    }).catch(function () {
      cSetVoiceBtn(false);
      cMediaStatus("Microphone permission was not given, so no voice moment was recorded.");
    });
  }

  G99.clearMomentMedia = function () {
    if (cRecorder && cRecorder.state === "recording") {
      cRecorder.onstop = null;
      try { cRecorder.stop(); } catch (e) { /* ignore */ }
      cRecorder = null; cRecordChunks = [];
    }
    cStopRecordTracks();
    cSetVoiceBtn(false);
    window.__guppaMomentMedia = { imageData: "", audioData: "", audioSecs: 0 };
    var file = $("momentPhotoFile");
    if (file) file.value = "";
    cRenderMediaPreview();
    cSetText("momentMediaStatus", "");
  };

  /* ---------------- PWA ---------------- */
  function cRegisterServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    var host = window.location.hostname;
    var secure = window.location.protocol === "https:" ||
      host === "localhost" || host === "127.0.0.1";
    if (!secure) return;
    navigator.serviceWorker.register("sw.js").catch(function () {
      /* Offline/install is a bonus; never break the app for it. */
    });
  }

  window.addEventListener("beforeinstallprompt", function (ev) {
    ev.preventDefault();
    cDeferredInstall = ev;
    cSetText("installStatus", "Guppa can be installed on this device.");
  });
  window.addEventListener("appinstalled", function () {
    cDeferredInstall = null;
    cSetText("installStatus", "Guppa installed. Find it on your home screen.");
  });

  function cInstallClick() {
    if (cDeferredInstall) {
      var promptEvent = cDeferredInstall;
      cDeferredInstall = null;
      promptEvent.prompt();
      if (promptEvent.userChoice) {
        promptEvent.userChoice.then(function (choice) {
          cSetText("installStatus", choice && choice.outcome === "accepted"
            ? "Installing Guppa…"
            : "Install cancelled. You can install any time from here.");
        }).catch(function () { /* ignore */ });
      }
      return;
    }
    var ua = navigator.userAgent || "";
    if (/iphone|ipad|ipod/i.test(ua)) {
      cSetText("installStatus",
        "On iPhone: tap the Share button in Safari, then “Add to Home Screen”.");
    } else if (/android/i.test(ua)) {
      cSetText("installStatus",
        "On Android: open the Chrome menu (⋮), then tap “Add to Home screen” / “Install app”.");
    } else {
      cSetText("installStatus",
        "Use your browser menu and choose “Install app” or “Add to Home screen”. " +
        "If Guppa is already installed, open it from your home screen.");
    }
  }

  /* ---------------- Wiring / lifecycle ---------------- */
  function cBindOnce() {
    var applyBtn = $("hostApplyBtn");
    if (applyBtn && !applyBtn.dataset.cBound) {
      applyBtn.dataset.cBound = "1";
      applyBtn.onclick = cApplyHost;
    }
    var installBtn = $("installAppBtn");
    if (installBtn && !installBtn.dataset.cBound) {
      installBtn.dataset.cBound = "1";
      installBtn.onclick = cInstallClick;
    }
    var photo = $("momentPhotoFile");
    if (photo && !photo.dataset.cBound) {
      photo.dataset.cBound = "1";
      photo.onchange = function () {
        cHandlePhotoFile(photo.files && photo.files[0]);
      };
    }
    var voiceBtn = $("momentVoiceBtn");
    if (voiceBtn && !voiceBtn.dataset.cBound) {
      voiceBtn.dataset.cBound = "1";
      voiceBtn.onclick = cToggleVoice;
    }
  }

  G99.initC = function () {
    cBindOnce();
    cMedia();
    G99.renderHostTasks();
    cLoadHostApplication();
    if (cInterval) clearInterval(cInterval);
    cInterval = setInterval(function () {
      /* Joining a room counts even if the integrator forgets markTask. */
      if (user && voiceRoomId && !cTaskDoneMap()["join-room"]) {
        G99.markTask("join-room");
        return;
      }
      G99.renderHostTasks();
    }, 2000);
  };

  G99.cleanupC = function () {
    if (cInterval) { clearInterval(cInterval); cInterval = null; }
    cHostApplication = null;
    cHostApplying = false;
    cClaiming = {};
    G99.clearMomentMedia();
  };

  /* Bind + register immediately too, so install/media work before sign-in;
     initC re-binds idempotently once signed in. */
  cBindOnce();
  cMedia();
  cRegisterServiceWorker();


  // v99 init poll: start modules on sign-in, clean on sign-out, tick room UI.
  let g99InitFor = null, g99PrevSeatUids = new Set(), g99PrevRoomId = null;
  setInterval(() => {
    if (user && db && g99InitFor !== user.uid) {
      g99InitFor = user.uid;
      try { G99.initA && G99.initA(); } catch (e) {}
      try { G99.initB && G99.initB(); } catch (e) {}
      try { G99.initC && G99.initC(); } catch (e) {}
    }
    if (!user && g99InitFor) {
      g99InitFor = null;
      try { G99.cleanupA && G99.cleanupA(); } catch (e) {}
      try { G99.cleanupB && G99.cleanupB(); } catch (e) {}
      try { G99.cleanupC && G99.cleanupC(); } catch (e) {}
    }
    if (user && G99.tickB) { try { G99.tickB(); } catch (e) {} }
    // VIP entry effect: detect newly seated/host uids in current room.
    if (voiceRoomId && voiceRoomData) {
      const cur = new Set();
      if (voiceRoomData.hostUid) cur.add(voiceRoomData.hostUid);
      (Array.isArray(voiceRoomData.seats) ? voiceRoomData.seats : []).forEach(s => { if (s && s.uid) cur.add(s.uid); });
      if (g99PrevRoomId !== voiceRoomId) { g99PrevRoomId = voiceRoomId; g99PrevSeatUids = cur; }
      else {
        const joined = [...cur].filter(uid => !g99PrevSeatUids.has(uid));
        if (joined.length && G99.onRoomSeatsChanged) {
          try { G99.onRoomSeatsChanged(g99PrevSeatUids, voiceRoomData.seats || [], voiceRoomData.hostUid); } catch (e) {}
        }
        g99PrevSeatUids = cur;
      }
    } else { g99PrevRoomId = null; g99PrevSeatUids = new Set(); }
  }, 1000);
  document.addEventListener("guppa-feed", (e) => {
    G99.feedMode = e.detail === "following" ? "following" : "recommend";
    if (G99.renderRecommend) { try { G99.renderRecommend(); } catch (_) {} }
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
    if (rec) rec.onclick = function () { rec.classList.add("active"); if (fol) fol.classList.remove("active"); goTab("video"); document.dispatchEvent(new CustomEvent("guppa-feed", { detail: "recommend" })); };
    if (fol) fol.onclick = function () { fol.classList.add("active"); if (rec) rec.classList.remove("active"); goTab("video"); document.dispatchEvent(new CustomEvent("guppa-feed", { detail: "following" })); };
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

/* v101 fragment B */
/* ======================================================================
   Guppa v101 fragment B — features 4-7
   4. Search + filters (people prefix search, room chips, country filter)
   5. Profile photo upload / cover gradient / voice intro
   6. Events, lucky spin, families
   7. Live captions + Urdu<->English phrase translation (own mic only)

   INTEGRATION CONTRACT
   - Load AFTER js/app.js. This is a guarded standalone IIFE: app.js keeps
     db/user/els private inside its own IIFE (verified in v100), so this
     fragment uses the Firebase compat globals the page already loads
     (firebase.auth() / firebase.firestore()) and its own auth listener.
     It also works if inlined inside the app IIFE.
   - HTML blocks come from fragment-b.html; any block whose ids are
     missing is self-injected at the same anchor, so a missed paste
     degrades gracefully. CSS: fragment-b.css after styles.css.
   - Optional integrator hooks (set before or after load):
       window.GuppaB.openProfile = function (uid) { ... }  // exact profile open
     Without it, tapping a search result clicks the matching Recommend
     card if present, else tells the user honestly. Adding data-uid to
     .rec-card in the v101 render makes avatar/voice matching exact;
     until then recommend cards are matched by name + country text.
   - Rules: photo/cover/voiceIntro, lucky-spin and families writes need
     the v101 Firestore rules diff in NOTES-B.md. Until published those
     saves fail with permission-denied and the UI says so plainly.
     Search, filters, events and captions work on v100 rules.
   - No fake data, no GPS/fake distance, free DM untouched.
   ====================================================================== */
(function () {
  "use strict";
  if (window.__guppaFragB) return;
  window.__guppaFragB = true;

  var $ = function (id) { return document.getElementById(id); };
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function setText(id, text) { var n = $(id); if (n) n.textContent = text || ""; }
  function showNode(n, yes) { if (n) n.classList.toggle("hidden", !yes); }
  function errText(e) { return (e && e.message) ? e.message : String(e || "error"); }
  function isPermissionError(e) {
    return e && (e.code === "permission-denied" ||
      /permission|insufficient/i.test(String(e.message || "")));
  }
  function todayPKT() {
    try {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Karachi", year: "numeric", month: "2-digit", day: "2-digit"
      }).format(new Date());
    } catch (_) {
      var d = new Date();
      return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") +
        "-" + String(d.getDate()).padStart(2, "0");
    }
  }
  function serverTs() {
    try { return firebase.firestore.FieldValue.serverTimestamp(); }
    catch (_) { return new Date(); }
  }
  /* Only https URLs and our own resized data images are ever put in <img>. */
  function safePhotoSrc(v) {
    var s = String(v || "").trim();
    if (/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s)) return s;
    try { return new URL(s).protocol === "https:" ? s : ""; } catch (_) { return ""; }
  }
  function safeAudioSrc(v) {
    var s = String(v || "").trim();
    return /^data:audio\/[a-z0-9.+-]+(;codecs=[a-z0-9.+-]+)?;base64,[A-Za-z0-9+/=]+$/i.test(s) ? s : "";
  }
  function avatarInto(box, name, photoURL) {
    if (!box) return;
    var src = safePhotoSrc(photoURL);
    box.textContent = "";
    if (src) {
      var img = document.createElement("img");
      img.alt = "";
      img.onerror = function () {
        box.textContent = (name || "?").trim().charAt(0).toUpperCase() || "?";
      };
      img.src = src;
      box.appendChild(img);
    } else {
      box.textContent = (name || "?").trim().charAt(0).toUpperCase() || "?";
    }
  }

  var COVERS = ["sunset", "ocean", "grape", "mint", "rose", "night"];
  var MEDIA_CAP = 380000; /* chars of base64 dataURL; rules cap is 400000 */

  var db = null, user = null, myProfile = null;
  var unsubs = [], observers = [], timers = [];
  var profileCache = new Map(); /* uid -> publicProfiles doc (limit 50) */
  var sharedAudio = null, sharedAudioKey = "";

  function playVoiceIntro(key, dataUrl, btn) {
    var src = safeAudioSrc(dataUrl);
    if (!src) return;
    if (sharedAudio && sharedAudioKey === key && !sharedAudio.paused) {
      sharedAudio.pause();
      if (btn) btn.textContent = btn.dataset.gbPlayLabel || "▶ Voice intro";
      return;
    }
    if (sharedAudio) sharedAudio.pause();
    sharedAudio = new Audio(src);
    sharedAudioKey = key;
    if (btn) {
      if (!btn.dataset.gbPlayLabel) btn.dataset.gbPlayLabel = btn.textContent;
      btn.textContent = "⏹ Stop";
      sharedAudio.onended = sharedAudio.onpause = function () {
        btn.textContent = btn.dataset.gbPlayLabel || "▶ Voice intro";
      };
    }
    sharedAudio.play().catch(function () {
      if (btn) btn.textContent = btn.dataset.gbPlayLabel || "▶ Voice intro";
    });
  }

  /* ------------------------------------------------------------------ */
  /* Self-inject any missing HTML block (same ids as fragment-b.html)    */
  /* ------------------------------------------------------------------ */
  function injectHtml(html) {
    var t = document.createElement("template");
    t.innerHTML = html.trim();
    return t.content;
  }
  var HOME_TOOLS_HTML =
    '<div id="gbHomeTools" class="gb-tools">' +
    '<div class="gb-search-row">' +
    '<input id="gbSearchInput" type="search" maxlength="40" autocomplete="off" placeholder="🔎 Search people by name…" aria-label="Search people by name">' +
    '<select id="gbCountryFilter" aria-label="Filter recommend by country">' +
    '<option value="">All countries</option><option>Pakistan</option><option>India</option>' +
    '<option>United Arab Emirates</option><option>Saudi Arabia</option><option>United Kingdom</option>' +
    '<option>United States</option><option>Canada</option><option>Other</option></select></div>' +
    '<p id="gbSearchStatus" class="gb-status" role="status"></p>' +
    '<div id="gbSearchResults" class="gb-search-results"></div>' +
    '<p id="gbCountryEmpty" class="gb-empty hidden">No recommend profiles from this country yet. Real profiles appear here as people join.</p>' +
    '<div id="gbEventsCard" class="gb-card"><h3>📅 Guppa Events</h3>' +
    '<div class="gb-event-row"><span class="gb-event-main"><strong>Daily Urdu Gupshup</strong>' +
    '<small id="gbEventDailyText">Every day 9:00 PM PKT in Chatroom voice rooms.</small></span>' +
    '<button id="gbEventJoinBtn" class="btn primary gb-event-btn" type="button">Open Chatroom</button></div>' +
    '<div class="gb-event-row"><span class="gb-event-main"><strong>🏆 Weekly top host</strong>' +
    '<small id="gbEventTopHost">Loading real gift leaderboard…</small></span>' +
    '<button id="gbEventBoardBtn" class="btn gb-event-btn" type="button">See leaderboard</button></div>' +
    '<p class="gb-note">Real events only — no invented counts. The 9 PM room opens when a real host creates it in Chatroom.</p>' +
    "</div></div>";
  var ROOM_TOOLS_HTML =
    '<div id="gbRoomTools" class="gb-tools">' +
    '<input id="gbRoomSearch" type="search" maxlength="60" autocomplete="off" placeholder="🔎 Search rooms by title or host…" aria-label="Search rooms by title or host">' +
    '<div id="gbRoomChips" class="gb-chips" role="group" aria-label="Filter rooms">' +
    ["All", "Urdu", "English", "Urdu Gupshup", "English Practice", "Singing", "Quiz", "General"]
      .map(function (c) {
        return '<button type="button" class="gb-chip' + (c === "All" ? " active" : "") +
          '" data-gb-room-filter="' + c + '">' + c + "</button>";
      }).join("") +
    '</div><p id="gbRoomFilterEmpty" class="gb-empty hidden">No live room matches this search/filter right now.</p></div>';
  var CAPTION_HTML =
    '<div id="gbCaptionBar" class="gb-caption-bar">' +
    '<button id="gbCaptionToggle" class="btn" type="button" aria-pressed="false">💬 Captions: Off</button>' +
    '<select id="gbCaptionLang" aria-label="Caption language">' +
    '<option value="ur-PK">اردو (ur-PK)</option><option value="en-US">English (en-US)</option></select>' +
    '<span id="gbCaptionNote" class="gb-note">Captions your own voice only.</span></div>' +
    '<div id="gbCaptionOverlay" class="gb-caption-overlay hidden" aria-live="polite">' +
    '<div id="gbCaptionText" class="gb-caption-text"></div>' +
    '<div id="gbCaptionTranslation" class="gb-caption-translation"></div></div>';
  var ME_HTML =
    '<div id="gbPhotoCard" class="gb-card"><h3>🖼️ My photo, cover &amp; voice intro</h3>' +
    '<label class="btn gb-file-btn">📷 Upload profile photo<input id="gbPhotoFile" type="file" accept="image/*" class="hidden"></label>' +
    '<p class="gb-note">Photo is resized to max 400px on your phone before saving. Needs the v101 rules update (see NOTES-B.md) — until then the save will be refused by Firestore.</p>' +
    '<p class="gb-label">Profile cover</p><div id="gbCoverRow" class="gb-cover-row" role="group" aria-label="Choose profile cover">' +
    COVERS.map(function (c) {
      return '<button type="button" class="gb-cover-swatch gb-cover-' + c +
        '" data-gb-cover="' + c + '" aria-label="' + c + ' cover"></button>';
    }).join("") + "</div>" +
    '<div class="gb-row"><button id="gbVoiceRecordBtn" class="btn" type="button">🎤 Record voice intro (15s)</button>' +
    '<button id="gbVoiceOwnPlayBtn" class="btn hidden" type="button">▶ Play mine</button></div>' +
    '<p id="gbPhotoStatus" class="gb-status" role="status"></p></div>' +
    '<div id="gbSpinCard" class="gb-card"><h3>🎡 Lucky spin</h3>' +
    '<p class="gb-note" style="color:#fff;font-weight:900;text-shadow:0 1px 6px rgba(0,0,0,.35)">One free spin every day (Pakistan time). Win 1, 2, 5 or 10 free coins. Free test coins only — no cash value.</p>' +
    '<div class="gb-wheel-wrap"><div class="gb-wheel-pointer" aria-hidden="true">▼</div>' +
    '<div id="gbWheel" class="gb-wheel" aria-hidden="true">' +
    [1, 2, 5, 10, 2, 1, 5, 2].map(function (n, i) {
      return '<span class="gb-wheel-label" style="--a:' + (i * 45) + 'deg">' + n + "</span>";
    }).join("") +
    '<span class="gb-wheel-hub">G</span></div></div>' +
    '<button id="gbSpinBtn" class="btn primary" type="button">Spin free</button>' +
    '<p id="gbSpinStatus" class="gb-status" role="status"></p></div>' +
    '<div id="gbFamiliesCard" class="gb-card"><h3>👨‍👩‍👧 Families</h3>' +
    '<p class="gb-note">Real groups made by real Guppa users. Create one, or join one below.</p>' +
    '<div class="gb-search-row"><input id="gbFamilyName" type="text" maxlength="40" autocomplete="off" placeholder="New family name…" aria-label="New family name">' +
    '<button id="gbFamilyCreateBtn" class="btn primary" type="button">Create</button></div>' +
    '<input id="gbFamilySearch" type="search" maxlength="40" autocomplete="off" placeholder="🔎 Search families…" aria-label="Search families">' +
    '<p id="gbFamiliesStatus" class="gb-status" role="status"></p>' +
    '<div id="gbFamilyList" class="gb-family-list"></div>' +
    '<div id="gbFamilyPage" class="gb-family-page hidden">' +
    '<button id="gbFamilyBackBtn" class="btn" type="button">← All families</button>' +
    '<h4 id="gbFamilyPageName">Family</h4><p id="gbFamilyPageMeta" class="gb-note"></p>' +
    '<div id="gbFamilyMembers" class="gb-family-members"></div>' +
    '<div class="gb-row"><button id="gbFamilyJoinBtn" class="btn primary" type="button">Join family</button>' +
    '<button id="gbFamilyLeaveBtn" class="btn hidden" type="button">Leave family</button>' +
    '<button id="gbFamilyDeleteBtn" class="btn danger hidden" type="button">Delete family</button></div>' +
    "</div></div>";

  function ensureUi() {
    var homeTop = $("homeTop"), rec = $("recommendSection");
    if (homeTop && !$("gbHomeTools")) {
      if (rec && rec.parentNode === homeTop) homeTop.insertBefore(injectHtml(HOME_TOOLS_HTML), rec);
      else homeTop.appendChild(injectHtml(HOME_TOOLS_HTML));
    }
    var voiceHome = $("voiceHome");
    if (voiceHome && !$("gbRoomTools")) {
      var create = voiceHome.querySelector(".voice-create");
      if (create && create.nextSibling) voiceHome.insertBefore(injectHtml(ROOM_TOOLS_HTML), create.nextSibling);
      else if (create) voiceHome.appendChild(injectHtml(ROOM_TOOLS_HTML));
      else voiceHome.insertBefore(injectHtml(ROOM_TOOLS_HTML), voiceHome.firstChild);
    }
    var roomScreen = $("voiceRoomScreen");
    if (roomScreen && !$("gbCaptionBar")) {
      var head = roomScreen.querySelector(".voice-room-head");
      if (head && head.nextSibling) roomScreen.insertBefore(injectHtml(CAPTION_HTML), head.nextSibling);
      else roomScreen.insertBefore(injectHtml(CAPTION_HTML), roomScreen.firstChild);
    }
    var bio = $("profileBio");
    if (bio && !$("gbVoicePlayBtn")) {
      var play = el("button", "btn gb-voice-play hidden", "▶ Voice intro");
      play.type = "button"; play.id = "gbVoicePlayBtn";
      bio.parentNode.insertBefore(play, bio.nextSibling);
    }
    var edit = $("profileEditCard"), profileSection = $("profileSection");
    if (profileSection && !$("gbPhotoCard")) {
      if (edit && edit.nextSibling) profileSection.insertBefore(injectHtml(ME_HTML), edit.nextSibling);
      else profileSection.appendChild(injectHtml(ME_HTML));
    }
  }

  /* ================================================================== */
  /* 4. Search + filters                                                */
  /* ================================================================== */
  var searchTimer = null, searchSeq = 0;
  function openProfileBestEffort(uid, name) {
    if (window.GuppaB && typeof window.GuppaB.openProfile === "function") {
      window.GuppaB.openProfile(uid);
      return;
    }
    /* Fallback: click the matching Recommend card (exact if data-uid). */
    var cards = document.querySelectorAll("#recommendFeed .rec-card");
    for (var i = 0; i < cards.length; i++) {
      var match = cards[i].dataset && cards[i].dataset.uid === uid;
      if (!match) {
        var nameEl = cards[i].querySelector(".rec-name");
        match = nameEl && nameEl.textContent === name;
      }
      if (match) {
        var main = cards[i].querySelector(".rec-main");
        if (main) { main.click(); return; }
      }
    }
    setText("gbSearchStatus",
      "Found " + name + ". Open them from Recommend below to view the full profile.");
  }
  function personRow(p) {
    var row = el("div", "gb-person");
    row.setAttribute("role", "button");
    row.tabIndex = 0;
    var av = el("span", "gb-person-avatar");
    avatarInto(av, p.displayName, p.photoURL);
    var info = el("span", "gb-person-info");
    info.appendChild(el("strong", "gb-person-name", p.displayName || "Guppa user"));
    var meta = [p.country || "", p.language || ""].filter(Boolean).join(" · ");
    var followers = Math.max(0, Number(p.followersCount) || 0);
    info.appendChild(el("span", "gb-person-meta",
      (meta || "Guppa member") + " · " + followers +
      (followers === 1 ? " follower" : " followers")));
    row.appendChild(av); row.appendChild(info);
    if (safeAudioSrc(p.voiceIntro)) {
      var vb = el("button", "gb-voice-mini", "▶ Voice");
      vb.type = "button";
      vb.dataset.gbPlayLabel = "▶ Voice";
      vb.addEventListener("click", function (ev) {
        ev.stopPropagation();
        playVoiceIntro("search:" + p.uid, p.voiceIntro, vb);
      });
      row.appendChild(vb);
    }
    var open = function () { openProfileBestEffort(p.uid, p.displayName || "Guppa user"); };
    row.addEventListener("click", open);
    row.addEventListener("keydown", function (ev) {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); open(); }
    });
    return row;
  }
  function runPeopleSearch(q) {
    var box = $("gbSearchResults");
    if (!box) return;
    var seq = ++searchSeq;
    q = q.trim();
    if (!q) { box.textContent = ""; setText("gbSearchStatus", ""); return; }
    if (!db || !user) { setText("gbSearchStatus", "Sign in to search people."); return; }
    setText("gbSearchStatus", "Searching real Guppa profiles…");
    /* Firestore prefix search is case-sensitive: try as-typed, Capitalised
       and UPPER variants, merge, then client-filter by includes. */
    var variants = [];
    [q, q.charAt(0).toUpperCase() + q.slice(1), q.toUpperCase()].forEach(function (v) {
      if (variants.indexOf(v) === -1) variants.push(v);
    });
    var queries = variants.map(function (v) {
      return db.collection("publicProfiles")
        .orderBy("displayName").startAt(v).endAt(v + "\uf8ff").limit(20).get()
        .catch(function () { return null; });
    });
    /* Client-filter fallback over the cached profiles (substring match). */
    var cached = [];
    profileCache.forEach(function (p, uid) {
      if (p && String(p.displayName || "").toLowerCase().indexOf(q.toLowerCase()) !== -1) {
        cached.push(Object.assign({}, p, { uid: uid }));
      }
    });
    Promise.all(queries).then(function (snaps) {
      if (seq !== searchSeq) return; /* a newer search superseded this one */
      var byUid = new Map();
      cached.forEach(function (p) { byUid.set(p.uid, p); });
      snaps.forEach(function (snap) {
        if (!snap) return;
        snap.forEach(function (doc) {
          byUid.set(doc.id, Object.assign({}, doc.data() || {}, { uid: doc.id }));
        });
      });
      var ql = q.toLowerCase();
      var rows = Array.from(byUid.values()).filter(function (p) {
        return p.uid !== user.uid &&
          String(p.displayName || "").toLowerCase().indexOf(ql) !== -1;
      }).sort(function (a, b) {
        return String(a.displayName || "").localeCompare(String(b.displayName || ""));
      }).slice(0, 20);
      box.textContent = "";
      if (!rows.length) {
        setText("gbSearchStatus",
          "No Guppa user found for “" + q + "”. Try the start of their name.");
        return;
      }
      setText("gbSearchStatus", rows.length +
        (rows.length === 1 ? " person found." : " people found."));
      rows.forEach(function (p) { box.appendChild(personRow(p)); });
    }).catch(function (e) {
      if (seq === searchSeq) setText("gbSearchStatus", "Search error: " + errText(e));
    });
  }

  /* Country filter over rendered Recommend cards (client-side). */
  function applyCountryFilter() {
    var sel = $("gbCountryFilter"), feed = $("recommendFeed");
    if (!sel || !feed) return;
    var country = sel.value;
    var cards = feed.querySelectorAll(".rec-card");
    var visible = 0;
    cards.forEach(function (card) {
      var meta = card.querySelector(".rec-meta");
      var text = meta ? meta.textContent : "";
      var ok = !country || text.indexOf(country) === 0 ||
        text.indexOf(country + " ·") !== -1;
      card.classList.toggle("gb-filtered-out", !ok);
      if (ok) visible++;
    });
    showNode($("gbCountryEmpty"), !!country && cards.length > 0 && visible === 0);
  }

  /* Room search + chips over rendered room cards (client-side). */
  var roomFilter = "All";
  function applyRoomFilter() {
    var list = $("voiceRoomList");
    if (!list) return;
    var input = $("gbRoomSearch");
    var q = input ? input.value.trim().toLowerCase() : "";
    var cards = list.querySelectorAll(".voice-room-card");
    var visible = 0;
    cards.forEach(function (card) {
      var title = card.querySelector("h4");
      var host = card.querySelector(".voice-room-host");
      var pills = Array.from(card.querySelectorAll(".voice-pill"))
        .map(function (p) { return p.textContent.trim(); });
      var hay = ((title ? title.textContent : "") + " " +
        (host ? host.textContent : "")).toLowerCase();
      var okSearch = !q || hay.indexOf(q) !== -1;
      /* Urdu/English chips match the language pill; the rest match topic. */
      var okChip = roomFilter === "All" || pills.indexOf(roomFilter) !== -1;
      var ok = okSearch && okChip;
      card.classList.toggle("gb-filtered-out", !ok);
      if (ok) visible++;
    });
    showNode($("gbRoomFilterEmpty"),
      cards.length > 0 && visible === 0 && (!!q || roomFilter !== "All"));
  }

  /* ================================================================== */
  /* Profile cache: avatar/voice swap on Recommend + profile card.      */
  /* app.js avatarInto() only accepts https photos, so data: photos     */
  /* and voice intros are painted here after each render.               */
  /* ================================================================== */
  function profileForCard(card) {
    if (card.dataset && card.dataset.uid && profileCache.has(card.dataset.uid)) {
      return Object.assign({}, profileCache.get(card.dataset.uid),
        { uid: card.dataset.uid });
    }
    var nameEl = card.querySelector(".rec-name");
    var metaEl = card.querySelector(".rec-meta");
    if (!nameEl) return null;
    var name = nameEl.textContent, meta = metaEl ? metaEl.textContent : "";
    var found = null;
    profileCache.forEach(function (p, uid) {
      if (found || !p || p.displayName !== name) return;
      if (meta && p.country && meta.indexOf(p.country) !== 0) return;
      found = Object.assign({}, p, { uid: uid });
    });
    return found;
  }
  function decorateRecommend() {
    var feed = $("recommendFeed");
    if (!feed) return;
    feed.querySelectorAll(".rec-card").forEach(function (card) {
      var p = profileForCard(card);
      if (!p) return;
      if (safePhotoSrc(p.photoURL) &&
          String(p.photoURL).indexOf("data:image/") === 0) {
        var av = card.querySelector(".rec-avatar");
        if (av && !av.querySelector("img")) avatarInto(av, p.displayName, p.photoURL);
      }
      if (safeAudioSrc(p.voiceIntro) && !card.querySelector(".gb-voice-mini")) {
        var actions = card.querySelector(".rec-actions");
        if (actions) {
          var vb = el("button", "gb-voice-mini", "▶ Voice");
          vb.type = "button";
          vb.dataset.gbPlayLabel = "▶ Voice";
          vb.addEventListener("click", function () {
            playVoiceIntro("rec:" + p.uid, p.voiceIntro, vb);
          });
          actions.appendChild(vb);
        }
      }
    });
    applyCountryFilter();
  }
  function viewingOwnProfile() {
    var edit = $("profileEditCard");
    return !!(edit && !edit.classList.contains("hidden"));
  }
  function viewedProfile() {
    if (viewingOwnProfile()) return myProfile;
    var nameEl = $("profileName");
    if (!nameEl) return null;
    var found = null;
    profileCache.forEach(function (p, uid) {
      if (!found && p && p.displayName === nameEl.textContent) {
        found = Object.assign({}, p, { uid: uid });
      }
    });
    return found;
  }
  function decorateProfileCard() {
    var p = viewedProfile();
    var card = document.querySelector("#profileSection .profile-card");
    if (card) {
      /* Only touch classes on real change: this runs from a
         MutationObserver on #profileSection, so unconditional
         remove/add would loop forever. */
      var want = (p && COVERS.indexOf(p.cover) !== -1) ? "gb-cover-" + p.cover : "";
      COVERS.forEach(function (c) {
        var cls = "gb-cover-" + c;
        if (cls !== want && card.classList.contains(cls)) card.classList.remove(cls);
      });
      if (want && !card.classList.contains(want)) card.classList.add(want);
    }
    var av = $("profileAvatar");
    if (p && av && safePhotoSrc(p.photoURL) &&
        String(p.photoURL).indexOf("data:image/") === 0 && !av.querySelector("img")) {
      avatarInto(av, p.displayName, p.photoURL);
    }
    var play = $("gbVoicePlayBtn");
    if (play) {
      var has = !!(p && safeAudioSrc(p.voiceIntro));
      showNode(play, has);
      if (has) {
        play.dataset.gbPlayLabel = "▶ Voice intro";
        play.onclick = function () {
          playVoiceIntro("profile:" + (p.uid || "me"), p.voiceIntro, play);
        };
      }
    }
    /* Own-only cards hide when viewing someone else (mirrors walletCard). */
    var own = viewingOwnProfile();
    ["gbPhotoCard", "gbSpinCard", "gbFamiliesCard"].forEach(function (id) {
      var n = $(id);
      if (n) showNode(n, own);
    });
    if (myProfile) {
      var ownPlay = $("gbVoiceOwnPlayBtn");
      if (ownPlay) {
        showNode(ownPlay, !!safeAudioSrc(myProfile.voiceIntro));
        ownPlay.dataset.gbPlayLabel = "▶ Play mine";
        ownPlay.onclick = function () {
          playVoiceIntro("mine", myProfile.voiceIntro, ownPlay);
        };
      }
      document.querySelectorAll("[data-gb-cover]").forEach(function (b) {
        b.classList.toggle("gb-cover-selected",
          b.getAttribute("data-gb-cover") === myProfile.cover);
      });
      /* Keep the old https Photo URL field from wiping an uploaded photo:
         fillProfileForm copies the dataURL into it, which the old save
         then rejects. Clear it and guard the save below. */
      var pfPhoto = $("pfPhoto");
      if (pfPhoto && String(myProfile.photoURL || "").indexOf("data:image/") === 0 &&
          pfPhoto.value.indexOf("data:image/") === 0) {
        pfPhoto.value = "";
        pfPhoto.placeholder = "Uploaded photo saved — paste https URL only to replace it";
      }
    }
  }
  /* If an uploaded data: photo exists and the URL field is empty, the
     v100 save would overwrite photoURL with "". Intercept that one case
     and save the same fields preserving the uploaded photo. */
  function guardProfileSave() {
    var btn = $("pfSaveBtn");
    if (!btn || btn.dataset.gbGuarded) return;
    btn.dataset.gbGuarded = "1";
    btn.addEventListener("click", function (ev) {
      if (!user || !db || !myProfile) return;
      if (String(myProfile.photoURL || "").indexOf("data:image/") !== 0) return;
      var pfPhoto = $("pfPhoto");
      if (pfPhoto && pfPhoto.value.trim()) return; /* user pasted a URL: old flow */
      ev.preventDefault();
      ev.stopImmediatePropagation();
      var name = ($("pfName").value || "").trim().slice(0, 40);
      if (!name) { setText("profileStatus", "Display name cannot be empty."); return; }
      btn.disabled = true;
      db.collection("publicProfiles").doc(user.uid).update({
        displayName: name,
        country: $("pfCountry").value,
        language: $("pfLanguage").value,
        bio: ($("pfBio").value || "").trim().slice(0, 160),
        photoURL: myProfile.photoURL,
        updatedAt: serverTs()
      }).then(function () {
        setText("profileStatus", "Profile saved.");
      }).catch(function (e) {
        setText("profileStatus", "Save error: " + errText(e));
      }).then(function () { btn.disabled = false; });
    }, true);
  }

  /* ================================================================== */
  /* 5. Photo upload / cover / voice intro                              */
  /* ================================================================== */
  function photoStatus(t) { setText("gbPhotoStatus", t); }
  function saveProfileFields(fields, okText) {
    if (!user || !db) { photoStatus("Sign in first."); return Promise.resolve(false); }
    fields.updatedAt = serverTs();
    return db.collection("publicProfiles").doc(user.uid).update(fields)
      .then(function () { photoStatus(okText); return true; })
      .catch(function (e) {
        photoStatus(isPermissionError(e)
          ? "Save refused by Firestore rules — the v101 rules update (photoURL/cover/voiceIntro) must be published first. Nothing was saved."
          : "Save error: " + errText(e));
        return false;
      });
  }
  function drawResized(source, width, height) {
    var scale = Math.min(1, 400 / Math.max(width, height));
    var canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    var ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    var qualities = [0.82, 0.72, 0.6, 0.5, 0.42];
    for (var i = 0; i < qualities.length; i++) {
      var url = canvas.toDataURL("image/jpeg", qualities[i]);
      if (url.length <= MEDIA_CAP) return url;
    }
    return canvas.toDataURL("image/jpeg", 0.35);
  }
  function handlePhotoFile(file) {
    if (!file) return;
    if (file.type && file.type.indexOf("image/") !== 0) {
      photoStatus("Please choose an image file.");
      return;
    }
    photoStatus("Preparing photo (max 400px)…");
    var finish = function (dataUrl) {
      if (!dataUrl || dataUrl.length > MEDIA_CAP) {
        photoStatus("Photo is too large even after resizing. Please choose a simpler photo.");
        return;
      }
      saveProfileFields({ photoURL: dataUrl }, "Profile photo saved. ✓")
        .then(function (ok) {
          if (ok) {
            var av = $("profileAvatar");
            if (av) avatarInto(av, myProfile && myProfile.displayName, dataUrl);
          }
        });
    };
    var fail = function () { photoStatus("Could not read that photo. Please try another image."); };
    var viaImg = function () {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        try { finish(drawResized(img, img.naturalWidth, img.naturalHeight)); }
        catch (_) { fail(); }
        URL.revokeObjectURL(url);
      };
      img.onerror = function () { URL.revokeObjectURL(url); fail(); };
      img.src = url;
    };
    if (window.createImageBitmap) {
      createImageBitmap(file).then(function (bitmap) {
        try { finish(drawResized(bitmap, bitmap.width, bitmap.height)); }
        catch (_) { fail(); }
        if (bitmap.close) bitmap.close();
      }).catch(viaImg);
    } else viaImg();
  }

  var introRecorder = null, introChunks = [], introStream = null,
      introTimer = null, introStartedAt = 0;
  function stopIntroTracks() {
    if (introStream) { introStream.getTracks().forEach(function (t) { t.stop(); }); introStream = null; }
    if (introTimer) { clearInterval(introTimer); introTimer = null; }
  }
  function setRecordBtn(recording, secsLeft) {
    var btn = $("gbVoiceRecordBtn");
    if (!btn) return;
    btn.classList.toggle("gb-recording", !!recording);
    btn.textContent = recording
      ? "⏹ Stop recording (" + secsLeft + "s left)"
      : "🎤 Record voice intro (15s)";
  }
  function finishIntroRecording() {
    var secs = Math.max(1, Math.min(15, Math.round((Date.now() - introStartedAt) / 1000)));
    var type = (introRecorder && introRecorder.mimeType) || "audio/webm";
    var blob = new Blob(introChunks, { type: type });
    introRecorder = null; introChunks = [];
    stopIntroTracks(); setRecordBtn(false);
    if (!blob.size) { photoStatus("No voice was recorded. Please try again."); return; }
    var reader = new FileReader();
    reader.onload = function () {
      var dataUrl = String(reader.result || "");
      if (dataUrl.length > MEDIA_CAP) {
        photoStatus("Voice intro is too large (limit about 380 KB). Please record a shorter intro.");
        return;
      }
      saveProfileFields(
        { voiceIntro: dataUrl, voiceIntroSecs: secs },
        "Voice intro saved (" + secs + "s). ✓ People can play it on your profile.");
    };
    reader.onerror = function () { photoStatus("Could not save that voice intro. Please try again."); };
    reader.readAsDataURL(blob);
  }
  function toggleIntroRecording() {
    if (introRecorder && introRecorder.state === "recording") {
      try { introRecorder.stop(); } catch (_) { /* onstop finishes */ }
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia ||
        typeof MediaRecorder === "undefined") {
      photoStatus("Voice recording is not supported in this browser. Try Chrome on Android.");
      return;
    }
    photoStatus("Asking for microphone permission…");
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      introStream = stream; introChunks = [];
      var mime = "";
      ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]
        .some(function (m) {
          if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) {
            mime = m; return true;
          }
          return false;
        });
      try {
        introRecorder = mime
          ? new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 24000 })
          : new MediaRecorder(stream);
      } catch (_) { introRecorder = new MediaRecorder(stream); }
      introRecorder.ondataavailable = function (ev) {
        if (ev.data && ev.data.size) introChunks.push(ev.data);
      };
      introRecorder.onstop = finishIntroRecording;
      introRecorder.onerror = function () {
        introRecorder = null; introChunks = [];
        stopIntroTracks(); setRecordBtn(false);
        photoStatus("Recording failed. Please try again.");
      };
      introStartedAt = Date.now();
      introRecorder.start();
      setRecordBtn(true, 15);
      photoStatus("Recording… say hello! Tap Stop when finished (max 15 seconds).");
      introTimer = setInterval(function () {
        var left = Math.max(0, 15 - Math.floor((Date.now() - introStartedAt) / 1000));
        setRecordBtn(true, left);
        if (left <= 0 && introRecorder && introRecorder.state === "recording") {
          try { introRecorder.stop(); } catch (_) { /* ignore */ }
        }
      }, 250);
    }).catch(function () {
      setRecordBtn(false);
      photoStatus("Microphone permission was not given, so no voice intro was recorded.");
    });
  }

  /* ================================================================== */
  /* 6a. Events — daily 9 PM PKT + weekly top host from real gifts      */
  /* ================================================================== */
  function renderDailyEvent() {
    /* PKT is UTC+5 year-round. Next 21:00 PKT from now. */
    var now = new Date();
    var pktNow = new Date(now.getTime() + 5 * 60 * 60 * 1000);
    var target = Date.UTC(pktNow.getUTCFullYear(), pktNow.getUTCMonth(),
      pktNow.getUTCDate(), 21, 0, 0) - 5 * 60 * 60 * 1000;
    var when = "today";
    if (target <= now.getTime()) { target += 24 * 60 * 60 * 1000; when = "tomorrow"; }
    var mins = Math.round((target - now.getTime()) / 60000);
    var h = Math.floor(mins / 60), m = mins % 60;
    var inText = h > 0 ? ("in " + h + "h " + m + "m") : ("in " + m + "m");
    setText("gbEventDailyText",
      "Every day 9:00 PM PKT in Chatroom voice rooms. Next one " + when +
      " 9:00 PM PKT (" + inText + ").");
  }
  function loadWeeklyTopHost() {
    if (!db || !user) {
      setText("gbEventTopHost", "Sign in to see this week's real top host.");
      return;
    }
    var since;
    try {
      since = firebase.firestore.Timestamp.fromMillis(Date.now() - 7 * 24 * 60 * 60 * 1000);
    } catch (_) { since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000); }
    db.collection("giftEvents").where("createdAt", ">=", since)
      .orderBy("createdAt", "desc").limit(300).get()
      .then(function (snap) {
        var byUid = new Map();
        snap.forEach(function (doc) {
          var d = doc.data() || {};
          if (!d.receiverUid) return;
          var cur = byUid.get(d.receiverUid) ||
            { name: d.receiverName || "Host", coins: 0 };
          cur.name = d.receiverName || cur.name;
          cur.coins += Number(d.coins) || 0;
          byUid.set(d.receiverUid, cur);
        });
        var rows = Array.from(byUid.values()).sort(function (a, b) {
          return b.coins - a.coins;
        });
        if (!rows.length) {
          setText("gbEventTopHost",
            "No gifts yet this week. Host a room in Chatroom and be the first top host.");
        } else {
          setText("gbEventTopHost", rows[0].name + " — " + rows[0].coins +
            " free-coin gifts received in the last 7 days (real gifts only).");
        }
      })
      .catch(function () {
        setText("gbEventTopHost",
          "See the Weekly top hosts leaderboard in Chatroom.");
      });
  }
  function goChatroom() {
    var nav = document.querySelector('[data-nav="voice"]');
    if (nav) { nav.click(); return; }
    var tab = $("tabVoiceBtn");
    if (tab) tab.click();
  }

  /* ================================================================== */
  /* 6b. Lucky spin — once/day, wallet transaction like daily tasks.    */
  /* Prize is picked client-side (beta-grade, same trust level as the   */
  /* daily-task claim); rules cap the delta to 1/2/5/10 and the         */
  /* spinClaims date key stops an honest client spinning twice.         */
  /* ================================================================== */
  var SPIN_SEGMENTS = [1, 2, 5, 10, 2, 1, 5, 2]; /* wheel order, 45deg each */
  var spinBusy = false, wheelDeg = 0;
  function pickSpinPrize() {
    var r = Math.random();
    if (r < 0.40) return 1;
    if (r < 0.75) return 2;
    if (r < 0.95) return 5;
    return 10;
  }
  function spinLocalKey() {
    return user ? "guppa-spin-" + user.uid + "-" + todayPKT() : "";
  }
  function renderSpinState(claimedPrize) {
    var btn = $("gbSpinBtn");
    var local = "";
    try { local = spinLocalKey() ? localStorage.getItem(spinLocalKey()) : ""; }
    catch (_) { local = ""; }
    var claimed = claimedPrize || (local ? Number(local) : 0);
    if (btn) {
      btn.disabled = !!claimed || spinBusy || !user;
      btn.textContent = claimed
        ? "Spun today ✓ +" + claimed + " free coins"
        : "Spin free";
    }
    if (claimed) {
      var tickSpin = function () {
        var now = new Date();
        var pkt = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Karachi" }));
        var mid = new Date(pkt); mid.setHours(24, 0, 0, 0);
        var s = Math.max(0, Math.floor((mid - pkt) / 1000));
        var hh = String(Math.floor(s / 3600)).padStart(2, "0");
        var mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
        var ss = String(s % 60).padStart(2, "0");
        setText("gbSpinStatus", "⏳ Next free spin in " + hh + ":" + mm + ":" + ss);
        if (s <= 0) { clearInterval(window.__spinTimer); renderSpinState(0); }
      };
      tickSpin();
      clearInterval(window.__spinTimer);
      window.__spinTimer = setInterval(tickSpin, 1000);
    }
  }
  function animateWheel(prize) {
    var wheel = $("gbWheel");
    if (!wheel) return;
    var idxs = SPIN_SEGMENTS.map(function (v, i) { return v === prize ? i : -1; })
      .filter(function (i) { return i >= 0; });
    var idx = idxs[Math.floor(Math.random() * idxs.length)];
    /* Pointer is at top; segment idx centre sits at idx*45deg clockwise. */
    var target = 360 * 5 + (360 - idx * 45);
    wheelDeg = wheelDeg - (wheelDeg % 360) + target;
    wheel.style.transform = "rotate(" + wheelDeg + "deg)";
  }
  function runSpin() {
    if (!user || !db || spinBusy) return;
    var today = todayPKT();
    var prize = pickSpinPrize();
    spinBusy = true;
    renderSpinState(0);
    setText("gbSpinStatus", "Spinning…");
    var walletRef = db.collection("wallets").doc(user.uid);
    db.runTransaction(function (tx) {
      return tx.get(walletRef).then(function (snap) {
        if (!snap.exists) {
          throw new Error("Wallet not ready yet. Open Me → My wallet once, then spin.");
        }
        var w = snap.data() || {};
        var claims = (w.spinClaims && typeof w.spinClaims === "object")
          ? w.spinClaims : {};
        if (claims[today]) return { claimed: false, prize: Number(claims[today]) || 0 };
        var next = {};
        Object.keys(claims).forEach(function (k) { next[k] = claims[k]; });
        next[today] = prize;
        tx.update(walletRef, {
          coins: (Number(w.coins) || 0) + prize,
          spinClaims: next,
          updatedAt: serverTs()
        });
        tx.set(walletRef.collection("ledger").doc("spin_" + today), {
          delta: prize, currency: "coins", reason: "lucky-spin",
          giftId: "", otherUid: "", createdAt: serverTs()
        });
        return { claimed: true, prize: prize };
      });
    }).then(function (res) {
      try { localStorage.setItem(spinLocalKey(), String(res.prize)); } catch (_) {}
      if (res.claimed) {
        animateWheel(res.prize);
        setText("gbSpinStatus",
          "🎉 You won +" + res.prize + " free coins! Added to your wallet.");
      } else {
        setText("gbSpinStatus",
          "You already spun today (+" + res.prize + " free coins). Come back tomorrow!");
      }
      spinBusy = false;
      renderSpinState(res.prize);
    }).catch(function (e) {
      spinBusy = false;
      setText("gbSpinStatus", isPermissionError(e)
        ? "Spin refused by Firestore rules — the v101 rules update (lucky-spin) must be published first. No coins were added."
        : "Spin error: " + errText(e));
      renderSpinState(0);
    });
  }
  function checkSpinClaimed() {
    if (!user || !db) { renderSpinState(0); return; }
    db.collection("wallets").doc(user.uid).get().then(function (snap) {
      var w = snap.exists ? (snap.data() || {}) : {};
      var claims = (w.spinClaims && typeof w.spinClaims === "object")
        ? w.spinClaims : {};
      renderSpinState(Number(claims[todayPKT()]) || 0);
    }).catch(function () { renderSpinState(0); });
  }

  /* ================================================================== */
  /* 6c. Families — families/{id} {name, ownerUid, members[],          */
  /* createdAt}. Names resolved from real publicProfiles.               */
  /* ================================================================== */
  var families = [], familiesUnsub = null, openFamilyId = null, familyBusy = false;
  function familiesStatus(t) { setText("gbFamiliesStatus", t); }
  function myName() {
    return (myProfile && myProfile.displayName) ||
      (user && user.displayName) || "Guppa user";
  }
  function renderFamilyList() {
    var box = $("gbFamilyList");
    if (!box) return;
    var q = (($("gbFamilySearch") || {}).value || "").trim().toLowerCase();
    box.textContent = "";
    var rows = families.filter(function (f) {
      return !q || String(f.data.name || "").toLowerCase().indexOf(q) !== -1;
    });
    if (!families.length) {
      box.appendChild(el("p", "gb-empty",
        "No families yet. Create the first family above."));
      return;
    }
    if (!rows.length) {
      box.appendChild(el("p", "gb-empty", "No family matches this search."));
      return;
    }
    rows.forEach(function (f) {
      var members = Array.isArray(f.data.members) ? f.data.members : [];
      var row = el("button", "gb-family-row");
      row.type = "button";
      var main = el("span", "gb-family-main");
      main.appendChild(el("span", "gb-family-name", f.data.name || "Family"));
      main.appendChild(el("span", "gb-family-meta",
        members.length + (members.length === 1 ? " member" : " members")));
      row.appendChild(main);
      if (user && members.indexOf(user.uid) !== -1) {
        row.appendChild(el("span", "gb-family-badge",
          f.data.ownerUid === user.uid ? "Owner" : "Joined ✓"));
      }
      row.addEventListener("click", function () { openFamily(f.id); });
      box.appendChild(row);
    });
  }
  function startFamilies() {
    if (!db || !user || familiesUnsub) return;
    familiesUnsub = db.collection("families")
      .orderBy("createdAt", "desc").limit(50)
      .onSnapshot(function (snap) {
        families = snap.docs.map(function (d) {
          return { id: d.id, data: d.data() || {} };
        });
        renderFamilyList();
        if (openFamilyId) renderFamilyPage();
      }, function (e) {
        familiesStatus(isPermissionError(e)
          ? "Families need the v101 rules update (families collection) published first."
          : "Families error: " + errText(e));
      });
    unsubs.push(function () {
      if (familiesUnsub) { familiesUnsub(); familiesUnsub = null; }
    });
  }
  function createFamily() {
    if (!user || !db || familyBusy) return;
    var input = $("gbFamilyName");
    var name = (input.value || "").trim().slice(0, 40);
    if (name.length < 3) {
      familiesStatus("Family name must be at least 3 characters.");
      return;
    }
    familyBusy = true;
    familiesStatus("Creating family…");
    db.collection("families").add({
      name: name,
      ownerUid: user.uid,
      members: [user.uid],
      createdAt: serverTs()
    }).then(function (ref) {
      input.value = "";
      familiesStatus("Family created. ✓");
      openFamily(ref.id);
    }).catch(function (e) {
      familiesStatus(isPermissionError(e)
        ? "Create refused by Firestore rules — the v101 rules update (families) must be published first."
        : "Create error: " + errText(e));
    }).then(function () { familyBusy = false; });
  }
  function openFamily(id) {
    openFamilyId = id;
    showNode($("gbFamilyPage"), true);
    renderFamilyPage();
    var page = $("gbFamilyPage");
    if (page && page.scrollIntoView) page.scrollIntoView({ block: "nearest" });
  }
  function renderFamilyPage() {
    var f = families.filter(function (x) { return x.id === openFamilyId; })[0];
    var page = $("gbFamilyPage");
    if (!page) return;
    if (!f) {
      /* Just created: snapshot may not have arrived yet. */
      setText("gbFamilyPageName", "Family");
      setText("gbFamilyPageMeta", "Loading…");
      return;
    }
    var members = Array.isArray(f.data.members) ? f.data.members : [];
    var isMember = !!(user && members.indexOf(user.uid) !== -1);
    var isOwner = !!(user && f.data.ownerUid === user.uid);
    setText("gbFamilyPageName", f.data.name || "Family");
    setText("gbFamilyPageMeta",
      members.length + (members.length === 1 ? " member" : " members") +
      (isOwner ? " · You are the owner" : ""));
    showNode($("gbFamilyJoinBtn"), !isMember);
    showNode($("gbFamilyLeaveBtn"), isMember && !isOwner);
    showNode($("gbFamilyDeleteBtn"), isOwner);
    var box = $("gbFamilyMembers");
    box.textContent = "";
    members.slice(0, 50).forEach(function (uid) {
      var row = el("div", "gb-member-row");
      var av = el("span", "gb-member-avatar", "?");
      var nameEl = el("span", "gb-member-name", "Loading…");
      row.appendChild(av); row.appendChild(nameEl);
      if (uid === f.data.ownerUid) row.appendChild(el("span", "gb-family-badge", "Owner"));
      box.appendChild(row);
      var cached = profileCache.get(uid);
      var fill = function (p) {
        var name = (p && p.displayName) || "Guppa user";
        nameEl.textContent = name + (user && uid === user.uid ? " (you)" : "");
        avatarInto(av, name, p && p.photoURL);
      };
      if (cached) fill(cached);
      else if (db) {
        db.collection("publicProfiles").doc(uid).get()
          .then(function (snap) { fill(snap.exists ? snap.data() : null); })
          .catch(function () { fill(null); });
      } else fill(null);
    });
    if (members.length > 50) {
      box.appendChild(el("p", "gb-note",
        "Showing first 50 of " + members.length + " members."));
    }
  }
  function joinFamily() {
    if (!user || !db || !openFamilyId || familyBusy) return;
    var ref = db.collection("families").doc(openFamilyId);
    familyBusy = true;
    db.runTransaction(function (tx) {
      return tx.get(ref).then(function (snap) {
        if (!snap.exists) throw new Error("This family no longer exists.");
        var members = Array.isArray(snap.data().members) ? snap.data().members : [];
        if (members.indexOf(user.uid) !== -1) return false;
        if (members.length >= 100) throw new Error("This family is full (100 members).");
        tx.update(ref, {
          members: firebase.firestore.FieldValue.arrayUnion(user.uid)
        });
        return true;
      });
    }).then(function (joined) {
      familiesStatus(joined ? "You joined the family. ✓" : "You are already a member.");
    }).catch(function (e) {
      familiesStatus(isPermissionError(e)
        ? "Join refused by Firestore rules — the v101 rules update (families) must be published first."
        : "Join error: " + errText(e));
    }).then(function () { familyBusy = false; });
  }
  function leaveFamily() {
    if (!user || !db || !openFamilyId || familyBusy) return;
    familyBusy = true;
    db.collection("families").doc(openFamilyId).update({
      members: firebase.firestore.FieldValue.arrayRemove(user.uid)
    }).then(function () {
      familiesStatus("You left the family.");
    }).catch(function (e) {
      familiesStatus("Leave error: " + errText(e));
    }).then(function () { familyBusy = false; });
  }
  function deleteFamily() {
    if (!user || !db || !openFamilyId || familyBusy) return;
    if (!window.confirm("Delete this family for everyone? This cannot be undone.")) return;
    familyBusy = true;
    var id = openFamilyId;
    db.collection("families").doc(id).delete().then(function () {
      openFamilyId = null;
      showNode($("gbFamilyPage"), false);
      familiesStatus("Family deleted.");
    }).catch(function (e) {
      familiesStatus("Delete error: " + errText(e));
    }).then(function () { familyBusy = false; });
  }

  /* ================================================================== */
  /* 7. Live captions + phrase translation (own mic, no external API).  */
  /* Dictionary: [English, Roman Urdu, Urdu script]. Matching is exact  */
  /* or contains on normalised text, longest phrase first.              */
  /* ================================================================== */
  var PHRASES = [
    ["assalamualaikum", "assalamualaikum", "السلام علیکم"],
    ["hello", "salam", "سلام"],
    ["how are you", "aap kaisay hain", "آپ کیسے ہیں"],
    ["i am fine", "main theek hoon", "میں ٹھیک ہوں"],
    ["thank you very much", "bohat shukriya", "بہت شکریہ"],
    ["thank you", "shukriya", "شکریہ"],
    ["please", "baraye meharbani", "برائے مہربانی"],
    ["sorry", "maaf kijiye", "معاف کیجیے"],
    ["yes", "ji haan", "جی ہاں"],
    ["no", "nahi", "نہیں"],
    ["what is your name", "aap ka naam kya hai", "آپ کا نام کیا ہے"],
    ["my name is", "mera naam hai", "میرا نام ہے"],
    ["where are you from", "aap kahan se hain", "آپ کہاں سے ہیں"],
    ["i am from pakistan", "main pakistan se hoon", "میں پاکستان سے ہوں"],
    ["nice to meet you", "aap se mil kar khushi hui", "آپ سے مل کر خوشی ہوئی"],
    ["good morning", "subah bakhair", "صبح بخیر"],
    ["good night", "shab bakhair", "شب بخیر"],
    ["welcome", "khush aamdeed", "خوش آمدید"],
    ["lets start", "chaliye shuru karte hain", "چلیے شروع کرتے ہیں"],
    ["speak slowly", "aahista boliye", "آہستہ بولیے"],
    ["i dont understand", "mujhe samajh nahi aaya", "مجھے سمجھ نہیں آیا"],
    ["say it again", "phir se kahiye", "پھر سے کہیے"],
    ["can you hear me", "kya aap mujhe sun sakte hain", "کیا آپ مجھے سن سکتے ہیں"],
    ["your voice is clear", "aap ki awaaz saaf hai", "آپ کی آواز صاف ہے"],
    ["wait a minute", "ek minute rukiye", "ایک منٹ رکیے"],
    ["i will be back", "main wapas aaonga", "میں واپس آؤں گا"],
    ["who is next", "agla kaun hai", "اگلا کون ہے"],
    ["take a seat", "seat par baithiye", "سیٹ پر بیٹھیے"],
    ["mute your mic", "apna mic band kijiye", "اپنا مائیک بند کیجیے"],
    ["unmute your mic", "apna mic kholiye", "اپنا مائیک کھولیے"],
    ["great singing", "bohat acha gaya", "بہت اچھا گایا"],
    ["beautiful voice", "khoobsurat awaaz", "خوبصورت آواز"],
    ["well done", "shabash", "شاباش"],
    ["congratulations", "mubarak ho", "مبارک ہو"],
    ["good luck", "neik tamannayein", "نیک تمنائیں"],
    ["happy birthday", "saalgirah mubarak", "سالگرہ مبارک"],
    ["eid mubarak", "eid mubarak", "عید مبارک"],
    ["ramadan mubarak", "ramadan mubarak", "رمضان مبارک"],
    ["allah hafiz", "allah hafiz", "اللہ حافظ"],
    ["goodbye", "khuda hafiz", "خدا حافظ"],
    ["see you tomorrow", "kal milte hain", "کل ملتے ہیں"],
    ["join my room", "mere room mein aaiye", "میرے روم میں آئیے"],
    ["follow me", "mujhe follow kijiye", "مجھے فالو کیجیے"],
    ["send a gift", "gift bhejiye", "گفٹ بھیجیے"],
    ["thank you for the gift", "gift ke liye shukriya", "گفٹ کے لیے شکریہ"],
    ["i love this room", "mujhe ye room bohat pasand hai", "مجھے یہ روم بہت پسند ہے"],
    ["lets practice english", "chaliye english practice karte hain", "چلیے انگریزی پریکٹس کرتے ہیں"],
    ["speak in urdu", "urdu mein boliye", "اردو میں بولیے"],
    ["what does this mean", "is ka matlab kya hai", "اس کا مطلب کیا ہے"],
    ["very good", "bohat acha", "بہت اچھا"],
    ["amazing", "zabardast", "زبردست"],
    ["funny", "mazahiya", "مزاحیہ"],
    ["i agree", "main mutafiq hoon", "میں متفق ہوں"],
    ["i disagree", "main mutafiq nahi hoon", "میں متفق نہیں ہوں"],
    ["where do you live", "aap kahan rehte hain", "آپ کہاں رہتے ہیں"],
    ["how old are you", "aap ki umar kya hai", "آپ کی عمر کیا ہے"],
    ["i am happy", "main khush hoon", "میں خوش ہوں"],
    ["dont worry", "fikar na karein", "فکر نہ کریں"],
    ["be careful", "ehtiyat kijiye", "احتیاط کیجیے"],
    ["god bless you", "allah aap ko salamat rakhe", "اللہ آپ کو سلامت رکھے"]
  ];
  function normaliseCaption(s) {
    return String(s || "").toLowerCase()
      .replace(/['’]/g, "")
      .replace(/[.,!?;:"()\-–—]/g, " ")
      .replace(/\s+/g, " ").trim();
  }
  /* Returns the translation string, or "" when no phrase matches.
     lang "ur-PK": Urdu/Roman input -> English. "en-US": English -> Urdu. */
  function translateCaption(text, lang) {
    var norm = " " + normaliseCaption(text) + " ";
    if (norm.trim().length < 2) return "";
    var best = null, bestLen = 0;
    PHRASES.forEach(function (row) {
      var keys = lang === "en-US" ? [row[0]] : [row[1], row[2], row[0]];
      keys.forEach(function (key) {
        var k = normaliseCaption(key);
        if (!k) return;
        /* Urdu script has no case/padding issues; contains is enough.
           Latin keys need word boundaries so "no" != "note". */
        var hit = /[؀-ۿ]/.test(k)
          ? norm.indexOf(k) !== -1
          : norm.indexOf(" " + k + " ") !== -1;
        if (hit && k.length > bestLen) { best = row; bestLen = k.length; }
      });
    });
    if (!best) return "";
    if (lang === "en-US") {
      return best[1] === best[0] ? "" : best[1] + " · " + best[2];
    }
    /* Urdu input: show English unless the matched phrase is identical. */
    return best[0] === best[1] ? "" : best[0];
  }

  var recognition = null, captionsOn = false, captionRestarts = 0;
  function captionSupported() {
    return !!(window.SpeechRecognition || window.webkitSpeechRecognition);
  }
  function setCaptionUi() {
    var btn = $("gbCaptionToggle");
    if (btn) {
      btn.textContent = captionsOn ? "💬 Captions: On" : "💬 Captions: Off";
      btn.setAttribute("aria-pressed", String(captionsOn));
      btn.classList.toggle("primary", captionsOn);
    }
    showNode($("gbCaptionOverlay"), captionsOn);
  }
  function stopCaptions(message) {
    captionsOn = false;
    if (recognition) {
      recognition.onresult = recognition.onerror = recognition.onend = null;
      try { recognition.stop(); } catch (_) { /* already stopped */ }
      recognition = null;
    }
    setCaptionUi();
    if (message) setText("gbCaptionNote", message);
  }
  function startCaptions() {
    if (!captionSupported()) {
      setText("gbCaptionNote",
        "Live captions are not supported in this browser. Try Chrome on Android or desktop.");
      return;
    }
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    var langSel = $("gbCaptionLang");
    var lang = langSel ? langSel.value : "ur-PK";
    recognition = new SR();
    recognition.lang = lang;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = function (ev) {
      captionRestarts = 0;
      var interim = "", finalText = "";
      for (var i = ev.resultIndex; i < ev.results.length; i++) {
        var t = ev.results[i][0].transcript;
        if (ev.results[i].isFinal) finalText += t;
        else interim += t;
      }
      var shown = (finalText || interim).trim();
      if (!shown) return;
      setText("gbCaptionText", shown);
      var tr = translateCaption(shown, lang);
      setText("gbCaptionTranslation", tr ? "🌐 " + tr : "");
    };
    recognition.onerror = function (ev) {
      if (ev.error === "not-allowed" || ev.error === "service-not-allowed") {
        stopCaptions("Microphone permission was not given, so captions are off.");
      } else if (ev.error === "language-not-supported") {
        stopCaptions("This browser does not support captions in the selected language.");
      }
      /* no-speech / network: onend restarts while toggle stays on. */
    };
    recognition.onend = function () {
      if (!captionsOn) return;
      if (++captionRestarts > 20) {
        stopCaptions("Captions stopped (no speech heard). Tap Captions to start again.");
        return;
      }
      try { recognition.start(); } catch (_) { /* restart race; next toggle fixes */ }
    };
    captionsOn = true;
    captionRestarts = 0;
    setText("gbCaptionText", "Listening… speak now.");
    setText("gbCaptionTranslation", "");
    setText("gbCaptionNote",
      "Captions your own voice only (" + lang + "). Common phrases are translated automatically.");
    setCaptionUi();
    try { recognition.start(); }
    catch (_) { stopCaptions("Captions could not start. Tap Captions to try again."); }
  }

  /* ================================================================== */
  /* Wiring + lifecycle                                                 */
  /* ================================================================== */
  function bindOnce() {
    ensureUi();
    var search = $("gbSearchInput");
    if (search && !search.dataset.gbBound) {
      search.dataset.gbBound = "1";
      search.addEventListener("input", function () {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(function () { runPeopleSearch(search.value); }, 350);
      });
    }
    var country = $("gbCountryFilter");
    if (country && !country.dataset.gbBound) {
      country.dataset.gbBound = "1";
      country.addEventListener("change", applyCountryFilter);
    }
    var roomSearch = $("gbRoomSearch");
    if (roomSearch && !roomSearch.dataset.gbBound) {
      roomSearch.dataset.gbBound = "1";
      roomSearch.addEventListener("input", applyRoomFilter);
    }
    document.querySelectorAll("[data-gb-room-filter]").forEach(function (chip) {
      if (chip.dataset.gbBound) return;
      chip.dataset.gbBound = "1";
      chip.addEventListener("click", function () {
        roomFilter = chip.getAttribute("data-gb-room-filter") || "All";
        document.querySelectorAll("[data-gb-room-filter]").forEach(function (c) {
          c.classList.toggle("active", c === chip);
        });
        applyRoomFilter();
      });
    });
    var joinBtn = $("gbEventJoinBtn");
    if (joinBtn && !joinBtn.dataset.gbBound) {
      joinBtn.dataset.gbBound = "1";
      joinBtn.addEventListener("click", goChatroom);
    }
    var boardBtn = $("gbEventBoardBtn");
    if (boardBtn && !boardBtn.dataset.gbBound) {
      boardBtn.dataset.gbBound = "1";
      boardBtn.addEventListener("click", function () {
        goChatroom();
        setTimeout(function () {
          var b = $("weeklyGiftBoard");
          if (b && b.scrollIntoView) b.scrollIntoView({ block: "center" });
        }, 350);
      });
    }
    var photo = $("gbPhotoFile");
    if (photo && !photo.dataset.gbBound) {
      photo.dataset.gbBound = "1";
      photo.addEventListener("change", function () {
        handlePhotoFile(photo.files && photo.files[0]);
        photo.value = "";
      });
    }
    document.querySelectorAll("[data-gb-cover]").forEach(function (b) {
      if (b.dataset.gbBound) return;
      b.dataset.gbBound = "1";
      b.addEventListener("click", function () {
        var cover = b.getAttribute("data-gb-cover");
        if (COVERS.indexOf(cover) === -1) return;
        saveProfileFields({ cover: cover }, "Cover saved. ✓");
      });
    });
    var recBtn = $("gbVoiceRecordBtn");
    if (recBtn && !recBtn.dataset.gbBound) {
      recBtn.dataset.gbBound = "1";
      recBtn.addEventListener("click", toggleIntroRecording);
    }
    var spinBtn = $("gbSpinBtn");
    if (spinBtn && !spinBtn.dataset.gbBound) {
      spinBtn.dataset.gbBound = "1";
      spinBtn.addEventListener("click", runSpin);
    }
    var famCreate = $("gbFamilyCreateBtn");
    if (famCreate && !famCreate.dataset.gbBound) {
      famCreate.dataset.gbBound = "1";
      famCreate.addEventListener("click", createFamily);
    }
    var famSearch = $("gbFamilySearch");
    if (famSearch && !famSearch.dataset.gbBound) {
      famSearch.dataset.gbBound = "1";
      famSearch.addEventListener("input", renderFamilyList);
    }
    var famBack = $("gbFamilyBackBtn");
    if (famBack && !famBack.dataset.gbBound) {
      famBack.dataset.gbBound = "1";
      famBack.addEventListener("click", function () {
        openFamilyId = null;
        showNode($("gbFamilyPage"), false);
      });
    }
    [["gbFamilyJoinBtn", joinFamily], ["gbFamilyLeaveBtn", leaveFamily],
     ["gbFamilyDeleteBtn", deleteFamily]].forEach(function (pair) {
      var b = $(pair[0]);
      if (b && !b.dataset.gbBound) {
        b.dataset.gbBound = "1";
        b.addEventListener("click", pair[1]);
      }
    });
    var capToggle = $("gbCaptionToggle");
    if (capToggle && !capToggle.dataset.gbBound) {
      capToggle.dataset.gbBound = "1";
      capToggle.addEventListener("click", function () {
        if (captionsOn) stopCaptions("Captions your own voice only.");
        else startCaptions();
      });
    }
    var capLang = $("gbCaptionLang");
    if (capLang && !capLang.dataset.gbBound) {
      capLang.dataset.gbBound = "1";
      capLang.addEventListener("change", function () {
        if (captionsOn) { stopCaptions(""); startCaptions(); }
      });
    }
    if (!captionSupported()) {
      setText("gbCaptionNote",
        "Live captions are not supported in this browser. Try Chrome on Android or desktop.");
    }
    guardProfileSave();
  }

  function observeRenders() {
    if (typeof MutationObserver === "undefined") return;
    var debounce = function (fn) {
      var t = null;
      return function () { clearTimeout(t); t = setTimeout(fn, 120); };
    };
    var feed = $("recommendFeed");
    if (feed) {
      var o1 = new MutationObserver(debounce(decorateRecommend));
      o1.observe(feed, { childList: true });
      observers.push(o1);
    }
    var roomList = $("voiceRoomList");
    if (roomList) {
      var o2 = new MutationObserver(debounce(applyRoomFilter));
      o2.observe(roomList, { childList: true });
      observers.push(o2);
    }
    var profileSection = $("profileSection");
    if (profileSection) {
      var o3 = new MutationObserver(debounce(decorateProfileCard));
      o3.observe(profileSection, { childList: true, subtree: true,
        attributes: true, attributeFilter: ["class"] });
      observers.push(o3);
    }
    var roomScreen = $("voiceRoomScreen");
    if (roomScreen) {
      var o4 = new MutationObserver(function () {
        if (captionsOn && roomScreen.classList.contains("hidden")) {
          stopCaptions("Captions your own voice only.");
        }
      });
      o4.observe(roomScreen, { attributes: true, attributeFilter: ["class"] });
      observers.push(o4);
    }
  }

  function onSignedIn(u) {
    user = u;
    bindOnce();
    renderDailyEvent();
    loadWeeklyTopHost();
    checkSpinClaimed();
    startFamilies();
    var ownUnsub = db.collection("publicProfiles").doc(u.uid)
      .onSnapshot(function (snap) {
        myProfile = snap.exists ? Object.assign({}, snap.data() || {}, { uid: u.uid }) : null;
        if (myProfile) profileCache.set(u.uid, myProfile);
        decorateProfileCard();
      }, function () { /* profile errors already surfaced by app.js */ });
    unsubs.push(ownUnsub);
    var cacheUnsub = db.collection("publicProfiles").limit(50)
      .onSnapshot(function (snap) {
        snap.docChanges().forEach(function (change) {
          if (change.type === "removed") profileCache.delete(change.doc.id);
          else profileCache.set(change.doc.id, change.doc.data() || {});
        });
        decorateRecommend();
        decorateProfileCard();
      }, function () { /* recommend errors already surfaced by app.js */ });
    unsubs.push(cacheUnsub);
    decorateRecommend();
    decorateProfileCard();
    applyRoomFilter();
  }
  function onSignedOut() {
    user = null; myProfile = null;
    stopCaptions("");
    if (introRecorder && introRecorder.state === "recording") {
      introRecorder.onstop = null;
      try { introRecorder.stop(); } catch (_) { /* ignore */ }
      introRecorder = null; introChunks = [];
    }
    stopIntroTracks(); setRecordBtn(false);
    unsubs.forEach(function (fn) { try { fn(); } catch (_) { /* ignore */ } });
    unsubs = [];
    families = []; openFamilyId = null;
    profileCache.clear();
    renderFamilyList();
    showNode($("gbFamilyPage"), false);
    renderSpinState(0);
    setText("gbEventTopHost", "Sign in to see this week's real top host.");
  }

  function boot() {
    bindOnce();
    observeRenders();
    renderDailyEvent();
    timers.push(setInterval(renderDailyEvent, 60000));
    /* Wait for app.js to initialise Firebase (config.js + initializeApp),
       then attach our own auth listener. Poll is light and stops on boot. */
    var tries = 0;
    var poll = setInterval(function () {
      tries++;
      if (window.firebase && firebase.apps && firebase.apps.length) {
        clearInterval(poll);
        db = firebase.firestore();
        firebase.auth().onAuthStateChanged(function (u) {
          if (u && (!user || user.uid !== u.uid)) {
            if (user) onSignedOut();
            onSignedIn(u);
          } else if (!u && user) {
            onSignedOut();
          }
        });
      } else if (tries > 120) {
        clearInterval(poll); /* Firebase never initialised: UI stays inert */
      }
    }, 500);
    timers.push(poll);
  }

  window.GuppaB = window.GuppaB || {};
  window.GuppaB.translateCaption = translateCaption;
  window.GuppaB.PHRASES = PHRASES;
  window.GuppaB.COVERS = COVERS.slice();
  window.GuppaB.refresh = function () {
    bindOnce(); decorateRecommend(); decorateProfileCard();
    applyRoomFilter(); renderDailyEvent(); loadWeeklyTopHost();
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else boot();
})();

/* v101 fragment C */
/* =====================================================================
   Guppa v101 fragment C — Admin + moderation, ban enforcement,
   bad-word filter, host payout requests.
   ---------------------------------------------------------------------
   Standalone guarded IIFE. It does NOT depend on js/app.js internals
   (v100 app.js keeps user/db inside its own IIFE and exposes neither).
   It inspects the globals that DO exist:
     window.firebase  (compat SDK, loaded by index.html)
     window.TALKBRIDGE_CONFIG (js/config.js — only checked, not read
                               for secrets; Firebase app must already
                               be initialised by app.js)
   Load AFTER js/app.js. If Firebase is not ready yet it polls briefly.
   If the HTML mounts from fragment-c.html are absent it creates them
   inside #profileSection (after #hostCard) so JS+CSS alone still work.
   No fake data: every list is a live Firestore query with a real
   empty state. Payout account numbers are never logged and are only
   ever rendered masked (last 4).
   ===================================================================== */
(function () {
  "use strict";
  if (typeof window === "undefined") return;
  if (window.__guppaFragmentC) return; /* double-load guard */
  window.__guppaFragmentC = true;

  /* ================= Bad-word filter (feature 8, content scan) =======
     Mild English + Roman Urdu / Urdu-script list. Whole-term matching
     with simple leetspeak normalisation (1-1 character swaps, so match
     ranges map back onto the original string) and optional separators /
     repeated letters between letters (f.u.c.k, fuuuck). Each matched
     term is masked as exactly "***". Parent wires this into the send
     paths — see NOTES-C.md integration points. */
  var BAD_TERMS = [
    /* English */
    "fuck", "fucker", "motherfucker", "shit", "bitch", "bastard",
    "asshole", "dickhead", "pussy", "whore", "slut", "wanker",
    /* Roman Urdu gaali */
    "bhenchod", "behenchod", "madarchod", "chutiya", "chutiye",
    "gandu", "gaandu", "harami", "haramzada", "haramzadi",
    "kamina", "kaminey", "randi", "bhosdi", "lund", "tatti"
  ];
  var BAD_URDU = ["چوتیا", "گانڈو", "حرامی", "حرامزادہ", "رنڈی", "بہن چود", "ماں چود"];

  function normaliseForScan(text) {
    /* 1-1 swaps only, length preserved. */
    return String(text).toLowerCase()
      .replace(/@/g, "a").replace(/0/g, "o").replace(/1/g, "i")
      .replace(/3/g, "e").replace(/4/g, "a").replace(/5/g, "s")
      .replace(/\$/g, "s"); /* "!" deliberately NOT mapped: it is punctuation */
  }

  function termPattern(term) {
    /* letters may repeat and may be separated by . _ * - or space */
    var parts = term.split("").map(function (ch) {
      return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "+";
    });
    return new RegExp("(^|[^a-z0-9])(" + parts.join("[\\s._*-]*") + ")(?![a-z0-9])", "g");
  }
  var BAD_PATTERNS = BAD_TERMS.map(termPattern);

  function guppaCleanText(input) {
    if (input == null) return "";
    var original = String(input);
    if (!original) return original;
    var scan = normaliseForScan(original);
    var ranges = [];
    BAD_PATTERNS.forEach(function (re) {
      re.lastIndex = 0;
      var m;
      while ((m = re.exec(scan)) !== null) {
        var start = m.index + m[1].length;
        ranges.push([start, start + m[2].length]);
        if (m.index === re.lastIndex) re.lastIndex += 1;
      }
    });
    BAD_URDU.forEach(function (term) {
      var idx = original.indexOf(term);
      while (idx !== -1) {
        ranges.push([idx, idx + term.length]);
        idx = original.indexOf(term, idx + term.length);
      }
    });
    if (!ranges.length) return original;
    ranges.sort(function (a, b) { return a[0] - b[0]; });
    var out = "", pos = 0;
    ranges.forEach(function (r) {
      if (r[0] < pos) { pos = Math.max(pos, r[1]); return; } /* overlap */
      out += original.slice(pos, r[0]) + "***";
      pos = r[1];
    });
    return out + original.slice(pos);
  }
  window.guppaCleanText = guppaCleanText;
  window.guppaHasBadWords = function (text) {
    return guppaCleanText(text) !== String(text == null ? "" : text);
  };

  /* ================= Small DOM helpers (textContent only) ============ */
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function fmtDate(ts) {
    try {
      if (ts && ts.toDate) return ts.toDate().toLocaleString();
      if (typeof ts === "number" && ts > 0) return new Date(ts).toLocaleString();
    } catch (e) { /* fall through */ }
    return "";
  }
  function shortUid(uid) {
    uid = String(uid || "");
    return uid.length > 14 ? uid.slice(0, 8) + "…" + uid.slice(-4) : uid;
  }
  function maskAccount(num) {
    var s = String(num || "");
    return s.length <= 4 ? "••••" : "••••" + s.slice(-4);
  }

  /* ================= Mounts (fragment-c.html, or built here) ========= */
  var PAYOUT_HTML =
    '<h3>💎 Host payout request</h3>' +
    '<p class="g101c-note">Request a payout of your Diamonds. Minimum 1,000 Diamonds. ' +
    'Test Diamonds have no cash value yet — this records your request only, no money is sent ' +
    'until paid coins and host payouts launch.</p>' +
    '<p class="g101c-balance">Your Diamonds: <strong id="g101cPayoutBalance">0</strong>' +
    ' <span id="g101cPayoutAvailable" class="g101c-muted"></span></p>' +
    '<label class="g101c-label">Amount (Diamonds, min 1,000)' +
    '<input id="g101cPayoutAmount" type="number" min="1000" step="1" inputmode="numeric" placeholder="1000"></label>' +
    '<label class="g101c-label">Payout method' +
    '<select id="g101cPayoutMethod">' +
    '<option value="easypaisa">Easypaisa</option>' +
    '<option value="jazzcash">JazzCash</option>' +
    '<option value="bank">Bank account / IBAN</option></select></label>' +
    '<label class="g101c-label">Account name' +
    '<input id="g101cPayoutAccountName" type="text" maxlength="80" autocomplete="name" placeholder="Name on the account"></label>' +
    '<label class="g101c-label">Account number' +
    '<input id="g101cPayoutAccountNumber" type="text" maxlength="34" autocomplete="off" ' +
    'placeholder="Easypaisa/JazzCash mobile or bank IBAN"></label>' +
    '<button id="g101cPayoutSubmitBtn" class="btn primary" type="button">Request payout</button>' +
    '<p id="g101cPayoutStatus" class="g101c-status" role="status" aria-live="polite"></p>' +
    '<h4 class="g101c-subhead">My payout requests</h4>' +
    '<div id="g101cPayoutList" class="g101c-list"></div>';

  var ADMIN_HTML =
    '<h3>🛡️ Admin &amp; moderation</h3>' +
    '<p class="g101c-note">Visible only to accounts with role “admin”. Actions are real and immediate.</p>' +
    '<p id="g101cAdminStatus" class="g101c-status" role="status" aria-live="polite"></p>' +
    '<div class="g101c-row">' +
    '<input id="g101cUnbanUid" type="text" maxlength="128" autocomplete="off" placeholder="UID to unban" aria-label="UID to unban">' +
    '<button id="g101cUnbanBtn" class="btn" type="button">Unban</button></div>' +
    '<h4 class="g101c-subhead">Reports</h4><div id="g101cAdminReports" class="g101c-list"></div>' +
    '<h4 class="g101c-subhead">Host applications (pending)</h4><div id="g101cAdminHosts" class="g101c-list"></div>' +
    '<h4 class="g101c-subhead">Recent moments</h4><div id="g101cAdminMoments" class="g101c-list"></div>' +
    '<h4 class="g101c-subhead">Live voice rooms</h4><div id="g101cAdminRooms" class="g101c-list"></div>';

  function ensureMounts() {
    if (!document.body) return false;
    var profile = $("profileSection");
    var anchor = $("hostCard") || $("walletCard");
    function makeCard(id, cls, html) {
      var card = $(id);
      if (card) return card;
      card = el("div", cls);
      card.id = id;
      card.hidden = true;
      card.innerHTML = html; /* static template only, no user data */
      if (anchor && anchor.parentNode) {
        anchor.parentNode.insertBefore(card, anchor.nextSibling);
        anchor = card;
      } else if (profile) {
        profile.appendChild(card);
        anchor = card;
      } else {
        document.body.appendChild(card);
        anchor = card;
      }
      return card;
    }
    makeCard("g101cPayoutCard", "wallet-card card g101c-card", PAYOUT_HTML);
    makeCard("g101cAdminCard", "wallet-card card g101c-card g101c-admin", ADMIN_HTML);
    if (!$("g101cBanOverlay")) {
      var overlay = el("div", "g101c-ban-overlay");
      overlay.id = "g101cBanOverlay";
      overlay.hidden = true;
      overlay.setAttribute("role", "alertdialog");
      overlay.setAttribute("aria-modal", "true");
      overlay.setAttribute("aria-labelledby", "g101cBanTitle");
      var box = el("div", "g101c-ban-box");
      var title = el("h3", null, "🚫 Account blocked");
      title.id = "g101cBanTitle";
      box.appendChild(title);
      var msg = el("p", null,
        "Your Guppa account has been blocked for breaking the Guppa rules. " +
        "You cannot join rooms or use Guppa with this account.");
      msg.id = "g101cBanReason";
      box.appendChild(msg);
      box.appendChild(el("p", "g101c-muted",
        "If you believe this is a mistake, email hamzachg740@gmail.com from your account email."));
      var out = el("button", "btn danger", "Sign out");
      out.type = "button";
      out.id = "g101cBanSignOutBtn";
      box.appendChild(out);
      overlay.appendChild(box);
      document.body.appendChild(overlay);
    }
    return true;
  }

  /* ================= State ========================================== */
  var auth = null, db = null, user = null;
  var isAdmin = false, banned = false, banKnown = false;
  var myDiamonds = 0, pendingPayoutTotal = 0;
  var userUnsubs = [], adminUnsubs = [];
  var generation = 0; /* bumped on every auth change; stale work checks it */
  var wired = false;

  function serverTs() {
    return window.firebase.firestore.FieldValue.serverTimestamp();
  }
  function setStatus(id, text) {
    var n = $(id);
    if (n) n.textContent = text || "";
  }
  function adminStatus(t) { setStatus("g101cAdminStatus", t); }
  function payoutStatus(t) { setStatus("g101cPayoutStatus", t); }

  function clearUnsubs(list) {
    list.forEach(function (u) { try { u(); } catch (e) { /* already gone */ } });
    list.length = 0;
  }

  /* Me-only visibility: app.js hides #walletCard when viewing someone
     else's profile; mirror that so payout/admin never show there.
     (Parent may also add both ids to renderProfileCard's toggle list —
     see NOTES-C.md. This observer makes it correct either way.) */
  function syncCardVisibility() {
    var wallet = $("walletCard");
    var ownMe = !wallet || !wallet.classList.contains("hidden");
    var payout = $("g101cPayoutCard");
    var admin = $("g101cAdminCard");
    if (payout) payout.hidden = !(user && ownMe && !banned);
    if (admin) admin.hidden = !(user && ownMe && isAdmin && !banned);
  }
  function watchWalletVisibility() {
    var wallet = $("walletCard");
    if (!wallet || wallet.__g101cWatched || typeof MutationObserver === "undefined") return;
    wallet.__g101cWatched = true;
    new MutationObserver(syncCardVisibility)
      .observe(wallet, { attributes: true, attributeFilter: ["class"] });
  }

  /* ================= Ban enforcement ================================ */
  function showBanOverlay(banData) {
    banned = true; banKnown = true;
    var overlay = $("g101cBanOverlay");
    if (overlay) {
      var reasonEl = $("g101cBanReason");
      if (reasonEl) {
        var reason = banData && typeof banData.reason === "string" && banData.reason.trim()
          ? " Reason: " + banData.reason.trim().slice(0, 200) : "";
        reasonEl.textContent =
          "Your Guppa account has been blocked for breaking the Guppa rules." + reason +
          " You cannot join rooms or use Guppa with this account.";
      }
      overlay.hidden = false;
    }
    syncCardVisibility();
  }
  function hideBanOverlay() {
    banned = false;
    var overlay = $("g101cBanOverlay");
    if (overlay) overlay.hidden = true;
    syncCardVisibility();
  }

  /* Parent integration point: call at the top of joinVoiceRoom /
     createVoiceRoom / joinQueueAndMatch. Resolves true = blocked,
     stop. A permission error (v101 rules not published yet) resolves
     false so the whole app is not locked out — publish the rules diff
     in NOTES-C.md BEFORE this frontend. */
  window.guppaCheckBan = function () {
    if (!db || !user) return Promise.resolve(false);
    if (banKnown && banned) { showBanOverlay(null); return Promise.resolve(true); }
    return db.collection("bans").doc(user.uid).get().then(function (snap) {
      banKnown = true;
      if (snap.exists) { showBanOverlay(snap.data() || {}); return true; }
      hideBanOverlay();
      return false;
    }).catch(function () { return false; });
  };

  /* Belt-and-braces room-join guard without editing app.js: once a ban
     is known, swallow Join/Create/Start clicks before app.js sees them. */
  document.addEventListener("click", function (ev) {
    if (!banned) return;
    var t = ev.target;
    if (!t || !t.closest) return;
    if (t.closest(".voice-join-btn") || t.closest("#voiceCreateBtn") ||
        t.closest("#startBtn") || t.closest("#startBtn2")) {
      ev.preventDefault();
      ev.stopPropagation();
      showBanOverlay(null);
    }
  }, true);

  /* ================= Admin actions ================================== */
  function actionBtn(label, cls, onClick) {
    var b = el("button", "btn g101c-action " + (cls || ""), label);
    b.type = "button";
    b.onclick = function () {
      b.disabled = true;
      Promise.resolve()
        .then(onClick)
        .catch(function (e) {
          adminStatus("Action failed: " + (e && e.message ? e.message : e) +
            " (are the v101 Firestore rules published?)");
        })
        .then(function () { b.disabled = false; });
    };
    return b;
  }

  function banUser(targetUid, sourceLabel) {
    if (!db || !user || !targetUid) return Promise.resolve();
    if (targetUid === user.uid) {
      adminStatus("You cannot ban your own admin account.");
      return Promise.resolve();
    }
    var reason = window.prompt(
      "Ban user " + shortUid(targetUid) + "?\nReason shown to the user (optional):",
      "Rule violation");
    if (reason === null) return Promise.resolve(); /* cancelled */
    var ref = db.collection("bans").doc(targetUid);
    return ref.get().then(function (snap) {
      if (snap.exists) {
        adminStatus("That user is already banned.");
        return null;
      }
      return ref.set({
        uid: targetUid,
        reason: String(reason || "Rule violation").trim().slice(0, 200) || "Rule violation",
        source: sourceLabel || "admin",
        bannedBy: user.uid,
        status: "active",
        createdAt: serverTs(),
        updatedAt: serverTs()
      }).then(function () {
        adminStatus("User " + shortUid(targetUid) + " banned.");
      });
    });
  }

  function renderAdminList(containerId, docs, emptyText, rowBuilder) {
    var box = $(containerId);
    if (!box) return;
    box.textContent = "";
    if (!docs.length) {
      box.appendChild(el("p", "g101c-empty", emptyText));
      return;
    }
    docs.forEach(function (doc) { box.appendChild(rowBuilder(doc.id, doc.data || {})); });
  }
  function adminRow(mainText, metaText) {
    var row = el("div", "g101c-row-item");
    var main = el("div", "g101c-row-main");
    main.appendChild(el("strong", null, mainText));
    if (metaText) main.appendChild(el("small", "g101c-muted", metaText));
    row.appendChild(main);
    var actions = el("div", "g101c-row-actions");
    row.appendChild(actions);
    row.__actions = actions;
    return row;
  }
  function adminListError(containerId, label) {
    return function (e) {
      var box = $(containerId);
      if (box) {
        box.textContent = "";
        box.appendChild(el("p", "g101c-empty",
          label + " could not load: " + (e && e.message ? e.message : e) +
          " — publish the v101 rules diff (NOTES-C.md) and set role “admin” on your public profile."));
      }
    };
  }

  function startAdminListeners() {
    clearUnsubs(adminUnsubs);
    if (!db || !user || !isAdmin) return;

    /* Reports: written by video report, voice-room report and DM report.
       Fields: reporterUid, reportedUid, roomId? (absent for DM),
       reason? (absent for DM), context? ("voice-room"|"dm"),
       recentMessages? (video only), status:"open", createdAt. */
    adminUnsubs.push(
      db.collection("reports").orderBy("createdAt", "desc").limit(50).onSnapshot(
        function (snap) {
          renderAdminList("g101cAdminReports",
            snap.docs.map(function (d) { return { id: d.id, data: d.data() }; }),
            "No reports. 🎉",
            function (id, d) {
              var row = adminRow(
                (d.reason || d.context || "Report") + " — reported " + shortUid(d.reportedUid),
                "by " + shortUid(d.reporterUid) +
                (d.roomId ? " · room " + shortUid(d.roomId) : "") +
                (d.context ? " · " + d.context : "") +
                " · status " + (d.status || "open") +
                (fmtDate(d.createdAt) ? " · " + fmtDate(d.createdAt) : ""));
              if (Array.isArray(d.recentMessages) && d.recentMessages.length) {
                var msgs = d.recentMessages.slice(-5).map(function (m) {
                  return String((m && m.text) || "").slice(0, 120);
                }).filter(Boolean).join(" | ");
                if (msgs) row.__actions.parentNode.insertBefore(
                  el("small", "g101c-muted g101c-evidence", "Recent: " + msgs), row.__actions);
              }
              if (d.reportedUid) {
                row.__actions.appendChild(actionBtn("Ban user", "danger", function () {
                  return banUser(d.reportedUid, "report");
                }));
              }
              if ((d.status || "open") === "open") {
                row.__actions.appendChild(actionBtn("Resolve", "", function () {
                  return db.collection("reports").doc(id).update({
                    status: "resolved", resolvedBy: user.uid, resolvedAt: serverTs()
                  }).then(function () { adminStatus("Report resolved."); });
                }));
              }
              return row;
            });
        },
        adminListError("g101cAdminReports", "Reports")));

    /* Host applications pending: hostApplications/{uid}
       { uid, name, status:"pending", createdAt, updatedAt }. */
    adminUnsubs.push(
      db.collection("hostApplications").where("status", "==", "pending").limit(50).onSnapshot(
        function (snap) {
          renderAdminList("g101cAdminHosts",
            snap.docs.map(function (d) { return { id: d.id, data: d.data() }; }),
            "No pending host applications.",
            function (id, d) {
              var uid = d.uid || id;
              var row = adminRow(
                (d.name || "Guppa user") + " — " + shortUid(uid),
                "Applied " + (fmtDate(d.createdAt) || "recently"));
              row.__actions.appendChild(actionBtn("Approve host ✓", "primary", function () {
                var batch = db.batch();
                batch.update(db.collection("publicProfiles").doc(uid), {
                  verifiedHost: true, updatedAt: serverTs()
                });
                batch.update(db.collection("hostApplications").doc(id), {
                  status: "approved", reviewedBy: user.uid, updatedAt: serverTs()
                });
                return batch.commit().then(function () {
                  adminStatus("Host approved: " + (d.name || shortUid(uid)) + " is now a verified host.");
                });
              }));
              row.__actions.appendChild(actionBtn("Reject", "danger", function () {
                if (!window.confirm("Reject this host application?")) return null;
                return db.collection("hostApplications").doc(id).update({
                  status: "rejected", reviewedBy: user.uid, updatedAt: serverTs()
                }).then(function () { adminStatus("Host application rejected."); });
              }));
              return row;
            });
        },
        adminListError("g101cAdminHosts", "Host applications")));

    /* Recent moments: moments/{id} { authorUid, authorName, text, ... }. */
    adminUnsubs.push(
      db.collection("moments").orderBy("createdAt", "desc").limit(30).onSnapshot(
        function (snap) {
          renderAdminList("g101cAdminMoments",
            snap.docs.map(function (d) { return { id: d.id, data: d.data() }; }),
            "No moments yet.",
            function (id, d) {
              var row = adminRow(
                (d.authorName || "Guppa user") + ": " + String(d.text || "").slice(0, 140),
                shortUid(d.authorUid) + (fmtDate(d.createdAt) ? " · " + fmtDate(d.createdAt) : ""));
              row.__actions.appendChild(actionBtn("Remove moment", "danger", function () {
                if (!window.confirm("Delete this moment permanently?")) return null;
                return db.collection("moments").doc(id).delete()
                  .then(function () { adminStatus("Moment removed."); });
              }));
              if (d.authorUid) {
                row.__actions.appendChild(actionBtn("Ban author", "danger", function () {
                  return banUser(d.authorUid, "moment");
                }));
              }
              return row;
            });
        },
        adminListError("g101cAdminMoments", "Moments")));

    /* Live rooms: voiceRooms/{id} { hostUid, hostName, title, topic,
       language, status:"live", listeners, heartbeatAt, ... }.
       Ending = status:"ended" + listeners:0 + endedAt, exactly like
       the host's own End room in app.js. */
    adminUnsubs.push(
      db.collection("voiceRooms").where("status", "==", "live").limit(50).onSnapshot(
        function (snap) {
          renderAdminList("g101cAdminRooms",
            snap.docs.map(function (d) { return { id: d.id, data: d.data() }; }),
            "No live rooms right now.",
            function (id, d) {
              var row = adminRow(
                (d.title || "Voice room") + " — host " + (d.hostName || shortUid(d.hostUid)),
                [d.topic || "General", d.language || "",
                 Math.max(0, Number(d.listeners) || 0) + " in room",
                 fmtDate(d.heartbeatAt) ? "heartbeat " + fmtDate(d.heartbeatAt) : ""]
                  .filter(Boolean).join(" · "));
              row.__actions.appendChild(actionBtn("End room", "danger", function () {
                if (!window.confirm("End this live room for everyone?")) return null;
                return db.collection("voiceRooms").doc(id).update({
                  status: "ended", listeners: 0,
                  endedAt: serverTs(), endedBy: user.uid, endedReason: "admin"
                }).then(function () { adminStatus("Room ended."); });
              }));
              if (d.hostUid) {
                row.__actions.appendChild(actionBtn("Ban host", "danger", function () {
                  return banUser(d.hostUid, "voice-room");
                }));
              }
              return row;
            });
        },
        adminListError("g101cAdminRooms", "Live rooms")));
  }

  /* ================= Host payout requests =========================== */
  function renderPayoutBalance() {
    var bal = $("g101cPayoutBalance");
    if (bal) bal.textContent = String(myDiamonds);
    var avail = $("g101cPayoutAvailable");
    if (avail) {
      var free = Math.max(0, myDiamonds - pendingPayoutTotal);
      avail.textContent = pendingPayoutTotal > 0
        ? "(" + free + " available — " + pendingPayoutTotal + " already in pending requests)"
        : (myDiamonds >= 1000 ? "(you can request a payout)" : "(minimum 1,000 to request)");
    }
  }

  function renderMyPayouts(docs) {
    var box = $("g101cPayoutList");
    if (!box) return;
    box.textContent = "";
    if (!docs.length) {
      box.appendChild(el("p", "g101c-empty", "No payout requests yet."));
      return;
    }
    var methodLabel = { easypaisa: "Easypaisa", jazzcash: "JazzCash", bank: "Bank" };
    docs.forEach(function (doc) {
      var d = doc.data || {};
      var row = adminRow(
        Math.max(0, Number(d.amountDiamonds) || 0) + " Diamonds — " +
          (methodLabel[d.method] || d.method || ""),
        "Account " + maskAccount(d.accountNumber) +
        " · status: " + (d.status || "pending") +
        (fmtDate(d.createdAt) ? " · " + fmtDate(d.createdAt) : ""));
      box.appendChild(row);
    });
  }

  function submitPayout() {
    if (!db || !user) { payoutStatus("Sign in first."); return; }
    if (banned) { payoutStatus("Your account is blocked."); return; }
    var amountEl = $("g101cPayoutAmount");
    var methodEl = $("g101cPayoutMethod");
    var nameEl = $("g101cPayoutAccountName");
    var numberEl = $("g101cPayoutAccountNumber");
    var btn = $("g101cPayoutSubmitBtn");
    var amount = Math.floor(Number(amountEl && amountEl.value));
    var method = methodEl ? methodEl.value : "";
    var accountName = nameEl ? nameEl.value.trim().slice(0, 80) : "";
    /* Account number: read, validate, send to Firestore — never logged,
       never rendered in full, cleared from the form after submit. */
    var accountNumber = numberEl ? numberEl.value.replace(/[\s-]/g, "") : "";

    if (!isFinite(amount) || amount < 1000) {
      payoutStatus("Minimum payout is 1,000 Diamonds.");
      return;
    }
    var free = Math.max(0, myDiamonds - pendingPayoutTotal);
    if (amount > free) {
      payoutStatus("You have " + free + " Diamonds available for a new request " +
        "(balance " + myDiamonds + ", pending requests " + pendingPayoutTotal + ").");
      return;
    }
    if (["easypaisa", "jazzcash", "bank"].indexOf(method) === -1) {
      payoutStatus("Choose Easypaisa, JazzCash or Bank.");
      return;
    }
    if (accountName.length < 2) {
      payoutStatus("Enter the name on the account.");
      return;
    }
    var numberOk = method === "bank"
      ? (/^PK\d{2}[A-Z0-9]{16}$/i.test(accountNumber) || /^\d{8,24}$/.test(accountNumber))
      : (/^03\d{9}$/.test(accountNumber) || /^\+923\d{9}$/.test(accountNumber));
    if (!numberOk) {
      payoutStatus(method === "bank"
        ? "Enter a valid bank IBAN (PK…) or account number."
        : "Enter a valid mobile number like 03xxxxxxxxx.");
      return;
    }
    if (!window.confirm(
      "Request payout of " + amount + " Diamonds to your " +
      (method === "bank" ? "bank" : method) + " account ending " +
      accountNumber.slice(-4) + "?\n\nTest Diamonds have no cash value yet — " +
      "this records the request only.")) return;

    if (btn) btn.disabled = true;
    payoutStatus("Sending payout request…");
    db.collection("payoutRequests").add({
      uid: user.uid,
      amountDiamonds: amount,
      method: method,
      accountName: accountName,
      accountNumber: accountNumber,
      status: "pending",
      createdAt: serverTs()
    }).then(function () {
      if (numberEl) numberEl.value = "";
      if (amountEl) amountEl.value = "";
      payoutStatus("Payout request sent ✓ Status: pending. " +
        "No money moves until paid coins and host payouts launch.");
    }).catch(function (e) {
      payoutStatus("Could not send request: " + (e && e.message ? e.message : e) +
        " (are the v101 Firestore rules published?)");
    }).then(function () {
      if (btn) btn.disabled = false;
    });
  }

  /* ================= Per-user listeners ============================= */
  function cleanupUser() {
    generation += 1;
    clearUnsubs(userUnsubs);
    clearUnsubs(adminUnsubs);
    isAdmin = false; banned = false; banKnown = false;
    myDiamonds = 0; pendingPayoutTotal = 0;
    hideBanOverlay();
    renderPayoutBalance();
    renderMyPayouts([]);
    syncCardVisibility();
  }

  function startUser(u) {
    cleanupUser();
    user = u;
    if (!u || !db) { syncCardVisibility(); return; }
    var gen = generation;
    ensureMounts();
    watchWalletVisibility();
    syncCardVisibility();

    /* Ban check on load / sign-in, live: if an admin bans this account
       mid-session the overlay appears without a reload. */
    userUnsubs.push(
      db.collection("bans").doc(u.uid).onSnapshot(function (snap) {
        if (gen !== generation) return;
        banKnown = true;
        if (snap.exists) showBanOverlay(snap.data() || {});
        else hideBanOverlay();
      }, function () {
        /* Rules not published yet: do not lock everyone out.
           guppaCheckBan() retries on room join. */
        banKnown = false;
      }));

    /* Admin visibility: own publicProfiles.role === "admin" only. */
    userUnsubs.push(
      db.collection("publicProfiles").doc(u.uid).onSnapshot(function (snap) {
        if (gen !== generation) return;
        var d = snap.exists ? (snap.data() || {}) : {};
        var nowAdmin = d.role === "admin";
        if (nowAdmin !== isAdmin) {
          isAdmin = nowAdmin;
          if (isAdmin) startAdminListeners();
          else clearUnsubs(adminUnsubs);
        }
        syncCardVisibility();
      }, function () { /* profile unreadable: stay non-admin */ }));

    /* Diamonds balance: same wallets/{uid} doc app.js renders in
       #walletDiamonds / #hostDiamonds. */
    userUnsubs.push(
      db.collection("wallets").doc(u.uid).onSnapshot(function (snap) {
        if (gen !== generation) return;
        var w = snap.exists ? (snap.data() || {}) : {};
        myDiamonds = Math.max(0, Number(w.diamonds) || 0);
        renderPayoutBalance();
      }, function () { /* wallet listener in app.js shows its own state */ }));

    /* Own payout requests. No orderBy (avoids a composite index);
       sorted newest-first here. */
    userUnsubs.push(
      db.collection("payoutRequests").where("uid", "==", u.uid).limit(50).onSnapshot(
        function (snap) {
          if (gen !== generation) return;
          var docs = snap.docs.map(function (d) { return { id: d.id, data: d.data() || {} }; });
          docs.sort(function (a, b) {
            var ta = a.data.createdAt && a.data.createdAt.toMillis ? a.data.createdAt.toMillis() : 0;
            var tb = b.data.createdAt && b.data.createdAt.toMillis ? b.data.createdAt.toMillis() : 0;
            return tb - ta;
          });
          pendingPayoutTotal = docs.reduce(function (sum, doc) {
            return (doc.data.status || "pending") === "pending"
              ? sum + Math.max(0, Number(doc.data.amountDiamonds) || 0) : sum;
          }, 0);
          renderMyPayouts(docs);
          renderPayoutBalance();
        },
        function (e) {
          var box = $("g101cPayoutList");
          if (box) {
            box.textContent = "";
            box.appendChild(el("p", "g101c-empty",
              "Payout requests could not load: " + (e && e.message ? e.message : e) +
              " — publish the v101 rules diff (NOTES-C.md)."));
          }
        }));
  }

  /* ================= Wiring + boot ================================== */
  function wireOnce() {
    if (wired) return;
    wired = true;
    var submit = $("g101cPayoutSubmitBtn");
    if (submit) submit.onclick = submitPayout;
    var unban = $("g101cUnbanBtn");
    if (unban) unban.onclick = function () {
      var input = $("g101cUnbanUid");
      var uid = input ? input.value.trim() : "";
      if (!uid || !db || !isAdmin) { adminStatus("Enter the UID to unban."); return; }
      unban.disabled = true;
      db.collection("bans").doc(uid).delete().then(function () {
        if (input) input.value = "";
        adminStatus("User " + shortUid(uid) + " unbanned.");
      }).catch(function (e) {
        adminStatus("Unban failed: " + (e && e.message ? e.message : e));
      }).then(function () { unban.disabled = false; });
    };
    var signOut = $("g101cBanSignOutBtn");
    if (signOut) signOut.onclick = function () {
      signOut.disabled = true;
      var done = function () { window.location.reload(); };
      if (auth) auth.signOut().then(done, done);
      else done();
    };
  }

  function tryInit(attempt) {
    var fb = window.firebase;
    var ready = fb && fb.apps && fb.apps.length > 0 &&
      typeof fb.auth === "function" && typeof fb.firestore === "function";
    if (!ready) {
      if (attempt < 60) {
        var t = setTimeout(function () { tryInit(attempt + 1); }, 250);
        if (t && typeof t.unref === "function") t.unref();
      }
      return;
    }
    auth = fb.auth();
    db = fb.firestore();
    ensureMounts();
    wireOnce();
    watchWalletVisibility();
    auth.onAuthStateChanged(function (u) { startUser(u); });
  }

  window.guppaFragmentC = {
    version: "v101-C",
    cleanText: guppaCleanText,
    checkBan: window.guppaCheckBan,
    isAdmin: function () { return isAdmin; },
    isBanned: function () { return banned; }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { tryInit(0); });
  } else {
    tryInit(0);
  }
})();
