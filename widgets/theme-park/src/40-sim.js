/* ---------- economy / park state ---------- */
var ECON = {
  cash: 2000, day: 1, dayT: 0, entryFee: 3, feeHinted: false,
  rating: 0.2, cleanliness: 1, variety: 0,
  incomeToday: 0, expenseToday: 0,
  maxStars: 0, goldGate: false,
  janitors: 0, totalGuests: 0, speed: 1, paused: false
};
function earn(amount, wxp, wyp, label) {
  ECON.cash += amount; ECON.incomeToday += amount;
  if (wxp !== undefined) addFloat(wxp, wyp, "+$" + (Math.round(amount * 10) / 10), PAL.money);
  AU.coin();
}
function spend(amount) {
  ECON.cash -= amount; ECON.expenseToday += amount;
}
function canAfford(amount) { return ECON.cash - amount > -200; }

/* ---------- POIs + per-POI BFS distance fields ---------- */
var INF16 = 0xFFFF;
var POIS = [];
var GATE_POI = 0;
var staleFields = [];
var bfsQ = new Int32Array(N * N);
var fieldPool = [];
function makePOI(kind, tileIdx, slot) {
  /* fields are pooled: registerPOIs runs on every build/bulldoze edit and
   * would otherwise churn ~185KB of typed arrays per call */
  return { kind: kind, tile: tileIdx, slot: slot, field: fieldPool.pop() || new Uint16Array(N * N), stale: true };
}
function registerPOIs() {
  for (var fp = 0; fp < POIS.length; fp++) fieldPool.push(POIS[fp].field);
  POIS.length = 0;
  POIS.push(makePOI("gate", idx(GATE_GX, GATE_GY), -1));
  for (var s = 0; s < B.length; s++) {
    var b = B[s];
    if (!b) continue;
    if (b.def.kind === "ride" || b.def.kind === "stall") {
      /* re-resolve: the path at the entrance may have been bulldozed (or
       * rebuilt) since placement; a stale entrance livelocks guests */
      b.entrance = entranceFor(b.def, b.gx, b.gy);
      if (b.entrance >= 0) POIS.push(makePOI(b.def.kind, b.entrance, s));
    }
    if (b.def.seat) POIS.push(makePOI("bench", entranceFor(b.def, b.gx, b.gy), s));
  }
  fieldsAllStale();
  /* POIS indices just shifted: any guest holding a raw index would silently
   * retarget whatever POI now sits at that index. Re-decide instead. */
  for (var gi2 = 0; gi2 < MAXG; gi2++) {
    var g2 = GUESTS[gi2];
    if (g2.active && g2.role === 0 && g2.st === ST_GOTO) { g2.st = ST_WALK; g2.target = -1; }
  }
}
function fieldsAllStale() {
  staleFields.length = 0;
  for (var i = 0; i < POIS.length; i++) { POIS[i].stale = true; staleFields.push(i); }
}
function rebuildField(p) {
  var f = p.field;
  f.fill(INF16);
  /* re-resolve a moved entrance */
  if (p.slot >= 0 && B[p.slot]) p.tile = B[p.slot].entrance >= 0 ? B[p.slot].entrance : p.tile;
  /* an unwalkable seed would still spread and lure guests to a dead end */
  if (p.tile < 0 || !walkable(p.tile)) { p.stale = false; return; }
  var head = 0, tail = 0;
  f[p.tile] = 0; bfsQ[tail++] = p.tile;
  while (head < tail) {
    var i = bfsQ[head++];
    var d = f[i] + 1;
    var gx = i % N, gy = (i / N) | 0;
    if (gy > 0 && walkable(i - N) && f[i - N] === INF16) { f[i - N] = d; bfsQ[tail++] = i - N; }
    if (gx < N - 1 && walkable(i + 1) && f[i + 1] === INF16) { f[i + 1] = d; bfsQ[tail++] = i + 1; }
    if (gy < N - 1 && walkable(i + N) && f[i + N] === INF16) { f[i + N] = d; bfsQ[tail++] = i + N; }
    if (gx > 0 && walkable(i - 1) && f[i - 1] === INF16) { f[i - 1] = d; bfsQ[tail++] = i - 1; }
  }
  p.stale = false;
}
function rebuildFieldsBudget() {
  var n = 0;
  while (staleFields.length > 0 && n < 2) {
    var ix = staleFields.shift();
    if (POIS[ix] && POIS[ix].stale) { rebuildField(POIS[ix]); n++; }
  }
}

