/* ---------- DOM handles ---------- */
function el(id) { return document.getElementById(id); }
var elCash = el("tp-cash"), elGuests = el("tp-guests"), elClean = el("tp-clean"),
    elStars = el("tp-stars"), elDay = el("tp-day"), elToast = el("tp-toast"),
    elGoal = el("tp-goal"), elGoalText = el("tp-goal-text"), elShelf = el("tp-shelf"),
    elInsp = el("tp-inspector"), elModalWrap = el("tp-modal-wrap"), elModal = el("tp-modal"),
    elSplash = el("tp-splash"), elSplashFill = el("tp-splash-fill");

/* ---------- toasts / goal cards / reviews ---------- */
var toastT = 0, toastQueue = [];
function uiToast(text, ms) {
  toastQueue.push({ t: text, ms: ms || 3200 });
}
function pumpToasts(dtMs) {
  if (toastT > 0) {
    toastT -= dtMs;
    if (toastT <= 0) elToast.classList.add("tp-hidden");
    return;
  }
  if (toastQueue.length > 0) {
    var t = toastQueue.shift();
    elToast.textContent = t.t;
    elToast.classList.remove("tp-hidden");
    toastT = t.ms;
  }
}
function uiUnlockToast(text, spr) {
  uiToast(text, 4200);
  AU.unlockArp();
  burstConfetti(CAM.x + viewW / zoom() / 2, CAM.y + viewH / zoom() / 2, 14);
  buildShelf(currentShelf);
}
function uiDayToast(day, income, expense, upkeep) {
  var net = Math.round(income - expense);
  uiToast("Day " + day + " closed: +$" + Math.round(income) + " / -$" + Math.round(expense) +
    " (upkeep $" + Math.round(upkeep) + ") -> " + (net >= 0 ? "+$" : "-$") + Math.abs(net), 4200);
}
function uiReviewTick(text, happy) {
  if (rng() < 0.5) uiToast((happy >= 70 ? "⭐ " : happy >= 40 ? "" : "☁ ") + text, 2600);
}
var GOALS = [
  { text: "Goal: drag a path from the entrance plaza", done: false },
  { text: "Goal: build your first ride", done: false },
  { text: "Goal: add a food or drink stall (guests get thirsty!)", done: false },
  { text: "Goal: welcome 10 guests", done: false }
];
var goalIx = 0;
function showGoal() {
  if (goalIx >= GOALS.length) { elGoal.classList.add("tp-hidden"); return; }
  elGoalText.textContent = GOALS[goalIx].text;
  elGoal.classList.remove("tp-hidden");
}
function completeGoal(i) {
  if (i !== goalIx || GOALS[i].done) return;
  GOALS[i].done = true;
  AU.chime();
  burstConfetti(CAM.x + viewW / zoom() / 2, CAM.y + 120, 12);
  goalIx++;
  showGoal();
}

/* ---------- HUD (4Hz writes, diffed; cash tweens every frame) ---------- */
var displayCash = 2000, lastHud = "";
function hudFrame() {
  displayCash += (ECON.cash - displayCash) * 0.18;
  if (Math.abs(displayCash - ECON.cash) < 0.6) displayCash = ECON.cash;
  var c = "$" + Math.round(displayCash);
  if (elCash.textContent !== c) elCash.textContent = c;
  elCash.classList.toggle("tp-broke", ECON.cash < 0);
}
function hudSlow() {
  var s = stars();
  var full = Math.floor(s);
  var txt = "";
  for (var i = 0; i < 5; i++) txt += i < full ? "★" : "☆";
  txt += " " + s.toFixed(1);
  var clean = Math.round(ECON.cleanliness * 100) + "%";
  var hud = txt + "|" + guestCount() + "|" + clean + "|" + ECON.day;
  if (hud === lastHud) return;
  lastHud = hud;
  elStars.textContent = txt;
  elGuests.textContent = "🚶 " + guestCount();
  elClean.textContent = "🧹 " + clean;
  var mins = Math.floor((ECON.dayT / DAY_LEN) * 24);
  elDay.textContent = "Day " + ECON.day + " · " + String(mins).padStart(2, "0") + ":00";
  if (goalIx === 3 && ECON.totalGuests >= 10) completeGoal(3);
}

