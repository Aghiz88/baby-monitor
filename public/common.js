/* Shared helpers for camera and viewer pages */
'use strict';

const BM = {
  async api(path, opts = {}) {
    const res = await fetch(path, { credentials: 'same-origin', ...opts });
    if (res.status === 401) { location.href = '/login.html?next=' + encodeURIComponent(location.pathname); throw new Error('login'); }
    const ct = res.headers.get('content-type') || '';
    const body = ct.includes('json') ? await res.json() : await res.text();
    if (!res.ok) throw new Error((body && body.error) || res.statusText);
    return body;
  },

  config: null,
  async loadConfig() {
    if (!BM.config) BM.config = await BM.api('/api/config');
    return BM.config;
  },

  /** Auto-reconnecting WebSocket. handlers: { message(m), open(), close() } */
  connect(role, handlers) {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/ws?role=${role}`;
    let ws = null, delay = 1000, closedByUs = false;
    const api = {
      send(m) { if (ws && ws.readyState === 1) { ws.send(JSON.stringify(m)); return true; } return false; },
      get open() { return !!ws && ws.readyState === 1; },
      close() { closedByUs = true; ws && ws.close(); },
    };
    function go() {
      ws = new WebSocket(url);
      ws.onopen = () => { delay = 1000; handlers.open && handlers.open(); };
      ws.onmessage = e => { let m; try { m = JSON.parse(e.data); } catch { return; } handlers.message(m); };
      ws.onclose = e => {
        handlers.close && handlers.close(e);
        if (closedByUs || e.code === 4000) return;
        // Signed out (e.g. new QR codes were made)? BM.api sends the user to the sign-in page.
        if (e.code === 4001 || delay >= 4000) BM.api('/api/config').catch(() => {});
        setTimeout(go, delay); delay = Math.min(delay * 2, 15000);
      };
    }
    go();
    // Mobile browsers freeze sockets in the background; reconnect quickly on return.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && ws && ws.readyState > 1 && !closedByUs) { delay = 500; }
    });
    return api;
  },

  fmtTime(t) {
    const d = new Date(t);
    const pad = n => String(n).padStart(2, '0');
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  },

  toast(msg, ms = 3000) {
    let el = document.getElementById('toast');
    if (!el) { el = document.createElement('div'); el.id = 'toast'; document.body.appendChild(el); }
    el.textContent = msg; el.classList.add('show');
    clearTimeout(el._t); el._t = setTimeout(() => el.classList.remove('show'), ms);
  },

  $(sel, root = document) { return root.querySelector(sel); },
  $$(sel, root = document) { return [...root.querySelectorAll(sel)]; },

  /** Content rectangle of a <video> using object-fit: contain, relative to the element */
  videoContentRect(video) {
    const vw = video.videoWidth || 16, vh = video.videoHeight || 9;
    const ew = video.clientWidth, eh = video.clientHeight;
    const scale = Math.min(ew / vw, eh / vh);
    const w = vw * scale, h = vh * scale;
    return { x: (ew - w) / 2, y: (eh - h) / 2, w, h };
  },

  /** Draws a zone (normalised) and optional box on a canvas laid over a video */
  drawOverlay(canvas, video, zone, box, opts = {}) {
    const dpr = window.devicePixelRatio || 1;
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    if (canvas.width !== Math.round(cw * dpr)) { canvas.width = Math.round(cw * dpr); canvas.height = Math.round(ch * dpr); }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    const r = BM.videoContentRect(video);
    const map = z => [r.x + z.x * r.w, r.y + z.y * r.h, z.w * r.w, z.h * r.h];
    if (zone && !(zone.x === 0 && zone.y === 0 && zone.w === 1 && zone.h === 1)) {
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      const [zx, zy, zw, zh] = map(zone);
      ctx.beginPath(); ctx.rect(r.x, r.y, r.w, r.h); ctx.rect(zx, zy, zw, zh); ctx.fill('evenodd');
      ctx.strokeStyle = opts.zoneColor || '#7dd3fc'; ctx.lineWidth = 2; ctx.setLineDash([6, 4]);
      ctx.strokeRect(zx, zy, zw, zh); ctx.setLineDash([]);
    }
    if (box) {
      ctx.strokeStyle = '#fbbf24'; ctx.lineWidth = 2;
      ctx.strokeRect(...map(box));
    }
    if (opts.draft) {
      ctx.strokeStyle = '#a3e635'; ctx.lineWidth = 2;
      ctx.strokeRect(...map(opts.draft));
    }
  },

  /** Lets the user drag a rectangle on a canvas over a video. Calls done(zone) with normalised coords. */
  enableZoneDrawing(canvas, video, onDraft, done) {
    let start = null;
    const toNorm = e => {
      const b = canvas.getBoundingClientRect(), r = BM.videoContentRect(video);
      const x = (e.clientX - b.left - r.x) / r.w, y = (e.clientY - b.top - r.y) / r.h;
      return { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
    };
    const rect = (a, b) => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) });
    const down = e => { start = toNorm(e); canvas.setPointerCapture(e.pointerId); e.preventDefault(); };
    const move = e => { if (start) onDraft(rect(start, toNorm(e))); };
    const up = e => {
      if (!start) return;
      const z = rect(start, toNorm(e)); start = null;
      cleanup();
      done(z.w > 0.05 && z.h > 0.05 ? z : null);
    };
    function cleanup() {
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerup', up);
      canvas.classList.remove('drawing');
    }
    canvas.classList.add('drawing');
    canvas.addEventListener('pointerdown', down);
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', up);
    return cleanup;
  },

  youtubeId(url) {
    const m = String(url).match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/))([\w-]{11})/);
    return m ? m[1] : null;
  },
};
