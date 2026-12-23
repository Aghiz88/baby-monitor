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
 * Runs inside the Baby Monitor Android app (APP_MODE=android), on any PC,
 * or on a phone with Termux.
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn } = require('child_process');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');

let webpush = null;
try { webpush = require('web-push'); } catch { /* optional */ }

// Load .env (KEY=VALUE lines) without extra dependencies. Real env vars win.
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !(m[1] in process.env) && m[2] !== '') process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch { /* no .env */ }

// ---------------------------------------------------------------- config ---
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const MEDIA_DIR = path.join(DATA_DIR, 'media');
fs.mkdirSync(MEDIA_DIR, { recursive: true });

const PORT = Number(process.env.PORT || 8080);              // http (this PC + internet tunnel)
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8443);  // https for home Wi-Fi devices
const HOST = process.env.HOST || '0.0.0.0';
const REMOTE = (process.env.REMOTE || 'cloudflare').toLowerCase(); // 'cloudflare' or 'off'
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
  PIN = String(crypto.randomInt(10000000, 100000000));
  config.pin = PIN;
  writeJson(CONFIG_FILE, config);
}
// Secret inside the QR-code links: scanning one signs the device in without typing the PIN.
if (!config.inviteKey) { config.inviteKey = crypto.randomBytes(24).toString('base64url'); writeJson(CONFIG_FILE, config); }

// Phone-app mode: the baby phone is the server and the camera at the same time.
const APP_MODE = (process.env.APP_MODE || '').toLowerCase();
// Fixed address for parents (a free GitHub Pages page). The internet link changes on every
// restart, so the server posts the current link to a secret ntfy.sh topic and the page reads it.
const DOOR_URL = process.env.DOOR_URL ? process.env.DOOR_URL.replace(/\/?$/, '/') : '';
const RELAY_SERVER = (process.env.RELAY_SERVER || 'https://ntfy.sh').replace(/\/$/, '');
if (DOOR_URL && !config.relayTopic) { config.relayTopic = 'bm-' + crypto.randomBytes(16).toString('hex'); writeJson(CONFIG_FILE, config); }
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
function newSessionCookie(req) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { pin: pinHash, expires: Date.now() + SESSION_DAYS * 864e5 });
  saveSessions();
  return `bm_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}` +
    (isSecureReq(req) ? '; Secure' : '');
}
function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
/** True only for a browser on this PC itself (not via the internet tunnel). */
function isLocalAdmin(req) {
  const ip = req.socket.remoteAddress || '';
  const loop = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  return loop && !req.socket.encrypted && !req.headers['cf-connecting-ip'] && !req.headers['x-forwarded-for'] &&
    /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.headers.host || '');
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
    const payload = JSON.stringify({ title, body, tag: 'bm-' + ev.kind, url: doorLink() || '/viewer.html', time: ev.time });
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

  const cors = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
  if (p === '/api/health') return send(res, 200, { ok: true, cameraOnline: !!camera }, cors);

  // Used by the fixed-address page (another website), so these answer cross-origin.
  if (p === '/api/door/vapid') return send(res, 200, { vapidPublicKey: vapid ? vapid.publicKey : null }, cors);
  if (p === '/api/door/subscribe' && req.method === 'POST') {
    const ip = clientIp(req);
    if (tooManyFails(ip)) return send(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' }, cors);
    let body = null;
    try { body = JSON.parse((await readBody(req)).toString()); } catch { /* bad json */ }
    if (!body || !safeEqual(String(body.k || ''), config.inviteKey)) {
      noteFail(ip);
      return send(res, 401, { error: 'This link no longer works. Scan the parent QR code on the baby phone again.' }, cors);
    }
    if (!webpush) return send(res, 501, { error: 'Alerts are not available' }, cors);
    const sub = body.sub;
    if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint)) return send(res, 400, { error: 'Invalid subscription' }, cors);
    pushSubs = pushSubs.filter(x => x.endpoint !== sub.endpoint);
    if (!body.off) pushSubs.push({ endpoint: sub.endpoint, keys: sub.keys });
    writeJson(SUBS_FILE, pushSubs);
    return send(res, 200, { ok: true }, cors);
  }

  if (p === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    if (tooManyFails(ip)) return send(res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
    let pin = '';
    try { pin = String(JSON.parse((await readBody(req)).toString() || '{}').pin || ''); } catch { /* bad json */ }
    if (!safeEqual(pin, PIN)) {
      noteFail(ip);
      return send(res, 401, { error: 'Wrong PIN' });
    }
    loginFails.delete(ip);
    return send(res, 200, { ok: true }, { 'Set-Cookie': newSessionCookie(req) });
  }

  // QR-code link: /camera.html?k=<inviteKey> signs this device in, then removes the key from the address.
  const k = url.searchParams.get('k');
  if (k && req.method === 'GET' && !p.startsWith('/api/')) {
    const ip = clientIp(req);
    url.searchParams.delete('k');
    const clean = p + (url.searchParams.toString() ? '?' + url.searchParams : '');
    if (!tooManyFails(ip) && safeEqual(k, config.inviteKey)) {
      res.writeHead(302, { Location: clean, 'Set-Cookie': newSessionCookie(req), 'Cache-Control': 'no-store' });
      return res.end();
    }
    noteFail(ip);
    res.writeHead(302, { Location: '/login.html?expired=1&next=' + encodeURIComponent(p) });
    return res.end();
  }

  // Setup page with QR codes: open on the server PC (http://localhost:8080/setup) or when signed in.
  if (p === '/setup' || p === '/setup.html' || p.startsWith('/api/setup')) {
    const admin = isLocalAdmin(req);
    if (!admin && !isAuthed(req)) {
      if (p.startsWith('/api/')) return send(res, 401, { error: 'Login required' });
      res.writeHead(302, { Location: '/login.html?next=/setup' });
      return res.end();
    }
    if (p === '/api/setup' && req.method === 'GET') return send(res, 200, await setupInfo(admin), { 'Cache-Control': 'no-store' });
    if (p === '/api/setup/reset' && req.method === 'POST') {
      if (!admin) return send(res, 403, { error: 'Only on the server PC' });
      config.inviteKey = crypto.randomBytes(24).toString('base64url');
      writeJson(CONFIG_FILE, config);
      sessions.clear(); saveSessions();
      for (const ws of wss.clients) ws.close(4001, 'signed out');
      return send(res, 200, { ok: true });
    }
    if (p.startsWith('/api/')) return send(res, 404, { error: 'Unknown API' });
    return serveFile(req, res, path.join(PUBLIC_DIR, 'setup.html'), { 'Cache-Control': 'no-store' });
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
const requestHandler = (req, res) => handle(req, res).catch(err => {
  console.error(err);
  if (!res.headersSent) send(res, 500, 'Server error');
});
const server = http.createServer(requestHandler);
let httpsServer = null;

/** Home-network IPv4 addresses, most likely Wi-Fi/LAN first (virtual adapters last). */
function lanIps() {
  const ips = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      const virtual = /vEthernet|VirtualBox|VMware|WSL|Hyper-V|docker|br-|veth|tailscale|zerotier/i.test(name);
      const rank = virtual ? 9 : a.address.startsWith('192.168.') ? 0 : a.address.startsWith('10.') ? 1 : 2;
      ips.push({ ip: a.address, rank });
    }
  }
  const real = ips.filter(x => x.rank < 9);
  return (real.length ? real : ips).sort((x, y) => x.rank - y.rank).map(x => x.ip);
}