/* ---------- tools ---------- */
var currentTool = "inspect", currentShelf = null, armedDef = -1;
var toolBtns = {};
document.querySelectorAll("#tp-toolbar .tp-tool").forEach(function (btn) {
  var tool = btn.getAttribute("data-tool");
  toolBtns[tool] = btn;
  var img = document.createElement("img");
  img.src = iconDataUrl(tool === "rides" ? "rides" : tool === "food" ? "food" : tool === "scenery" ? "scenery" : tool);
  img.alt = tool;
  btn.appendChild(img);
  btn.addEventListener("click", function () { pickTool(tool); });
});
function pickTool(tool) {
  AU.tick();
  if (tool === "janitor") {
    if (!canAfford(150)) return brokeFeedback();
    if (hireJanitor(false)) uiToast("Janitor hired ($20/day wage)", 2200);
    else uiToast("Maximum 4 janitors", 2000);
    return;
  }
  if (tool === "tickets") { openTickets(); return; }
  if (tool === "save") { openSave(); return; }
  currentTool = tool;
  armedDef = -1;
  GHOST.active = false;
  for (var k in toolBtns) toolBtns[k].classList.toggle("tp-active", k === tool);
  if (tool === "rides" || tool === "food" || tool === "scenery") {
    buildShelf(tool);
  } else {
    elShelf.classList.add("tp-hidden");
    currentShelf = null;
  }
  Input.panning = tool === "inspect";
}
function brokeFeedback() {
  AU.bwomp();
  elCash.animate([
    { transform: "translateX(0)" }, { transform: "translateX(-4px)" },
    { transform: "translateX(4px)" }, { transform: "translateX(0)" }
  ], { duration: 220 });
  return false;
}

/* ---------- build shelves ---------- */
var previewCache = {};
function spritePreview(d) {
  var key = d.spr + (d.frames > 1 ? "0" : "");
  if (previewCache[key]) return previewCache[key];
  var at = atlases[2] || buildAtlas(2);
  var sp = at.map[d.frames > 1 ? d.spr + "0" : d.spr];
  var cv = document.createElement("canvas");
  cv.width = 64; cv.height = 52;
  var g = cv.getContext("2d");
  if (sp) {
    var sc = Math.min(64 / sp.w, 52 / sp.h, 1);
    g.drawImage(at.cv, sp.x, sp.y, sp.w, sp.h,
      (64 - sp.w * sc) / 2, (52 - sp.h * sc) / 2, sp.w * sc, sp.h * sc);
  }
  previewCache[key] = cv.toDataURL();
  return previewCache[key];
}
function buildShelf(shelf) {
  if (!shelf) return;
  currentShelf = shelf;
  elShelf.innerHTML = "";
  var kind = shelf === "rides" ? "ride" : shelf === "food" ? "stall" : "scenery";
  BD.forEach(function (d, ix) {
    if (d.kind !== kind) return;
    var locked = ECON.maxStars < d.unlock;
    var card = document.createElement("button");
    card.className = "tp-card" + (locked ? " tp-locked" : "");
    var img = document.createElement("img");
    img.src = spritePreview(d);
    card.appendChild(img);
    var nm = document.createElement("div");
    nm.className = "tp-card-name"; nm.textContent = d.name;
    card.appendChild(nm);
    var cost = document.createElement("div");
    cost.className = "tp-card-cost";
    cost.textContent = locked ? "Reach " + d.unlock + "★" : "$" + d.cost;
    card.appendChild(cost);
    var sub = document.createElement("div");
    sub.className = "tp-card-sub";
    sub.textContent = d.kind === "ride" ? "appeal " + d.appeal : d.sell ? "$" + d.sell.price + " / sale" : d.aura ? "beauty +" + d.aura : d.seat ? "seats 2" : d.binR ? "cuts litter" : "";
    card.appendChild(sub);
    if (!locked) {
      card.addEventListener("click", function () {
        AU.tick();
        armedDef = ix;
        GHOST.active = true; GHOST.defIx = ix; GHOST.lerpX = -1;
      });
    }
    elShelf.appendChild(card);
  });
  elShelf.classList.remove("tp-hidden");
}

