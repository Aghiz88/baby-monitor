'use strict';
/*
 * Baby Monitor server
 * - Serves the web app (camera page + viewer page)
 * - PIN login with session cookies
 * - WebSocket signalling for WebRTC (camera <-> viewers), remote commands,
 *   snapshot fallback relay and event broadcasting
 * - Alerts: in-app, Web Push (when served over HTTPS) and optional ntfy.sh
 * - Media library for songs / videos played on the camera phone
 *
 * Runs on the old Android phone itself (Termux) or on any PC / Raspberry Pi.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { WebSocketServer } = require('ws');

let webpush = null;
try { webpush = require('web-push'); } catch { /* optional */ }

// ---------------------------------------------------------------- config ---
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const MEDIA_DIR = path.join(DATA_DIR, 'media');
fs.mkdirSync(MEDIA_DIR, { recursive: true });

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 300);
const SESSION_DAYS = 30;
const MAX_EVENTS = 200;

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const config = readJson(CONFIG_FILE, {});
let PIN = process.env.MONITOR_PIN || config.pin;
if (!PIN) {
  PIN = String(crypto.randomInt(100000, 1000000));
  config.pin = PIN;
  writeJson(CONFIG_FILE, config);
  console.log('\n  No MONITOR_PIN set - generated PIN: ' + PIN + '  (saved in data/config.json)\n');
}
if (String(PIN).length < 4) {
  console.error('MONITOR_PIN must be at least 4 characters.');
  process.exit(1);
}

// ICE servers for WebRTC. STUN is enough on the same network or Tailscale;
// a TURN server helps when both sides are behind strict mobile NAT.
const iceServers = [];
const stunUrls = (process.env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:stun.cloudflare.com:3478')
  .split(',').map(s => s.trim()).filter(Boolean);
if (stunUrls.length) iceServers.push({ urls: stunUrls });
if (process.env.TURN_URL) {
  iceServers.push({
    urls: process.env.TURN_URL.split(',').map(s => s.trim()),
    username: process.env.TURN_USERNAME || '',
    credential: process.env.TURN_CREDENTIAL || '',
  });
}

const NTFY_TOPIC = process.env.NTFY_TOPIC || '';
const NTFY_SERVER = (process.env.NTFY_SERVER || 'https://ntfy.sh').replace(/\/$/, '');

// ------------------------------------------------------------- web push ---
let vapid = null;
const SUBS_FILE = path.join(DATA_DIR, 'push-subscriptions.json');
let pushSubs = readJson(SUBS_FILE, []);
if (webpush) {
  const vapidFile = path.join(DATA_DIR, 'vapid.json');
  vapid = readJson(vapidFile, null);
  if (!vapid) { vapid = webpush.generateVAPIDKeys(); writeJson(vapidFile, vapid); }
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:baby-monitor@localhost',
    vapid.publicKey, vapid.privateKey);
}

// -------------------------------------------------------------- sessions ---
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const sessions = new Map(Object.entries(readJson(SESSIONS_FILE, {})));
function pruneSessions() {
  const now = Date.now();
  for (const [k, v] of sessions) if (v.expires < now) sessions.delete(k);
}
function saveSessions() { pruneSessions(); writeJson(SESSIONS_FILE, Object.fromEntries(sessions)); }
// If the PIN changes, old sessions become invalid.
const pinHash = crypto.createHash('sha256').update(String(PIN)).digest('hex').slice(0, 16);
for (const [k, v] of sessions) if (v.pin !== pinHash) sessions.delete(k);

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}
function isAuthed(req) {
  const tok = parseCookies(req).bm_session;
  const s = tok && sessions.get(tok);
  return !!(s && s.expires > Date.now() && s.pin === pinHash);
}
function isSecureReq(req) {
  return !!req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
}
function clientIp(req) {
  const ip = req.socket.remoteAddress || '';
  // Behind a local tunnel (cloudflared) every request comes from loopback.
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') {
    return String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || ip).split(',')[0].trim();
  }
  return ip;
}

