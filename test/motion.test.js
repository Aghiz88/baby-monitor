'use strict';
const test = require('node:test');
const assert = require('node:assert');
const M = require('../public/motion.js');

const W = 80, H = 60;
function frame(fill = 100) { return new Uint8Array(W * H).fill(fill); }
function square(f, x, y, size, v) {
  for (let j = y; j < y + size; j++) for (let i = x; i < x + size; i++) f[j * W + i] = v;
  return f;
}
const FULL = { x: 0, y: 0, w: 1, h: 1 };

test('no change gives zero ratio', () => {
  const r = M.compare(frame(), frame(), W, H, FULL, 25);
  assert.strictEqual(r.changed, 0);
  assert.strictEqual(r.box, null);
});

test('global brightness change is ignored', () => {
  const r = M.compare(frame(100), frame(160), W, H, FULL, 25);
  assert.strictEqual(r.changed, 0);
});

test('moving object is detected with a bounding box', () => {
  const a = square(frame(), 10, 10, 10, 200);
  const b = square(frame(), 14, 10, 10, 200);
  const r = M.compare(a, b, W, H, FULL, 25);
  assert.ok(r.ratio > 0.005, 'ratio ' + r.ratio);
  assert.ok(r.box.x >= 10 / W && r.box.x <= 11 / W);
});

test('motion outside the zone is ignored', () => {
  const a = square(frame(), 5, 5, 8, 220);
  const b = square(frame(), 9, 5, 8, 220);
  const zone = { x: 0.5, y: 0.5, w: 0.5, h: 0.5 };
  assert.strictEqual(M.compare(a, b, W, H, zone, 25).changed, 0);
});

test('sensitivity maps monotonically', () => {
  const lo = M.sensitivityParams(10), hi = M.sensitivityParams(90);
  assert.ok(hi.pixelThreshold < lo.pixelThreshold);
  assert.ok(hi.triggerRatio < lo.triggerRatio);
});

test('activity tracker computes awake ratio', () => {
  const t = new M.ActivityTracker();
  const now = 1_000_000;
  for (let i = 0; i < 20; i++) t.add(i % 2 === 0, now - (20 - i) * 1000);
  assert.ok(Math.abs(t.activeRatio(30, now) - 0.5) < 0.01);
  assert.strictEqual(t.activeRatio(30, now + 120000), 0);
});

test('heat map suggests a zone around repeated motion', () => {
  const hm = new M.HeatMap(W, H);
  for (let k = 0; k < 10; k++) {
    const a = square(frame(), 40, 30, 6, 230), b = square(frame(), 42 + (k % 2), 31, 6, 230);
    hm.add(M.compare(a, b, W, H, FULL, 25).diff);
  }
  const z = hm.zone();
  assert.ok(M.validZone(z), JSON.stringify(z));
  assert.ok(z.x < 40 / W && z.x + z.w > 48 / W);
});

test('padZone clamps to the frame', () => {
  const z = M.padZone({ x: 0.9, y: 0.9, w: 0.1, h: 0.1 }, 0.1, 0.3);
  assert.ok(z.x + z.w <= 1 && z.y + z.h <= 1);
  assert.ok(z.w >= 0.3);
});
