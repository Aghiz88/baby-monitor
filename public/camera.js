/*
 * Camera page - runs on the old Android phone next to the baby.
 * Captures front/back camera + mic, streams to viewers with WebRTC,
 * detects movement / sound, raises alerts and plays songs or videos.
 */
'use strict';
const { $, $$ } = BM;

// ------------------------------------------------------------- settings ---
const FULL = { x: 0, y: 0, w: 1, h: 1 };
const DEFAULTS = {
  facing: 'environment', deviceId: null, quality: 'medium',
  detectionOn: true, sensitivity: 55, soundThreshold: 55, awakeWindow: 45, awakeRatio: 0.4,
  alertMotion: true, alertAwake: true, alertSound: true, alertNoBaby: false, cooldown: 60,
  zone: FULL, zoneMode: 'full',
};
let S = { ...DEFAULTS };
try { S = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('bm-camera') || '{}') }; } catch { /* reset */ }
if (!Motion.validZone(S.zone)) S.zone = FULL;
const save = () => localStorage.setItem('bm-camera', JSON.stringify(S));

const QUALITY = {
  low: { w: 640, h: 360, bitrate: 300000 },
  medium: { w: 960, h: 540, bitrate: 700000 },
  high: { w: 1280, h: 720, bitrate: 1500000 },
};

// ---------------------------------------------------------------- state ---
const video = $('#video'), overlay = $('#overlay'), mv = $('#mediaVideo');
let localStream = null, videoTrack = null, audioTrack = null;
let ws = null, iceServers = [];
const peers = new Map();            // viewerId -> { pc, pcId, videoSender, audioEl, chain }
let snapshotViewers = [];
const talkers = new Set();
let media = { playing: false, paused: false, title: '', kind: null, source: null, name: null, volume: 0.6, onScreen: true };
let screenMode = 'on';
let cameras = [];
let torchOn = false, torchSupported = false;
let babyState = 'calm';
let battery = null;
let zoneInfo = '';
let lastBox = null, draftZone = null;
const levels = { motion: 0, sound: 0 };
let suppressSoundUntil = 0;

if (!window.isSecureContext) {
  $('#secureWarn').textContent = 'This link cannot use the camera. Scan the camera QR code on the Baby Monitor PC again.';
}
$('#startCamera').value = S.facing === 'user' ? 'user' : 'environment';

// Inside the Baby Monitor Android app: start straight away after the first time.
if (window.BMApp) {
  document.querySelectorAll('.app-only').forEach(el => el.classList.remove('hidden'));
  $('#appStop').onclick = () => { if (confirm('Stop monitoring? Parents will see the baby phone as offline.')) BMApp.stop(); };
  if (S.started) setTimeout(() => $('#startBtn').click(), 300);
}

// ---------------------------------------------------------------- start ---
$('#startBtn').onclick = async () => {
  $('#startErr').textContent = '';
  $('#startBtn').disabled = true;
  try {
    if (S.facing !== $('#startCamera').value) { S.facing = $('#startCamera').value; S.deviceId = null; save(); }
    await BM.loadConfig();
    iceServers = BM.config.iceServers || [];
    await startStream();
    Sounds.unlock();
    $('#startOverlay').classList.add('hidden');
    if (!S.started) { S.started = true; save(); }
    keepAwake();
    initBattery();
    startAudioMeter();
    startDetection();
    connect();
    renderSettings();
    if (S.zoneMode === 'auto' && S.alertNoBaby) scheduleBabyCheck();
    armAutoDim();
  } catch (e) {
    console.error(e);
    $('#startErr').textContent = 'Could not start camera: ' + (e.message || e.name) +
      (window.isSecureContext ? '' : ' (this page must be opened via https:// or localhost)');
  } finally { $('#startBtn').disabled = false; }
};

function videoConstraints() {
  const q = QUALITY[S.quality] || QUALITY.medium;
  const c = { width: { ideal: q.w }, height: { ideal: q.h }, frameRate: { ideal: 15, max: 24 } };
  if (S.deviceId) c.deviceId = { exact: S.deviceId }; else c.facingMode = { ideal: S.facing };
  return c;
}