/** Self-signed certificate for https://<lan-ip>:8443 - made automatically, renewed when the IP changes. */
async function loadOrCreateCert() {
  const certFile = process.env.HTTPS_CERT || path.join(DATA_DIR, 'cert.pem');
  const keyFile = process.env.HTTPS_KEY || path.join(DATA_DIR, 'key.pem');
  const ips = lanIps();
  if (fs.existsSync(certFile) && fs.existsSync(keyFile)) {
    if (process.env.HTTPS_CERT) return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
    try {
      const x = new crypto.X509Certificate(fs.readFileSync(certFile));
      const fresh = new Date(x.validTo) > new Date(Date.now() + 30 * 864e5);
      if (fresh && ips.every(ip => (x.subjectAltName || '').includes(ip))) {
        return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
      }
    } catch { /* regenerate */ }
  }
  const selfsigned = require('selfsigned');
  const altNames = [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }, ...ips.map(ip => ({ type: 7, ip }))];
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'Baby Monitor' }],
    { days: 825, keySize: 2048, algorithm: 'sha256', extensions: [{ name: 'subjectAltName', altNames }] });
  fs.writeFileSync(certFile, pems.cert); fs.writeFileSync(keyFile, pems.private);
  return { cert: pems.cert, key: pems.private };
}

// ------------------------------------------------- internet link (tunnel) ---
// Free Cloudflare quick tunnel: gives a public https:// address with a valid certificate,
// so phones work from anywhere without warnings. cloudflared is downloaded automatically.
let publicUrl = process.env.PUBLIC_URL ? process.env.PUBLIC_URL.replace(/\/$/, '') : null;
const tunnel = { state: REMOTE === 'off' ? 'off' : 'starting', error: null };
const children = new Set();