/* ---------- guest pool ---------- */
var MAXG = 200;
var GUESTS = [];
var freeG = [];
var NAMES = ["Mia", "Leo", "Zoe", "Kai", "Ava", "Eli", "Ivy", "Max", "Lia", "Sam", "Nora", "Finn", "Ruby", "Owen", "Luna", "Jude", "Isla", "Theo", "Emmy", "Reza", "Tess", "Niko", "Wren", "Ash", "Pia", "Gus", "Mara", "Cole", "Suki", "Remy"];
for (var gi = 0; gi < MAXG; gi++) {
  GUESTS.push({
    id: gi, active: false, role: 0, name: "",
    st: 0, tile: 0, next: -1, p: 0, lat: 0, speed: 1.6,
    fx: 0, fy: 0, pfx: 0, pfy: 0, facing: 1, frame: 0, walked: 0,
    variant: 0, money: 0, hunger: 80, thirst: 80, bladder: 90, fun: 60,
    happy: 70, patience: 60, target: -1, queuedAt: -1, timer: 0,
    balloon: -1, emote: -1, emoteT: 0, litterCd: 0, seenDays: 0,
    eatDef: -1, log: [], janPath: null, janStep: 0, janTarget: -1
  });
  freeG.push(MAXG - 1 - gi);
}
/* guest states */
var ST_WALK = 1, ST_GOTO = 2, ST_QUEUE = 3, ST_RIDE = 4, ST_BUY = 5, ST_EAT = 6,
    ST_SIT = 7, ST_LEAVE = 8, ST_JIDLE = 10, ST_JWALK = 11, ST_JSWEEP = 12;

function tileCx(i) { return wx(i % N, (i / N) | 0); }
function tileCy(i) { return wy(i % N, (i / N) | 0) + HH; }
function guestCount() {
  var n = 0;
  for (var i = 0; i < MAXG; i++) { if (GUESTS[i].active && GUESTS[i].role === 0) n++; }
  return n;
}
function logHappy(g, cause, delta) {
  g.happy = Math.max(0, Math.min(100, g.happy + delta));
  g.log.push({ c: cause, d: delta });
  if (g.log.length > 5) g.log.shift();
}
function setEmote(g, icon) { g.emote = icon; g.emoteT = 2.4; }

function spawnGuest(role) {
  if (freeG.length === 0) return null;
  var g = GUESTS[freeG.pop()];
  g.active = true; g.role = role || 0;
  g.name = NAMES[rint(0, NAMES.length - 1)];
  g.st = role ? ST_JIDLE : ST_WALK;
  g.tile = idx(GATE_GX, GATE_GY);
  g.next = -1; g.p = 0;
  g.lat = (rng() * 6 - 3);
  g.speed = 1.6 * (0.8 + rng() * 0.4);
  g.fx = g.pfx = tileCx(g.tile); g.fy = g.pfy = tileCy(g.tile);
  g.variant = rint(0, 11);
  g.money = 20 + rng() * 40;
  g.hunger = 60 + rng() * 30; g.thirst = 60 + rng() * 30;
  g.bladder = 70 + rng() * 30; g.fun = 40 + rng() * 30;
  /* reputation lifts arrival mood, so a 5-star park's average is reachable */
  g.happy = 55 + 30 * Math.min(1, ECON.rating);
  g.patience = 40 + rng() * 40;
  g.glowCd = 0;
  g.target = -1; g.timer = 0; g.balloon = -1; g.emote = -1;
  g.litterCd = 0; g.eatDef = -1; g.log.length = 0;
  g.janPath = null; g.janTarget = -1;
  return g;
}
function despawnGuest(g) {
  if (g.balloon >= 0 && rng() < 0.02) addParticle("balloon", g.fx, g.fy - 18, g.balloon);
  g.active = false;
  freeG.push(g.id);
}

/* ---------- guest decisions (1Hz staggered) ---------- */
function needUrgency(g) {
  /* returns [need key, value] of the lowest need */
  var best = "fun", bv = g.fun;
  if (g.hunger < bv) { best = "hunger"; bv = g.hunger; }
  if (g.thirst < bv) { best = "thirst"; bv = g.thirst; }
  if (g.bladder < bv) { best = "bladder"; bv = g.bladder; }
  return [best, bv];
}
function decideGuest(g) {
  if (g.st !== ST_WALK) return;
  /* leave? */
  if (g.happy < 15 || g.money < 2) {
    g.st = ST_LEAVE; g.target = GATE_POI;
    if (g.happy < 15) setEmote(g, 4);
    return;
  }
  var nu = needUrgency(g);
  if (nu[1] >= 40) {
    /* content: maybe sit on a bench near scenery */
    if (rng() < 0.1) {
      var bp = bestPOI(g, "bench", null);
      if (bp >= 0) { g.st = ST_GOTO; g.target = bp; return; }
    }
    return; /* keep wandering */
  }
  var kind = nu[0] === "fun" ? "ride" : "stall";
  var sellNeed = nu[0] === "fun" ? null : nu[0];
  var p = bestPOI(g, kind, sellNeed);
  if (p >= 0) { g.st = ST_GOTO; g.target = p; }
  else if (nu[0] === "fun") setEmote(g, 3);
  else if (nu[0] === "hunger") setEmote(g, 0);
  else if (nu[0] === "thirst") setEmote(g, 1);
  else setEmote(g, 2);
}
function bestPOI(g, kind, sellNeed) {
  var bestIx = -1, bestScore = -1e9;
  for (var i = 0; i < POIS.length; i++) {
    var p = POIS[i];
    if (p.kind !== kind) continue;
    var dist = p.field[g.tile];
    if (dist === INF16) continue;
    var score = -1.5 * dist;
    if (p.slot >= 0) {
      var b = B[p.slot];
      if (!b || !b.open) continue;
      if (b.def.kind === "ride") {
        /* throughput-aware admission: low-capacity rides take shorter queues
         * so the tail never out-waits guest patience */
        if (b.queue.length >= Math.min(10, b.def.cap * 2)) continue;
        var fee = b.fee;
        if (fee > g.money) continue;
        if (fee > b.def.appeal / 8 + 4) { continue; }
        score += b.def.appeal - 4 * b.queue.length;
        /* novelty: avoid the ride just taken */
        if (g.queuedAt === p.slot) score -= 30;
      } else if (b.def.sell) {
        if (sellNeed && b.def.sell.need !== sellNeed) continue;
        if (!sellNeed && b.def.sell.need !== "happy") continue;
        if (b.def.sell.price > g.money) continue;
        score += 30;
      }
    } else if (kind === "bench") {
      score += T.beauty[p.tile] * 2;
    }
    if (score > bestScore) { bestScore = score; bestIx = i; }
  }
  return bestIx;
}

