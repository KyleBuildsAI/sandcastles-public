/*
 * Sundrop Springs - a pocket isometric theme-park sim.
 * Single-file SandCastles Tier C widget. All art generated in code.
 * Engine notes: 48x48 grid, chunked ground cache, per-POI BFS distance
 * fields, fixed 30Hz sim with render interpolation, zero steady-state
 * allocation, one seeded PRNG. Runs in a null-origin sandboxed iframe:
 * no storage (export-code saves), no external assets, WebAudio-only sfx.
 */
(function () {
"use strict";

/* ---------- constants ---------- */
var N = 48;                       // grid is N x N tiles
var TW = 64, TH = 32;             // tile diamond at zoom 1
var HW = TW / 2, HH = TH / 2;
var SIM_DT = 1 / 30;              // fixed sim step (s)
var DAY_LEN = 90;                 // one park day in seconds
var GUEST_CAP = 150;
var ZSTEPS = [0.5, 0.75, 1, 1.5, 2];

/* gate / plaza anchor: the south-edge entrance */
var GATE_GX = 24, GATE_GY = 44;

/* ---------- palette (Sundrop Springs art bible) ---------- */
var PAL = {
  void1: "#161b28", void2: "#0e1119",
  grassA: "#76c45a", grassB: "#6cba50", grassLip: "#4f9140",
  cliffL: "#7a5138", cliffR: "#5d3c29", strata: "#8a6044",
  paver: "#e9cb9d", paverMid: "#dcb988", joint: "#caa674", curb: "#b3905f",
  water: "#3fb6c9", waterDeep: "#2b8da1", sparkle: "#c9f2f7", foam: "#effcff",
  woodL: "#b07845", woodD: "#7c5530",
  inkShadow: "rgba(38,30,75,0.35)",
  shadeTo: "#2d2a4a", rim: "#fff0c2",
  raspberry: "#e84f6a", sunflower: "#ffc94d", sky: "#4fc1e8",
  grape: "#9b6dd6", mint: "#58d6a3", coral: "#ff8a5c", cream: "#f6f1e3",
  outline: "#2d2440",
  money: "#7ce389", danger: "#ff6b7a", gold: "#ffc94d"
};
var SKINS = ["#f6d0a9", "#dba36e", "#aa7045", "#6f4a2f"];
var SHIRTS = ["#e8506b", "#ff8a5c", "#ffc94d", "#58d6a3", "#4fc1e8", "#5a78e0", "#9b6dd6", "#ef6f9d"];
var PANTS = ["#3a4060", "#6b5a4a"];

/* ---------- seeded PRNG (mulberry32) ---------- */
var rngState = (Math.floor(Date.now() % 2147483647) ^ 0x9e3779b9) >>> 0;
function setSeed(s) { rngState = s >>> 0; }
function rng() {
  rngState = (rngState + 0x6D2B79F5) >>> 0;
  var t = rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
function rint(lo, hi) { return lo + Math.floor(rng() * (hi - lo + 1)); }
/* deterministic per-(guest,tile) hash for crowd fan-out tie-breaking */
function hash2(a, b) {
  var h = (a * 374761393 + b * 668265263) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/* ---------- color math (atlas-bake-time only) ---------- */
function hexRgb(h) {
  var v = parseInt(h.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}
function rgbHex(r, g, b) {
  return "#" + ((1 << 24) | (Math.round(r) << 16) | (Math.round(g) << 8) | Math.round(b)).toString(16).slice(1);
}
function mix(a, b, t) {
  var A = hexRgb(a), B = hexRgb(b);
  return rgbHex(A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t, A[2] + (B[2] - A[2]) * t);
}
/* iso face shading: lerp toward cool indigo, never black */
function shTop(c) { return c; }
function shL(c) { return mix(c, PAL.shadeTo, 0.22); }
function shR(c) { return mix(c, PAL.shadeTo, 0.40); }
function lit(c) { return mix(c, PAL.rim, 0.25); }

/* ---------- safe storage (null origin: storage APIs throw) ---------- */
function safeStore() {
  try { var t = window.localStorage; t.getItem("x"); return t; } catch (e) { return null; }
}
var store = safeStore(); /* expected null in the widget sandbox */

/* ---------- audio: one lazily-created context, all synthesized ---------- */
var AU = (function () {
  var ctx = null, master = null, muted = false, ambOn = false;
  var crowdGain = null, lastCalliope = 0;
  function ensure() {
    if (ctx) { if (ctx.state === "suspended") ctx.resume(); return true; }
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return false;
      ctx = new AC();
      master = ctx.createGain();
      master.gain.value = 0.5;
      master.connect(ctx.destination);
      return true;
    } catch (e) { ctx = null; return false; }
  }
  function out() { return master; }
  function env(g, t0, a, peak, d) {
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(peak, t0 + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + a + d);
  }
  function tone(type, f0, f1, dur, peak, when) {
    if (!ctx || muted) return;
    var t0 = ctx.currentTime + (when || 0);
    var o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type; o.frequency.setValueAtTime(f0, t0);
    if (f1 && f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(f1, 1), t0 + dur);
    env(g, t0, 0.005, peak, dur);
    o.connect(g); g.connect(out());
    o.start(t0); o.stop(t0 + dur + 0.05);
  }
  function noise(dur, peak, fLow, fHigh, when) {
    if (!ctx || muted) return;
    var t0 = ctx.currentTime + (when || 0);
    var len = Math.max(1, Math.floor(ctx.sampleRate * dur));
    var buf = ctx.createBuffer(1, len, ctx.sampleRate);
    var d = buf.getChannelData(0);
    for (var i = 0; i < len; i++) d[i] = rng() * 2 - 1;
    var src = ctx.createBufferSource(); src.buffer = buf;
    var flt = ctx.createBiquadFilter();
    flt.type = "bandpass";
    flt.frequency.value = (fLow + fHigh) / 2;
    flt.Q.value = 0.7;
    var g = ctx.createGain();
    env(g, t0, 0.004, peak, dur);
    src.connect(flt); flt.connect(g); g.connect(out());
    src.start(t0); src.stop(t0 + dur + 0.05);
  }
  var PENTA = [261.6, 293.7, 329.6, 392.0, 440.0, 523.3, 587.3, 659.3, 784.0, 880.0];
  return {
    unlockByGesture: function () { ensure(); },
    /* mute at the master bus so the looping ambient beds silence too */
    setMuted: function (m) { muted = m; if (master) master.gain.value = m ? 0 : 0.5; },
    isMuted: function () { return muted; },
    ready: function () { return !!ctx; },
    tick: function () { tone("sine", 2000, 0, 0.02, 0.06); },
    thunk: function () { tone("sine", 90, 60, 0.12, 0.30); noise(0.035, 0.18, 300, 900); },
    coin: function () { tone("sine", 880, 0, 0.08, 0.10); tone("sine", 1320, 0, 0.08, 0.07, 0.012); },
    bwomp: function () { tone("square", 600, 200, 0.16, 0.12); noise(0.08, 0.10, 200, 600); },
    melody: function (step) { var f = PENTA[Math.min(step, PENTA.length - 1)]; tone("sine", f, 0, 0.07, 0.09); },
    chime: function () { tone("sine", 523.3, 0, 0.25, 0.10); tone("sine", 659.3, 0, 0.25, 0.08, 0.07); tone("sine", 784, 0, 0.3, 0.08, 0.14); },
    unlockArp: function () { [261.6, 329.6, 392, 523.3].forEach(function (f, i) { tone("triangle", f, 0, 0.22, 0.10, i * 0.09); }); },
    fanfare: function () { [392, 523.3, 659.3].forEach(function (f, i) { tone("sine", f * 1.002, 0, 0.18, 0.07, i * 0.07); tone("sine", f, 0, 0.18, 0.07, i * 0.07); }); },
    quack: function () { tone("square", 310, 190, 0.09, 0.12); },
    whooshDown: function () { noise(0.5, 0.16, 300, 1400); tone("sine", 600, 90, 0.5, 0.07); },
    pok: function () { noise(0.06, 0.16, 500, 1500); },
    firework: function (d) { noise(0.35, 0.2, 800, 3000, d || 0); tone("sine", 1200, 200, 0.5, 0.05, (d || 0) + 0.02); },
    calliopePhrase: function () {
      if (!ctx || muted) return;
      var t = ctx.currentTime;
      if (t - lastCalliope < 6) return;
      lastCalliope = t;
      var base = rint(0, 4);
      for (var i = 0; i < 5; i++) {
        var f = PENTA[(base + rint(0, 3)) % PENTA.length] / 2;
        tone("triangle", f * 1.004, 0, 0.22, 0.035, i * 0.18);
        tone("triangle", f, 0, 0.22, 0.035, i * 0.18);
      }
    },
    ambient: function (guestRatio) {
      if (!ctx || muted || ambOn === false && guestRatio < 0) return;
      if (!crowdGain) {
        /* brown-noise breeze + crowd murmur bed, built once */
        var len = ctx.sampleRate * 2;
        var buf = ctx.createBuffer(1, len, ctx.sampleRate);
        var d = buf.getChannelData(0), last = 0;
        for (var i = 0; i < len; i++) {
          var w = rng() * 2 - 1;
          last = (last + 0.02 * w) / 1.02;
          d[i] = last * 3.5;
        }
        var src = ctx.createBufferSource();
        src.buffer = buf; src.loop = true;
        var lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.frequency.value = 320;
        var g = ctx.createGain(); g.gain.value = 0.025;
        src.connect(lp); lp.connect(g); g.connect(out());
        src.start();
        var src2 = ctx.createBufferSource();
        src2.buffer = buf; src2.loop = true; src2.playbackRate.value = 1.7;
        var bp = ctx.createBiquadFilter(); bp.type = "bandpass"; bp.frequency.value = 900; bp.Q.value = 0.5;
        crowdGain = ctx.createGain(); crowdGain.gain.value = 0;
        src2.connect(bp); bp.connect(crowdGain); crowdGain.connect(out());
        src2.start();
        ambOn = true;
      }
      crowdGain.gain.value = Math.min(0.05, 0.05 * guestRatio);
    },
    suspend: function () { if (ctx && ctx.state === "running") ctx.suspend(); },
    resume: function () { if (ctx && ctx.state === "suspended") ctx.resume(); }
  };
})();

/* ---------- canvas + camera ---------- */
var stage = document.getElementById("tp-canvas");
var sg = stage.getContext("2d");
var viewW = 2, viewH = 2, DPR = 1;
var dprCap = 2; /* the degradation governor lowers this under sustained load */
var CAM = { x: 0, y: -200, zi: 2, vx: 0, vy: 0 };
function zoom() { return ZSTEPS[CAM.zi]; }

/* canvas backing-store resize resets ALL context flags; one shared
 * function is the only place that sizes or re-flags a context. */
function applyCanvasState() {
  DPR = Math.min(dprCap, window.devicePixelRatio || 1);
  var r = stage.parentNode.getBoundingClientRect();
  viewW = Math.max(2, Math.round(r.width));
  viewH = Math.max(2, Math.round(r.height));
  stage.width = Math.round(viewW * DPR);
  stage.height = Math.round(viewH * DPR);
  sg.imageSmoothingEnabled = false;
}
applyCanvasState();
if (window.ResizeObserver) {
  new ResizeObserver(function () { applyCanvasState(); }).observe(stage.parentNode);
} else {
  window.addEventListener("resize", applyCanvasState);
}

/* world(grid) -> world-pixels (zoom 1 space) */
function wx(gx, gy) { return (gx - gy) * HW; }
function wy(gx, gy) { return (gx + gy) * HH; }
/* screen px -> fractional grid coords */
function screenToGrid(px, py, outArr) {
  var z = zoom();
  var sx = px / z + CAM.x, sy = py / z + CAM.y;
  outArr[0] = (sx / HW + sy / HH) / 2;
  outArr[1] = (sy / HH - sx / HW) / 2;
}
function centerCamOn(gx, gy) {
  var z = zoom();
  CAM.x = wx(gx, gy) - viewW / z / 2;
  CAM.y = wy(gx, gy) - viewH / z / 2;
}
function clampCam() {
  var z = zoom(), m = 120;
  var minX = wx(0, N - 1) - m, maxX = wx(N - 1, 0) + m - viewW / z;
  var minY = -m - 140, maxY = wy(N - 1, N - 1) + m - viewH / z;
  if (maxX < minX) { var cx = (minX + maxX) / 2; minX = cx; maxX = cx; }
  if (maxY < minY) { var cy = (minY + maxY) / 2; minY = cy; maxY = cy; }
  if (CAM.x < minX) { CAM.x = minX; CAM.vx = 0; }
  if (CAM.x > maxX) { CAM.x = maxX; CAM.vx = 0; }
  if (CAM.y < minY) { CAM.y = minY; CAM.vy = 0; }
  if (CAM.y > maxY) { CAM.y = maxY; CAM.vy = 0; }
}
function setZoomStep(zi, px, py) {
  zi = Math.max(0, Math.min(ZSTEPS.length - 1, zi));
  if (zi === CAM.zi) return;
  var z0 = zoom();
  var sx = px / z0 + CAM.x, sy = py / z0 + CAM.y;
  var prev = CAM.zi;
  CAM.zi = zi;
  var z1 = zoom();
  CAM.x = sx - px / z1;
  CAM.y = sy - py / z1;
  clampCam();
  evictZoomCaches(zi, prev);
}

/* ---------- input: mouse + touch, tool hooks assigned by UI ---------- */
var Input = {
  hover: { px: -1, py: -1, gx: -1, gy: -1, valid: false },
  onTap: null, onPaint: null, onPaintEnd: null, onHoverTile: null,
  panning: false
};
var ptrDown = false, ptrButton = 0, downPx = 0, downPy = 0, moved = false;
var lastPx = 0, lastPy = 0, paintMode = false;
var pinchD = 0, pinching = false;
var gridScratch = [0, 0];

function localXY(e, o) {
  var r = stage.getBoundingClientRect();
  o.x = e.clientX - r.left; o.y = e.clientY - r.top;
}
var ptA = { x: 0, y: 0 };

function updateHover(px, py) {
  Input.hover.px = px; Input.hover.py = py;
  screenToGrid(px, py, gridScratch);
  Input.hover.gx = Math.floor(gridScratch[0]);
  Input.hover.gy = Math.floor(gridScratch[1]);
  if (Input.onHoverTile) Input.onHoverTile(Input.hover.gx, Input.hover.gy, px, py);
}

stage.addEventListener("pointerdown", function (e) {
  AU.unlockByGesture();
  stage.setPointerCapture(e.pointerId);
  localXY(e, ptA);
  ptrDown = true; ptrButton = e.button; moved = false;
  downPx = lastPx = ptA.x; downPy = lastPy = ptA.y;
  CAM.vx = 0; CAM.vy = 0;
  paintMode = false;
  if (Input.onPaint && ptrButton === 0 && !Input.panning) {
    updateHover(ptA.x, ptA.y);
    paintMode = Input.onPaint(Input.hover.gx, Input.hover.gy, true) === true;
  }
});
stage.addEventListener("pointermove", function (e) {
  localXY(e, ptA);
  var px = ptA.x, py = ptA.y;
  updateHover(px, py);
  if (!ptrDown) return;
  var dx = px - lastPx, dy = py - lastPy;
  if (Math.abs(px - downPx) + Math.abs(py - downPy) > 6) moved = true;
  if (paintMode && Input.onPaint) {
    Input.onPaint(Input.hover.gx, Input.hover.gy, false);
  } else if (ptrButton === 1 || ptrButton === 2 || Input.panning || (moved && ptrButton === 0)) {
    var z = zoom();
    CAM.x -= dx / z; CAM.y -= dy / z;
    CAM.vx = -dx / z; CAM.vy = -dy / z;
    clampCam();
  }
  lastPx = px; lastPy = py;
});
stage.addEventListener("pointerup", function (e) {
  if (!ptrDown) return;
  ptrDown = false;
  localXY(e, ptA);
  if (paintMode) {
    paintMode = false;
    if (Input.onPaintEnd) Input.onPaintEnd();
  } else if (!moved && Input.onTap && e.button === 0) {
    updateHover(ptA.x, ptA.y);
    Input.onTap(Input.hover.gx, Input.hover.gy, ptA.x, ptA.y);
  }
});
stage.addEventListener("pointercancel", function () { ptrDown = false; paintMode = false; });
stage.addEventListener("contextmenu", function (e) { e.preventDefault(); });
stage.addEventListener("wheel", function (e) {
  e.preventDefault();
  localXY(e, ptA);
  setZoomStep(CAM.zi + (e.deltaY < 0 ? 1 : -1), ptA.x, ptA.y);
}, { passive: false });

/* touch pinch (pointer events give us multi-touch via a tiny tracker) */
var touches = {};
stage.addEventListener("touchstart", function (e) {
  if (e.touches.length === 2) { pinching = true; paintMode = false; pinchD = tDist(e); }
}, { passive: true });
stage.addEventListener("touchmove", function (e) {
  if (pinching && e.touches.length === 2) {
    var d = tDist(e);
    if (Math.abs(d - pinchD) > 40) {
      var r = stage.getBoundingClientRect();
      var cx = (e.touches[0].clientX + e.touches[1].clientX) / 2 - r.left;
      var cy = (e.touches[0].clientY + e.touches[1].clientY) / 2 - r.top;
      setZoomStep(CAM.zi + (d > pinchD ? 1 : -1), cx, cy);
      pinchD = d;
    }
  }
}, { passive: true });
stage.addEventListener("touchend", function (e) { if (e.touches.length < 2) pinching = false; }, { passive: true });
function tDist(e) {
  var dx = e.touches[0].clientX - e.touches[1].clientX;
  var dy = e.touches[0].clientY - e.touches[1].clientY;
  return Math.sqrt(dx * dx + dy * dy);
}

/* camera inertia, ticked from the render loop */
function camInertia() {
  if (ptrDown || (Math.abs(CAM.vx) < 0.05 && Math.abs(CAM.vy) < 0.05)) return;
  CAM.x += CAM.vx; CAM.y += CAM.vy;
  CAM.vx *= 0.92; CAM.vy *= 0.92;
  clampCam();
}
