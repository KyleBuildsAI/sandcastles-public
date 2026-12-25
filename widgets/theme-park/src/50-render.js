/* ---------- blitting ---------- */
var drawCount = 0;
function blit(name, wxp, wyp, alpha) {
  var at = atlas();
  var sp = at.map[name];
  if (!sp) return;
  var z = zoom();
  var sx = Math.round((wxp - CAM.x) * z - sp.ax);
  var sy = Math.round((wyp - CAM.y) * z - sp.ay);
  if (sx > viewW * DPR || sy > viewH * DPR || sx + sp.w < 0 || sy + sp.h < 0) return;
  if (alpha !== undefined) sg.globalAlpha = alpha;
  sg.drawImage(at.cv, sp.x, sp.y, sp.w, sp.h, sx, sy, sp.w, sp.h);
  if (alpha !== undefined) sg.globalAlpha = 1;
  drawCount++;
}

/* ---------- entity list (pooled, depth-sorted) ---------- */
var ENT = [];
for (var ei = 0; ei < 600; ei++) ENT.push({ d: 0, kind: 0, a: 0, b: 0, x: 0, y: 0 });
var entN = 0;
function pushEnt(kind, x, y, a, b, depth) {
  if (entN >= ENT.length) return;
  var e = ENT[entN++];
  e.kind = kind; e.x = x; e.y = y; e.a = a; e.b = b; e.d = depth;
}
function entCmp(p, q) { return p.d - q.d; }