/* ---------- guest movement (30Hz) ---------- */
function stepToward(g, field) {
  /* greedy descent with hashed tie-breaking so crowds fan out */
  var i = g.tile, gx = i % N, gy = (i / N) | 0;
  var cur = field[i];
  var bestV = INF16, best = -1, tie = -1;
  var cand0 = gy > 0 ? i - N : -1, cand1 = gx < N - 1 ? i + 1 : -1;
  var cand2 = gy < N - 1 ? i + N : -1, cand3 = gx > 0 ? i - 1 : -1;
  for (var k = 0; k < 4; k++) {
    var c = k === 0 ? cand0 : k === 1 ? cand1 : k === 2 ? cand2 : cand3;
    if (c < 0 || !walkable(c)) continue;
    var v = field[c];
    if (v >= cur || v === INF16) continue; /* strictly descending only */
    var h = hash2(g.id, c);
    if (v < bestV || (v === bestV && h > tie)) { bestV = v; best = c; tie = h; }
  }
  return best;
}
function wanderNext(g) {
  /* allocation-free: this runs on every tile arrival of every wandering guest */
  var i = g.tile, gx = i % N, gy = (i / N) | 0;
  var prev = g.prevTile || -1;
  var c0 = gy > 0 ? i - N : -1, c1 = gx < N - 1 ? i + 1 : -1;
  var c2 = gy < N - 1 ? i + N : -1, c3 = gx > 0 ? i - 1 : -1;
  var w0 = 0, w1 = 0, w2 = 0, w3 = 0, wsum = 0, last = -1;
  if (c0 >= 0 && walkable(c0)) { w0 = 4 + Math.max(0, T.beauty[c0]); if (c0 === prev) w0 *= 0.25; wsum += w0; last = c0; }
  if (c1 >= 0 && walkable(c1)) { w1 = 4 + Math.max(0, T.beauty[c1]); if (c1 === prev) w1 *= 0.25; wsum += w1; last = c1; }
  if (c2 >= 0 && walkable(c2)) { w2 = 4 + Math.max(0, T.beauty[c2]); if (c2 === prev) w2 *= 0.25; wsum += w2; last = c2; }
  if (c3 >= 0 && walkable(c3)) { w3 = 4 + Math.max(0, T.beauty[c3]); if (c3 === prev) w3 *= 0.25; wsum += w3; last = c3; }
  if (wsum === 0) return -1;
  var r = rng() * wsum;
  if (w0 > 0) { if (r < w0) return c0; r -= w0; }
  if (w1 > 0) { if (r < w1) return c1; r -= w1; }
  if (w2 > 0) { if (r < w2) return c2; r -= w2; }
  return last;
}
function moveGuest(g, dt) {
  if (g.next < 0) {
    g.prevTile = g.tile;
    if (g.st === ST_GOTO || g.st === ST_LEAVE) {
      var p = POIS[g.target];
      if (!p) { g.st = ST_WALK; return; }
      if (g.tile === p.tile || p.field[g.tile] === 0) { arriveAtPOI(g, p); g.stuck = 0; return; }
      var nx = stepToward(g, p.field);
      if (nx < 0) {
        /* stranded (path deleted): give up after a few failed steps so a
         * severed destination cannot ping-pong a guest forever */
        g.stuck = (g.stuck || 0) + 1;
        if (g.stuck > 3 && g.st === ST_GOTO) { g.st = ST_WALK; g.target = -1; g.stuck = 0; return; }
        nx = nearestWalkable(g.tile);
        if (nx < 0 || nx === g.tile) { g.st = ST_WALK; return; }
      } else g.stuck = 0;
      g.next = nx;
    } else {
      var wn = wanderNext(g);
      if (wn < 0) { /* marooned off-path */
        var nw = nearestWalkable(g.tile);
        if (nw >= 0 && nw !== g.tile) g.next = nw; else return;
      } else g.next = wn;
    }
    if (g.next >= 0) {
      var dgx = (g.next % N) - (g.tile % N);
      var dgy = ((g.next / N) | 0) - ((g.tile / N) | 0);
      g.facing = dgy < 0 ? 0 : dgx > 0 ? 1 : dgy > 0 ? 2 : 3;
    }
  }
  if (g.next < 0) return;
  g.p += g.speed * dt;
  g.walked += g.speed * dt;
  if (g.p >= 1) {
    g.p = 0; g.prevTile = g.tile; g.tile = g.next; g.next = -1;
    /* litter sighting */
    if (g.litterCd <= 0 && T.litter[g.tile] > 0 && g.role === 0) {
      logHappy(g, "stepped past litter", -2);
      g.litterCd = 10;
    }
    /* scenery glow (cooldown: this fires per tile arrival and would
     * otherwise pump happiness arbitrarily on scenic loops) */
    if (T.beauty[g.tile] >= 6 && g.role === 0 && (g.glowCd || 0) <= 0) {
      logHappy(g, "lovely scenery", 1);
      g.glowCd = 5;
    }
  }
  var x0 = tileCx(g.tile), y0 = tileCy(g.tile);
  var x1 = g.next >= 0 ? tileCx(g.next) : x0, y1 = g.next >= 0 ? tileCy(g.next) : y0;
  g.fx = x0 + (x1 - x0) * g.p + g.lat;
  g.fy = y0 + (y1 - y0) * g.p;
  g.frame = (g.walked * 3) % 2 | 0;
}
var nearScratch = [0, 0];
function nearestWalkable(from) {
  /* small ring scan; guests only ever get slightly off-network */
  var fx = from % N, fy = (from / N) | 0;
  for (var r = 1; r <= 6; r++) {
    for (var dy = -r; dy <= r; dy++) {
      for (var dx = -r; dx <= r; dx++) {
        if (Math.abs(dx) + Math.abs(dy) !== r) continue;
        var x = fx + dx, y = fy + dy;
        if (inB(x, y) && walkable(idx(x, y))) return idx(x, y);
      }
    }
  }
  return -1;
}
function arriveAtPOI(g, p) {
  if (p.kind === "gate") {
    ECON.totalGuests = Math.max(0, ECON.totalGuests);
    addReview(g);
    despawnGuest(g);
    return;
  }
  var b = p.slot >= 0 ? B[p.slot] : null;
  if (!b) { g.st = ST_WALK; g.target = -1; return; }
  if (b.def.kind === "ride") {
    if (b.queue.length >= Math.min(10, b.def.cap * 2) || !b.open) {
      setEmote(g, 6); logHappy(g, "queue was full", -3);
      g.st = ST_WALK; g.target = -1;
      return;
    }
    b.queue.push(g.id);
    g.st = ST_QUEUE; g.queuedAt = p.slot; g.timer = 0;
    return;
  }
  if (b.def.kind === "stall") {
    g.st = ST_BUY; g.timer = 1.2; g.queuedAt = p.slot;
    return;
  }
  if (p.kind === "bench") {
    g.st = ST_SIT; g.timer = 6 + rng() * 6; g.queuedAt = p.slot;
    return;
  }
  g.st = ST_WALK;
}