/* ---------- input wiring ---------- */
var pathDragTiles = [];
Input.onHoverTile = function (gx, gy) {
  if (GHOST.active && armedDef >= 0) {
    GHOST.gx = gx; GHOST.gy = gy;
    var err = canPlace(armedDef, gx, gy);
    GHOST.ok = !err && canAfford(BD[armedDef].cost);
    GHOST.reason = err || (!canAfford(BD[armedDef].cost) ? "not enough cash" : "");
  }
};
Input.onPaint = function (gx, gy, isStart) {
  if (currentTool === "path") {
    if (isStart) { pathDragTiles.length = 0; PATHPREV.active = true; PATHPREV.tiles = pathDragTiles; }
    if (!inB(gx, gy)) return true;
    var i = idx(gx, gy);
    if (T.terr[i] === TERR_GRASS && T.occ[i] === 0 && T.path[i] === 0 && pathDragTiles.indexOf(i) < 0) {
      pathDragTiles.push(i);
      AU.melody(Math.min(pathDragTiles.length - 1, 9));
    }
    return true;
  }
  if (currentTool === "bulldoze") {
    if (isStart) return bullTile(gx, gy) || true;
    bullTile(gx, gy);
    return true;
  }
  return false;
};
Input.onPaintEnd = function () {
  if (currentTool !== "path" || pathDragTiles.length === 0) { PATHPREV.active = false; return; }
  var cost = pathDragTiles.length * 4;
  if (!canAfford(cost)) { brokeFeedback(); PATHPREV.active = false; pathDragTiles.length = 0; return; }
  spend(cost);
  for (var i = 0; i < pathDragTiles.length; i++) {
    var t = pathDragTiles[i];
    setPath(t % N, (t / N) | 0, true);
  }
  addFloat(tileCx(pathDragTiles[0]), tileCy(pathDragTiles[0]) - 10, "-$" + cost, PAL.danger);
  if (goalIx === 0) completeGoal(0);
  PATHPREV.active = false;
  pathDragTiles.length = 0;
  registerPOIs(); /* a new path can give a previously-severed building its entrance back */
};
function bullTile(gx, gy) {
  if (!inB(gx, gy)) return false;
  var slot = buildingAt(gx, gy);
  if (slot >= 0) {
    var b = B[slot];
    var refund = removeBuilding(slot);
    if (b.def.binR) stampBin(b.gx, b.gy, -1);
    ECON.cash += refund; ECON.incomeToday += refund;
    burstConfetti(wx(gx, gy), wy(gx, gy), 12);
    addFloat(wx(gx, gy), wy(gx, gy) - 10, "+$" + refund, PAL.money);
    AU.pok();
    rebuildBunting();
    closeInspector();
    return true;
  }
  var i = idx(gx, gy);
  if (T.path[i] === 1) {
    setPath(gx, gy, false);
    ECON.cash += 2;
    AU.pok();
    registerPOIs(); /* entrances over this tile must re-resolve (or sever) */
    return true;
  }
  return false;
}
Input.onTap = function (gx, gy, px, py) {
  if (armedDef >= 0 && GHOST.active) {
    var d = BD[armedDef];
    var err = canPlace(armedDef, gx, gy);
    if (err) { GHOST.shake = 1; uiToast(err, 1600); AU.bwomp(); return; }
    if (!canAfford(d.cost)) { GHOST.shake = 1; brokeFeedback(); return; }
    spend(d.cost);
    var slot = placeBuilding(armedDef, gx, gy);
    if (d.binR) stampBin(gx, gy, 1);
    if (d.lamp) rebuildBunting();
    addParticle("dust", wx(gx + d.w - 1, gy + d.h - 1), wy(gx + d.w - 1, gy + d.h - 1) + HH, 0);
    addFloat(wx(gx, gy), wy(gx, gy) - 16, "-$" + d.cost, PAL.danger);
    AU.thunk();
    if (d.kind === "ride" && goalIx === 1) completeGoal(1);
    if (d.kind === "stall" && goalIx === 2) completeGoal(2);
    return;
  }
  if (currentTool === "inspect") {
    /* nearest guest within 16 world px, else duck, else building */
    var wxp = px / zoom() + CAM.x, wyp = py / zoom() + CAM.y;
    var bestG = -1, bestD = 16 * 16;
    for (var i = 0; i < MAXG; i++) {
      var g = GUESTS[i];
      if (!g.active || g.st === ST_RIDE) continue;
      var dx = g.dx - wxp, dy = (g.dy - 12) - wyp;
      var dd = dx * dx + dy * dy;
      if (dd < bestD) { bestD = dd; bestG = i; }
    }
    if (bestG >= 0) { openGuestInspector(bestG); return; }
    for (var dk = 0; dk < DUCKS.length; dk++) {
      var du = DUCKS[dk];
      var ddx = du.fx - wxp, ddy = du.fy - wyp;
      if (ddx * ddx + ddy * ddy < 200) { AU.quack(); addParticle("heart", du.fx, du.fy - 12, 0); return; }
    }
    var slot2 = buildingAt(gx, gy);
    if (slot2 >= 0) { openBuildingInspector(slot2); return; }
    closeInspector();
  }
};

