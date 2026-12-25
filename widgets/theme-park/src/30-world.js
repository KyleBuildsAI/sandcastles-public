/* ---------- building catalog ---------- */
var BD = [
  { key: "carousel", name: "Carousel", kind: "ride", w: 2, h: 2, cost: 250, unlock: 0, spr: "carousel", frames: 6, cap: 8, fee: 3, cycle: 12, appeal: 30, upkeep: 8, aura: 1, auraR: 2 },
  { key: "teacup", name: "Whirl-a-Cup", kind: "ride", w: 2, h: 2, cost: 400, unlock: 0, spr: "teacup", frames: 4, cap: 6, fee: 4, cycle: 10, appeal: 40, upkeep: 10, aura: 1, auraR: 2 },
  { key: "swing", name: "Star Swinger", kind: "ride", w: 2, h: 2, cost: 500, unlock: 2, spr: "swing", frames: 8, cap: 8, fee: 5, cycle: 12, appeal: 55, upkeep: 14, aura: 1, auraR: 2 },
  { key: "ferris", name: "Grand Ferris Wheel", kind: "ride", w: 3, h: 3, cost: 600, unlock: 3, spr: "ferris", frames: 8, cap: 12, fee: 5, cycle: 20, appeal: 50, upkeep: 15, aura: 3, auraR: 4 },
  { key: "manor", name: "Spook Manor", kind: "ride", w: 3, h: 2, cost: 700, unlock: 3, spr: "manor", frames: 2, cap: 10, fee: 6, cycle: 18, appeal: 60, upkeep: 16, aura: 1, auraR: 2 },
  { key: "droptower", name: "Sky Plummet", kind: "ride", w: 1, h: 1, cost: 800, unlock: 4, spr: "droptower", frames: 1, cap: 4, fee: 6, cycle: 14, appeal: 65, upkeep: 18, aura: 1, auraR: 2 },
  { key: "mouse", name: "Wildflower Mouse", kind: "ride", w: 4, h: 4, cost: 1200, unlock: 4, spr: "mouse_track", frames: 1, cap: 8, fee: 8, cycle: 24, appeal: 80, upkeep: 25, aura: 2, auraR: 3 },
  { key: "scoops", name: "Scoops", kind: "stall", w: 1, h: 1, cost: 150, unlock: 0, spr: "stall_scoops", frames: 1, sell: { price: 3, need: "hunger", amount: 25, happy: 6, litter: 0.25 }, upkeep: 3 },
  { key: "grill", name: "Grill Works", kind: "stall", w: 1, h: 1, cost: 200, unlock: 2, spr: "stall_grill", frames: 1, sell: { price: 6, need: "hunger", amount: 60, happy: 4, litter: 0.2 }, upkeep: 4, smoke: true },
  { key: "lemon", name: "Fizzy Lemonade", kind: "stall", w: 1, h: 1, cost: 120, unlock: 0, spr: "stall_lemon", frames: 1, sell: { price: 2.5, need: "thirst", amount: 50, happy: 3, litter: 0.18 }, upkeep: 3 },
  { key: "balloonc", name: "Balloon Cart", kind: "stall", w: 1, h: 1, cost: 100, unlock: 0, spr: "stall_balloon", frames: 1, sell: { price: 2, need: "happy", amount: 10, happy: 10, litter: 0, balloon: true }, upkeep: 2 },
  { key: "restroom", name: "Restroom", kind: "stall", w: 1, h: 1, cost: 150, unlock: 0, spr: "stall_restroom", frames: 1, sell: { price: 0.5, need: "bladder", amount: 90, happy: 1, litter: 0 }, upkeep: 2 },
  { key: "oak", name: "Oak Tree", kind: "scenery", w: 1, h: 1, cost: 30, unlock: 0, spr: "oak", frames: 2, randFrame: true, aura: 2, auraR: 3 },
  { key: "pine", name: "Pine Tree", kind: "scenery", w: 1, h: 1, cost: 30, unlock: 0, spr: "pine", frames: 1, aura: 2, auraR: 3 },
  { key: "flower", name: "Flower Bed", kind: "scenery", w: 1, h: 1, cost: 15, unlock: 0, spr: "flower", frames: 2, randFrame: true, aura: 1, auraR: 2 },
  { key: "bench", name: "Bench", kind: "scenery", w: 1, h: 1, cost: 40, unlock: 0, spr: "bench", frames: 1, seat: 2 },
  { key: "bin", name: "Trash Bin", kind: "scenery", w: 1, h: 1, cost: 25, unlock: 0, spr: "bin", frames: 1, binR: 3 },
  { key: "lamp", name: "Lamp Post", kind: "scenery", w: 1, h: 1, cost: 20, unlock: 0, spr: "lamp", frames: 1, aura: 1, auraR: 2, lamp: true },
  { key: "fountain", name: "Fountain", kind: "scenery", w: 2, h: 2, cost: 200, unlock: 0, spr: "fountain", frames: 2, animIdle: true, aura: 4, auraR: 4 },
  { key: "topiary", name: "Swan Topiary", kind: "scenery", w: 1, h: 1, cost: 60, unlock: 0, spr: "topiary", frames: 1, aura: 3, auraR: 2 },
  { key: "flagpole", name: "Flag Pole", kind: "scenery", w: 1, h: 1, cost: 15, unlock: 0, spr: "flagpole", frames: 1, aura: 1, auraR: 2 }
];
var BD_IX = {};
BD.forEach(function (d, i) { BD_IX[d.key] = i; });