async function startStream() {
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(), audio });
  } catch (e) {
    if (S.deviceId) { S.deviceId = null; save(); return startStream(); }
    // maybe the microphone is refused - try video only
    localStream = await navigator.mediaDevices.getUserMedia({ video: videoConstraints() });
    BM.toast('Microphone not available - video only');
  }
  videoTrack = localStream.getVideoTracks()[0];
  audioTrack = localStream.getAudioTracks()[0] || null;
  video.srcObject = localStream;
  rememberActiveCamera();
  await listCameras();
  checkTorch();
}

function rememberActiveCamera() {
  const st = videoTrack.getSettings ? videoTrack.getSettings() : {};
  if (st.deviceId) S.deviceId = st.deviceId;
  if (st.facingMode) S.facing = st.facingMode;
  save();
}

async function listCameras() {
  const devs = await navigator.mediaDevices.enumerateDevices();
  cameras = devs.filter(d => d.kind === 'videoinput').map((d, i) => ({
    deviceId: d.deviceId,
    label: d.label || `Camera ${i + 1}`,
  }));
}

function cameraLabel() {
  const c = cameras.find(c => c.deviceId === S.deviceId);
  return c ? c.label : (S.facing === 'user' ? 'Front camera' : 'Back camera');
}

async function switchCamera(target) {
  if (!target) {
    if (cameras.length > 1) {
      const i = cameras.findIndex(c => c.deviceId === S.deviceId);
      target = { deviceId: cameras[(i + 1) % cameras.length].deviceId };
    } else target = { facing: S.facing === 'user' ? 'environment' : 'user' };
  }
  if (target.facing) { S.facing = target.facing; S.deviceId = null; } else S.deviceId = target.deviceId;
  if (torchOn) await setTorch(false).catch(() => {});
  // Old phones can't open two cameras at once: stop the current one first.
  videoTrack.stop();
  let s;
  try { s = await navigator.mediaDevices.getUserMedia({ video: videoConstraints() }); }
  catch { S.deviceId = null; s = await navigator.mediaDevices.getUserMedia({ video: videoConstraints() }); }
  const nt = s.getVideoTracks()[0];
  localStream.removeTrack(videoTrack); localStream.addTrack(nt);
  videoTrack = nt;
  video.srcObject = localStream;
  rememberActiveCamera();
  for (const p of peers.values()) if (p.videoSender) await p.videoSender.replaceTrack(nt).catch(() => {});
  checkTorch();
  resetDetection();
  raise('camera', 'Switched to ' + cameraLabel(), false);
  sendStatus();
}

function checkTorch() {
  const caps = videoTrack && videoTrack.getCapabilities ? videoTrack.getCapabilities() : {};
  torchSupported = !!caps.torch;
  torchOn = false;
  $('#torchBtn').classList.toggle('hidden', !torchSupported);
  $('#torchBtn').classList.remove('on');
}
async function setTorch(on) {
  if (!torchSupported) throw new Error('This camera has no torch');
  await videoTrack.applyConstraints({ advanced: [{ torch: !!on }] });
  torchOn = !!on;
  $('#torchBtn').classList.toggle('on', torchOn);
  resetDetection();
  sendStatus();
}

async function applyQuality() {
  const q = QUALITY[S.quality] || QUALITY.medium;
  await videoTrack.applyConstraints({ width: { ideal: q.w }, height: { ideal: q.h } }).catch(() => {});
  for (const p of peers.values()) setBitrate(p);
  resetDetection();
}