/* ---------- inspector ---------- */
var inspSlot = -1, inspGuest = -1;
function closeInspector() {
  inspSlot = -1; inspGuest = -1;
  elInsp.classList.add("tp-hidden");
}
function inspHeader(title) {
  var h = document.createElement("h3");
  h.textContent = title;
  var x = document.createElement("span");
  x.className = "tp-x"; x.textContent = "✕";
  x.addEventListener("click", closeInspector);
  h.appendChild(x);
  return h;
}
function row(label, value, valueId) {
  var r = document.createElement("div");
  r.className = "tp-row";
  var a = document.createElement("span"); a.className = "tp-dim"; a.textContent = label;
  var b = document.createElement("span"); b.textContent = value;
  if (valueId) b.id = valueId;
  r.appendChild(a); r.appendChild(b);
  return r;
}
function openBuildingInspector(slot) {
  inspSlot = slot; inspGuest = -1;
  renderBuildingInspector();
  elInsp.classList.remove("tp-hidden");
}
function renderBuildingInspector() {
  var b = B[inspSlot];
  if (!b) { closeInspector(); return; }
  elInsp.innerHTML = "";
  elInsp.appendChild(inspHeader(b.def.name));
  if (b.def.kind === "ride") {
    elInsp.appendChild(row("Riders today", String(b.ridersToday), "tp-i-riders"));
    elInsp.appendChild(row("Earned today", "$" + Math.round(b.earnedToday), "tp-i-earned"));
    elInsp.appendChild(row("Queue", b.queue.length + " / 10", "tp-i-queue"));
    elInsp.appendChild(row("Appeal", String(b.def.appeal)));
    /* guests refuse fees above appeal/8 + 4; clamping the stepper to that
     * ceiling avoids a silent zero-rider cliff */
    var maxFee = Math.floor(b.def.appeal / 8 + 4);
    var feeRow = document.createElement("div");
    feeRow.className = "tp-row";
    var lbl = document.createElement("span"); lbl.className = "tp-dim"; lbl.textContent = "Fee";
    var stepper = document.createElement("span");
    stepper.className = "tp-stepper";
    var minus = document.createElement("button"); minus.textContent = "-";
    var val = document.createElement("span"); val.textContent = "$" + b.fee;
    var plus = document.createElement("button"); plus.textContent = "+";
    minus.addEventListener("click", function () { b.fee = Math.max(0, b.fee - 1); val.textContent = "$" + b.fee; AU.tick(); });
    plus.addEventListener("click", function () { b.fee = Math.min(maxFee, b.fee + 1); val.textContent = "$" + b.fee; AU.tick(); });
    stepper.appendChild(minus); stepper.appendChild(val); stepper.appendChild(plus);
    feeRow.appendChild(lbl); feeRow.appendChild(stepper);
    elInsp.appendChild(feeRow);
    elInsp.appendChild(row("Guests pay up to", "$" + maxFee));
  } else if (b.def.sell) {
    elInsp.appendChild(row("Earned today", "$" + Math.round(b.earnedToday), "tp-i-earned"));
    elInsp.appendChild(row("Sells", b.def.sell.need + " +" + b.def.sell.amount + " ($" + b.def.sell.price + ")"));
  } else {
    if (b.def.aura) elInsp.appendChild(row("Beauty", "+" + b.def.aura + " (r" + b.def.auraR + ")"));
  }
  if (b.def.kind === "ride" || b.def.kind === "stall") {
    if (b.entrance < 0) {
      var warn = document.createElement("div");
      warn.style.color = PAL.danger;
      warn.style.fontSize = "11px";
      warn.textContent = "⚠ No path at the entrance!";
      elInsp.appendChild(warn);
    }
    var toggle = document.createElement("button");
    toggle.className = "tp-act";
    toggle.textContent = b.open ? "Close temporarily" : "Reopen";
    toggle.addEventListener("click", function () { b.open = !b.open; AU.tick(); renderBuildingInspector(); });
    elInsp.appendChild(toggle);
  }
  var sell = document.createElement("button");
  sell.className = "tp-act tp-danger";
  sell.textContent = "Demolish (refund $" + Math.floor(b.def.cost / 2) + ")";
  sell.addEventListener("click", function () { bullTile(b.gx, b.gy); });
  elInsp.appendChild(sell);
}
var NEED_COLORS = { fun: PAL.sky, hunger: PAL.sunflower, thirst: PAL.mint, bladder: PAL.grape };
function openGuestInspector(ix) {
  inspGuest = ix; inspSlot = -1;
  elInsp.classList.remove("tp-hidden");
  renderGuestInspector();
}
function renderGuestInspector() {
  var g = GUESTS[inspGuest];
  if (!g || !g.active) { closeInspector(); return; }
  elInsp.innerHTML = "";
  elInsp.appendChild(inspHeader(g.role === 1 ? g.name + " (Janitor)" : g.name));
  if (g.role === 0) {
    var face = g.happy >= 70 ? "😄" : g.happy >= 40 ? "😐" : "😠";
    elInsp.appendChild(row("Mood", face + " " + Math.round(g.happy)));
    elInsp.appendChild(row("Cash", "$" + Math.round(g.money)));
    var needs = [["Fun", g.fun, "fun"], ["Food", g.hunger, "hunger"], ["Drink", g.thirst, "thirst"], ["Bladder", g.bladder, "bladder"]];
    needs.forEach(function (n) {
      var lab = document.createElement("div");
      lab.className = "tp-dim"; lab.style.fontSize = "10px"; lab.textContent = n[0];
      elInsp.appendChild(lab);
      var bar = document.createElement("div");
      bar.className = "tp-needbar";
      var fill = document.createElement("i");
      fill.style.width = Math.round(n[1]) + "%";
      fill.style.background = NEED_COLORS[n[2]];
      bar.appendChild(fill);
      elInsp.appendChild(bar);
    });
    var intent =
      g.st === ST_GOTO && POIS[g.target] && POIS[g.target].slot >= 0 && B[POIS[g.target].slot] ? "Heading to " + B[POIS[g.target].slot].def.name :
      g.st === ST_QUEUE ? "Queueing" : g.st === ST_BUY ? "Buying" : g.st === ST_EAT ? "Snacking" :
      g.st === ST_SIT ? "Resting on a bench" : g.st === ST_LEAVE ? "Heading home" : "Strolling";
    elInsp.appendChild(row("Doing", intent));
    if (g.log.length > 0) {
      var logH = document.createElement("div");
      logH.className = "tp-dim"; logH.style.marginTop = "6px"; logH.style.fontSize = "10px";
      logH.textContent = "Recent:";
      elInsp.appendChild(logH);
      g.log.slice().reverse().forEach(function (e2) {
        var li = document.createElement("div");
        li.style.fontSize = "10.5px";
        li.style.color = e2.d >= 0 ? PAL.money : PAL.danger;
        li.textContent = (e2.d >= 0 ? "+" : "") + e2.d + " " + e2.c;
        elInsp.appendChild(li);
      });
    }
  } else {
    elInsp.appendChild(row("Wage", "$20/day"));
    elInsp.appendChild(row("Doing", g.st === ST_JSWEEP ? "Sweeping" : g.st === ST_JWALK ? "Walking to litter" : "Looking around"));
    var dismiss = document.createElement("button");
    dismiss.className = "tp-act tp-danger";
    dismiss.textContent = "Dismiss (stops the $20/day wage)";
    dismiss.addEventListener("click", function () {
      ECON.janitors = Math.max(0, ECON.janitors - 1);
      despawnGuest(g);
      closeInspector();
      AU.pok();
      uiToast("Janitor dismissed", 1800);
    });
    elInsp.appendChild(dismiss);
  }
}