/* ---------- tile state (structure-of-arrays) ---------- */
var TERR_GRASS = 0, TERR_WATER = 1, TERR_PLAZA = 2;
var T = {
  terr: new Uint8Array(N * N),
  path: new Uint8Array(N * N),
  mask: new Uint8Array(N * N),
  occ: new Int16Array(N * N),     /* buildingIndex+1, 0 = empty */
  litter: new Uint8Array(N * N),
  beauty: new Int16Array(N * N)
};
function idx(gx, gy) { return gy * N + gx; }
function inB(gx, gy) { return gx >= 0 && gy >= 0 && gx < N && gy < N; }
function walkable(i) {
  return T.occ[i] === 0 && (T.path[i] === 1 || T.terr[i] === TERR_PLAZA);
}

/* buildings live in a plain array; removed entries are nulled and reused */
var B = [];

/* ---------- map generation ---------- */
var PLAZA_TILES = [];
function genMap() {
  for (var gy = 0; gy < N; gy++) {
    for (var gx = 0; gx < N; gx++) {
      T.terr[idx(gx, gy)] = TERR_GRASS;
    }
  }
  /* pond: organic blob touching the SE edge so it spills as the waterfall */
  for (var py = 28; py < 40; py++) {
    for (var px = 38; px < N; px++) {
      var dx = (px - 43) / 5.2, dy = (py - 33.5) / 4.4;
      if (dx * dx + dy * dy < 1 + (hash2(px, py) % 100) / 460) {
        T.terr[idx(px, py)] = TERR_WATER;
      }
    }
  }
  /* entrance plaza: 5 wide x 4 deep around the gate, pre-paved */
  for (var qy = GATE_GY - 1; qy <= GATE_GY + 2 && qy < N; qy++) {
    for (var qx = GATE_GX - 2; qx <= GATE_GX + 2; qx++) {
      var qi = idx(qx, qy);
      if (T.terr[qi] !== TERR_WATER) {
        T.terr[qi] = TERR_PLAZA;
        PLAZA_TILES.push(qi);
      }
    }
  }
}

/* ---------- path edit + autotile ---------- */
function recomputeMask(gx, gy) {
  if (!inB(gx, gy)) return;
  var i = idx(gx, gy);
  if (T.path[i] !== 1) { T.mask[i] = 0; return; }
  var m = 0;
  /* N = (gy-1), E = (gx+1), S = (gy+1), W = (gx-1); connect to path or plaza */
  if (inB(gx, gy - 1) && (T.path[idx(gx, gy - 1)] === 1 || T.terr[idx(gx, gy - 1)] === TERR_PLAZA)) m |= 1;
  if (inB(gx + 1, gy) && (T.path[idx(gx + 1, gy)] === 1 || T.terr[idx(gx + 1, gy)] === TERR_PLAZA)) m |= 2;
  if (inB(gx, gy + 1) && (T.path[idx(gx, gy + 1)] === 1 || T.terr[idx(gx, gy + 1)] === TERR_PLAZA)) m |= 4;
  if (inB(gx - 1, gy) && (T.path[idx(gx - 1, gy)] === 1 || T.terr[idx(gx - 1, gy)] === TERR_PLAZA)) m |= 8;
  T.mask[i] = m;
}
function setPath(gx, gy, on) {
  var i = idx(gx, gy);
  T.path[i] = on ? 1 : 0;
  recomputeMask(gx, gy);
  recomputeMask(gx, gy - 1); recomputeMask(gx + 1, gy);
  recomputeMask(gx, gy + 1); recomputeMask(gx - 1, gy);
  if (!on) T.litter[i] = 0;
  dirtyChunkAt(gx, gy); dirtyChunkAt(gx, gy - 1); dirtyChunkAt(gx + 1, gy);
  dirtyChunkAt(gx, gy + 1); dirtyChunkAt(gx - 1, gy);
  fieldsAllStale();
}

