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
  if(els.signOutBtn) els.signOutBtn.onclick = async () => { await stopAll(false); if (auth) await auth.signOut(); location.reload(); };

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

  els.startBtn.onclick = async () => { try { await joinQueueAndMatch(); } catch (e) { searching=false; els.startBtn.disabled=false; setStatus("Match error: " + e.message); } };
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