/* ---------- modals: tickets, save/load, help ---------- */
function openModal() { elModalWrap.classList.remove("tp-hidden"); elModal.innerHTML = ""; }
function closeModal() { elModalWrap.classList.add("tp-hidden"); }
elModalWrap.addEventListener("click", function (e) { if (e.target === elModalWrap) closeModal(); });
function openTickets() {
  openModal();
  var h = document.createElement("h3"); h.textContent = "Ticket Office";
  elModal.appendChild(h);
  var lbl = document.createElement("div");
  elModal.appendChild(lbl);
  var slider = document.createElement("input");
  slider.type = "range"; slider.min = "0"; slider.max = "20"; slider.step = "1";
  slider.value = String(ECON.entryFee);
  elModal.appendChild(slider);
  var hint = document.createElement("div");
  hint.style.fontSize = "11.5px"; hint.style.marginTop = "4px";
  elModal.appendChild(hint);
  function update() {
    var fee = +slider.value;
    lbl.textContent = "Park entry fee: $" + fee;
    var pv = perceivedValue();
    var word = fee <= pv * 0.7 ? ["fair", PAL.money] : fee <= pv ? ["pricey", PAL.gold] : ["outrageous", PAL.danger];
    hint.textContent = "Guests think this is " + word[0] + " (park value ≈ $" + Math.round(pv) + ")";
    hint.style.color = word[1];
  }
  slider.addEventListener("input", function () { ECON.entryFee = +slider.value; update(); });
  update();
  var done = document.createElement("button");
  done.className = "tp-act"; done.textContent = "Done";
  done.addEventListener("click", closeModal);
  elModal.appendChild(done);
}
function openSave() {
  openModal();
  var h = document.createElement("h3"); h.textContent = "Save / Load";
  elModal.appendChild(h);
  var p = document.createElement("div");
  p.style.fontSize = "11px"; p.style.color = "#8b91a8";
  p.textContent = "This widget runs in a storage-less sandbox, so saves are copy-paste codes. Copy yours somewhere safe, paste it back anytime.";
  elModal.appendChild(p);
  var ta = document.createElement("textarea");
  ta.value = saveCode();
  ta.readOnly = true;
  ta.addEventListener("focus", function () { ta.select(); });
  elModal.appendChild(ta);
  var r1 = document.createElement("div"); r1.className = "tp-mrow";
  var copy = document.createElement("button");
  copy.className = "tp-act"; copy.textContent = "Copy save code";
  copy.addEventListener("click", function () {
    ta.select();
    /* navigator.clipboard rejects ASYNCHRONOUSLY in a null-origin sandbox;
     * only claim success when a write actually succeeded */
    function legacyCopy() {
      try {
        var ok = document.execCommand("copy");
        copy.textContent = ok ? "Copied ✓" : "Select the code and copy manually";
      } catch (e2) { copy.textContent = "Select the code and copy manually"; }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(ta.value).then(
        function () { copy.textContent = "Copied ✓"; },
        legacyCopy
      );
    } else legacyCopy();
  });
  r1.appendChild(copy);
  elModal.appendChild(r1);
  var h2 = document.createElement("h3"); h2.textContent = "Load";
  h2.style.marginTop = "10px";
  elModal.appendChild(h2);
  var ta2 = document.createElement("textarea");
  ta2.placeholder = "Paste a save code here";
  elModal.appendChild(ta2);
  var r2 = document.createElement("div"); r2.className = "tp-mrow";
  var load = document.createElement("button");
  load.className = "tp-act"; load.textContent = "Load save code";
  load.addEventListener("click", function () {
    var err = loadCode(ta2.value);
    if (err) { load.textContent = err; AU.bwomp(); }
    else { closeModal(); uiToast("Park loaded!", 2400); rebuildBunting(); AU.chime(); }
  });
  r2.appendChild(load);
  elModal.appendChild(r2);
}
el("tp-menu").addEventListener("click", function () {
  openModal();
  var h = document.createElement("h3"); h.textContent = "Sundrop Springs";
  elModal.appendChild(h);
  var help = document.createElement("div");
  help.style.fontSize = "12px";
  help.innerHTML = "";
  var lines = [
    "Build paths from the entrance plaza, then rides and stalls beside them.",
    "Rides need a path at their entrance. Guests queue, pay, and ride.",
    "Keep the park clean: bins prevent litter, janitors sweep it.",
    "Scenery makes guests (and the park rating) happier.",
    "Reach 5★ for a golden surprise.",
    "Drag to pan, wheel or pinch to zoom, backtick for debug stats."
  ];
  lines.forEach(function (s) {
    var d2 = document.createElement("div");
    d2.style.margin = "4px 0";
    d2.textContent = "• " + s;
    help.appendChild(d2);
  });
  elModal.appendChild(help);
  var done = document.createElement("button");
  done.className = "tp-act"; done.textContent = "Back to the park";
  done.addEventListener("click", closeModal);
  elModal.appendChild(done);
});

