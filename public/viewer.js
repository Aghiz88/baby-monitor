/*
 * Viewer page - works on any phone, iPad, tablet or computer browser.
 * Live video/audio over WebRTC (with picture fallback), alerts,
 * two-way talk, remote control of the camera, detection and media.
 */
'use strict';
const { $, $$ } = BM;

const video = $('#video'), snap = $('#snap'), overlay = $('#overlay');
const local = { listen: true, alarm: true, vibrate: true, night: false, forceSnap: false, keepOn: false };
try { Object.assign(local, JSON.parse(localStorage.getItem('bm-viewer') || '{}')); } catch { /* defaults */ }
const saveLocal = () => localStorage.setItem('bm-viewer', JSON.stringify(local));

let ws = null, myId = null, cameraOnline = false, state = null, media = [];
let pc = null, pcId = null, chain = Promise.resolve(), connectedOnce = false;
let micTrack = null, talking = false, audioTx = null;
let snapshotMode = false, lastFrameAt = 0;
let zone = null, box = null, draftZone = null, stopDrawing = null;
let audioCtx = null;
let rtcTimer = null;

// ------------------------------------------------------------------ start ---
$('#tapBtn').onclick = () => {
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  audioCtx.resume();
  $('#tapOverlay').classList.add('hidden');
  applyListen();
  if (local.keepOn) keepScreenOn(true);
};