// -------------------------------------------------------------- wake lock ---
let wakeLock = null;
async function keepAwake() {
  try {
    if ('wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch (e) { console.warn('wake lock', e); }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && localStream) keepAwake(); });

async function initBattery() {
  if (!navigator.getBattery) return;
  try {
    const b = await navigator.getBattery();
    let warned = false;
    const upd = () => {
      battery = { level: Math.round(b.level * 100), charging: b.charging };
      $('#batteryInfo').textContent = `Battery ${battery.level}%${battery.charging ? ' (charging)' : ' - please plug in the charger'}`;
      if (!b.charging && battery.level <= 20 && !warned) { warned = true; raise('camera', `Camera phone battery low (${battery.level}%)`, true); }
      if (b.charging) warned = false;
      sendStatus();
    };
    b.addEventListener('levelchange', upd); b.addEventListener('chargingchange', upd); upd();
  } catch { /* not supported */ }
}

// --------------------------------------------------------------- network ---
function connect() {
  ws = BM.connect('camera', {
    open() { setConn(true); sendStatus(); },
    close(e) { setConn(false, e && e.code === 4000 ? 'Another camera took over' : 'Reconnecting…'); },
    message(m) {
      switch (m.type) {
        case 'welcome':
          for (const id of [...peers.keys()]) closePeer(id);
          (m.viewers || []).forEach(id => createPeer(id));
          snapshotViewers = m.snapshotViewers || [];
          sendStatus();
          break;
        case 'viewer-joined': createPeer(m.id); break;
        case 'viewer-left': closePeer(m.id); talkers.delete(m.id); snapshotViewers = snapshotViewers.filter(x => x !== m.id); sendStatus(); break;
        case 'signal': queueSignal(m.from, m.data); break;
        case 'command': handleCommand(m.from, m.cmd, m.args || {}); break;
        case 'snapshot-viewers': snapshotViewers = m.ids || []; break;
        case 'replaced': BM.toast('Another device became the camera', 8000); break;
      }
    },
  });
}

function setConn(ok, text) {
  $('#connDot').className = 'dot ' + (ok ? 'ok' : 'bad');
  $('#connText').textContent = ok ? 'Live' : (text || 'Offline');
}

function reply(to, data) { ws && ws.send({ type: 'reply', to, data }); }

let statusTimer = null;
function sendStatus() {
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    $('#viewerCount').textContent = peers.size;
    if (!ws) return;
    ws.send({ type: 'status', state: {
      cameras, deviceId: S.deviceId, facing: S.facing, cameraLabel: cameraLabel(),
      torchSupported, torchOn, screen: screenMode, babyState, battery, zoneInfo,
      viewers: peers.size, talking: talkers.size > 0,
      media: { ...media },
      settings: {
        quality: S.quality, detectionOn: S.detectionOn, sensitivity: S.sensitivity, soundThreshold: S.soundThreshold,
        awakeWindow: S.awakeWindow, alertMotion: S.alertMotion, alertAwake: S.alertAwake, alertSound: S.alertSound,
        alertNoBaby: S.alertNoBaby, cooldown: S.cooldown, zone: S.zone, zoneMode: S.zoneMode,
      },
    } });
  }, 100);
}

// ---------------------------------------------------------------- WebRTC ---
function closePeer(id) {
  const p = peers.get(id);
  if (!p) return;
  try { p.pc.close(); } catch { /* ignore */ }
  if (p.audioEl) { p.audioEl.srcObject = null; }
  peers.delete(id);
}

async function createPeer(id) {
  closePeer(id);
  const pc = new RTCPeerConnection({ iceServers });
  const entry = { pc, pcId: Math.random().toString(36).slice(2), videoSender: null, audioEl: null, chain: Promise.resolve() };
  peers.set(id, entry);
  entry.videoSender = pc.addTrack(videoTrack, localStream);
  // Audio transceiver is send+receive: baby audio out, parent's voice (talk) in.
  if (audioTrack) pc.addTrack(audioTrack, localStream);
  else pc.addTransceiver('audio', { direction: 'recvonly' });

  pc.onicecandidate = e => { if (e.candidate) ws.send({ type: 'signal', to: id, data: { pcId: entry.pcId, candidate: e.candidate } }); };
  pc.ontrack = e => {
    if (e.track.kind !== 'audio') return;
    const a = $('#talkAudio').cloneNode();
    a.id = ''; document.body.appendChild(a);
    a.srcObject = new MediaStream([e.track]);
    a.play().catch(() => {});
    entry.audioEl = a;
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') setBitrate(entry);
    if (pc.connectionState === 'failed' && peers.get(id) === entry) {
      setTimeout(() => { if (peers.get(id) === entry) createPeer(id); }, 2000);
    }
    sendStatus();
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  ws.send({ type: 'signal', to: id, data: { pcId: entry.pcId, sdp: pc.localDescription } });
  sendStatus();
}

function setBitrate(entry) {
  const sender = entry.videoSender;
  if (!sender || !sender.getParameters) return;
  const params = sender.getParameters();
  if (!params.encodings || !params.encodings.length) params.encodings = [{}];
  params.encodings[0].maxBitrate = (QUALITY[S.quality] || QUALITY.medium).bitrate;
  sender.setParameters(params).catch(() => {});
}

function queueSignal(from, data) {
  if (!data) return;
  if (data.requestOffer) { createPeer(from); return; }
  const e = peers.get(from);
  if (!e || data.pcId !== e.pcId) return;
  e.chain = e.chain.then(async () => {
    if (data.sdp) await e.pc.setRemoteDescription(data.sdp);
    else if (data.candidate) await e.pc.addIceCandidate(data.candidate).catch(() => {});
  }).catch(err => console.warn('signal error', err));
}

// --------------------------------------------------------------- frames ---
const grabCanvas = document.createElement('canvas');
function grab(maxW, quality) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw) return null;
  const w = Math.min(maxW, vw), h = Math.round(w * vh / vw);
  grabCanvas.width = w; grabCanvas.height = h;
  grabCanvas.getContext('2d').drawImage(video, 0, 0, w, h);
  return grabCanvas.toDataURL('image/jpeg', quality);
}
// Fallback picture stream for viewers whose WebRTC connection can't be made.
setInterval(() => {
  if (!ws || !snapshotViewers.length || !video.videoWidth) return;
  const data = grab(480, 0.5);
  if (data) ws.send({ type: 'frame', data });
}, 500);