/* ---------- speed / mute ---------- */
function setSpeed(sp) {
  ECON.speed = sp; ECON.paused = sp === 0;
  el("tp-pause").classList.toggle("tp-active", sp === 0);
  el("tp-play").classList.toggle("tp-active", sp === 1);
  el("tp-fast").classList.toggle("tp-active", sp === 3);
  AU.tick();
}
el("tp-pause").addEventListener("click", function () { setSpeed(0); });
el("tp-play").addEventListener("click", function () { setSpeed(1); });
el("tp-fast").addEventListener("click", function () { setSpeed(3); });
el("tp-mute").addEventListener("click", function () {
  AU.setMuted(!AU.isMuted());
  el("tp-mute").classList.toggle("tp-muted", AU.isMuted());
});
window.addEventListener("keydown", function (e) {
  if (e.key === "Escape") {
    if (!elModalWrap.classList.contains("tp-hidden")) { closeModal(); return; }
    armedDef = -1; GHOST.active = false;
    elShelf.classList.add("tp-hidden");
    closeInspector();
  }
  if (e.key === " " && elModalWrap.classList.contains("tp-hidden")) {
    e.preventDefault();
    setSpeed(ECON.paused ? 1 : 0);
  }
});

/* ---------- boot: bake, generate, choreograph ---------- */
var booted = false, bootCamT = -1, bootFrom = null;
function boot() {
  genMap();
  registerPOIs();
  initDucks();
  /* bake the default zoom atlas in idle batches behind the splash */
  elSplashFill.style.width = "30%";
  setTimeout(function () {
    buildAtlas(2); /* zoom 1.0 */
    elSplashFill.style.width = "75%";
    setTimeout(function () {
      ensureChunks(2);
      elSplashFill.style.width = "100%";
      setTimeout(function () {
        elSplash.style.opacity = "0";
        setTimeout(function () { elSplash.classList.add("tp-hidden"); }, 520);
        /* first-30-seconds choreography: glide from overview down to the gate */
        centerCamOn(N / 2, N / 2);
        bootFrom = { x: CAM.x, y: CAM.y };
        bootCamT = 0;
        booted = true;
        showGoal();
        uiToast("Welcome to Sundrop Springs!", 3200);
      }, 200);
    }, 30);
  }, 30);
}
function bootCam(dtv) {
  if (bootCamT < 0) return;
  bootCamT += dtv / 1.8;
  var t = Math.min(1, bootCamT);
  var e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  var z = zoom();
  var tx = wx(GATE_GX, GATE_GY - 4) - viewW / z / 2;
  var ty = wy(GATE_GX, GATE_GY - 4) - viewH / z / 2;
  CAM.x = bootFrom.x + (tx - bootFrom.x) * e;
  CAM.y = bootFrom.y + (ty - bootFrom.y) * e;
  if (t >= 1) bootCamT = -1;
}