/* ---------- queue + ride cycle ---------- */
function queueSlotPos(b, slotIx, out) {
  var e = b.entrance;
  var ex = tileCx(e), ey = tileCy(e);
  /* stack back along the gate-field gradient with a sideways offset */
  out[0] = ex + 8 + (slotIx % 2) * 4;
  out[1] = ey + 4 + slotIx * 7;
}
var qpos = [0, 0];
function tickRide(b, dt) {
  if (!b.open) { b.frame = 0; return; }
  if (b.state === 0) { /* loading */
    b.timer += dt;
    b.frame = 0;
    if (b.timer >= 3 && b.queue.length > 0) {
      var n = Math.min(b.def.cap, b.queue.length);
      for (var i = 0; i < n; i++) {
        var g = GUESTS[b.queue.shift()];
        if (!g.active) continue;
        g.st = ST_RIDE;
        g.fx = tileCx(b.entrance); g.fy = tileCy(b.entrance);
        b.riders.push(g.id);
        var fee = b.fee;
        g.money -= fee;
        earn(fee, undefined, undefined, b.def.name);
        b.earnedToday += fee; b.ridersToday++; b.lifetimeRiders++;
      }
      if (b.riders.length > 0) {
        b.state = 1; b.timer = 0; b.carT = 0;
        AU.fanfare();
        addFloat(tileCx(b.entrance), tileCy(b.entrance) - 30, "+$" + Math.round(b.riders.length * b.fee), PAL.money);
      } else b.timer = 0;
    }
  } else { /* running */
    b.timer += dt;
    b.carT = b.timer / b.def.cycle;
    if (b.def.frames > 1) {
      b.frame = Math.floor(b.timer * 6) % b.def.frames;
    }
    /* drop tower beat: rise, hold (silence), drop */
    if (b.def.key === "droptower" && b.carPhase === 0 && b.carT > 0.62) {
      b.carPhase = 1;
      AU.whooshDown();
    }
    if (b.timer >= b.def.cycle) {
      for (var r = 0; r < b.riders.length; r++) {
        var rg = GUESTS[b.riders[r]];
        if (!rg.active) continue;
        rg.st = ST_WALK; rg.target = -1;
        rg.tile = b.entrance; rg.next = -1; rg.p = 0;
        rg.fx = tileCx(b.entrance); rg.fy = tileCy(b.entrance);
        rg.fun = Math.min(100, rg.fun + b.def.appeal);
        logHappy(rg, "rode " + b.def.name, Math.round(b.def.appeal / 2));
        setEmote(rg, 7);
        if (rng() < 0.5) addParticle("heart", rg.fx, rg.fy - 22, 0);
      }
      b.riders.length = 0;
      b.state = 0; b.timer = 0; b.frame = 0; b.carPhase = 0;
    }
  }
}
function tickQueue(b, dt) {
  for (var i = 0; i < b.queue.length; i++) {
    var g = GUESTS[b.queue[i]];
    if (!g.active) { b.queue.splice(i, 1); i--; continue; }
    queueSlotPos(b, i, qpos);
    g.fx = qpos[0]; g.fy = qpos[1];
    g.timer += dt;
    if (g.timer > g.patience) {
      b.queue.splice(i, 1); i--;
      logHappy(g, "gave up queueing", -10);
      setEmote(g, 6);
      g.st = ST_WALK; g.target = -1; g.timer = 0;
    }
  }
}