async function findCloudflared() {
  if (process.env.CLOUDFLARED_BIN && fs.existsSync(process.env.CLOUDFLARED_BIN)) return process.env.CLOUDFLARED_BIN;
  const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const local = path.join(DATA_DIR, 'bin', exe);
  if (fs.existsSync(local)) return local;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir && fs.existsSync(path.join(dir, exe))) return path.join(dir, exe);
  }
  const assets = {
    win32: { x64: 'cloudflared-windows-amd64.exe', arm64: 'cloudflared-windows-amd64.exe', ia32: 'cloudflared-windows-386.exe' },
    linux: { x64: 'cloudflared-linux-amd64', arm64: 'cloudflared-linux-arm64', arm: 'cloudflared-linux-arm' },
  };
  const asset = (assets[process.platform] || {})[process.arch];
  if (!asset) throw new Error('Please install cloudflared (https://github.com/cloudflare/cloudflared) and restart');
  tunnel.state = 'downloading';
  console.log('  Downloading cloudflared for the internet link (first time only)…');
  const res = await fetch('https://github.com/cloudflare/cloudflared/releases/latest/download/' + asset);
  if (!res.ok) throw new Error('Download failed (' + res.status + ')');
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local + '.part', Buffer.from(await res.arrayBuffer()));
  fs.renameSync(local + '.part', local);
  fs.chmodSync(local, 0o755);
  return local;
}

// In the phone app the server can be ended suddenly, leaving the old cloudflared running: stop it.
const TUNNEL_PID = path.join(DATA_DIR, 'cloudflared.pid');
function stopStaleTunnel() {
  try {
    const pid = Number(fs.readFileSync(TUNNEL_PID, 'utf8'));
    if (pid && process.platform !== 'win32' && fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('cloudflared')) {
      process.kill(pid);
    }
  } catch { /* not running */ }
}

async function startTunnel() {
  if (REMOTE === 'off') return;
  let bin;
  try { bin = await findCloudflared(); } catch (e) {
    tunnel.state = 'error'; tunnel.error = e.message;
    console.warn('  Internet link unavailable: ' + e.message + ' (retrying in 60 s)');
    return setTimeout(startTunnel, 60000);
  }
  const token = process.env.CLOUDFLARE_TUNNEL_TOKEN;
  const args = token
    ? ['tunnel', '--no-autoupdate', 'run', '--token', token]
    : ['tunnel', '--no-autoupdate', '--url', `http://localhost:${PORT}`];
  tunnel.state = 'starting'; tunnel.error = null;
  stopStaleTunnel();
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  children.add(child);
  try { fs.writeFileSync(TUNNEL_PID, String(child.pid)); } catch { /* ignore */ }
  const onData = d => {
    const text = d.toString();
    const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text);
    if (m && !token && publicUrl !== m[0]) {
      publicUrl = m[0]; tunnel.state = 'on';
      console.log('  Internet link : ' + publicUrl);
      publishRelay();
    }
    if (token && /Registered tunnel connection/i.test(text)) tunnel.state = 'on';
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', e => { tunnel.state = 'error'; tunnel.error = e.message; });
  child.on('exit', () => {
    children.delete(child);
    if (!process.env.PUBLIC_URL) publicUrl = null;
    tunnel.state = 'restarting';
    setTimeout(startTunnel, 5000);
  });
}

// ------------------------------------------------ fixed address (door) ---
let doorOk = false;
let relayRetry = null;
/** Link to the fixed-address page with this monitor's secret topic and key (after #, never sent to a server). */
function doorLink() {
  return doorOk && config.relayTopic ? `${DOOR_URL}#t=${config.relayTopic}&k=${encodeURIComponent(config.inviteKey)}` : null;
}
async function checkDoor() {
  if (!DOOR_URL) return;
  try {
    const r = await fetch(DOOR_URL + 'door.json', { cache: 'no-store' });
    const ok = r.ok && (await r.json()).app === 'baby-monitor';
    if (ok !== doorOk) console.log('  Fixed address : ' + (ok ? DOOR_URL : 'not published yet (' + DOOR_URL + ')'));
    doorOk = ok;
  } catch { /* offline: keep the last answer */ }
}
function publishRelay() {
  clearTimeout(relayRetry);
  if (!DOOR_URL || !config.relayTopic || !publicUrl) return;
  fetch(`${RELAY_SERVER}/${config.relayTopic}`, {
    method: 'POST', body: JSON.stringify({ url: publicUrl, at: Date.now() }),
  }).then(r => { if (!r.ok) throw new Error('status ' + r.status); })
    .catch(err => {
      console.warn('  Could not share the internet link: ' + err.message + ' (retrying in 1 min)');
      relayRetry = setTimeout(publishRelay, 60000);
    });
}
if (DOOR_URL) {
  checkDoor();
  setInterval(checkDoor, 30 * 60e3);
  // ntfy.sh keeps messages for 12 hours, so post the link again every 4 hours.
  setInterval(publishRelay, 4 * 3600e3);
}