// Brute-force protection: 8 wrong PINs per IP per 15 minutes.
const loginFails = new Map();
function tooManyFails(ip) {
  const f = loginFails.get(ip);
  if (!f) return false;
  if (Date.now() - f.first > 15 * 60e3) { loginFails.delete(ip); return false; }
  return f.count >= 8;
}
function noteFail(ip) {
  const f = loginFails.get(ip);
  if (!f || Date.now() - f.first > 15 * 60e3) loginFails.set(ip, { first: Date.now(), count: 1 });
  else f.count++;
}

// ---------------------------------------------------------------- events ---
const EVENTS_FILE = path.join(DATA_DIR, 'events.json');
let events = readJson(EVENTS_FILE, []);
let saveEventsTimer = null;
function saveEventsSoon() {
  clearTimeout(saveEventsTimer);
  saveEventsTimer = setTimeout(() => writeJson(EVENTS_FILE, events), 2000);
}

const ALERT_TITLES = {
  motion: 'Baby is moving',
  awake: 'Baby may be awake',
  sound: 'Sound / crying detected',
  'no-baby': 'Baby not detected in zone',
  camera: 'Camera status',
};

function notifyExternal(ev) {
  const title = ALERT_TITLES[ev.kind] || 'Baby monitor';
  const body = ev.message || title;
  if (webpush && pushSubs.length) {
    const payload = JSON.stringify({ title, body, tag: 'bm-' + ev.kind, url: '/viewer.html', time: ev.time });
    pushSubs.forEach(sub => {
      webpush.sendNotification(sub, payload, { TTL: 300, urgency: 'high' }).catch(err => {
        if (err.statusCode === 404 || err.statusCode === 410) {
          pushSubs = pushSubs.filter(s => s.endpoint !== sub.endpoint);
          writeJson(SUBS_FILE, pushSubs);
        } else console.warn('push failed:', err.statusCode || err.message);
      });
    });
  }
  if (NTFY_TOPIC) {
    fetch(`${NTFY_SERVER}/${encodeURIComponent(NTFY_TOPIC)}`, {
      method: 'POST',
      body: body,
      headers: { Title: title, Priority: ev.kind === 'motion' ? '3' : '4', Tags: 'baby' },
    }).catch(err => console.warn('ntfy failed:', err.message));
  }
}

// ------------------------------------------------------------ http server ---
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4',
  '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.wav': 'audio/wav',
  '.flac': 'audio/flac', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};
const MEDIA_EXT = new Set(['.mp3', '.m4a', '.aac', '.ogg', '.oga', '.wav', '.flac', '.mp4', '.m4v', '.webm', '.mov']);
const PUBLIC_PATHS = new Set(['/login.html', '/style.css', '/icon.svg', '/manifest.webmanifest', '/sw.js', '/api/login', '/api/health']);