/* ---------- stalls / eating / litter ---------- */
function tickBuy(g, dt) {
  g.timer -= dt;
  if (g.timer > 0) return;
  var b = B[g.queuedAt];
  /* the stall may have been demolished and its slot reused by a non-stall
   * during the buy timer; a bare null check is not enough */
  if (!b || !b.def.sell) { g.st = ST_WALK; g.target = -1; return; }
  var sell = b.def.sell;
  g.money -= sell.price;
  earn(sell.price, g.fx, g.fy - 26);
  b.earnedToday += sell.price;
  if (sell.need === "hunger") g.hunger = Math.min(100, g.hunger + sell.amount);
  else if (sell.need === "thirst") g.thirst = Math.min(100, g.thirst + sell.amount);
  else if (sell.need === "bladder") g.bladder = Math.min(100, g.bladder + sell.amount);
  logHappy(g, "bought from " + b.def.name, sell.happy);
  if (sell.balloon && g.balloon < 0) g.balloon = rint(0, 5);
  if (sell.litter > 0) {
    g.st = ST_EAT; g.timer = 8; g.eatDef = b.defIx;
  } else {
    g.st = ST_WALK; g.target = -1;
  }
}
function tickEat(g, dt) {
  g.timer -= dt;
  /* keep strolling while eating */
  moveGuest(g, dt * 0.6);
  if (g.timer <= 0) {
    var d = BD[g.eatDef];
    if (d && d.sell.litter > 0) {
      var chance = T.binNear[g.tile] > 0 ? 0.05 : d.sell.litter;
      if (rng() < chance && T.path[g.tile] === 1 && T.litter[g.tile] < 5) {
        T.litter[g.tile]++;
        dirtyChunkAt(g.tile % N, (g.tile / N) | 0);
      }
    }
    g.st = ST_WALK; g.eatDef = -1;
  }
}
T.binNear = new Int8Array(N * N);
function stampBin(gx, gy, sign) {
  for (var y = Math.max(0, gy - 3); y <= Math.min(N - 1, gy + 3); y++) {
    for (var x = Math.max(0, gx - 3); x <= Math.min(N - 1, gx + 3); x++) {
      if (Math.abs(x - gx) + Math.abs(y - gy) <= 3) T.binNear[idx(x, y)] += sign;
    }
  }
}

/* ---------- janitors ---------- */
function tickJanitor(g, dt) {
  if (g.st === ST_JSWEEP) {
    g.timer -= dt;
    if (g.timer <= 0) {
      if (T.litter[g.tile] > 0) {
        T.litter[g.tile]--;
        dirtyChunkAt(g.tile % N, (g.tile / N) | 0);
        addParticle("sparkle", g.fx, g.fy - 8, 0);
      }
      g.st = ST_JIDLE; g.janTarget = -1;
    }
    return;
  }
  if (g.st === ST_JWALK && g.janPath) {
    if (g.next < 0) {
      if (g.janStep >= g.janPath.length) {
        g.janPath = null;
        g.st = ST_JSWEEP; g.timer = 1.5;
        return;
      }
      g.next = g.janPath[g.janStep++];
      var dgx = (g.next % N) - (g.tile % N), dgy = ((g.next / N) | 0) - ((g.tile / N) | 0);
      g.facing = dgy < 0 ? 0 : dgx > 0 ? 1 : dgy > 0 ? 2 : 3;
    }
    g.p += g.speed * dt;
    g.walked += g.speed * dt;
    if (g.p >= 1) { g.p = 0; g.tile = g.next; g.next = -1; }
    var x0 = tileCx(g.tile), y0 = tileCy(g.tile);
    var x1 = g.next >= 0 ? tileCx(g.next) : x0, y1 = g.next >= 0 ? tileCy(g.next) : y0;
    g.fx = x0 + (x1 - x0) * g.p + g.lat;
    g.fy = y0 + (y1 - y0) * g.p;
    g.frame = (g.walked * 3) % 2 | 0;
    return;
  }
  /* idle: find dirtiest reachable tile within range every retarget */
  g.timer -= dt;
  if (g.timer > 0) return;
  g.timer = 2;
  var best = -1, bestScore = 0;
  for (var i = 0; i < N * N; i++) {
    if (T.litter[i] === 0) continue;
    var d = Math.abs((i % N) - (g.tile % N)) + Math.abs(((i / N) | 0) - ((g.tile / N) | 0));
    if (d > 14) continue;
    var sc = T.litter[i] * 10 - d;
    if (sc > bestScore) { bestScore = sc; best = i; }
  }
  if (best < 0) {
    var wn = wanderNext(g);
    if (wn >= 0) { g.janPath = [wn]; g.janStep = 0; g.st = ST_JWALK; }
    return;
  }
  var path = bfsPath(g.tile, best);
  if (path) { g.janPath = path; g.janStep = 0; g.janTarget = best; g.st = ST_JWALK; }
}
var visScratch = new Int16Array(N * N);
function bfsPath(from, to) {
  visScratch.fill(-1);
  var head = 0, tail = 0;
  bfsQ[tail++] = from; visScratch[from] = from;
  var found = false;
  while (head < tail && tail < 600) {
    var i = bfsQ[head++];
    if (i === to) { found = true; break; }
    var gx = i % N, gy = (i / N) | 0;
    var c4 = [gy > 0 ? i - N : -1, gx < N - 1 ? i + 1 : -1, gy < N - 1 ? i + N : -1, gx > 0 ? i - 1 : -1];
    for (var k = 0; k < 4; k++) {
      var c = c4[k];
      if (c < 0 || visScratch[c] !== -1 || !walkable(c)) continue;
      visScratch[c] = i;
      bfsQ[tail++] = c;
    }
  }
  if (!found) return null;
  var path = [];
  var cur = to;
  while (cur !== from) { path.push(cur); cur = visScratch[cur]; }
  path.reverse();
  return path;
}

