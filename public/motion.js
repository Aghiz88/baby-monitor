/*
 * Motion detection core (no DOM) - shared by the camera page and unit tests.
 * Works on small grayscale frames (e.g. 80x60) so it runs on old phones.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Motion = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** RGBA pixel buffer -> grayscale Uint8Array */
  function toGray(rgba, w, h) {
    const out = new Uint8Array(w * h);
    for (let i = 0, j = 0; i < out.length; i++, j += 4) {
      out[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
    }
    return out;
  }

  /** sensitivity 1..100 -> per-pixel threshold and fraction of zone that must change */
  function sensitivityParams(sensitivity) {
    const s = Math.min(100, Math.max(1, Number(sensitivity) || 50)) / 100;
    return {
      pixelThreshold: Math.round(60 - s * 45),           // 59 (low) .. 15 (high)
      triggerRatio: 0.08 * Math.pow(1 - s, 2) + 0.002,   // 8% (low) .. 0.2% (high)
    };
  }

  function zoneToPixels(zone, w, h) {
    const z = zone || { x: 0, y: 0, w: 1, h: 1 };
    const x0 = Math.max(0, Math.floor(z.x * w));
    const y0 = Math.max(0, Math.floor(z.y * h));
    const x1 = Math.min(w, Math.ceil((z.x + z.w) * w));
    const y1 = Math.min(h, Math.ceil((z.y + z.h) * h));
    return { x0, y0, x1: Math.max(x1, x0 + 1), y1: Math.max(y1, y0 + 1) };
  }

  /**
   * Compare two grayscale frames inside a zone.
   * Global brightness shifts (auto exposure, lamp switched on) are compensated
   * by removing the average difference before thresholding.
   * Returns { ratio, changed, total, box, diff } - box is the bounding box of
   * changed pixels in normalised 0..1 coordinates (or null).
   */
  function compare(prev, cur, w, h, zone, pixelThreshold) {
    const { x0, y0, x1, y1 } = zoneToPixels(zone, w, h);
    let sum = 0, total = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) { const i = y * w + x; sum += cur[i] - prev[i]; total++; }
    }
    const shift = total ? sum / total : 0;
    const diff = new Uint8Array(w * h);
    let changed = 0, bx0 = w, by0 = h, bx1 = -1, by1 = -1;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = y * w + x;
        const d = Math.abs(cur[i] - prev[i] - shift);
        if (d > pixelThreshold) {
          diff[i] = 1; changed++;
          if (x < bx0) bx0 = x; if (x > bx1) bx1 = x;
          if (y < by0) by0 = y; if (y > by1) by1 = y;
        }
      }
    }
    const box = changed ? { x: bx0 / w, y: by0 / h, w: (bx1 - bx0 + 1) / w, h: (by1 - by0 + 1) / h } : null;
    return { ratio: total ? changed / total : 0, changed, total, box, diff, shift };
  }

  /**
   * Tracks how much of a recent time window had motion.
   * "Awake" = motion in at least `ratio` of the samples over the last `windowSec`.
   */
  class ActivityTracker {
    constructor() { this.samples = []; }
    add(moving, t = Date.now()) {
      this.samples.push({ t, moving: !!moving });
      const cutoff = t - 10 * 60e3;
      while (this.samples.length && this.samples[0].t < cutoff) this.samples.shift();
    }
    activeRatio(windowSec, t = Date.now()) {
      const from = t - windowSec * 1000;
      let n = 0, m = 0;
      for (let i = this.samples.length - 1; i >= 0 && this.samples[i].t >= from; i--) {
        n++; if (this.samples[i].moving) m++;
      }
      return n ? m / n : 0;
    }
    /** seconds since the last moving sample (Infinity if none) */
    quietFor(t = Date.now()) {
      for (let i = this.samples.length - 1; i >= 0; i--) if (this.samples[i].moving) return (t - this.samples[i].t) / 1000;
      return Infinity;
    }
    reset() { this.samples = []; }
  }

  /** Accumulates where motion happens, to suggest a detection zone automatically. */
  class HeatMap {
    constructor(w, h) { this.w = w; this.h = h; this.counts = new Uint32Array(w * h); this.frames = 0; }
    add(diff) { for (let i = 0; i < diff.length; i++) this.counts[i] += diff[i]; this.frames++; }
    /** bounding box of the busiest area, padded; null if too little motion */
    zone(pad = 0.12, minSize = 0.25) {
      let max = 0;
      for (let i = 0; i < this.counts.length; i++) if (this.counts[i] > max) max = this.counts[i];
      if (max < 3) return null;
      const lim = max * 0.25;
      let x0 = this.w, y0 = this.h, x1 = -1, y1 = -1, hits = 0;
      for (let y = 0; y < this.h; y++) for (let x = 0; x < this.w; x++) {
        if (this.counts[y * this.w + x] >= lim) {
          hits++;
          if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        }
      }
      if (hits < 4) return null;
      return padZone({ x: x0 / this.w, y: y0 / this.h, w: (x1 - x0 + 1) / this.w, h: (y1 - y0 + 1) / this.h }, pad, minSize);
    }
  }

  /** grow a zone by `pad` on each side and to at least minSize, clamped to the frame */
  function padZone(z, pad = 0.1, minSize = 0.2) {
    let w = Math.max(z.w + pad * 2, minSize), h = Math.max(z.h + pad * 2, minSize);
    w = Math.min(w, 1); h = Math.min(h, 1);
    let x = z.x + z.w / 2 - w / 2, y = z.y + z.h / 2 - h / 2;
    x = Math.min(Math.max(0, x), 1 - w); y = Math.min(Math.max(0, y), 1 - h);
    const r = v => Math.round(v * 1000) / 1000;
    return { x: r(x), y: r(y), w: r(w), h: r(h) };
  }

  function validZone(z) {
    return !!z && [z.x, z.y, z.w, z.h].every(v => typeof v === 'number' && isFinite(v)) &&
      z.x >= 0 && z.y >= 0 && z.w > 0.02 && z.h > 0.02 && z.x + z.w <= 1.001 && z.y + z.h <= 1.001;
  }

  return { toGray, sensitivityParams, compare, ActivityTracker, HeatMap, padZone, validZone, zoneToPixels };
});
