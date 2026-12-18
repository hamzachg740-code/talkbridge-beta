(function () {
  "use strict";
  const cfg = window.TALKBRIDGE_CONFIG || {};
  const $ = (id) => document.getElementById(id);
  const els = {
    setupBanner: $("setupBanner"), ageGate: $("ageGate"), authCard: $("authCard"), appCard: $("appCard"),
    ageConfirm: $("ageConfirm"), inviteCode: $("inviteCode"), enterBtn: $("enterBtn"),
    email: $("email"), password: $("password"), signInBtn: $("signInBtn"), signUpBtn: $("signUpBtn"), googleBtn: $("googleBtn"),
    signOutBtn: $("signOutBtn"), authStatus: $("authStatus"), status: $("status"),
    localPreview: $("localPreview"), remoteVideo: $("remoteVideo"), remotePlaceholder: $("remotePlaceholder"), partnerLabel: $("partnerLabel"),
    previewBtn: $("previewBtn"), micBtn: $("micBtn"), camBtn: $("camBtn"), startBtn: $("startBtn"), nextBtn: $("nextBtn"), stopBtn: $("stopBtn"),
    reportBtn: $("reportBtn"), blockBtn: $("blockBtn"), reportReason: $("reportReason"),
    country: $("country"), language: $("language"), interest: $("interest"), partnerCountry: $("partnerCountry"),
    chatLog: $("chatLog"), chatInput: $("chatInput"), sendBtn: $("sendBtn")
  };

  let auth = null, db = null, user = null, inviteVerified = false;
  let previewStream = null, room = null, currentRoomId = null, partnerUid = null;
  let queueUnsub = null, roomUnsub = null, searching = false, recentMessages = [];
  const configured = cfg.firebase && cfg.firebase.apiKey && !cfg.firebase.apiKey.includes("REPLACE_") &&
    cfg.livekit && !cfg.livekit.url.includes("REPLACE_") && !cfg.livekit.tokenEndpoint.includes("REPLACE_");

  function setStatus(text) { els.status.textContent = text; }
  function show(el, yes) { el.classList.toggle("hidden", !yes); }
  function addChat(text, cls) {
    const div = document.createElement("div"); div.className = "msg " + (cls || ""); div.textContent = text;
    els.chatLog.appendChild(div); els.chatLog.scrollTop = els.chatLog.scrollHeight;
    recentMessages.push({ text: String(text).slice(0, 500), cls: cls || "", at: Date.now() });
    recentMessages = recentMessages.slice(-30);
  }
  function filters() {
    return { country: els.country.value, language: els.language.value, interest: els.interest.value, partnerCountry: els.partnerCountry.value };
  }
  function matchKey(f) { return f.language + "|" + f.interest; }

  if (!configured) {
    els.setupBanner.textContent = "Setup needed: replace placeholders in js/config.js with Firebase + LiveKit values and deploy the token Worker. Camera preview works, but sign-in/matching/video calls stay disabled until real keys are added. No fake partners are shown.";
    show(els.setupBanner, true);
  } else {
    firebase.initializeApp(cfg.firebase);
    auth = firebase.auth(); db = firebase.firestore();
    auth.onAuthStateChanged(async (u) => {
      user = u;
      els.authStatus.textContent = u ? ("Signed in: " + (u.email || u.uid.slice(0, 8))) : "Not signed in";
      show(els.signOutBtn, !!u);
      if (u && inviteVerified) { show(els.authCard, false); show(els.appCard, true); }
    });
  }

  els.ageConfirm.addEventListener("change", () => { els.enterBtn.disabled = !els.ageConfirm.checked; });
  els.enterBtn.addEventListener("click", async () => {
    const code = els.inviteCode.value.trim().toUpperCase();
    if (cfg.beta && cfg.beta.requireInviteCode && !code) { alert("Invite code required for closed beta."); return; }
    sessionStorage.setItem("talkbridge_invite", code);
    show(els.ageGate, false);
    if (!configured) { show(els.appCard, true); els.startBtn.disabled = true; setStatus("Preview-only mode: add real Firebase/LiveKit config to enable matching."); return; }
    show(els.authCard, true);
    if (user) await verifyInviteAndOpen();
  });

  async function verifyInviteAndOpen() {
    const code = (sessionStorage.getItem("talkbridge_invite") || "").trim().toUpperCase();
    if (!user) return false;
    if (cfg.beta && cfg.beta.requireInviteCode) {
      const snap = await db.collection("betaInvites").doc(code).get();
      if (!snap.exists || snap.data().active !== true) { alert("Invite code is not active."); return false; }
      // Optional per-code usage tracking is admin-side; do not let clients increment counters.
    }
    inviteVerified = true;
    await db.collection("profiles").doc(user.uid).set({
      uid: user.uid, email: user.email || null, ageConfirmed: true, inviteCode: code || null,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
    show(els.authCard, false); show(els.appCard, true);
    return true;
  }

  const cleanEmail = () => els.email.value.trim().toLowerCase().replace(/\s+/g, "");
  const validEmail = () => { const e = cleanEmail(); if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) { alert("Please enter a correct email like you@gmail.com — no spaces."); els.email.focus(); return null; } if (els.password.value.length < 6) { alert("Password must be at least 6 characters."); return null; } return e; };
  els.signInBtn.onclick = async () => { const e = validEmail(); if (!e) return; try { await auth.signInWithEmailAndPassword(e, els.password.value); await verifyInviteAndOpen(); } catch (err) { alert(err.message); } };
  els.signUpBtn.onclick = async () => { const e = validEmail(); if (!e) return; try { await auth.createUserWithEmailAndPassword(e, els.password.value); await verifyInviteAndOpen(); } catch (err) { alert(err.message); } };
  els.googleBtn.onclick = async () => { try { await auth.signInWithPopup(new firebase.auth.GoogleAuthProvider()); await verifyInviteAndOpen(); } catch (e) { alert(e.message); } };
  els.signOutBtn.onclick = async () => { await stopAll(false); if (auth) await auth.signOut(); location.reload(); };

  els.previewBtn.onclick = async () => {
    try {
      previewStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: true });
      els.localPreview.srcObject = previewStream;
      setStatus("Camera preview ready. Press Start to join the closed-beta queue.");
    } catch (e) { setStatus("Camera/mic permission denied or unavailable: " + e.message); }
  };
  els.micBtn.onclick = () => { if (previewStream) previewStream.getAudioTracks().forEach(t => t.enabled = !t.enabled); if (room) room.localParticipant.setMicrophoneEnabled(!room.localParticipant.isMicrophoneEnabled); };
  els.camBtn.onclick = () => { if (previewStream) previewStream.getVideoTracks().forEach(t => t.enabled = !t.enabled); if (room) room.localParticipant.setCameraEnabled(!room.localParticipant.isCameraEnabled); };

  async function blockedUids() {
    const snap = await db.collection("blocks").doc(user.uid).collection("blocked").get();
    return new Set(snap.docs.map(d => d.id));
  }

  async function joinQueueAndMatch() {
    if (!configured || !user || !inviteVerified) { setStatus("Sign in with an active invite first."); return; }
    if (!previewStream) await els.previewBtn.onclick();
    searching = true; els.startBtn.disabled = true; els.stopBtn.disabled = false;
    const f = filters(); const key = matchKey(f); const blocked = await blockedUids();
    const myQueueRef = db.collection("queue").doc(user.uid);
    await myQueueRef.set({ uid: user.uid, ...f, matchKey: key, status: "waiting", createdAt: firebase.firestore.FieldValue.serverTimestamp(), heartbeatAt: Date.now() });
    setStatus("Searching closed beta queue for " + f.language + " / " + f.interest + "…");

    // Listen for a room someone else created with us.
    roomUnsub = db.collection("rooms").where("participants", "array-contains", user.uid)
      .onSnapshot(async (snap) => {
        const doc = snap.docs.find(d => d.id !== currentRoomId && d.data().status === "active");
        if (doc && searching) await enterRoom(doc.id, doc.data());
      });

    // Try to claim a waiting partner. Transaction prevents two rooms for same partner in normal cases.
    const candidates = await db.collection("queue").where("matchKey", "==", key).limit(25).get();
    for (const doc of candidates.docs) {
      const other = doc.data();
      if (other.uid === user.uid || other.status !== "waiting" || blocked.has(other.uid)) continue;
      if (f.partnerCountry !== "any" && other.country !== f.partnerCountry) continue;
      if (other.partnerCountry && other.partnerCountry !== "any" && other.partnerCountry !== f.country) continue;
      const roomId = [user.uid, other.uid].sort().join("_") + "_" + Date.now();
      const claimed = await db.runTransaction(async (tx) => {
        const otherRef = db.collection("queue").doc(other.uid);
        const otherSnap = await tx.get(otherRef); const mySnap = await tx.get(myQueueRef);
        if (!otherSnap.exists || !mySnap.exists) return false;
        if (otherSnap.data().status !== "waiting" || mySnap.data().status !== "waiting") return false;
        tx.update(otherRef, { status: "matched", roomId });
        tx.update(myQueueRef, { status: "matched", roomId });
        tx.set(db.collection("rooms").doc(roomId), {
          roomId, participants: [user.uid, other.uid], matchKey: key, language: f.language, interest: f.interest,
          status: "active", createdAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        return true;
      }).catch(() => false);
      if (claimed) { await enterRoom(roomId, { participants: [user.uid, other.uid] }); return; }
    }
    setStatus("No partner yet in this narrow beta queue. Keep waiting, change topic/language, or Stop. This is expected in closed beta until enough testers are online at the same time.");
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
    partnerUid = (roomData.participants || []).find(id => id !== user.uid) || null;
    els.partnerLabel.textContent = "Partner connected · " + (partnerUid ? partnerUid.slice(0, 8) : "");
    els.nextBtn.disabled = false; els.reportBtn.disabled = false; els.blockBtn.disabled = false; els.sendBtn.disabled = false;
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
        if (el.play) el.play().catch(() => {});
      }
    };
    room.on(LK.RoomEvent.TrackSubscribed, attachRemote);
    room.on(LK.RoomEvent.DataReceived, (payload) => {
      try { const msg = JSON.parse(new TextDecoder().decode(payload)); if (msg.type === "chat") addChat(msg.text, "partner"); } catch (_) {}
    });
    room.on(LK.RoomEvent.ParticipantDisconnected, () => { addChat("Partner left.", "sys"); setStatus("Partner left. Press Next or Stop."); });
    await room.connect(cfg.livekit.url, token);
    await room.localParticipant.enableCameraAndMicrophone();
    const pub = room.localParticipant.getTrackPublication(LK.Track.Source.Camera);
    if (pub && pub.track) { els.localPreview.srcObject = null; pub.track.attach(els.localPreview); }
    await db.collection("queue").doc(user.uid).delete().catch(() => {});
    setStatus("Live call connected via LiveKit.");
  }

  async function endCurrentRoom(reason) {
    if (room) { try { room.disconnect(); } catch (_) {} room = null; }
    if (currentRoomId && db) await db.collection("rooms").doc(currentRoomId).update({ status: "ended", endedReason: reason || "left", endedAt: firebase.firestore.FieldValue.serverTimestamp() }).catch(() => {});
    currentRoomId = null; partnerUid = null;
    els.remoteVideo.innerHTML = ""; show(els.remotePlaceholder, true); els.partnerLabel.textContent = "No partner yet";
    els.nextBtn.disabled = true; els.reportBtn.disabled = true; els.blockBtn.disabled = true; els.sendBtn.disabled = true;
  }
  async function stopAll(updateUi) {
    searching = false;
    if (queueUnsub) queueUnsub(); if (roomUnsub) roomUnsub();
    if (db && user) await db.collection("queue").doc(user.uid).delete().catch(() => {});
    await endCurrentRoom("stop");
    if (updateUi !== false) { els.startBtn.disabled = !configured; els.stopBtn.disabled = true; setStatus("Stopped."); }
  }

  els.startBtn.onclick = async () => { try { await joinQueueAndMatch(); } catch (e) { searching=false; els.startBtn.disabled=false; setStatus("Match error: " + e.message); } };
  els.stopBtn.onclick = () => stopAll(true);
  els.nextBtn.onclick = async () => { await endCurrentRoom("next"); await joinQueueAndMatch(); };

  els.sendBtn.onclick = async () => {
    const text = els.chatInput.value.trim(); if (!text || !room) return;
    if (/https?:\/\/|www\.|@|\+?\d[\d\s-]{7,}/i.test(text)) { alert("Links, emails and phone numbers are blocked in closed beta."); return; }
    const payload = new TextEncoder().encode(JSON.stringify({ type: "chat", text: text.slice(0, 500) }));
    await room.localParticipant.publishData(payload, { reliable: true });
    addChat(text, "me"); els.chatInput.value = "";
  };
  els.chatInput.addEventListener("keydown", (e) => { if (e.key === "Enter") els.sendBtn.onclick(); });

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
  });
})();