/* ---------- ducks ---------- */
var DUCKS = [];
function initDucks() {
  var waterTiles = [];
  for (var i = 0; i < N * N; i++) { if (T.terr[i] === TERR_WATER && (i % N) < N - 2 && ((i / N) | 0) < N - 2) waterTiles.push(i); }
  for (var d = 0; d < 3 && waterTiles.length > 0; d++) {
    var t = waterTiles[rint(0, waterTiles.length - 1)];
    DUCKS.push({ tile: t, next: -1, p: 0, fx: tileCx(t), fy: tileCy(t), flip: d % 2, t: rng() * 4 });
  }
}
function tickDuck(dk, dt) {
  dk.t -= dt;
  if (dk.next < 0 && dk.t <= 0) {
    var i = dk.tile, gx = i % N, gy = (i / N) | 0;
    var c4 = [gy > 0 ? i - N : -1, gx < N - 1 ? i + 1 : -1, gy < N - 1 ? i + N : -1, gx > 0 ? i - 1 : -1];
    var opts = [];
    for (var k = 0; k < 4; k++) {
      var c = c4[k];
      if (c >= 0 && T.terr[c] === TERR_WATER && (c % N) < N - 1 && ((c / N) | 0) < N - 1) opts.push(c);
    }
    if (opts.length) {
      dk.next = opts[rint(0, opts.length - 1)];
      dk.flip = tileCx(dk.next) > dk.fx ? 0 : 1;
    }
    dk.t = 2 + rng() * 4;
  }
  if (dk.next >= 0) {
    dk.p += dt * 0.5;
    var x0 = tileCx(dk.tile), y0 = tileCy(dk.tile);
    var x1 = tileCx(dk.next), y1 = tileCy(dk.next);
    dk.fx = x0 + (x1 - x0) * dk.p;
    dk.fy = y0 + (y1 - y0) * dk.p;
    if (dk.p >= 1) { dk.tile = dk.next; dk.next = -1; dk.p = 0; }
  }
}

/* ---------- reviews ticker ---------- */
var REVIEWS = [];
function addReview(g) {
  var txt;
  if (g.happy >= 70) {
    var faves = g.log.filter(function (e) { return e.d > 5; });
    txt = g.name + (faves.length ? " loved it: “" + faves[faves.length - 1].c + "!”" : " had a great day!");
  } else if (g.happy >= 40) txt = g.name + " had an okay time.";
  else {
    var gripes = g.log.filter(function (e) { return e.d < 0; });
    txt = g.name + " left unhappy" + (gripes.length ? " (" + gripes[gripes.length - 1].c + ")" : ".");
  }
  REVIEWS.push(txt);
  if (REVIEWS.length > 4) REVIEWS.shift();
  uiReviewTick(txt, g.happy);
}