// ------------------------------------------------------------- detection ---
const DW = 80;
const dcan = document.createElement('canvas');
const dctx = dcan.getContext('2d', { willReadFrequently: true });
let prevGray = null, graceUntil = 0, consecutive = 0, calib = null;
const tracker = new Motion.ActivityTracker();
const lastEvent = {};

function resetDetection(ms = 3000) { prevGray = null; consecutive = 0; graceUntil = Date.now() + ms; }

function startDetection() {
  setInterval(detectTick, 250);
  setInterval(() => {
    ws && ws.send({ type: 'levels', motion: levels.motion, sound: levels.sound, zone: S.zone, box: lastBox, state: babyState });
    updateMeters();
  }, 1000);
  resetDetection();
}

function detectTick() {
  if (!videoTrack || video.readyState < 2 || !video.videoWidth) return;
  const h = Math.max(30, Math.round(DW * video.videoHeight / video.videoWidth));
  if (dcan.width !== DW || dcan.height !== h) { dcan.width = DW; dcan.height = h; prevGray = null; }
  dctx.drawImage(video, 0, 0, DW, h);
  const gray = Motion.toGray(dctx.getImageData(0, 0, DW, h).data, DW, h);
  const prev = prevGray; prevGray = gray;
  if (!prev) return;
  const now = Date.now();
  const { pixelThreshold, triggerRatio } = Motion.sensitivityParams(S.sensitivity);

  if (calib) {
    if (!calib.heat || calib.heat.w !== DW || calib.heat.h !== h) calib.heat = new Motion.HeatMap(DW, h);
    calib.heat.add(Motion.compare(prev, gray, DW, h, FULL, pixelThreshold).diff);
  }
  if (now < graceUntil || !S.detectionOn) { levels.motion = 0; lastBox = null; drawOverlay(); return; }

  const r = Motion.compare(prev, gray, DW, h, S.zone, pixelThreshold);
  const moving = r.ratio >= triggerRatio;
  levels.motion = Math.min(100, Math.round(r.ratio / triggerRatio * 50)); // 50 = trigger point
  lastBox = moving ? r.box : null;
  consecutive = moving ? consecutive + 1 : 0;
  tracker.add(moving, now);
  updateBabyState(now);
  drawOverlay();
}

function canRaise(kind, now = Date.now()) { return !lastEvent[kind] || now - lastEvent[kind] >= S.cooldown * 1000; }

function updateBabyState(now) {
  const first = tracker.samples[0];
  const covered = first && first.t <= now - S.awakeWindow * 800;
  const ratio = tracker.activeRatio(S.awakeWindow, now);
  let st = 'calm';
  if (covered && ratio >= S.awakeRatio) st = 'awake';
  else if (tracker.quietFor(now) < 5) st = 'moving';
  // stay "awake" until it has been quiet for a while
  if (babyState === 'awake' && st !== 'awake' && tracker.quietFor(now) < 60) st = 'awake';

  if (consecutive >= 2 && canRaise('motion', now)) {
    raise('motion', 'Movement detected in the baby zone', S.alertMotion, levels.motion);
  }
  if (st === 'awake' && babyState !== 'awake' && canRaise('awake', now)) {
    raise('awake', `Baby has been moving a lot for ${S.awakeWindow}s - may be awake`, S.alertAwake, Math.round(ratio * 100));
  }
  if (st === 'calm' && babyState === 'awake') raise('settled', 'Baby has settled down', false);
  if (st !== babyState) { babyState = st; renderState(); sendStatus(); }
}

