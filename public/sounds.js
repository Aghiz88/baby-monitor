/*
 * Built-in soothing sounds generated with the Web Audio API (no files, no copyright):
 * white / pink / brown noise, rain, heartbeat, and two public-domain lullabies.
 */
'use strict';

const Sounds = (() => {
  let ctx = null, master = null, current = null;

  const LIST = [
    { id: 'white-noise', title: 'White noise' },
    { id: 'pink-noise', title: 'Pink noise' },
    { id: 'brown-noise', title: 'Brown noise (deep)' },
    { id: 'rain', title: 'Gentle rain' },
    { id: 'heartbeat', title: 'Heartbeat' },
    { id: 'twinkle', title: 'Lullaby: Twinkle Twinkle Little Star' },
    { id: 'brahms', title: 'Lullaby: Brahms Cradle Song' },
  ];

  function ensure() {
    if (!ctx) {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      master = ctx.createGain(); master.gain.value = 0.6; master.connect(ctx.destination);
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }

  function noiseBuffer(kind) {
    const len = ctx.sampleRate * 4, buf = ctx.createBuffer(1, len, ctx.sampleRate), d = buf.getChannelData(0);
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0, last = 0;
    for (let i = 0; i < len; i++) {
      const w = Math.random() * 2 - 1;
      if (kind === 'pink') {
        b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759; b2 = 0.969 * b2 + w * 0.153852;
        b3 = 0.8665 * b3 + w * 0.3104856; b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
        d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11; b6 = w * 0.115926;
      } else if (kind === 'brown') {
        last = (last + 0.02 * w) / 1.02; d[i] = last * 3.5;
      } else d[i] = w * 0.5;
    }
    return buf;
  }

  function playNoise(kind, filterFreq) {
    const src = ctx.createBufferSource(); src.buffer = noiseBuffer(kind); src.loop = true;
    let node = src;
    if (filterFreq) {
      const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = filterFreq;
      src.connect(f); node = f;
    }
    const g = ctx.createGain(); g.gain.value = 0; g.gain.linearRampToValueAtTime(1, ctx.currentTime + 2);
    node.connect(g); g.connect(master); src.start();
    return { stop() { g.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.5); setTimeout(() => src.stop(), 600); } };
  }

  function playRain() {
    const a = playNoise('pink', 2500);
    // random soft droplets
    let alive = true;
    (function drop() {
      if (!alive) return;
      const o = ctx.createOscillator(), g = ctx.createGain(), t = ctx.currentTime;
      o.frequency.value = 1500 + Math.random() * 2500; o.type = 'sine';
      g.gain.setValueAtTime(0.03, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
      o.connect(g); g.connect(master); o.start(t); o.stop(t + 0.06);
      setTimeout(drop, 40 + Math.random() * 200);
    })();
    return { stop() { alive = false; a.stop(); } };
  }

  function playHeartbeat() {
    let alive = true;
    function thump(t, vol) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine'; o.frequency.setValueAtTime(60, t); o.frequency.exponentialRampToValueAtTime(40, t + 0.15);
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
      o.connect(g); g.connect(master); o.start(t); o.stop(t + 0.25);
    }
    (function beat() {
      if (!alive) return;
      const t = ctx.currentTime + 0.05; thump(t, 0.9); thump(t + 0.28, 0.6);
      setTimeout(beat, 900);
    })();
    return { stop() { alive = false; } };
  }

  // Note helpers: 'C4' -> frequency
  const SEMI = { C: -9, D: -7, E: -5, F: -4, G: -2, A: 0, B: 2 };
  function freq(n) {
    const m = /^([A-G])(#?)(\d)$/.exec(n);
    return 440 * Math.pow(2, (SEMI[m[1]] + (m[2] ? 1 : 0) + (Number(m[3]) - 4) * 12) / 12);
  }
  const MELODIES = {
    // [note, beats]
    twinkle: 'C4 1,C4 1,G4 1,G4 1,A4 1,A4 1,G4 2,F4 1,F4 1,E4 1,E4 1,D4 1,D4 1,C4 2,G4 1,G4 1,F4 1,F4 1,E4 1,E4 1,D4 2,G4 1,G4 1,F4 1,F4 1,E4 1,E4 1,D4 2,C4 1,C4 1,G4 1,G4 1,A4 1,A4 1,G4 2,F4 1,F4 1,E4 1,E4 1,D4 1,D4 1,C4 2,R 2',
    brahms: 'E4 1,E4 1,G4 3,E4 1,E4 1,G4 3,E4 1,G4 1,C5 2,B4 2,A4 2,A4 1,G4 3,D4 1,E4 1,F4 2,D4 1,D4 1,E4 1,F4 3,D4 1,F4 1,B4 1,A4 1,G4 2,B4 2,C5 3,C4 1,C4 1,C5 4,A4 1,F4 1,G4 4,E4 1,C4 1,F4 2,G4 1,A4 1,G4 3,C4 1,C4 1,C5 4,A4 1,F4 1,G4 4,E4 1,C4 1,F4 1,E4 1,D4 1,C4 4,R 3',
  };

  function playMelody(name) {
    const notes = MELODIES[name].split(',').map(s => { const [n, b] = s.trim().split(' '); return [n, Number(b)]; });
    const beat = 0.55; let alive = true, timer = null;
    function note(f, t, dur) {
      // soft music-box tone: sine + quiet octave, plucked envelope
      [[1, 0.25], [2, 0.06]].forEach(([mul, vol]) => {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = 'sine'; o.frequency.value = f * mul;
        g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(vol, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + Math.max(0.6, dur * 1.3));
        o.connect(g); g.connect(master); o.start(t); o.stop(t + dur * 1.4 + 0.7);
      });
    }
    function loop() {
      if (!alive) return;
      let t = ctx.currentTime + 0.1;
      for (const [n, b] of notes) { if (n !== 'R') note(freq(n), t, b * beat); t += b * beat; }
      timer = setTimeout(loop, (t - ctx.currentTime) * 1000);
    }
    loop();
    return { stop() { alive = false; clearTimeout(timer); } };
  }

  function play(id) {
    ensure(); stop();
    const map = {
      'white-noise': () => playNoise('white', 6000), 'pink-noise': () => playNoise('pink'),
      'brown-noise': () => playNoise('brown'), rain: playRain, heartbeat: playHeartbeat,
      twinkle: () => playMelody('twinkle'), brahms: () => playMelody('brahms'),
    };
    if (!map[id]) return false;
    current = { id, h: map[id]() };
    return true;
  }
  function stop() { if (current) { current.h.stop(); current = null; } }
  function setVolume(v) { ensure(); master.gain.value = Math.max(0, Math.min(1, v)); }
  function pause() { if (ctx) ctx.suspend(); }
  function resume() { if (ctx) ctx.resume(); }

  return { LIST, play, stop, setVolume, pause, resume, unlock: ensure, get playing() { return current && current.id; } };
})();