/* ---------- spawn director / rating / day ---------- */
var spawnT = 0;
function perceivedValue() {
  var v = 4 + T.beauty[idx(GATE_GX, GATE_GY)] / 2;
  for (var s = 0; s < B.length; s++) {
    if (B[s] && B[s].def.kind === "ride" && B[s].open) v += B[s].def.appeal / 10;
  }
  return v;
}
function tickSpawns(dt) {
  spawnT -= dt;
  if (spawnT > 0) return;
  spawnT = Math.max(2, Math.min(12, 12 - ECON.rating * 5 * 2));
  if (guestCount() >= Math.min(GUEST_CAP, guestSoftCap)) return;
  if (ECON.entryFee > perceivedValue()) {
    /* a silent zero-spawn cliff is unreadable; say it once */
    if (!ECON.feeHinted) {
      ECON.feeHinted = true;
      uiToast("Nobody is buying tickets. Your entry fee looks too high for this park (see the Ticket Office).", 5200);
    }
    return;
  }
  var g = spawnGuest(0);
  if (!g) return;
  if (ECON.entryFee > 0) {
    earn(ECON.entryFee, tileCx(g.tile), tileCy(g.tile) - 30);
  }
  ECON.totalGuests++;
}
var ratingT = 0;
function tickRating(dt) {
  ratingT -= dt;
  if (ratingT > 0) return;
  ratingT = 1;
  var sum = 0, n = 0;
  for (var i = 0; i < MAXG; i++) {
    var g = GUESTS[i];
    if (g.active && g.role === 0) { sum += g.happy; n++; }
  }
  var avgH = n > 0 ? sum / n / 100 : 0.7;
  var totLit = 0, pathN = 0;
  for (var t = 0; t < N * N; t++) { totLit += T.litter[t]; if (T.path[t] === 1) pathN++; }
  ECON.cleanliness = Math.max(0, Math.min(1, 1 - totLit / Math.max(8, pathN * 0.5)));
  var kinds = {};
  for (var s = 0; s < B.length; s++) {
    if (B[s] && B[s].def.kind === "ride" && B[s].open) kinds[B[s].def.key] = 1;
  }
  ECON.variety = Math.min(1, Object.keys(kinds).length / 7);
  var target = 0.5 * avgH + 0.25 * ECON.cleanliness + 0.25 * ECON.variety;
  /* a park nobody has visited yet has no reputation to climb */
  if (ECON.totalGuests < 10) target = Math.min(target, 0.3);
  ECON.rating += (target - ECON.rating) * 0.06;
  checkUnlocks();
}
function stars() { return ECON.rating * 5; }
function checkUnlocks() {
  var s = stars();
  if (s >= 2 && ECON.maxStars < 2) { ECON.maxStars = 2; uiUnlockToast("2★ reached! Star Swinger + Grill Works unlocked", "swing"); }
  if (s >= 3 && ECON.maxStars < 3) { ECON.maxStars = 3; uiUnlockToast("3★! Grand Ferris Wheel + Spook Manor unlocked", "ferris"); }
  if (s >= 4 && ECON.maxStars < 4) { ECON.maxStars = 4; uiUnlockToast("4★! Sky Plummet + Wildflower Mouse unlocked", "mouse"); }
  if (s >= 4.6 && ECON.maxStars < 5) {
    ECON.maxStars = 5; ECON.goldGate = true;
    uiUnlockToast("★★★★★ Sundrop Springs is the talk of the coast!", "arch_gold");
    startFireworks();
  }
}
function tickDay(dt) {
  ECON.dayT += dt;
  if (ECON.dayT < DAY_LEN) return;
  ECON.dayT = 0;
  var upkeep = 0;
  for (var s = 0; s < B.length; s++) {
    if (B[s] && B[s].def.upkeep) {
      /* closed buildings tick over at quarter upkeep, so closing actually
       * saves money instead of being strictly worse than staying open */
      upkeep += B[s].open ? B[s].def.upkeep : Math.ceil(B[s].def.upkeep / 4);
    }
  }
  var wages = ECON.janitors * 20;
  spend(upkeep + wages);
  uiDayToast(ECON.day, ECON.incomeToday, ECON.expenseToday, upkeep + wages);
  ECON.day++;
  ECON.incomeToday = 0; ECON.expenseToday = 0;
  for (var b2 = 0; b2 < B.length; b2++) {
    if (B[b2]) { B[b2].earnedToday = 0; B[b2].ridersToday = 0; }
  }
}

/* ---------- needs decay (per guest, on their 1Hz stagger slot) ---------- */
function decayNeeds(g) {
  g.hunger = Math.max(0, g.hunger - 0.55);
  g.thirst = Math.max(0, g.thirst - 0.5);
  g.bladder = Math.max(0, g.bladder - 0.4);
  g.fun = Math.max(0, g.fun - 0.5);
  if (g.hunger === 0 || g.thirst === 0 || g.bladder === 0) logHappy(g, "a need ran out", -2);
  if (g.litterCd > 0) g.litterCd -= 1;
  if (g.glowCd > 0) g.glowCd -= 1;
  g.seenDays += 1 / DAY_LEN;
  /* only redirect free-walking guests: stomping a queued/riding guest's
   * state desyncs the ride's queue and riders lists */
  if (g.seenDays > 2 && g.st === ST_WALK && g.hunger > 70 && g.thirst > 70 && g.fun > 70) {
    g.st = ST_LEAVE; g.target = GATE_POI; /* satisfied, heads home */
  }
}