async function qrSvg(text) {
  return QRCode.toString(text, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#000', light: '#fff' } });
}

async function setupInfo(admin) {
  const key = encodeURIComponent(config.inviteKey);
  const bases = [];
  if (publicUrl) bases.push({ id: 'internet', label: 'Anywhere (internet link)', base: publicUrl, warning: false });
  if (httpsServer) {
    for (const ip of lanIps()) bases.push({ id: 'home-' + ip, label: `Home Wi-Fi only (${ip})`, base: `https://${ip}:${HTTPS_PORT}`, warning: true });
  }
  const links = [];
  for (const b of bases) {
    const cameraUrl = `${b.base}/camera.html?k=${key}`, viewerUrl = `${b.base}/viewer.html?k=${key}`;
    links.push({ ...b, cameraUrl, viewerUrl, cameraQr: await qrSvg(cameraUrl), viewerQr: await qrSvg(viewerUrl) });
  }
  const door = doorLink();
  if (door && publicUrl) {
    const internet = links.find(l => l.id === 'internet');
    links.unshift({ id: 'door', label: 'Anywhere (fixed address)', base: DOOR_URL, warning: false,
      cameraUrl: internet.cameraUrl, cameraQr: internet.cameraQr, viewerUrl: door, viewerQr: await qrSvg(door) });
  }
  return {
    admin, links, tunnel, cameraOnline: !!camera, viewers: viewers.size,
    hostIsCamera: APP_MODE === 'android',
    door: DOOR_URL ? { url: DOOR_URL, ok: doorOk } : null,
    pin: admin ? PIN : null,
    localViewer: admin ? `/viewer.html?k=${key}` : null,
    localCamera: admin ? `/camera.html?k=${key}` : null,
  };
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

function onUpgrade(req, socket, head) {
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
}
server.on('upgrade', onUpgrade);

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

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); } catch { /* no browser */ }
}

async function main() {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(PORT, HOST, resolve); });
  if (process.env.HTTPS !== '0') {
    try {
      httpsServer = https.createServer(await loadOrCreateCert(), requestHandler);
      httpsServer.on('upgrade', onUpgrade);
      await new Promise((resolve, reject) => { httpsServer.once('error', reject); httpsServer.listen(HTTPS_PORT, HOST, resolve); });
    } catch (e) {
      console.warn('  Home Wi-Fi https link unavailable: ' + e.message);
      httpsServer = null;
    }
  }
  const setupUrl = `http://localhost:${PORT}/setup`;
  console.log('');
  console.log('  ==============================================');
  console.log('   Baby Monitor is running');
  console.log(`   Setup page (QR codes): ${setupUrl}`);
  console.log(`   PIN: ${PIN}`);
  console.log('  ==============================================');
  console.log(`  Web Push      : ${webpush ? 'available' : 'not installed'}`);
  console.log(`  ntfy alerts   : ${NTFY_TOPIC ? NTFY_SERVER + '/' + NTFY_TOPIC : 'off'}`);
  if (APP_MODE) console.log(`  App mode      : ${APP_MODE}`);
  if (httpsServer) for (const ip of lanIps()) console.log(`  Home Wi-Fi    : https://${ip}:${HTTPS_PORT}`);
  if (REMOTE === 'off') console.log('  Internet link : off (REMOTE=off)');
  else console.log('  Internet link : starting…');
  if (process.env.OPEN_BROWSER === '1') openBrowser(setupUrl);
  startTunnel();
}
main().catch(e => {
  if (e.code === 'EADDRINUSE') console.error(`\nPort ${e.port || PORT} is already in use - is the Baby Monitor already running?\n`);
  else console.error(e);
  process.exit(1);
});

function shutdown() {
  for (const c of children) { try { c.kill(); } catch { /* ignore */ } }
  try { writeJson(EVENTS_FILE, events); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => { for (const c of children) { try { c.kill(); } catch { /* ignore */ } } });