// Opened from the fixed address? The internet link changes when the baby phone restarts,
// so after a long disconnect go back to the fixed address, which finds the new link.
const doorParam = new URLSearchParams(location.search).get('door');
if (doorParam && /^https:\/\//.test(doorParam)) sessionStorage.setItem('bm-door', doorParam);
const DOOR = sessionStorage.getItem('bm-door');
let doorTimer = null;
function watchLink(up) {
  if (up) { clearTimeout(doorTimer); doorTimer = null; return; }
  if (DOOR && !doorTimer) doorTimer = setTimeout(() => { location.href = DOOR; }, 30000);
}

async function init() {
  await BM.loadConfig();
  ws = BM.connect('viewer', {
    open() { setConn('warn', 'Connected to server'); watchLink(true); },
    close() { setConn('bad', 'Reconnecting to server…'); closePc(); watchLink(false); },
    message: onMessage,
  });
  renderBuiltins();
  renderLocal();
  updateNotifyInfo();
  $('#secureInfo').textContent = window.isSecureContext
    ? ''
    : 'Talk and notifications are switched off by the browser on this link. Scan the internet-link QR code on the setup page to use them.';
}
init().catch(e => BM.toast(e.message));

function onMessage(m) {
  switch (m.type) {
    case 'welcome':
      myId = m.id; cameraOnline = m.cameraOnline; media = m.media || [];
      if (m.state) applyStatus(m.state);
      renderEvents(m.events || []);
      renderLibrary();
      cameraChanged();
      if (local.forceSnap) setSnapshotMode(true);
      break;
    case 'camera-online': cameraOnline = true; closePc(); cameraChanged(); break;
    case 'camera-offline': cameraOnline = false; closePc(); cameraChanged(); break;
    case 'status': applyStatus(m.state); break;
    case 'levels': applyLevels(m); break;
    case 'signal': onSignal(m.data); break;
    case 'frame':
      lastFrameAt = Date.now();
      if (snapshotMode) { snap.src = m.data; $('#centerMsg').classList.add('hidden'); }
      break;
    case 'event': addEvent(m.event); break;
    case 'events': renderEvents(m.events); break;
    case 'media': media = m.media; renderLibrary(); break;
    case 'reply': onReply(m.data); break;
  }
}

function setConn(kind, text) { $('#connDot').className = 'dot ' + kind; $('#connText').textContent = text; }

function cameraChanged() {
  const msg = $('#centerMsg');
  if (!cameraOnline) {
    msg.textContent = 'The baby phone is not connected. Check that it is on, plugged in and showing the camera page.';
    msg.classList.remove('hidden');
    setConn('bad', 'Offline');
    video.srcObject = null;
    renderState(null);
    return;
  }
  msg.textContent = 'Connecting to the baby phone…';
  msg.classList.remove('hidden');
  setConn('warn', 'Connecting…');
  watchRtc();
}

// ----------------------------------------------------------------- WebRTC ---
function closePc() {
  if (pc) { try { pc.close(); } catch { /* ignore */ } }
  pc = null; pcId = null; audioTx = null; chain = Promise.resolve();
}

function createPc(id) {
  closePc();
  pcId = id;
  pc = new RTCPeerConnection({ iceServers: BM.config.iceServers || [] });
  const mine = pc;
  pc.ontrack = e => {
    const stream = e.streams[0] || new MediaStream([e.track]);
    if (video.srcObject !== stream) video.srcObject = stream;
    video.play().catch(() => {});
  };
  pc.onicecandidate = e => { if (e.candidate) ws.send({ type: 'signal', data: { pcId: id, candidate: e.candidate } }); };
  pc.onconnectionstatechange = () => {
    if (pc !== mine) return;
    const s = pc.connectionState;
    if (s === 'connected') {
      connectedOnce = true;
      setConn('ok', 'Live');
      $('#centerMsg').classList.add('hidden');
      if (snapshotMode && !local.forceSnap) setSnapshotMode(false);
    } else if (s === 'failed' || s === 'disconnected') {
      setConn('warn', 'Reconnecting video…');
      if (!local.forceSnap) setSnapshotMode(true);
    }
  };
}

function onSignal(d) {
  if (!d) return;
  if (d.sdp && d.sdp.type === 'offer') {
    if (d.pcId !== pcId || !pc) createPc(d.pcId);
    const mine = pc;
    chain = chain.then(async () => {
      await mine.setRemoteDescription(d.sdp);
      // Make the audio line two-way so the parent can talk without renegotiating.
      audioTx = mine.getTransceivers().find(t => t.receiver && t.receiver.track && t.receiver.track.kind === 'audio') || null;
      if (audioTx) {
        audioTx.direction = 'sendrecv';
        if (micTrack) await audioTx.sender.replaceTrack(micTrack);
      }
      const answer = await mine.createAnswer();
      await mine.setLocalDescription(answer);
      ws.send({ type: 'signal', data: { pcId: d.pcId, sdp: mine.localDescription } });
    }).catch(e => console.warn('offer failed', e));
  } else if (d.candidate && d.pcId === pcId && pc) {
    const mine = pc;
    chain = chain.then(() => mine.addIceCandidate(d.candidate)).catch(() => {});
  }
}

// If the video doesn't connect, show pictures instead and keep retrying.
function watchRtc() {
  clearInterval(rtcTimer);
  let waited = 0;
  rtcTimer = setInterval(() => {
    if (!cameraOnline) { clearInterval(rtcTimer); return; }
    const ok = pc && pc.connectionState === 'connected';
    if (ok) { waited = 0; return; }
    waited += 4;
    if (waited >= 12 && !snapshotMode) setSnapshotMode(true);
    if (waited % 20 === 0) ws.send({ type: 'signal', data: { requestOffer: true } });
  }, 4000);
}

function setSnapshotMode(on) {
  snapshotMode = on;
  ws && ws.send({ type: 'snapshot-mode', on });
  snap.classList.toggle('hidden', !on);
  video.classList.toggle('hidden', on);
  if (on) setConn('warn', local.forceSnap ? 'Picture mode' : 'Picture mode (video unavailable)');
}

// ------------------------------------------------------------------ status ---
function applyStatus(s) {
  state = s;
  if (!s) return;
  const set = s.settings || {};
  zone = set.zone;
  $('#torchBtn').disabled = !s.torchSupported;
  $('#torchBtn').classList.toggle('on', !!s.torchOn);
  const camSel = $('#camSelect');
  const opts = (s.cameras || []).map(c => `<option value="${escapeAttr(c.deviceId)}">${escapeHtml(c.label)}</option>`).join('');
  if (camSel.dataset.opts !== opts) { camSel.innerHTML = opts; camSel.dataset.opts = opts; }
  camSel.value = s.deviceId || '';
  $('#batChip').classList.toggle('hidden', !s.battery);
  if (s.battery) {
    $('#batText').textContent = s.battery.level + '%' + (s.battery.charging ? ' charging' : '');
    $('#batChip').style.color = !s.battery.charging && s.battery.level <= 20 ? 'var(--rose)' : '';
  }
  $('#talkBadge').classList.toggle('hidden', !s.talking);
  const n = s.viewers || 0;
  $('#camInfo').textContent = `${s.cameraLabel || 'Camera'} · ${n} ${n === 1 ? 'device' : 'devices'} watching`;
  $('#zoneInfo').textContent = s.zoneInfo || '';
  renderState(s.babyState);
  // settings form (don't fight the user while they are dragging)
  for (const el of $$('[data-s]')) {
    if (el === document.activeElement) continue;
    const k = el.dataset.s;
    if (!(k in set)) continue;
    if (el.type === 'checkbox') el.checked = !!set[k]; else el.value = set[k];
  }
  for (const el of $$('[data-v]')) el.textContent = set[el.dataset.v] ?? '';
  $('#soundMark').style.left = (set.soundThreshold || 0) + '%';
  // media
  const m = s.media || {};
  $('#nowPlaying').classList.toggle('hidden', !m.playing);
  $('#npTitle').textContent = m.title || '';
  BMIcon.set($('#npPause .ic'), m.paused ? 'play' : 'pause');
  $('#npPause span').textContent = m.paused ? 'Resume' : 'Pause';
  if (document.activeElement !== $('#vol')) { $('#vol').value = Math.round((m.volume ?? 0.6) * 100); }
  $('#volVal').textContent = $('#vol').value + '%';
  $('#screenMode').value = s.screen || 'on';
  drawOverlay();
}

// The big status line: what the baby is doing, and for how long.
const STATE_WORD = { calm: 'Calm', moving: 'Moving', awake: 'Awake' };
const STATE_EVENT = { calm: 'settled', moving: 'motion', awake: 'awake' };
let shownState = null, stateSince = 0;
function renderState(st) {
  if (!cameraOnline) st = null;
  if (st !== shownState) {
    shownState = st;
    stateSince = Date.now();
    // After a page load, use the last matching event as a better start time.
    const ev = st && eventList.find(e => e.kind === STATE_EVENT[st]);
    if (ev && Date.now() - ev.time < 12 * 3600e3) stateSince = ev.time;
  }
  const w = $('#stateWord');
  w.className = 'state-word ' + (st || '');
  w.textContent = st ? STATE_WORD[st] : (cameraOnline ? 'Waiting' : 'Camera offline');
  $('#stage').dataset.state = st || '';
  renderStateFor();
}
function renderStateFor() {
  if (!shownState) { $('#stateFor').textContent = ''; return; }
  const min = Math.floor((Date.now() - stateSince) / 60000);
  $('#stateFor').textContent = min < 1 ? 'just now' : min < 60 ? `for ${min} min` : `for ${Math.floor(min / 60)} h ${min % 60} min`;
}
setInterval(renderStateFor, 15000);

function applyLevels(m) {
  $('#motionMeter').style.width = (m.motion || 0) + '%';
  $('#soundMeter').style.width = (m.sound || 0) + '%';
  zone = m.zone || zone; box = m.box || null;
  if (m.state) renderState(m.state);
  drawOverlay();
  if (snapshotMode && Date.now() - lastFrameAt > 8000) $('#centerMsg').classList.remove('hidden');
}

function drawOverlay() {
  const el = snapshotMode ? snap : video;
  // img has naturalWidth instead of videoWidth - make a shim for the helper
  const src = snapshotMode
    ? { videoWidth: snap.naturalWidth, videoHeight: snap.naturalHeight, clientWidth: el.clientWidth, clientHeight: el.clientHeight }
    : video;
  BM.drawOverlay(overlay, src, zone, box, { draft: draftZone });
}
window.addEventListener('resize', drawOverlay);

// ------------------------------------------------------------------ events ---
const KIND = { motion: 'Movement', awake: 'Baby is awake', sound: 'Sound', settled: 'Settled down', 'no-baby': 'Not in the zone', camera: 'Camera' };
let eventList = [];
function renderEvents(list) {
  eventList = list.slice(0, 100);
  const box = $('#events');
  if (!eventList.length) { box.innerHTML = '<p class="empty">Nothing yet. Movement and sounds appear here.</p>'; return; }
  box.replaceChildren(...eventList.map(eventEl));
}
function eventEl(e) {
  const d = document.createElement('div');
  d.className = 'event k-' + e.kind + (e.alert ? ' alert' : '');
  const t = document.createElement('div');
  t.innerHTML = `<div class="k"></div><div class="small muted"></div><div class="when"></div>`;
  t.children[0].textContent = KIND[e.kind] || e.kind;
  t.children[1].textContent = e.message;
  t.children[2].textContent = BM.fmtTime(e.time);
  d.appendChild(t);
  if (e.thumb) { const i = document.createElement('img'); i.src = e.thumb; i.alt = 'Picture at the time'; d.appendChild(i); }
  return d;
}
function addEvent(e) {
  renderEvents([e, ...eventList]);
  if (e.alert) alarm(e);
}

function alarm(e) {
  const text = `${e.message} (${BM.fmtTime(e.time)})`;
  $('#alertText').textContent = text;
  $('#alertBanner').classList.remove('hidden');
  if (local.vibrate && navigator.vibrate) navigator.vibrate([300, 150, 300, 150, 300]);
  if (local.alarm) beep();
  // Local notification when the tab is in the background (push covers closed tabs).
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted' && !localStorage.getItem('bm-push')) {
    navigator.serviceWorker?.getRegistration().then(reg => {
      const opts = { body: e.message, tag: 'bm-' + e.kind, icon: '/icon.svg' };
      if (reg) reg.showNotification(KIND[e.kind] || 'Baby monitor', opts); else new Notification(KIND[e.kind] || 'Baby monitor', opts);
    }).catch(() => {});
  }
}
$('#alertOk').onclick = () => $('#alertBanner').classList.add('hidden');