/* ---------- master sim tick (30Hz) ---------- */
var simCounter = 0;
function simTick() {
  var dt = SIM_DT;
  simCounter++;
  for (var i = 0; i < MAXG; i++) {
    var g = GUESTS[i];
    if (!g.active) continue;
    g.pfx = g.fx; g.pfy = g.fy;
    if (g.emoteT > 0) g.emoteT -= dt;
    if (g.role === 1) { tickJanitor(g, dt); continue; }
    if (g.st === ST_WALK || g.st === ST_GOTO || g.st === ST_LEAVE) moveGuest(g, dt);
    else if (g.st === ST_BUY) tickBuy(g, dt);
    else if (g.st === ST_EAT) tickEat(g, dt);
    else if (g.st === ST_SIT) {
      g.timer -= dt;
      if (g.timer <= 0) {
        g.st = ST_WALK;
        g.patience = Math.min(90, g.patience + 14);
        if (T.beauty[g.tile] > 2) logHappy(g, "rested by the scenery", 2);
      }
    }
    /* staggered 1Hz thinking */
    if (g.id % 30 === simCounter % 30) {
      decayNeeds(g);
      decideGuest(g);
    }
  }
  for (var s = 0; s < B.length; s++) {
    var b = B[s];
    if (!b) continue;
    if (b.def.kind === "ride") { tickRide(b, dt); tickQueue(b, dt); }
    if (b.def.smoke && simCounter % 45 === 0) {
      addParticle("smoke", tileCx(idx(b.gx, b.gy)) + 8, tileCy(idx(b.gx, b.gy)) - 58, 0);
    }
    if (b.def.key === "manor" && simCounter % 200 === 0 && b.state === 1) {
      addParticle("ghost", tileCx(idx(b.gx, b.gy)), tileCy(idx(b.gx, b.gy)) - 80, 0);
    }
  }
  for (var d = 0; d < DUCKS.length; d++) tickDuck(DUCKS[d], dt);
  tickSpawns(dt);
  tickRating(dt);
  tickDay(dt);
  tickFireworks(dt);
}

/* ---------- save / load (export code; no storage in the sandbox) ---------- */
function saveCode() {
  var pathRLE = [];
  var run = 0, val = 0;
  for (var i = 0; i < N * N; i++) {
    var v = T.path[i];
    if (v === val) run++;
    else { pathRLE.push(run); val = v; run = 1; }
  }
  pathRLE.push(run);
  var blds = [];
  for (var s = 0; s < B.length; s++) {
    var b = B[s];
    if (b) blds.push([b.defIx, b.gx, b.gy, b.fee, b.open ? 1 : 0]);
  }
  var data = {
    v: 1, seed: rngState, cash: Math.round(ECON.cash), day: ECON.day,
    fee: ECON.entryFee, jan: ECON.janitors, rating: Math.round(ECON.rating * 1000) / 1000,
    maxStars: ECON.maxStars, gold: ECON.goldGate ? 1 : 0,
    path: pathRLE, b: blds
  };
  return btoa(JSON.stringify(data));
}
function loadCode(code) {
  var data;
  try { data = JSON.parse(atob(code.trim())); } catch (e) { return "That code does not parse."; }
  if (!data || data.v !== 1 || !Array.isArray(data.path) || !Array.isArray(data.b)) return "Not a Sundrop Springs save code.";
  closeInspector();
  /* reset world */
  for (var s = 0; s < B.length; s++) { if (B[s]) removeBuilding(s); }
  for (var i = 0; i < N * N; i++) {
    if (T.path[i] === 1) { T.path[i] = 0; T.mask[i] = 0; }
    T.litter[i] = 0; T.binNear[i] = 0; T.beauty[i] = 0;
  }
  for (var gd = 0; gd < MAXG; gd++) { if (GUESTS[gd].active) despawnGuest(GUESTS[gd]); }
  setSeed(data.seed >>> 0);
  /* path RLE */
  var pos = 0, on = 0;
  for (var r = 0; r < data.path.length; r++) {
    var run = data.path[r];
    if (on === 1) {
      for (var k = pos; k < pos + run && k < N * N; k++) T.path[k] = 1;
    }
    pos += run; on = on === 0 ? 1 : 0;
  }
  for (var m = 0; m < N * N; m++) recomputeMask(m % N, (m / N) | 0);
  for (var bb = 0; bb < data.b.length; bb++) {
    var e = data.b[bb];
    /* never trust a pasted code: validate the def, the placement, the fee */
    if (!Array.isArray(e) || !BD[e[0] | 0]) continue;
    var dIx = e[0] | 0, dgx = e[1] | 0, dgy = e[2] | 0;
    if (canPlace(dIx, dgx, dgy) !== null) continue;
    var slot = placeBuilding(dIx, dgx, dgy);
    B[slot].fee = Math.max(0, Math.min(20, +e[3] || 0));
    B[slot].open = e[4] === 1;
    if (BD[dIx].binR) stampBin(dgx, dgy, 1);
  }
  ECON.cash = Math.max(-1e6, Math.min(1e9, +data.cash || 0));
  ECON.day = Math.max(1, Math.min(99999, (+data.day || 1) | 0));
  ECON.entryFee = Math.max(0, Math.min(20, +data.fee || 0));
  ECON.rating = Math.max(0, Math.min(1, +data.rating || 0.2));
  ECON.maxStars = Math.max(0, Math.min(5, (+data.maxStars || 0) | 0));
  ECON.goldGate = data.gold === 1;
  ECON.janitors = 0;
  var janN = Math.max(0, Math.min(4, (+data.jan || 0) | 0));
  for (var j = 0; j < janN; j++) hireJanitor(true);
  ECON.dayT = 0; ECON.incomeToday = 0; ECON.expenseToday = 0;
  allChunksDirty();
  fieldsAllStale();
  registerPOIs();
  return null;
}
function hireJanitor(free) {
  if (ECON.janitors >= 4) return false;
  var g = spawnGuest(1);
  if (!g) return false;
  if (!free) spend(150);
  ECON.janitors++;
  return true;
}