/* ---------- particles + floaters (pooled) ---------- */
var PARTS = [];
for (var pi = 0; pi < 256; pi++) PARTS.push({ on: false, kind: "", x: 0, y: 0, vx: 0, vy: 0, life: 0, max: 0, c: 0 });
var particleCap = 256;
function addParticle(kind, x, y, c) {
  for (var i = 0; i < particleCap; i++) {
    if (!PARTS[i].on) {
      var p = PARTS[i];
      p.on = true; p.kind = kind; p.x = x; p.y = y; p.c = c || 0;
      p.vx = 0; p.vy = 0;
      if (kind === "dust") { p.life = p.max = 0.45; }
      else if (kind === "confetti") { p.life = p.max = 0.9; p.vx = rng() * 90 - 45; p.vy = -60 - rng() * 60; }
      else if (kind === "sparkle") { p.life = p.max = 0.5; p.vy = -16; }
      else if (kind === "smoke") { p.life = p.max = 1.6; p.vy = -14; p.vx = 3; }
      else if (kind === "heart") { p.life = p.max = 0.9; p.vy = -26; }
      else if (kind === "ghost") { p.life = p.max = 2.2; p.vy = -10; }
      else if (kind === "balloon") { p.life = p.max = 4; p.vy = -36; }
      else if (kind === "fw") { p.life = p.max = 0.9 + rng() * 0.4; p.vx = rng() * 160 - 80; p.vy = rng() * 160 - 80; }
      return;
    }
  }
}
function burstConfetti(x, y, n) {
  for (var i = 0; i < n; i++) addParticle("confetti", x, y - 10, rint(0, 5));
}
var ACCENTS = [PAL.raspberry, PAL.sunflower, PAL.sky, PAL.mint, PAL.grape, PAL.coral];
function drawParticles(dtv) {
  var z = zoom();
  for (var i = 0; i < PARTS.length; i++) {
    var p = PARTS[i];
    if (!p.on) continue;
    p.life -= dtv;
    if (p.life <= 0) { p.on = false; continue; }
    p.x += p.vx * dtv; p.y += p.vy * dtv;
    if (p.kind === "confetti" || p.kind === "fw") p.vy += 160 * dtv;
    var t = p.life / p.max;
    var sx = (p.x - CAM.x) * z, sy = (p.y - CAM.y) * z;
    sg.globalAlpha = Math.min(1, t * 2);
    if (p.kind === "dust") {
      sg.strokeStyle = PAL.cream; sg.lineWidth = 2;
      sg.beginPath(); sg.arc(sx, sy, (1 - t) * 16 * z + 3, 0, Math.PI * 2); sg.stroke();
    } else if (p.kind === "confetti") {
      sg.fillStyle = ACCENTS[p.c % 6];
      sg.fillRect(sx - 2, sy - 2, 4, 4);
    } else if (p.kind === "sparkle") {
      sg.fillStyle = PAL.sparkle;
      starPath(sg, sx, sy, 4, 1.6, 4); sg.fill();
    } else if (p.kind === "smoke") {
      sg.fillStyle = "#aab";
      sg.beginPath(); sg.arc(sx, sy, (1.2 - t) * 7 * z, 0, Math.PI * 2); sg.fill();
    } else if (p.kind === "heart") {
      sg.fillStyle = PAL.raspberry;
      sg.beginPath();
      sg.arc(sx - 2, sy - 2, 2.4, 0, Math.PI * 2); sg.arc(sx + 2, sy - 2, 2.4, 0, Math.PI * 2);
      sg.fill();
      sg.beginPath(); sg.moveTo(sx - 4.2, sy - 1); sg.lineTo(sx, sy + 4.4); sg.lineTo(sx + 4.2, sy - 1); sg.closePath(); sg.fill();
    } else if (p.kind === "ghost") {
      sg.fillStyle = "rgba(240,240,255,0.7)";
      sg.beginPath(); sg.arc(sx, sy, 6, Math.PI, 0);
      sg.lineTo(sx + 6, sy + 7); sg.lineTo(sx + 2, sy + 4); sg.lineTo(sx - 2, sy + 7); sg.lineTo(sx - 6, sy + 4);
      sg.closePath(); sg.fill();
      sg.fillStyle = PAL.outline;
      sg.fillRect(sx - 2.6, sy - 2, 1.6, 2.4); sg.fillRect(sx + 1, sy - 2, 1.6, 2.4);
    } else if (p.kind === "balloon") {
      blit("bal" + (p.c % 6), p.x, p.y);
    } else if (p.kind === "fw") {
      sg.fillStyle = ACCENTS[p.c % 6];
      sg.beginPath(); sg.arc(sx, sy, 2.2, 0, Math.PI * 2); sg.fill();
    }
    sg.globalAlpha = 1;
  }
}
var FLOATS = [];
for (var fi = 0; fi < 32; fi++) FLOATS.push({ on: false, x: 0, y: 0, t: 0, text: "", c: "" });
function addFloat(x, y, text, color) {
  for (var i = 0; i < FLOATS.length; i++) {
    if (!FLOATS[i].on) {
      var f = FLOATS[i];
      f.on = true; f.x = x; f.y = y; f.t = 0; f.text = text; f.c = color;
      return;
    }
  }
}
function drawFloats(dtv) {
  var z = zoom();
  sg.font = "bold " + Math.round(12 * Math.max(1, z)) + "px ui-sans-serif, sans-serif";
  sg.textAlign = "center";
  for (var i = 0; i < FLOATS.length; i++) {
    var f = FLOATS[i];
    if (!f.on) continue;
    f.t += dtv;
    if (f.t > 1.1) { f.on = false; continue; }
    var sx = (f.x - CAM.x) * z, sy = (f.y - CAM.y) * z - f.t * 34;
    sg.globalAlpha = Math.min(1, (1.1 - f.t) * 2);
    sg.fillStyle = "rgba(10,12,20,0.7)";
    sg.fillText(f.text, sx + 1, sy + 1);
    sg.fillStyle = f.c;
    sg.fillText(f.text, sx, sy);
    sg.globalAlpha = 1;
  }
}

/* ---------- fireworks (5-star finale) ---------- */
var FW = { active: false, t: 0 };
function startFireworks() { FW.active = true; FW.t = 20; }
function tickFireworks(dt) {
  if (!FW.active) return;
  FW.t -= dt;
  if (FW.t <= 0) { FW.active = false; return; }
  if (rng() < 0.12) {
    var x = wx(rint(8, 40), rint(8, 40)), y = wy(rint(8, 40), rint(8, 40)) - 160 - rng() * 80;
    var c = rint(0, 5);
    for (var i = 0; i < 16; i++) addParticle("fw", x, y, c);
    AU.firework(rng() * 0.2);
  }
}