function renderState() {
  const pill = $('#statePill');
  pill.className = 'state-pill ' + babyState;
  pill.textContent = { calm: 'Calm', moving: 'Moving', awake: 'Awake?' }[babyState];
}

function raise(kind, message, alert, score = 0) {
  lastEvent[kind] = Date.now();
  const thumb = video.videoWidth ? grab(240, 0.6) : null;
  ws && ws.send({ type: 'event', event: { kind, message, alert: !!alert, score, thumb } });
}

function drawOverlay() { BM.drawOverlay(overlay, video, S.zone, lastBox, { draft: draftZone }); }

function updateMeters() {
  $('#motionMeter').style.width = levels.motion + '%';
  $('#motionMark').style.left = '50%';
  $('#soundMeter').style.width = levels.sound + '%';
  $('#soundMark').style.left = S.soundThreshold + '%';
}

// ---------------------------------------------------------------- sound ---
function startAudioMeter() {
  if (!audioTrack) return;
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const src = ctx.createMediaStreamSource(new MediaStream([audioTrack]));
  const an = ctx.createAnalyser(); an.fftSize = 1024;
  src.connect(an);
  const buf = new Float32Array(an.fftSize);
  const loud = [];
  setInterval(() => {
    if (ctx.state === 'suspended') ctx.resume();
    an.getFloatTimeDomainData(buf);
    let sum = 0; for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const db = 20 * Math.log10(Math.sqrt(sum / buf.length) + 1e-9);
    const level = Math.max(0, Math.min(100, Math.round((db + 60) * 2)));   // -60 dB..-10 dB -> 0..100
    levels.sound = Math.max(level, Math.round(levels.sound * 0.85));       // smoothed peak for the meter
    const now = Date.now();
    loud.push(level >= S.soundThreshold);
    if (loud.length > 15) loud.shift();                                     // last 1.5 s
    const suppressed = talkers.size > 0 || (media.playing && !media.paused) || now < suppressSoundUntil;
    if (!suppressed && loud.filter(Boolean).length >= 8 && canRaise('sound', now)) {
      raise('sound', 'Loud sound or crying detected', S.alertSound, level);
      loud.length = 0;
    }
  }, 100);
}

// ----------------------------------------------------------------- zone ---
function setZone(z, mode, info = '') {
  S.zone = z; S.zoneMode = mode; save();
  zoneInfo = info || (mode === 'full' ? 'Watching the whole picture' : mode === 'manual' ? 'Custom zone' : zoneInfo);
  $('#zoneInfo').textContent = zoneInfo;
  tracker.reset(); resetDetection(1500);
  drawOverlay(); sendStatus();
}

let cocoModel = null;
function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script'); s.src = src; s.crossOrigin = 'anonymous';
    s.onload = res; s.onerror = () => rej(new Error('Could not load ' + src)); document.head.appendChild(s);
  });
}
async function loadModel() {
  if (cocoModel) return cocoModel;
  if (!window.tf) await loadScript('https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js');
  if (!window.cocoSsd) await loadScript('https://cdn.jsdelivr.net/npm/@tensorflow-models/coco-ssd@2.2.3/dist/coco-ssd.min.js');
  cocoModel = await cocoSsd.load({ base: 'lite_mobilenet_v2' });
  return cocoModel;
}
/** Finds the largest person in view. Returns a normalised box or null. */
async function findBaby() {
  const model = await loadModel();
  const preds = await model.detect(video, 6, 0.3);
  const people = preds.filter(p => p.class === 'person').sort((a, b) => b.bbox[2] * b.bbox[3] - a.bbox[2] * a.bbox[3]);
  if (!people.length) return null;
  const [x, y, w, h] = people[0].bbox, vw = video.videoWidth, vh = video.videoHeight;
  return { x: x / vw, y: y / vh, w: w / vw, h: h / vh };
}