/* ---------- beauty aura stamping ---------- */
function stampAura(gx, gy, w, h, aura, auraR, sign) {
  if (!aura) return;
  var cx = gx + (w - 1) / 2, cy = gy + (h - 1) / 2;
  var R = auraR + Math.max(w, h);
  for (var y = Math.max(0, Math.floor(cy - R)); y <= Math.min(N - 1, Math.ceil(cy + R)); y++) {
    for (var x = Math.max(0, Math.floor(cx - R)); x <= Math.min(N - 1, Math.ceil(cx + R)); x++) {
      var d = Math.abs(x - cx) + Math.abs(y - cy);
      if (d <= R) T.beauty[idx(x, y)] += sign * aura;
    }
  }
}

/* ---------- placement ---------- */
function canPlace(defIx, gx, gy) {
  var d = BD[defIx];
  if (!inB(gx, gy) || !inB(gx + d.w - 1, gy + d.h - 1)) return "out of bounds";
  for (var y = gy; y < gy + d.h; y++) {
    for (var x = gx; x < gx + d.w; x++) {
      var i = idx(x, y);
      if (T.terr[i] !== TERR_GRASS) return "needs open grass";
      if (T.occ[i] !== 0) return "blocked";
      if (T.path[i] === 1) return "blocked by path";
    }
  }
  if (d.kind === "ride" || d.kind === "stall") {
    if (entranceFor(d, gx, gy) < 0) return "needs a path at its entrance";
  }
  return null;
}
/* entrance: the building's south corner tile must touch a walkable tile */
function entranceFor(d, gx, gy) {
  var ex = gx + d.w - 1, ey = gy + d.h - 1;
  var c = [[ex, ey + 1], [ex + 1, ey], [ex - d.w + 1, ey + 1], [ex + 1, ey - d.h + 1]];
  for (var k = 0; k < c.length; k++) {
    var nx = c[k][0], ny = c[k][1];
    if (inB(nx, ny) && walkable(idx(nx, ny))) return idx(nx, ny);
  }
  return -1;
}
function placeBuilding(defIx, gx, gy) {
  var d = BD[defIx];
  var slot = -1;
  for (var s = 0; s < B.length; s++) { if (B[s] === null) { slot = s; break; } }
  if (slot < 0) { slot = B.length; B.push(null); }
  var b = {
    def: d, defIx: defIx, gx: gx, gy: gy, open: true,
    state: 0, timer: 0, frame: 0,
    fee: d.fee || 0, earnedToday: 0, ridersToday: 0, lifetimeRiders: 0,
    riders: [], queue: [], entrance: -1,
    variant: d.randFrame ? rint(0, d.frames - 1) : 0,
    carT: 0, carPhase: 0
  };
  B[slot] = b;
  for (var y = gy; y < gy + d.h; y++) {
    for (var x = gx; x < gx + d.w; x++) {
      T.occ[idx(x, y)] = slot + 1;
    }
  }
  if (d.kind === "ride" || d.kind === "stall") b.entrance = entranceFor(d, gx, gy);
  stampAura(gx, gy, d.w, d.h, d.aura || 0, d.auraR || 0, 1);
  for (var cy2 = gy; cy2 < gy + d.h; cy2++) {
    for (var cx2 = gx; cx2 < gx + d.w; cx2++) dirtyChunkAt(cx2, cy2);
  }
  fieldsAllStale();
  registerPOIs();
  return slot;
}
function removeBuilding(slot) {
  var b = B[slot];
  if (!b) return 0;
  var d = b.def;
  /* release guests bound to this building: queueing guests would otherwise be
   * soft-locked (nothing ticks a dead building's queue) and hidden riders
   * would vanish forever */
  for (var q = 0; q < b.queue.length; q++) {
    var qg = GUESTS[b.queue[q]];
    if (qg && qg.active && qg.st === ST_QUEUE) { qg.st = ST_WALK; qg.target = -1; qg.timer = 0; }
  }
  b.queue.length = 0;
  for (var r = 0; r < b.riders.length; r++) {
    var rg = GUESTS[b.riders[r]];
    if (rg && rg.active && rg.st === ST_RIDE) {
      var spill = b.entrance >= 0 ? b.entrance : idx(b.gx, b.gy);
      rg.st = ST_WALK; rg.target = -1;
      rg.tile = spill; rg.next = -1; rg.p = 0;
      rg.fx = rg.pfx = tileCx(spill); rg.fy = rg.pfy = tileCy(spill);
    }
  }
  b.riders.length = 0;
  for (var y = b.gy; y < b.gy + d.h; y++) {
    for (var x = b.gx; x < b.gx + d.w; x++) {
      T.occ[idx(x, y)] = 0;
      dirtyChunkAt(x, y);
    }
  }
  stampAura(b.gx, b.gy, d.w, d.h, d.aura || 0, d.auraR || 0, -1);
  B[slot] = null;
  fieldsAllStale();
  registerPOIs();
  return Math.floor(d.cost / 2);
}
function buildingAt(gx, gy) {
  if (!inB(gx, gy)) return -1;
  var o = T.occ[idx(gx, gy)];
  return o === 0 ? -1 : o - 1;
}