/* ---------- shadow pass ---------- */
var shadowCv = document.createElement("canvas");
var shg = shadowCv.getContext("2d");
function drawShadows() {
  /* CSS-pixel offscreen (not DPR-scaled): shadows are soft blobs, the 2x
   * upscale on hi-DPI is invisible and the clear/composite area is 4x smaller */
  if (shadowCv.width !== viewW || shadowCv.height !== viewH) {
    shadowCv.width = viewW; shadowCv.height = viewH;
  }
  shg.setTransform(1, 0, 0, 1, 0, 0);
  shg.clearRect(0, 0, viewW, viewH);
  shg.fillStyle = "#26204b";
  var z = zoom();
  var m = 80; /* cull margin */
  /* buildings: skewed footprint blobs; guests/ducks: small ellipses */
  for (var s = 0; s < B.length; s++) {
    var b = B[s];
    if (!b) continue;
    var d = b.def;
    var ax = wx(b.gx + d.w - 1, b.gy + d.h - 1);
    var ay = wy(b.gx + d.w - 1, b.gy + d.h - 1) + TH;
    var cx = (ax - CAM.x) * z, cy = (ay - CAM.y - (d.w + d.h) * HH / 2) * z;
    if (cx < -m || cy < -m || cx > viewW + m || cy > viewH + m) continue;
    var rx = (d.w + d.h) * HW / 2 * 0.62 * z, ry = rx * 0.48;
    shg.save();
    shg.translate(cx + rx * 0.22, cy + ry * 0.3);
    shg.transform(1, 0.12, 0, 1, 0, 0);
    shg.beginPath(); shg.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2); shg.fill();
    shg.restore();
  }
  for (var i = 0; i < MAXG; i++) {
    var g = GUESTS[i];
    if (!g.active || g.st === ST_RIDE) continue;
    var gx2 = (g.dx - CAM.x) * z, gy2 = (g.dy - CAM.y) * z;
    if (gx2 < -m || gy2 < -m || gx2 > viewW + m || gy2 > viewH + m) continue;
    shg.beginPath(); shg.ellipse(gx2 + 1.4, gy2 + 1, 6 * z * 0.7, 3 * z * 0.7, 0, 0, Math.PI * 2); shg.fill();
  }
  for (var dk = 0; dk < DUCKS.length; dk++) {
    var du = DUCKS[dk];
    var dx2 = (du.fx - CAM.x) * z, dy2 = (du.fy - CAM.y) * z;
    if (dx2 < -m || dy2 < -m || dx2 > viewW + m || dy2 > viewH + m) continue;
    shg.beginPath();
    shg.ellipse(dx2, dy2 + 1, 5 * z * 0.7, 2.4 * z * 0.7, 0, 0, Math.PI * 2);
    shg.fill();
  }
  sg.globalAlpha = 0.35;
  sg.drawImage(shadowCv, 0, 0, viewW, viewH);
  sg.globalAlpha = 1;
}

/* ---------- bunting between nearby lamp posts ---------- */
var BUNTS = [];
function rebuildBunting() {
  BUNTS.length = 0;
  var lamps = [];
  for (var s = 0; s < B.length; s++) {
    if (B[s] && B[s].def.lamp) lamps.push(B[s]);
  }
  for (var i = 0; i < lamps.length; i++) {
    for (var j = i + 1; j < lamps.length; j++) {
      var a = lamps[i], b = lamps[j];
      var d = Math.abs(a.gx - b.gx) + Math.abs(a.gy - b.gy);
      if (d >= 1 && d <= 3) {
        BUNTS.push({
          x0: wx(a.gx, a.gy), y0: wy(a.gx, a.gy) + HH - 40,
          x1: wx(b.gx, b.gy), y1: wy(b.gx, b.gy) + HH - 40
        });
      }
    }
  }
}
function drawBunting(timeS) {
  if (BUNTS.length === 0) return;
  var z = zoom();
  for (var i = 0; i < BUNTS.length; i++) {
    var bn = BUNTS[i];
    var sway = Math.sin(timeS * 1.4 + i) * 2.4;
    var x0 = (bn.x0 - CAM.x) * z, y0 = (bn.y0 - CAM.y) * z;
    var x1 = (bn.x1 - CAM.x) * z, y1 = (bn.y1 - CAM.y) * z;
    var mx = (x0 + x1) / 2, my = (y0 + y1) / 2 + 14 * z + sway;
    sg.strokeStyle = PAL.cream; sg.lineWidth = 1;
    sg.beginPath(); sg.moveTo(x0, y0); sg.quadraticCurveTo(mx, my, x1, y1); sg.stroke();
    for (var f = 1; f <= 5; f++) {
      var t = f / 6;
      var qx = (1 - t) * (1 - t) * x0 + 2 * (1 - t) * t * mx + t * t * x1;
      var qy = (1 - t) * (1 - t) * y0 + 2 * (1 - t) * t * my + t * t * y1;
      sg.fillStyle = ACCENTS[(i + f) % 6];
      sg.beginPath();
      sg.moveTo(qx - 3 * z, qy); sg.lineTo(qx + 3 * z, qy); sg.lineTo(qx, qy + 6 * z + sway * 0.3);
      sg.closePath(); sg.fill();
    }
  }
}