function beep() {
  if (!audioCtx) return;
  audioCtx.resume();
  const t0 = audioCtx.currentTime;
  for (let i = 0; i < 6; i++) {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain(), t = t0 + i * 0.45;
    o.type = 'sine'; o.frequency.value = i % 2 ? 660 : 880;
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.5, t + 0.03); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
    o.connect(g); g.connect(audioCtx.destination); o.start(t); o.stop(t + 0.4);
  }
}
$('#testAlarm').onclick = () => alarm({ kind: 'motion', message: 'This is a test alarm', time: Date.now() });
$('#clearEvents').onclick = async () => { if (confirm('Clear all activity?')) await BM.api('/api/events', { method: 'DELETE' }); };

// ---------------------------------------------------------- notifications ---
function urlB64ToUint8(b64) {
  const pad = '='.repeat((4 - b64.length % 4) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}
function updateNotifyInfo() {
  if (DOOR) {
    // Opened from the fixed address: alerts are set there, so they keep working when the link changes.
    $('#notifyTitle').textContent = 'Alerts';
    $('#notifyInfo').textContent = 'Alerts for this device are set on the Baby Monitor start page, so they keep working when the baby phone restarts.';
    $('#notifyBtn').textContent = 'Alert settings';
    $('#notifyBtn').className = 'ghost';
    return;
  }
  const info = [];
  const canPush = window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && BM.config && BM.config.vapidPublicKey;
  const on = !!localStorage.getItem('bm-push');
  if (on) info.push('Alerts reach this device even when this page is closed.');
  else if (canPush) info.push('Get a notification when the baby wakes, even with this page closed.');
  else if (!window.isSecureContext) info.push('Notifications need the internet link from the setup page. While this page is open you still get the alarm.');
  else info.push('This browser cannot get notifications. On iPhone or iPad: tap Share, then Add to Home Screen, and open it from there.');
  if (BM.config && BM.config.ntfy) info.push('Also sent to ntfy: ' + BM.config.ntfy);
  $('#notifyInfo').textContent = info.join(' ');
  $('#notifyTitle').textContent = on ? 'Alerts are on' : 'Get alerts on this device';
  $('#notifyBtn').textContent = on ? 'Turn off' : 'Turn on alerts';
  $('#notifyBtn').className = on ? 'ghost' : 'primary';
}
$('#notifyBtn').onclick = async () => {
  if (DOOR) { location.href = DOOR + '#stay'; return; }
  try {
    if (localStorage.getItem('bm-push')) {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg && await reg.pushManager.getSubscription();
      if (sub) { await BM.api('/api/push/unsubscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) }); await sub.unsubscribe(); }
      localStorage.removeItem('bm-push');
      return updateNotifyInfo();
    }
    if (!('Notification' in window)) throw new Error('This browser has no notifications. On iPhone/iPad add this page to the Home Screen first.');
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error('Notifications were not allowed');
    if (window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && BM.config.vapidPublicKey) {
      const reg = await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8(BM.config.vapidPublicKey) });
      await BM.api('/api/push/subscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sub) });
      localStorage.setItem('bm-push', '1');
      BM.toast('Alerts turned on');
    } else BM.toast('Alerts are on while this page is open');
  } catch (e) { BM.toast(e.message, 6000); }
  updateNotifyInfo();
};
if (window.isSecureContext && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

// --------------------------------------------------------------- controls ---
function cmd(name, args = {}) {
  if (!cameraOnline) { BM.toast('Camera is offline'); return false; }
  return ws.send({ type: 'command', cmd: name, args });
}

function applyListen() {
  video.muted = !local.listen;
  if (local.listen) video.play().catch(() => {});
  $('#listenBtn').classList.toggle('on', local.listen);
  BMIcon.set($('#listenBtn .ic'), local.listen ? 'volume' : 'volume-off');
  $('#listenBtn span').textContent = local.listen ? 'Listening' : 'Listen';
}
$('#listenBtn').onclick = () => { local.listen = !local.listen; saveLocal(); applyListen(); };

$('#talkBtn').onclick = async () => {
  if (talking) return stopTalk();
  if (!window.isSecureContext) return BM.toast('Talk needs the HTTPS link (browser rule)', 5000);
  if (!audioTx) return BM.toast('Video not connected yet - try again in a moment');
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    micTrack = s.getAudioTracks()[0];
    await audioTx.sender.replaceTrack(micTrack);
    talking = true;
    $('#talkBtn').classList.add('on');
    $('#talkBtn span').textContent = 'Stop talking';
    cmd('talk', { on: true });
  } catch (e) { BM.toast('Microphone: ' + e.message); }
};
async function stopTalk() {
  talking = false;
  if (audioTx) await audioTx.sender.replaceTrack(null).catch(() => {});
  if (micTrack) micTrack.stop();
  micTrack = null;
  $('#talkBtn').classList.remove('on');
  $('#talkBtn span').textContent = 'Talk';
  cmd('talk', { on: false });
}

$('#switchBtn').onclick = () => cmd('switch-camera');
$('#camSelect').onchange = e => cmd('switch-camera', { deviceId: e.target.value });
$('#torchBtn').onclick = () => cmd('torch', { on: !(state && state.torchOn) });
$('#snapBtn').onclick = () => cmd('snapshot') && BM.toast('Taking photo…');
$('#nightBtn').onclick = () => { local.night = !local.night; saveLocal(); renderLocal(); };
$('#fsBtn').onclick = () => {
  const st = $('#stage');
  if (document.fullscreenElement) return document.exitFullscreen();
  if (st.requestFullscreen) st.requestFullscreen().catch(() => st.classList.toggle('fs'));
  else st.classList.toggle('fs');
  setTimeout(drawOverlay, 300);
};
document.addEventListener('fullscreenchange', () => setTimeout(drawOverlay, 200));
$('#drawBtn').onclick = () => startDraw();
$('#soothBtn').onclick = () => { openTab('media'); $('.side').scrollIntoView({ behavior: 'smooth', block: 'start' }); };
$('#restartCam').onclick = () => confirm('Restart the camera page on the phone?') && cmd('restart');
$('#logout').onclick = async () => { await fetch('/api/logout', { method: 'POST' }); location.href = '/login.html'; };
$('#forceSnap').onchange = e => { local.forceSnap = e.target.checked; saveLocal(); setSnapshotMode(local.forceSnap || !(pc && pc.connectionState === 'connected')); };
$('#keepOn').onchange = e => { local.keepOn = e.target.checked; saveLocal(); keepScreenOn(local.keepOn); };
$('#l_alarm').onchange = e => { local.alarm = e.target.checked; saveLocal(); };
$('#l_vibrate').onchange = e => { local.vibrate = e.target.checked; saveLocal(); };

function renderLocal() {
  const f = local.night ? 'brightness(1.9) contrast(1.25)' : '';
  video.style.filter = f; snap.style.filter = f;
  $('#nightBtn').classList.toggle('on', local.night);
  $('#forceSnap').checked = local.forceSnap;
  $('#keepOn').checked = local.keepOn;
  $('#l_alarm').checked = local.alarm;
  $('#l_vibrate').checked = local.vibrate;
  applyListen();
}

let wakeLock = null;
async function keepScreenOn(on) {
  try {
    if (on && 'wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
    else if (wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { /* not supported */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && local.keepOn) keepScreenOn(true); });

function onReply(d) {
  if (!d) return;
  if (d.kind === 'error') BM.toast('Camera: ' + d.message, 5000);
  if (d.kind === 'snapshot' && d.image) {
    const a = document.createElement('a');
    const t = new Date(), p = n => String(n).padStart(2, '0');
    a.href = d.image; a.download = `baby-${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}.jpg`;
    document.body.appendChild(a); a.click(); a.remove();
    BM.toast('Photo saved');
  }
}

// -------------------------------------------------------------- detection ---
$$('[data-s]').forEach(el => {
  const k = el.dataset.s;
  const sendIt = () => cmd('settings', { [k]: el.type === 'checkbox' ? el.checked : el.type === 'range' ? Number(el.value) : el.value });
  if (el.type === 'range') {
    el.addEventListener('input', () => { const v = $(`[data-v="${k}"]`); if (v) v.textContent = el.value; });
    el.addEventListener('change', sendIt);
  } else el.addEventListener('change', sendIt);
});

function startDraw() {
  if (stopDrawing) stopDrawing();
  BM.toast('Drag a box around the baby on the video', 4000);
  const src = snapshotMode ? { get videoWidth() { return snap.naturalWidth; }, get videoHeight() { return snap.naturalHeight; }, get clientWidth() { return snap.clientWidth; }, get clientHeight() { return snap.clientHeight; } } : video;
  window.scrollTo({ top: 0, behavior: 'smooth' });
  stopDrawing = BM.enableZoneDrawing(overlay, src, z => { draftZone = z; drawOverlay(); }, z => {
    draftZone = null; stopDrawing = null;
    if (z) { cmd('zone', { mode: 'manual', zone: z }); zone = z; } else BM.toast('Zone too small - try again');
    drawOverlay();
  });
}
$$('[data-zone]').forEach(b => b.onclick = () => {
  const mode = b.dataset.zone;
  $('#zoneEnter').classList.toggle('hidden', mode !== 'enter');
  if (mode === 'full') cmd('zone', { mode: 'full' });
  else if (mode === 'auto') { cmd('zone', { mode: 'auto' }); BM.toast('Looking for the baby…'); }
  else if (mode === 'draw') startDraw();
  else if (mode === 'enter') {
    const z = zone || { x: 0, y: 0, w: 1, h: 1 };
    $('#zx').value = Math.round(z.x * 100); $('#zy').value = Math.round(z.y * 100);
    $('#zw').value = Math.round(z.w * 100); $('#zh').value = Math.round(z.h * 100);
  }
});
$('#zoneApply').onclick = () => {
  const z = { x: +$('#zx').value / 100, y: +$('#zy').value / 100, w: +$('#zw').value / 100, h: +$('#zh').value / 100 };
  z.w = Math.min(z.w, 1 - z.x); z.h = Math.min(z.h, 1 - z.y);
  if (z.w > 0.02 && z.h > 0.02 && z.x >= 0 && z.y >= 0) { cmd('zone', { mode: 'manual', zone: z }); $('#zoneEnter').classList.add('hidden'); }
  else BM.toast('Please check the numbers');
};

// ------------------------------------------------------------------- media ---
const vol = () => Number($('#vol').value) / 100;
const onScreen = () => $('#onScreen').checked;
function renderBuiltins() {
  $('#builtinList').replaceChildren(...Sounds.LIST.map(s => item(s.title, [
    ['play', 'Play ' + s.title, () => cmd('play', { source: 'builtin', name: s.id, volume: vol(), onScreen: onScreen() })],
  ])));
}
function renderLibrary() {
  const list = $('#libList');
  if (!media.length) { list.innerHTML = '<p class="hint" style="margin:0">Upload a song or video, such as an mp3 or mp4, to play it on the baby phone.</p>'; return; }
  list.replaceChildren(...media.map(f => item(f.name, [
    ['trash', 'Delete ' + f.name, async () => { if (confirm('Delete ' + f.name + '?')) await BM.api('/api/media/' + encodeURIComponent(f.name), { method: 'DELETE' }).catch(e => BM.toast(e.message)); }],
    ['play', 'Play ' + f.name, () => cmd('play', { source: 'library', name: f.name, volume: vol(), onScreen: onScreen() })],
  ])));
}
function item(label, buttons) {
  const d = document.createElement('div'); d.className = 'item';
  const n = document.createElement('span'); n.className = 'name'; n.textContent = label; d.appendChild(n);
  for (const [icon, label, fn] of buttons) {
    const b = document.createElement('button');
    b.innerHTML = BMIcon.svg(icon); b.className = icon; b.setAttribute('aria-label', label); b.title = label; b.onclick = fn;
    d.appendChild(b);
  }
  return d;
}
$('#npPause').onclick = () => cmd(state && state.media && state.media.paused ? 'resume' : 'pause');
$('#npStop').onclick = () => cmd('stop');
$('#vol').addEventListener('input', () => { $('#volVal').textContent = $('#vol').value + '%'; });
$('#vol').addEventListener('change', () => cmd('volume', { volume: vol() }));
$('#screenMode').onchange = e => cmd('screen', { mode: e.target.value });
$('#urlPlay').onclick = () => {
  const url = $('#urlIn').value.trim();
  if (!/^https?:\/\//i.test(url)) return BM.toast('Paste a link starting with https://');
  const yt = BM.youtubeId(url);
  cmd('play', yt ? { source: 'youtube', url, title: 'YouTube video', onScreen: onScreen() } : { source: 'url', url, title: url.split('/').pop(), volume: vol(), onScreen: onScreen() });
};
$('#upload').onchange = e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  const max = (BM.config.maxUploadMb || 300) * 1048576;
  if (f.size > max) return BM.toast('File is too large');
  const xhr = new XMLHttpRequest();
  xhr.open('POST', '/api/media?name=' + encodeURIComponent(f.name));
  xhr.upload.onprogress = p => { if (p.lengthComputable) $('#uploadInfo').textContent = `Uploading ${Math.round(p.loaded / p.total * 100)}%`; };
  xhr.onload = () => {
    let j = {}; try { j = JSON.parse(xhr.responseText); } catch { /* ignore */ }
    $('#uploadInfo').textContent = xhr.status === 200 ? 'Uploaded ✓' : (j.error || 'Upload failed');
  };
  xhr.onerror = () => { $('#uploadInfo').textContent = 'Upload failed'; };
  xhr.send(f);
};

// -------------------------------------------------------------------- tabs ---
function openTab(name) {
  $$('[data-tab]').forEach(x => { x.classList.toggle('active', x.dataset.tab === name); x.setAttribute('aria-selected', x.dataset.tab === name); });
  $$('[data-panel]').forEach(p => p.classList.toggle('hidden', p.dataset.panel !== name));
}
$$('[data-tab]').forEach(b => b.onclick = () => openTab(b.dataset.tab));

function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function escapeAttr(s) { return escapeHtml(s); }