async function autoZone() {
  zoneInfo = 'Auto: looking for the baby…'; $('#zoneInfo').textContent = zoneInfo; sendStatus();
  try {
    const box = await findBaby();
    if (box) { setZone(Motion.padZone(box, 0.06, 0.2), 'auto', 'Auto: baby found'); scheduleBabyCheck(); return; }
  } catch (e) { console.warn('person detection unavailable', e); }
  // Fallback: learn where movement happens for 20 seconds.
  zoneInfo = 'Auto: baby not recognised - learning from movement for 20 s…';
  $('#zoneInfo').textContent = zoneInfo; sendStatus();
  calib = { heat: null };
  setTimeout(() => {
    const z = calib.heat && calib.heat.zone();
    calib = null;
    if (z) setZone(z, 'auto', 'Auto: zone set from movement');
    else setZone(FULL, 'full', 'Auto: no movement seen - watching the whole picture');
  }, 20000);
}

// Periodically confirm the baby is still inside the zone (needs the person model).
let babyCheckTimer = null, missing = 0;
function scheduleBabyCheck() {
  clearInterval(babyCheckTimer);
  if (!S.alertNoBaby) return;
  babyCheckTimer = setInterval(async () => {
    if (!S.alertNoBaby) { clearInterval(babyCheckTimer); return; }
    try {
      const box = await findBaby();
      const z = S.zone;
      const inside = box && box.x < z.x + z.w && box.x + box.w > z.x && box.y < z.y + z.h && box.y + box.h > z.y;
      missing = inside ? 0 : missing + 1;
      if (missing === 3) raise('no-baby', 'Baby not seen in the zone for 3 minutes', true);
    } catch { /* model unavailable */ }
  }, 60000);
}

// ---------------------------------------------------------------- media ---
const layer = $('#mediaLayer');
function stars() {
  const n = $('#night');
  if (n.dataset.done) return;
  for (let i = 0; i < 60; i++) {
    const s = document.createElement('div'); s.className = 'star';
    s.style.left = Math.random() * 100 + '%'; s.style.top = Math.random() * 100 + '%';
    s.style.animationDelay = Math.random() * 3 + 's';
    n.appendChild(s);
  }
  n.dataset.done = 1;
}
function showLayer(kind) {
  layer.classList.toggle('hidden', !media.onScreen);
  stars();
  $('#night').classList.toggle('hidden', kind === 'video' || kind === 'youtube');
  mv.classList.toggle('hidden', kind !== 'video');
  $('#ytHolder').classList.toggle('hidden', kind !== 'youtube');
  $('#mediaTitle').textContent = kind === 'video' || kind === 'youtube' ? '' : '♪ ' + media.title;
}