function send(res, status, body, headers = {}) {
  const isObj = body !== null && typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isObj ? 'application/json' : 'text/plain; charset=utf-8',
    ...headers,
  });
  res.end(isObj ? JSON.stringify(body) : body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function safeMediaName(name) {
  const base = path.basename(String(name || '')).replace(/[^\w.\- ()]/g, '_').slice(0, 120);
  if (!base || base.startsWith('.')) return null;
  if (!MEDIA_EXT.has(path.extname(base).toLowerCase())) return null;
  return base;
}

function listMedia() {
  return fs.readdirSync(MEDIA_DIR)
    .filter(f => MEDIA_EXT.has(path.extname(f).toLowerCase()))
    .map(f => {
      const st = fs.statSync(path.join(MEDIA_DIR, f));
      const ext = path.extname(f).toLowerCase();
      const kind = ['.mp4', '.m4v', '.webm', '.mov'].includes(ext) ? 'video' : 'audio';
      return { name: f, size: st.size, kind, url: '/media/' + encodeURIComponent(f) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function serveFile(req, res, file, extraHeaders = {}) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', ...extraHeaders };
    const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
    if (range) {
      let start = range[1] === '' ? NaN : Number(range[1]);
      let end = range[2] === '' ? st.size - 1 : Number(range[2]);
      if (isNaN(start)) { start = Math.max(0, st.size - end); end = st.size - 1; }
      if (start >= st.size || end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        return res.end();
      }
      end = Math.min(end, st.size - 1);
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      if (req.method === 'HEAD') return res.end();
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  let p;
  try { p = decodeURIComponent(url.pathname); } catch { return send(res, 400, 'Bad path'); }

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');

  if (p === '/api/health') return send(res, 200, { ok: true });

  if (p === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    if (tooManyFails(ip)) return send(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
    let pin = '';
    try { pin = String(JSON.parse((await readBody(req)).toString() || '{}').pin || ''); } catch { /* bad json */ }
    const a = crypto.createHash('sha256').update(pin).digest();
    const b = crypto.createHash('sha256').update(String(PIN)).digest();
    if (!crypto.timingSafeEqual(a, b)) {
      noteFail(ip);
      return send(res, 401, { error: 'Wrong PIN' });
    }
    loginFails.delete(ip);
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { pin: pinHash, expires: Date.now() + SESSION_DAYS * 864e5 });
    saveSessions();
    const cookie = `bm_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}` +
      (isSecureReq(req) ? '; Secure' : '');
    return send(res, 200, { ok: true }, { 'Set-Cookie': cookie });
  }

  if (!PUBLIC_PATHS.has(p) && !isAuthed(req)) {
    if (p.startsWith('/api/') || p.startsWith('/media/')) return send(res, 401, { error: 'Login required' });
    res.writeHead(302, { Location: '/login.html?next=' + encodeURIComponent(p) });
    return res.end();
  }

  // ---- authenticated API ----
  if (p === '/api/logout' && req.method === 'POST') {
    const tok = parseCookies(req).bm_session;
    if (tok) { sessions.delete(tok); saveSessions(); }
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'bm_session=; Path=/; Max-Age=0' });
  }

  if (p === '/api/config') {
    return send(res, 200, {
      iceServers,
      vapidPublicKey: vapid ? vapid.publicKey : null,
      ntfy: NTFY_TOPIC ? `${NTFY_SERVER}/${NTFY_TOPIC}` : null,
      maxUploadMb: MAX_UPLOAD_MB,
    });
  }

  if (p === '/api/push/subscribe' && req.method === 'POST') {
    if (!webpush) return send(res, 501, { error: 'web-push not installed' });
    try {
      const sub = JSON.parse((await readBody(req)).toString());
      if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint)) throw new Error('bad');
      pushSubs = pushSubs.filter(s => s.endpoint !== sub.endpoint);
      pushSubs.push(sub);
      writeJson(SUBS_FILE, pushSubs);
      return send(res, 200, { ok: true });
    } catch { return send(res, 400, { error: 'Invalid subscription' }); }
  }
  if (p === '/api/push/unsubscribe' && req.method === 'POST') {
    try {
      const { endpoint } = JSON.parse((await readBody(req)).toString());
      pushSubs = pushSubs.filter(s => s.endpoint !== endpoint);
      writeJson(SUBS_FILE, pushSubs);
    } catch { /* ignore */ }
    return send(res, 200, { ok: true });
  }

  if (p === '/api/events' && req.method === 'GET') return send(res, 200, events);
  if (p === '/api/events' && req.method === 'DELETE') {
    events = []; saveEventsSoon(); broadcast({ type: 'events', events });
    return send(res, 200, { ok: true });
  }

  if (p === '/api/media' && req.method === 'GET') return send(res, 200, listMedia());
  if (p === '/api/media' && req.method === 'POST') {
    const name = safeMediaName(url.searchParams.get('name'));
    if (!name) return send(res, 400, { error: 'Unsupported file type. Use mp3, m4a, aac, ogg, wav, flac, mp4, webm or mov.' });
    const dest = path.join(MEDIA_DIR, name);
    const tmp = dest + '.uploading';
    const out = fs.createWriteStream(tmp);
    let size = 0; let failed = false;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_UPLOAD_MB * 1048576 && !failed) {
        failed = true; req.unpipe(out); out.destroy(); fs.rm(tmp, () => {});
        send(res, 413, { error: `File larger than ${MAX_UPLOAD_MB} MB` });
        req.destroy();
      }
    });
    req.pipe(out);
    out.on('finish', () => {
      if (failed) return;
      fs.renameSync(tmp, dest);
      broadcast({ type: 'media', media: listMedia() }, true);
      send(res, 200, { ok: true, name });
    });
    out.on('error', () => { if (!failed) { failed = true; send(res, 500, { error: 'Upload failed' }); } });
    return;
  }
  if (p.startsWith('/api/media/') && req.method === 'DELETE') {
    const name = safeMediaName(p.slice('/api/media/'.length));
    if (!name) return send(res, 400, { error: 'Bad name' });
    fs.rm(path.join(MEDIA_DIR, name), { force: true }, () => {
      broadcast({ type: 'media', media: listMedia() }, true);
      send(res, 200, { ok: true });
    });
    return;
  }
  if (p.startsWith('/media/')) {
    const name = safeMediaName(p.slice('/media/'.length));
    if (!name) return send(res, 404, 'Not found');
    return serveFile(req, res, path.join(MEDIA_DIR, name));
  }

  if (p.startsWith('/api/')) return send(res, 404, { error: 'Unknown API' });

  // ---- static files ----
  let rel = p === '/' ? '/index.html' : p;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Forbidden');
  const extra = { 'Cache-Control': 'no-cache' };
  if (rel === '/sw.js') extra['Service-Worker-Allowed'] = '/';
  return serveFile(req, res, file, extra);
}