/* ---------- main render ---------- */
var GHOST = { active: false, defIx: -1, gx: 0, gy: 0, ok: false, reason: "", lerpX: -1, lerpY: -1, shake: 0 };
var PATHPREV = { active: false, tiles: [], cost: 0 };
var frameMs = [];
var fpsAvg = 60, lastDraws = 0;
var debugOn = false;
function render(alpha, timeS, dtv) {
  var t0 = performance.now();
  drawCount = 0;
  var z = zoom();
  sg.setTransform(DPR, 0, 0, DPR, 0, 0);
  /* void backdrop + soft vignette toward the corners */
  sg.fillStyle = PAL.void1;
  sg.fillRect(0, 0, viewW, viewH);
  ensureChunks(CAM.zi);
  tickWater(timeS);
  /* ground chunks */
  var cache = chunkCache[CAM.zi];
  var s = ZSTEPS[CAM.zi];
  for (var ci = 0; ci < CHN * CHN; ci++) {
    var cx = ci % CHN, cy = Math.floor(ci / CHN);
    var o = chunkOrigin(cx, cy);
    var sx = Math.round((o.ox - CAM.x) * z);
    var sy = Math.round((o.oy - CAM.y) * z);
    var cw = Math.ceil(CHUNK_W * s), chh = Math.ceil(CHUNK_H * s);
    if (sx > viewW || sy > viewH || sx + cw < 0 || sy + chh < 0) continue;
    sg.drawImage(cache[ci], sx, sy);
    drawCount++;
  }
  /* interpolated guest draw positions (sim 30Hz -> 60fps smooth) */
  for (var gi2 = 0; gi2 < MAXG; gi2++) {
    var gg = GUESTS[gi2];
    if (!gg.active) continue;
    gg.dx = gg.pfx + (gg.fx - gg.pfx) * alpha;
    gg.dy = gg.pfy + (gg.fy - gg.pfy) * alpha;
  }
  drawShadows();
  /* collect entities */
  entN = 0;
  for (var s2 = 0; s2 < B.length; s2++) {
    var b = B[s2];
    if (!b) continue;
    var ax = wx(b.gx + b.def.w - 1, b.gy + b.def.h - 1);
    var ay = wy(b.gx + b.def.w - 1, b.gy + b.def.h - 1) + TH;
    pushEnt(1, ax, ay, s2, 0, ay);
  }
  for (var gi3 = 0; gi3 < MAXG; gi3++) {
    var g3 = GUESTS[gi3];
    if (!g3.active || g3.st === ST_RIDE) continue;
    pushEnt(2, g3.dx, g3.dy, gi3, 0, g3.dy);
  }
  for (var dk2 = 0; dk2 < DUCKS.length; dk2++) {
    pushEnt(3, DUCKS[dk2].fx, DUCKS[dk2].fy, dk2, 0, DUCKS[dk2].fy);
  }
  /* gate arch renders as an entity too */
  pushEnt(4, wx(GATE_GX, GATE_GY + 1), wy(GATE_GX, GATE_GY + 1) + TH, 0, 0, wy(GATE_GX, GATE_GY + 1) + TH);
  /* in-place sort of the pooled array (unused tail sinks via Infinity);
   * no per-frame allocation */
  for (var ti = entN; ti < ENT.length; ti++) ENT[ti].d = Infinity;
  ENT.sort(entCmp);
  for (var e2 = 0; e2 < entN; e2++) {
    var e = ENT[e2];
    if (e.kind === 1) drawBuilding(e.a, timeS);
    else if (e.kind === 2) drawGuest(e.a, timeS);
    else if (e.kind === 3) {
      var du2 = DUCKS[e.a];
      blit(du2.flip ? "duck1" : "duck0", du2.fx, du2.fy);
      if (du2.next >= 0 && Math.floor(timeS * 2) % 2 === 0) {
        sg.strokeStyle = PAL.foam; sg.lineWidth = 1; sg.globalAlpha = 0.5;
        sg.beginPath();
        sg.ellipse((du2.fx - CAM.x) * z, (du2.fy - CAM.y) * z, 8 * z, 3.4 * z, 0, 0, Math.PI * 2);
        sg.stroke(); sg.globalAlpha = 1;
      }
    } else if (e.kind === 4) {
      blit(ECON.goldGate ? "arch_gold" : "arch", e.x, e.y);
    }
  }
  drawBunting(timeS);
  drawGhost(timeS);
  drawParticles(dtv);
  drawFloats(dtv);
  /* perf bookkeeping + degradation governor */
  var ms = performance.now() - t0;
  frameMs.push(ms);
  if (frameMs.length > 120) frameMs.shift();
  lastDraws = drawCount;
  governor();
  if (debugOn) updateDebug(ms);
}
function drawBuilding(slot, timeS) {
  var b = B[slot];
  var d = b.def;
  var ax = wx(b.gx + d.w - 1, b.gy + d.h - 1);
  var ay = wy(b.gx + d.w - 1, b.gy + d.h - 1) + TH;
  var frame = b.frame;
  if (d.randFrame) frame = b.variant;
  if (d.animIdle) frame = Math.floor(timeS * 3) % d.frames;
  var name = d.frames > 1 ? d.spr + frame : d.spr;
  blit(name, ax, ay);
  /* code-driven sub-sprites */
  if (d.key === "droptower") {
    var off = 4;
    if (b.state === 1) {
      var t = b.carT;
      if (t < 0.55) off = 4 + (t / 0.55) * 84;
      else if (t < 0.65) off = 88;
      else if (t < 0.8) {
        var dt2 = (t - 0.65) / 0.15;
        off = 88 - 84 * (dt2 < 0.8 ? dt2 / 0.8 * dt2 / 0.8 : 1 - Math.sin((dt2 - 0.8) * 16) * 0.05);
        off = Math.max(4, off);
      } else off = 4;
    }
    blit("dropcar", ax, ay - 14 - off);
  }
  if (d.key === "mouse") {
    var pts = mousePoints();
    var ti = b.state === 1 ? (b.carT * pts.length * 2) % pts.length : 8;
    for (var c = 0; c < 2; c++) {
      var p = pts[Math.floor(ti - c * 3 + pts.length) % pts.length];
      blit("mouse_car", ax + p.x, ay + p.y + 3);
    }
  }
  /* closed sign */
  if (!b.open && (d.kind === "ride" || d.kind === "stall")) {
    var z2 = zoom();
    sg.fillStyle = "rgba(20,22,34,0.75)";
    var bx = (ax - CAM.x) * z2, by = (ay - CAM.y) * z2 - 20 * z2;
    sg.fillRect(bx - 24, by - 8, 48, 15);
    sg.fillStyle = PAL.danger;
    sg.font = "bold 9px ui-sans-serif, sans-serif"; sg.textAlign = "center";
    sg.fillText("CLOSED", bx, by + 3);
  }
}
function drawGuest(ix, timeS) {
  var g = GUESTS[ix];
  var name;
  if (g.role === 1) {
    name = g.st === ST_JSWEEP ? "jan_sweep" : "jan_" + g.facing + "_" + g.frame;
  } else if (g.st === ST_SIT) {
    name = "g" + g.variant + "_sit";
  } else {
    name = "g" + g.variant + "_" + g.facing + "_" + g.frame;
  }
  /* queue shuffle hop */
  var hopY = g.st === ST_QUEUE ? Math.abs(Math.sin(timeS * 2 + g.id)) * 2 : 0;
  blit(name, g.dx, g.dy - hopY);
  if (g.balloon >= 0) {
    blit("bal" + g.balloon, g.dx + 6, g.dy - 24 + Math.sin(timeS * 2.2 + g.id) * 1.6);
  }
  if (g.emoteT > 0) {
    blit("bub" + g.emote, g.dx, g.dy - 26, Math.min(1, g.emoteT * 3));
  }
}
/* ---------- ghost + path preview overlays ---------- */
function drawGhost(timeS) {
  var z = zoom();
  if (PATHPREV.active && PATHPREV.tiles.length > 0) {
    for (var i = 0; i < PATHPREV.tiles.length; i++) {
      var ti = PATHPREV.tiles[i];
      var gx = ti % N, gy = (ti / N) | 0;
      var cx = (wx(gx, gy) - CAM.x) * z, cy = (wy(gx, gy) - CAM.y) * z;
      sg.fillStyle = "rgba(233,203,157,0.5)";
      sg.beginPath();
      sg.moveTo(cx, cy); sg.lineTo(cx + HW * z, cy + HH * z); sg.lineTo(cx, cy + TH * z); sg.lineTo(cx - HW * z, cy + HH * z);
      sg.closePath(); sg.fill();
    }
    return;
  }
  if (!GHOST.active || GHOST.defIx < 0) return;
  var d = BD[GHOST.defIx];
  /* eased cursor: the ghost is carried, not snapped */
  var tx = wx(GHOST.gx + d.w - 1, GHOST.gy + d.h - 1);
  var ty = wy(GHOST.gx + d.w - 1, GHOST.gy + d.h - 1) + TH;
  if (GHOST.lerpX < 0) { GHOST.lerpX = tx; GHOST.lerpY = ty; }
  GHOST.lerpX += (tx - GHOST.lerpX) * 0.35;
  GHOST.lerpY += (ty - GHOST.lerpY) * 0.35;
  var shake = GHOST.shake > 0 ? Math.sin(timeS * 50) * 2 : 0;
  if (GHOST.shake > 0) GHOST.shake -= 0.05;
  /* footprint */
  var pulse = 0.5 + Math.sin(timeS * 5.2) * 0.2;
  for (var y = GHOST.gy; y < GHOST.gy + d.h; y++) {
    for (var x = GHOST.gx; x < GHOST.gx + d.w; x++) {
      if (!inB(x, y)) continue;
      var cx2 = (wx(x, y) - CAM.x) * z + shake, cy2 = (wy(x, y) - CAM.y) * z;
      sg.strokeStyle = GHOST.ok ? "rgba(255,255,255," + pulse + ")" : "rgba(255,107,122,0.9)";
      sg.lineWidth = 1.6;
      sg.beginPath();
      sg.moveTo(cx2, cy2); sg.lineTo(cx2 + HW * z, cy2 + HH * z); sg.lineTo(cx2, cy2 + TH * z); sg.lineTo(cx2 - HW * z, cy2 + HH * z);
      sg.closePath(); sg.stroke();
      if (!GHOST.ok) {
        sg.fillStyle = "rgba(255,107,122,0.18)";
        sg.fill();
      }
    }
  }
  var frameName = d.frames > 1 ? d.spr + "0" : d.spr;
  blit(frameName, GHOST.lerpX + shake / z, GHOST.lerpY, GHOST.ok ? 0.85 : 0.45);
}