async function playMedia(a) {
  stopMedia(true);
  const title = String(a.title || a.name || a.url || 'Media').slice(0, 100);
  media = { ...media, playing: true, paused: false, title, source: a.source, name: a.name || null, onScreen: a.onScreen !== false };
  if (typeof a.volume === 'number') media.volume = Math.max(0, Math.min(1, a.volume));

  if (a.source === 'builtin') {
    Sounds.setVolume(media.volume);
    if (!Sounds.play(a.name)) throw new Error('Unknown sound');
    media.kind = 'audio';
    media.title = (Sounds.LIST.find(s => s.id === a.name) || {}).title || title;
    showLayer('audio');
  } else if (a.source === 'youtube') {
    const id = BM.youtubeId(a.url);
    if (!id) throw new Error('Not a YouTube link');
    const f = document.createElement('iframe');
    f.allow = 'autoplay; encrypted-media';
    f.src = `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&loop=1&playlist=${id}&playsinline=1&rel=0`;
    f.style.cssText = 'width:100%;height:100%;border:0';
    $('#ytHolder').replaceChildren(f);
    media.kind = 'youtube';
    showLayer('youtube');
  } else {
    let src;
    if (a.source === 'library') src = '/media/' + encodeURIComponent(a.name);
    else if (a.source === 'url' && /^https?:\/\//i.test(a.url || '')) src = a.url;
    else throw new Error('Invalid media');
    mv.src = src; mv.loop = a.loop !== false; mv.volume = media.volume;
    try { await mv.play(); } catch (e) { stopMedia(); throw new Error('Could not play: ' + e.message); }
    media.kind = mv.videoWidth > 0 ? 'video' : 'audio';
    showLayer(media.kind);
  }
  sendStatus();
}
mv.addEventListener('loadedmetadata', () => { if (media.playing && media.kind !== 'youtube') { media.kind = mv.videoWidth > 0 ? 'video' : 'audio'; showLayer(media.kind); sendStatus(); } });
mv.addEventListener('ended', () => { if (!mv.loop) stopMedia(); });

function stopMedia(quiet) {
  Sounds.stop();
  mv.pause(); mv.removeAttribute('src'); mv.load();
  $('#ytHolder').replaceChildren();
  layer.classList.add('hidden');
  if (media.playing) suppressSoundUntil = Date.now() + 3000;
  media = { ...media, playing: false, paused: false, title: '', kind: null, source: null, name: null };
  if (!quiet) sendStatus();
}
function pauseMedia() {
  if (!media.playing) return;
  if (media.source === 'builtin' || media.kind === 'youtube') return stopMedia();
  mv.pause(); media.paused = true; suppressSoundUntil = Date.now() + 3000; sendStatus();
}
async function resumeMedia() {
  if (!media.playing || !media.paused) return;
  await mv.play(); media.paused = false; sendStatus();
}
function setVolume(v) {
  media.volume = Math.max(0, Math.min(1, Number(v) || 0));
  mv.volume = media.volume; Sounds.setVolume(media.volume); sendStatus();
}
$('#mediaClose').onclick = () => stopMedia();

// --------------------------------------------------------------- screen ---
function setScreen(mode) {
  screenMode = mode === 'dim' ? 'dim' : 'on';
  $('#dim').classList.toggle('hidden', screenMode !== 'dim');
  // Inside the Android app, also turn the backlight right down.
  if (window.BMApp) try { BMApp.setDim(screenMode === 'dim'); } catch { /* old app */ }
  sendStatus();
}
$('#dimBtn').onclick = () => setScreen('dim');
$('#dim').onclick = () => { setScreen('on'); armAutoDim(); };

// A bright screen next to a sleeping baby is a bad idea: go dark after
// 2 minutes without a touch, unless a video or the night sky is showing.
const AUTO_DIM_MS = 120000;
let autoDimTimer = null, dimHintTimer = null;
function armAutoDim() {
  clearTimeout(autoDimTimer); clearTimeout(dimHintTimer);
  $('#dimHint').classList.add('hidden');
  dimHintTimer = setTimeout(() => { if (screenMode === 'on') $('#dimHint').classList.remove('hidden'); }, AUTO_DIM_MS - 20000);
  autoDimTimer = setTimeout(() => {
    $('#dimHint').classList.add('hidden');
    const panelOpen = !$('#panel').classList.contains('hidden');
    if (screenMode === 'on' && layer.classList.contains('hidden') && !panelOpen) setScreen('dim');
    else armAutoDim();
  }, AUTO_DIM_MS);
}
$('#dimNow').onclick = e => { e.stopPropagation(); setScreen('dim'); };
document.addEventListener('pointerdown', e => { if (screenMode === 'on' && !e.target.closest('#dimNow')) armAutoDim(); }, true);
setInterval(() => {
  const d = new Date();
  $('#dimClock').textContent = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}, 10000);

// ------------------------------------------------------------- commands ---
const SETTING_RULES = {
  detectionOn: 'bool', alertMotion: 'bool', alertAwake: 'bool', alertSound: 'bool', alertNoBaby: 'bool',
  sensitivity: [1, 100], soundThreshold: [5, 100], awakeWindow: [10, 180], cooldown: [10, 600],
  quality: ['low', 'medium', 'high'],
};
function applySettings(a) {
  let qualityChanged = false;
  for (const [k, rule] of Object.entries(SETTING_RULES)) {
    if (!(k in a)) continue;
    let v = a[k];
    if (rule === 'bool') v = !!v;
    else if (typeof rule[0] === 'number') { v = Number(v); if (!isFinite(v)) continue; v = Math.min(rule[1], Math.max(rule[0], v)); }
    else if (!rule.includes(v)) continue;
    if (k === 'quality' && v !== S.quality) qualityChanged = true;
    S[k] = v;
  }
  save();
  if (qualityChanged) applyQuality();
  if ('alertNoBaby' in a) scheduleBabyCheck();
  renderSettings(); updateMeters(); sendStatus();
}

async function handleCommand(from, cmd, a) {
  try {
    switch (cmd) {
      case 'switch-camera': await switchCamera(a.deviceId ? { deviceId: a.deviceId } : a.facing ? { facing: a.facing } : undefined); break;
      case 'torch': await setTorch(a.on); break;
      case 'settings': applySettings(a); break;
      case 'zone':
        if (a.mode === 'full') setZone(FULL, 'full');
        else if (a.mode === 'auto') autoZone();
        else if (a.mode === 'manual' && Motion.validZone(a.zone)) setZone(a.zone, 'manual');
        else throw new Error('Invalid zone');
        break;
      case 'play': await playMedia(a); break;
      case 'pause': pauseMedia(); break;
      case 'resume': await resumeMedia(); break;
      case 'stop': stopMedia(); break;
      case 'volume': setVolume(a.volume); break;
      case 'screen': setScreen(a.mode); if (a.mode !== 'dim') armAutoDim(); break;
      case 'talk':
        if (a.on) talkers.add(from); else { talkers.delete(from); suppressSoundUntil = Date.now() + 2000; }
        sendStatus(); break;
      case 'snapshot': reply(from, { kind: 'snapshot', image: grab(1920, 0.85) }); break;
      case 'restart': location.reload(); break;
      default: throw new Error('Unknown command');
    }
  } catch (e) {
    reply(from, { kind: 'error', message: e.message || String(e) });
  }
}

// ------------------------------------------------------------- local UI ---
$('#switchBtn').onclick = () => switchCamera().catch(e => BM.toast(e.message));
$('#torchBtn').onclick = () => setTorch(!torchOn).catch(e => BM.toast(e.message));
$('#settingsBtn').onclick = () => { $('#panel').classList.remove('hidden'); renderSettings(); };
$('#closePanel').onclick = () => $('#panel').classList.add('hidden');
$('#reloadBtn').onclick = () => location.reload();

function renderSettings() {
  for (const k of Object.keys(SETTING_RULES)) {
    const el = $('#s_' + k); if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!S[k]; else el.value = S[k];
    const v = $('#v_' + k); if (v) v.textContent = S[k];
  }
  $('#zoneInfo').textContent = zoneInfo || ({ full: 'Watching the whole picture', manual: 'Custom zone', auto: 'Auto zone' }[S.zoneMode]);
}
for (const k of Object.keys(SETTING_RULES)) {
  const el = $('#s_' + k); if (!el) continue;
  el.addEventListener(el.type === 'range' ? 'input' : 'change', () => {
    applySettings({ [k]: el.type === 'checkbox' ? el.checked : el.type === 'range' ? Number(el.value) : el.value });
  });
}

$$('[data-zone]').forEach(b => b.onclick = () => {
  const mode = b.dataset.zone;
  $('#zoneEnter').classList.toggle('hidden', mode !== 'enter');
  if (mode === 'full') setZone(FULL, 'full');
  else if (mode === 'auto') autoZone();
  else if (mode === 'draw') {
    $('#panel').classList.add('hidden');
    BM.toast('Drag a box around the baby');
    BM.enableZoneDrawing(overlay, video, z => { draftZone = z; drawOverlay(); }, z => {
      draftZone = null;
      if (z) setZone(z, 'manual'); else BM.toast('Zone too small - try again');
    });
  } else if (mode === 'enter') {
    $('#zx').value = Math.round(S.zone.x * 100); $('#zy').value = Math.round(S.zone.y * 100);
    $('#zw').value = Math.round(S.zone.w * 100); $('#zh').value = Math.round(S.zone.h * 100);
  }
});
$('#zoneApply').onclick = () => {
  const z = { x: +$('#zx').value / 100, y: +$('#zy').value / 100, w: +$('#zw').value / 100, h: +$('#zh').value / 100 };
  z.w = Math.min(z.w, 1 - z.x); z.h = Math.min(z.h, 1 - z.y);
  if (Motion.validZone(z)) { setZone(z, 'manual'); $('#zoneEnter').classList.add('hidden'); }
  else BM.toast('Please check the numbers');
};
window.addEventListener('resize', drawOverlay);
renderState();