/* ---------- main loop ---------- */
var acc = 0, lastT = performance.now(), hudT = 0, inspT = 0;
function frame(now) {
  requestAnimationFrame(frame);
  if (!booted) return;
  var dtMs = Math.min(100, now - lastT);
  lastT = now;
  var timeS = now / 1000;
  if (!document.hidden && !ECON.paused) {
    acc += (dtMs / 1000) * ECON.speed;
    var steps = 0;
    while (acc >= SIM_DT && steps < 4 * ECON.speed) {
      simTick();
      acc -= SIM_DT;
      steps++;
    }
    if (steps >= 4 * ECON.speed) acc = 0;
  }
  rebuildFieldsBudget();
  camInertia();
  bootCam(dtMs / 1000);
  var alpha = ECON.paused ? 1 : Math.min(1, acc / SIM_DT);
  render(alpha, timeS, dtMs / 1000);
  hudFrame();
  pumpToasts(dtMs);
  hudT += dtMs;
  if (hudT > 250) {
    hudT = 0;
    hudSlow();
    AU.ambient(guestCount() / GUEST_CAP);
    if (guestCount() > 20 && rng() < 0.04) AU.calliopePhrase();
  }
  inspT += dtMs;
  if (inspT > 600) {
    inspT = 0;
    if (inspGuest >= 0) renderGuestInspector();
    else if (inspSlot >= 0 && B[inspSlot]) {
      /* update only the dynamic cells; a full rebuild would detach the
       * stepper/close buttons out from under an in-flight click */
      var bi = B[inspSlot];
      var er = document.getElementById("tp-i-riders");
      var ee = document.getElementById("tp-i-earned");
      var eq = document.getElementById("tp-i-queue");
      if (er) er.textContent = String(bi.ridersToday);
      if (ee) ee.textContent = "$" + Math.round(bi.earnedToday);
      if (eq) eq.textContent = bi.queue.length + " / 10";
    }
  }
}
document.addEventListener("visibilitychange", function () {
  if (document.hidden) AU.suspend(); else AU.resume();
});
boot();
requestAnimationFrame(frame);
})();