// ----------------------------------------------------------- create server ---
let server;
const certFile = process.env.HTTPS_CERT || path.join(DATA_DIR, 'cert.pem');
const keyFile = process.env.HTTPS_KEY || path.join(DATA_DIR, 'key.pem');
const useHttps = process.env.HTTPS !== '0' && fs.existsSync(certFile) && fs.existsSync(keyFile);
const requestHandler = (req, res) => handle(req, res).catch(err => {
  console.error(err);
  if (!res.headersSent) send(res, 500, 'Server error');
});
if (useHttps) {
  server = https.createServer({ cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) }, requestHandler);
} else {
  server = http.createServer(requestHandler);
}

// -------------------------------------------------------------- websocket ---
const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024 });
let camera = null;          // the single active camera socket
let cameraState = null;     // last status object reported by the camera
const viewers = new Map();  // id -> ws

function sendWs(ws, msg) {
  if (ws && ws.readyState === 1) ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
}
function broadcast(msg, includeCamera = false) {
  const s = JSON.stringify(msg);
  for (const v of viewers.values()) sendWs(v, s);
  if (includeCamera) sendWs(camera, s);
}
function snapshotViewerIds() {
  return [...viewers.values()].filter(v => v.snapshot).map(v => v.id);
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws' || !isAuthed(req)) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return socket.destroy();
  }
  // Block cross-site WebSocket hijacking.
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.host) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        return socket.destroy();
      }
    } catch { return socket.destroy(); }
  }
  wss.handleUpgrade(req, socket, head, ws => {
    ws.role = url.searchParams.get('role') === 'camera' ? 'camera' : 'viewer';
    ws.id = crypto.randomBytes(6).toString('hex');
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    if (ws.role === 'camera') onCamera(ws); else onViewer(ws);
  });
});