/* ---------- degradation governor + debug ---------- */
var guestSoftCap = GUEST_CAP;
function governor() {
  if (frameMs.length < 120) return;
  var sum = 0;
  for (var i = 0; i < frameMs.length; i++) sum += frameMs[i];
  var avg = sum / frameMs.length;
  fpsAvg = 1000 / Math.max(avg, 1);
  if (avg > 15 && dprCap > 1) { dprCap = 1; applyCanvasState(); frameMs.length = 0; }
  else if (avg > 15 && particleCap > 96) { particleCap = 96; frameMs.length = 0; }
  else if (avg > 15 && guestSoftCap > 110) { guestSoftCap = 110; frameMs.length = 0; }
}
var debugEl = document.getElementById("tp-debug");
function updateDebug(ms) {
  debugEl.textContent =
    "fps " + fpsAvg.toFixed(0) + "  frame " + ms.toFixed(1) + "ms\n" +
    "draws " + lastDraws + "  guests " + guestCount() + "\n" +
    "staleFields " + staleFields.length + "  parts " + particleCap + "\n" +
    "seed " + rngState + "  zoom " + zoom();
}
window.addEventListener("keydown", function (e) {
  if (e.key === "`") {
    debugOn = !debugOn;
    debugEl.classList.toggle("tp-hidden", !debugOn);
  }
});