/* ---------- ground chunks: 6x6 chunks of 8x8 tiles, cached per zoom ---------- */
var CH = 8, CHN = N / CH; /* 6 x 6 */
var chunkCache = {};       /* zoomIndex -> array of canvases */
var chunkDirtyZ = {};      /* zoomIndex -> Uint8Array dirty mask (per zoom, so an
                              edit does not rebuild every cached zoom in one frame) */
var chunkHasWater = new Uint8Array(CHN * CHN);
var waterFrame = 0;
function evictZoomCaches(keepA, keepB) {
  /* memory cap: only the active and previous zoom keep their chunk + atlas
   * caches; everything else rebuilds lazily on next use */
  for (var z in chunkCache) {
    var zn = +z;
    if (zn !== keepA && zn !== keepB) { delete chunkCache[z]; delete chunkDirtyZ[z]; }
  }
  for (var a in atlases) {
    var an = +a;
    if (an !== keepA && an !== keepB) delete atlases[a];
  }
}
function chunkOrigin(cx, cy) {
  /* world-px origin (top-left) of the chunk's bounding box */
  var x0 = cx * CH, y0 = cy * CH;
  return {
    ox: wx(x0, y0 + CH - 1) - HW,
    oy: wy(x0, y0)
  };
}
var CHUNK_W = CH * 2 * HW;            /* 512 */
var CHUNK_H = CH * 2 * HH + TH + 64;  /* tiles + cliff/waterfall apron */
function dirtyChunkAt(gx, gy) {
  if (!inB(gx, gy)) return;
  var ci = Math.floor(gy / CH) * CHN + Math.floor(gx / CH);
  for (var z in chunkDirtyZ) chunkDirtyZ[z][ci] = 1;
}
function allChunksDirty() {
  for (var z in chunkDirtyZ) chunkDirtyZ[z].fill(1);
}
function buildChunk(ci, zi) {
  var s = ZSTEPS[zi];
  var cx = ci % CHN, cy = Math.floor(ci / CHN);
  var o = chunkOrigin(cx, cy);
  if (!chunkCache[zi]) chunkCache[zi] = [];
  var cv = chunkCache[zi][ci];
  var w = Math.ceil(CHUNK_W * s), h = Math.ceil(CHUNK_H * s);
  if (!cv) { cv = document.createElement("canvas"); chunkCache[zi][ci] = cv; }
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  var g = cv.getContext("2d");
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, w, h);
  g.scale(s, s);
  g.translate(-o.ox, -o.oy);
  var hasWater = 0;
  /* tiles first; cliffs and waterfalls in a SECOND pass so a later row's
   * diamond can never overpaint the face below an earlier edge tile */
  for (var ty = cy * CH; ty < cy * CH + CH; ty++) {
    for (var tx = cx * CH; tx < cx * CH + CH; tx++) {
      var i = idx(tx, ty);
      var sx = wx(tx, ty), sy = wy(tx, ty);
      var terr = T.terr[i];
      if (terr === TERR_WATER) {
        var wmask = 0;
        if (!inB(tx, ty - 1) || T.terr[idx(tx, ty - 1)] === TERR_WATER) wmask |= 1;
        if (!inB(tx + 1, ty) || T.terr[idx(tx + 1, ty)] === TERR_WATER) wmask |= 2;
        if (!inB(tx, ty + 1) || T.terr[idx(tx, ty + 1)] === TERR_WATER) wmask |= 4;
        if (!inB(tx - 1, ty) || T.terr[idx(tx - 1, ty)] === TERR_WATER) wmask |= 8;
        drawWater(g, sx, sy, waterFrame, wmask);
        hasWater = 1;
      }
      else if (terr === TERR_PLAZA) drawPlaza(g, sx, sy);
      else drawGrass(g, sx, sy, (tx + ty) % 2 === 0);
      if (T.path[i] === 1) drawPath(g, sx, sy, T.mask[i]);
      if (T.litter[i] > 0) drawLitter(g, sx, sy, T.litter[i]);
    }
  }
  for (var ey = cy * CH; ey < cy * CH + CH; ey++) {
    for (var ex = cx * CH; ex < cx * CH + CH; ex++) {
      if (ey !== N - 1 && ex !== N - 1) continue;
      var i2 = idx(ex, ey);
      var sx2 = wx(ex, ey), sy2 = wy(ex, ey);
      if (ey === N - 1) {
        if (T.terr[i2] === TERR_WATER) drawWaterfall(g, sx2, sy2, 0, waterFrame);
        else drawCliff(g, sx2, sy2, 0);
      }
      if (ex === N - 1) {
        if (T.terr[i2] === TERR_WATER) drawWaterfall(g, sx2, sy2, 1, waterFrame);
        else drawCliff(g, sx2, sy2, 1);
      }
    }
  }
  chunkHasWater[ci] = hasWater;
  /* golden-hour grade baked into the ground: warm top-left, cool bottom-right */
  g.setTransform(1, 0, 0, 1, 0, 0);
  var grad = g.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, "rgba(255,210,140,0.07)");
  grad.addColorStop(1, "rgba(60,50,120,0.06)");
  g.globalCompositeOperation = "source-atop";
  g.fillStyle = grad;
  g.fillRect(0, 0, w, h);
  g.globalCompositeOperation = "source-over";
}
function drawWaterfall(g, sx, sy, side, frame) {
  /* self-contained: a sheet of falling water replaces the dirt face entirely */
  var d = 46;
  g.fillStyle = PAL.waterDeep;
  g.beginPath();
  if (side === 0) {
    g.moveTo(sx - HW, sy + HH); g.lineTo(sx, sy + TH);
    g.lineTo(sx, sy + TH + d); g.lineTo(sx - HW, sy + HH + d);
  } else {
    g.moveTo(sx + HW, sy + HH); g.lineTo(sx, sy + TH);
    g.lineTo(sx, sy + TH + d); g.lineTo(sx + HW, sy + HH + d);
  }
  g.closePath(); g.fill();
  g.fillStyle = PAL.water; g.globalAlpha = 0.6;
  g.fill();
  g.globalAlpha = 1;
  g.strokeStyle = PAL.foam; g.lineCap = "round"; g.globalAlpha = 0.8;
  for (var i = 0; i < 3; i++) {
    var t = (i + 0.5 + (frame ? 0.17 : 0)) / 3.2;
    var x0, y0;
    if (side === 0) { x0 = sx - HW + t * HW; y0 = sy + HH + t * HH; }
    else { x0 = sx + t * HW; y0 = sy + TH - t * HH; }
    g.lineWidth = 2.6 - i * 0.5;
    g.beginPath(); g.moveTo(x0, y0 + 1); g.lineTo(x0, y0 + d - 5 - ((i + frame) % 2) * 6); g.stroke();
  }
  g.globalAlpha = 0.55;
  g.fillStyle = PAL.foam;
  var mx = side === 0 ? sx - HW / 2 : sx + HW / 2;
  var my = side === 0 ? sy + HH + HH / 2 + d : sy + TH - HH / 2 + d;
  g.beginPath(); g.ellipse(mx, my - 2, 11, 4.4, 0, 0, Math.PI * 2); g.fill();
  g.globalAlpha = 1;
}
function ensureChunks(zi) {
  if (!chunkCache[zi]) {
    chunkCache[zi] = [];
    chunkDirtyZ[zi] = new Uint8Array(CHN * CHN);
    for (var i = 0; i < CHN * CHN; i++) buildChunk(i, zi);
    return;
  }
  /* rebuild only chunks dirty AT THE ACTIVE zoom; other cached zooms catch
   * up when they next become active (their masks stay set) */
  var mask = chunkDirtyZ[zi];
  for (var j = 0; j < CHN * CHN; j++) {
    if (mask[j]) { buildChunk(j, zi); mask[j] = 0; }
  }
}
function tickWater(nowS) {
  /* water shimmer + waterfall: mark water chunks every 600ms; the active
   * zoom rebuilds them on the next ensureChunks pass */
  if (nowS - tickWater.last < 0.6) return;
  tickWater.last = nowS;
  waterFrame = waterFrame ? 0 : 1;
  for (var i = 0; i < CHN * CHN; i++) {
    if (chunkHasWater[i]) {
      for (var z in chunkDirtyZ) chunkDirtyZ[z][i] = 1;
    }
  }
}
tickWater.last = 0;