function onCamera(ws) {
  if (camera) { sendWs(camera, { type: 'replaced' }); camera.close(4000, 'replaced'); }
  camera = ws;
  console.log('camera connected');
  sendWs(ws, { type: 'welcome', id: ws.id, viewers: [...viewers.keys()], snapshotViewers: snapshotViewerIds(), media: listMedia() });
  broadcast({ type: 'camera-online' });

  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    switch (m.type) {
      case 'status':
        cameraState = m.state;
        broadcast({ type: 'status', state: cameraState });
        break;
      case 'levels':
        broadcast({ type: 'levels', motion: m.motion, sound: m.sound, zone: m.zone, box: m.box, state: m.state });
        break;
      case 'signal':
        sendWs(viewers.get(m.to), { type: 'signal', data: m.data });
        break;
      case 'frame': {
        const s = JSON.stringify({ type: 'frame', data: m.data });
        for (const v of viewers.values()) if (v.snapshot) sendWs(v, s);
        break;
      }
      case 'event': {
        const e = m.event || {};
        const ev = {
          id: crypto.randomBytes(5).toString('hex'),
          time: Date.now(),
          kind: String(e.kind || 'motion').slice(0, 20),
          message: String(e.message || '').slice(0, 200),
          score: Number(e.score) || 0,
          thumb: typeof e.thumb === 'string' && e.thumb.startsWith('data:image/') && e.thumb.length < 60000 ? e.thumb : null,
          alert: !!e.alert,
        };
        events.unshift(ev);
        events = events.slice(0, MAX_EVENTS);
        saveEventsSoon();
        broadcast({ type: 'event', event: ev });
        if (ev.alert) notifyExternal(ev);
        break;
      }
      case 'reply':
        sendWs(viewers.get(m.to), { type: 'reply', data: m.data });
        break;
    }
  });
  ws.on('close', () => {
    if (camera !== ws) return;
    camera = null;
    console.log('camera disconnected');
    broadcast({ type: 'camera-offline' });
    const ev = { id: crypto.randomBytes(5).toString('hex'), time: Date.now(), kind: 'camera',
      message: 'Camera went offline', score: 0, thumb: null, alert: true };
    events.unshift(ev); events = events.slice(0, MAX_EVENTS); saveEventsSoon();
    broadcast({ type: 'event', event: ev });
    // Wait a little before alerting: page reloads reconnect within seconds.
    setTimeout(() => { if (!camera) notifyExternal(ev); }, 30000);
  });
}

function onViewer(ws) {
  viewers.set(ws.id, ws);
  ws.snapshot = false;
  sendWs(ws, {
    type: 'welcome', id: ws.id, cameraOnline: !!camera, state: cameraState,
    events: events.slice(0, 50), media: listMedia(),
  });
  sendWs(camera, { type: 'viewer-joined', id: ws.id });

  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    switch (m.type) {
      case 'signal':
        sendWs(camera, { type: 'signal', from: ws.id, data: m.data });
        break;
      case 'command':
        sendWs(camera, { type: 'command', from: ws.id, cmd: m.cmd, args: m.args });
        break;
      case 'snapshot-mode':
        ws.snapshot = !!m.on;
        sendWs(camera, { type: 'snapshot-viewers', ids: snapshotViewerIds() });
        break;
    }
  });
  ws.on('close', () => {
    viewers.delete(ws.id);
    sendWs(camera, { type: 'viewer-left', id: ws.id });
    if (ws.snapshot) sendWs(camera, { type: 'snapshot-viewers', ids: snapshotViewerIds() });
  });
}

// Keep connections alive through tunnels/proxies and drop dead ones.
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* ignore */ }
  }
}, 25000);

server.listen(PORT, HOST, () => {
  const proto = useHttps ? 'https' : 'http';
  console.log(`Baby Monitor running (${proto})`);
  console.log(`  This device : ${proto}://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(`  Network     : ${proto}://${a.address}:${PORT}`);
    }
  }
  console.log(`  Web Push    : ${webpush ? 'available (needs HTTPS)' : 'not installed'}`);
  console.log(`  ntfy alerts : ${NTFY_TOPIC ? NTFY_SERVER + '/' + NTFY_TOPIC : 'off (set NTFY_TOPIC)'}`);
});

process.on('SIGINT', () => { writeJson(EVENTS_FILE, events); process.exit(0); });
process.on('SIGTERM', () => { writeJson(EVENTS_FILE, events); process.exit(0); });
