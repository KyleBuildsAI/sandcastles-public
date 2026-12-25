/* ---------- sprite atlas: parametric painters, vector re-render per zoom ----------
 * Painters draw in zoom-1 px with origin at the sprite ANCHOR:
 *  - buildings/scenery: the south (bottom) tip of their footprint diamond
 *  - guests: the feet center
 * The packer re-runs every painter under the zoom scale, so sprites stay
 * crisp at every zoom step (blits are always 1:1, never scaled).
 */
var SPRITES = [];
var SPR_IX = {};
function reg(name, w, h, ax, ay, draw) {
  SPR_IX[name] = SPRITES.length;
  SPRITES.push({ name: name, w: w, h: h, ax: ax, ay: ay, draw: draw });
}
var atlases = {}; /* zoom-index -> { cv, map: name -> {x,y,w,h,ax,ay} } */
function buildAtlas(zi) {
  var s = ZSTEPS[zi];
  var pad = 2, shelfX = pad, shelfY = pad, shelfH = 0;
  var W = 2048 * (s > 1 ? 2 : 1);
  var est = [];
  for (var i = 0; i < SPRITES.length; i++) {
    var sp = SPRITES[i];
    var w = Math.ceil(sp.w * s) + pad, h = Math.ceil(sp.h * s) + pad;
    if (shelfX + w > W) { shelfX = pad; shelfY += shelfH + pad; shelfH = 0; }
    est.push({ x: shelfX, y: shelfY, w: w - pad, h: h - pad });
    shelfX += w; if (h - pad > shelfH) shelfH = h - pad;
  }
  var H = shelfY + shelfH + pad;
  var cv = document.createElement("canvas");
  cv.width = W; cv.height = H;
  var g = cv.getContext("2d");
  g.imageSmoothingEnabled = true;
  var map = {};
  for (var j = 0; j < SPRITES.length; j++) {
    var spr = SPRITES[j], e = est[j];
    g.save();
    g.translate(e.x + spr.ax * s, e.y + spr.ay * s);
    g.scale(s, s);
    spr.draw(g);
    g.restore();
    map[spr.name] = { x: e.x, y: e.y, w: e.w, h: e.h, ax: spr.ax * s, ay: spr.ay * s };
  }
  atlases[zi] = { cv: cv, map: map };
  return atlases[zi];
}
function atlas() { return atlases[CAM.zi] || buildAtlas(CAM.zi); }

/* ---------- painter helper kit ---------- */
function diamondPath(g, cx, cy, hw, hh) {
  g.beginPath();
  g.moveTo(cx, cy - hh); g.lineTo(cx + hw, cy); g.lineTo(cx, cy + hh); g.lineTo(cx - hw, cy);
  g.closePath();
}
/* iso prism: footprint half-width hw (px), half-depth hh, height hg; anchor at bottom tip (0,0) */
function isoBox(g, hw, hh, hg, color, opt) {
  var topY = -hg;
  g.fillStyle = shR(color);
  g.beginPath(); g.moveTo(0, 0); g.lineTo(hw, -hh); g.lineTo(hw, -hh + topY); g.lineTo(0, topY); g.closePath(); g.fill();
  g.fillStyle = shL(color);
  g.beginPath(); g.moveTo(0, 0); g.lineTo(-hw, -hh); g.lineTo(-hw, -hh + topY); g.lineTo(0, topY); g.closePath(); g.fill();
  g.fillStyle = (opt && opt.topColor) || color;
  diamondPath(g, 0, topY - hh, hw, hh); g.fill();
  g.strokeStyle = PAL.rim; g.lineWidth = 1; g.globalAlpha = 0.8;
  g.beginPath(); g.moveTo(0, topY - hh * 2); g.lineTo(-hw, topY - hh); g.stroke();
  g.globalAlpha = 1;
}
/* scalloped 2-color striped awning: width w, depth d, at y (top edge), stripes count n */
function awning(g, w, d, y, ca, cb, n) {
  n = n || 6;
  var sw = w / n;
  for (var i = 0; i < n; i++) {
    g.fillStyle = (i % 2 === 0) ? ca : cb;
    g.fillRect(-w / 2 + i * sw, y, sw + 0.5, d);
  }
  g.fillStyle = (n % 2 === 0) ? ca : cb;
  for (var k = 0; k < n; k++) {
    g.fillStyle = (k % 2 === 0) ? ca : cb;
    g.beginPath();
    g.arc(-w / 2 + k * sw + sw / 2, y + d, sw / 2, 0, Math.PI);
    g.fill();
  }
  g.strokeStyle = PAL.rim; g.lineWidth = 1; g.globalAlpha = 0.7;
  g.beginPath(); g.moveTo(-w / 2, y + 0.5); g.lineTo(w / 2, y + 0.5); g.stroke();
  g.globalAlpha = 1;
}
function post(g, x, y0, y1, c) {
  g.strokeStyle = c; g.lineWidth = 2; g.lineCap = "round";
  g.beginPath(); g.moveTo(x, y0); g.lineTo(x, y1); g.stroke();
}
function ellipseShadowPath(g, cx, cy, rx, ry) {
  g.beginPath(); g.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
}
function cone(g, cx, baseY, r, hg, ca, cb, stripes) {
  var n = stripes || 8;
  for (var i = 0; i < n; i++) {
    var a0 = -Math.PI + (i / n) * Math.PI, a1 = -Math.PI + ((i + 1) / n) * Math.PI;
    g.fillStyle = (i % 2 === 0) ? ca : cb;
    g.beginPath();
    g.moveTo(cx, baseY - hg);
    g.lineTo(cx + Math.cos(a0) * r, baseY + Math.sin(a0) * r * 0.45 + r * 0.18);
    g.lineTo(cx + Math.cos(a1) * r, baseY + Math.sin(a1) * r * 0.45 + r * 0.18);
    g.closePath(); g.fill();
  }
  g.fillStyle = PAL.cream;
  g.beginPath(); g.arc(cx, baseY - hg, 2.2, 0, Math.PI * 2); g.fill();
}
function bubbleIcon(g, kind, x, y) {
  /* hand-doodled 2px round-cap stroke icons inside a cream bubble */
  g.fillStyle = PAL.cream;
  g.beginPath();
  g.arc(x, y, 7.5, 0, Math.PI * 2); g.fill();
  g.beginPath(); g.moveTo(x - 3, y + 6.4); g.lineTo(x - 1, y + 10); g.lineTo(x + 2.2, y + 6.4); g.closePath(); g.fill();
  g.strokeStyle = PAL.outline; g.lineWidth = 1.8; g.lineCap = "round"; g.lineJoin = "round";
  g.fillStyle = PAL.outline;
  if (kind === 0) { /* drumstick: hungry */
    g.beginPath(); g.arc(x - 1.5, y - 1.5, 3, 0.6, 5.2); g.stroke();
    g.beginPath(); g.moveTo(x + 1, y + 1); g.lineTo(x + 4, y + 4); g.stroke();
  } else if (kind === 1) { /* cup: thirsty */
    g.beginPath(); g.moveTo(x - 3, y - 3.5); g.lineTo(x - 2, y + 4); g.lineTo(x + 2, y + 4); g.lineTo(x + 3, y - 3.5); g.closePath(); g.stroke();
  } else if (kind === 2) { /* toilet */
    g.beginPath(); g.arc(x, y + 1.2, 3.4, 0, Math.PI); g.stroke();
    g.strokeRect(x - 2.2, y - 4.2, 4.4, 4.4);
  } else if (kind === 3) { /* star: wants fun */
    starPath(g, x, y, 4.4, 2, 5); g.stroke();
  } else if (kind === 4) { /* storm cloud: angry */
    g.beginPath(); g.arc(x - 2, y - 1, 2.6, Math.PI * 0.5, Math.PI * 1.6); g.arc(x + 2, y - 1.4, 2.8, Math.PI, Math.PI * 2.2); g.stroke();
    g.beginPath(); g.moveTo(x + 0.5, y + 2); g.lineTo(x - 1.5, y + 5); g.stroke();
  } else if (kind === 5) { /* $ wince: too pricey */
    g.font = "bold 9px sans-serif"; g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText("$", x, y + 0.5);
    g.beginPath(); g.moveTo(x - 4.6, y - 4); g.lineTo(x + 4.6, y + 4); g.stroke();
  } else if (kind === 6) { /* clock: queue too long */
    g.beginPath(); g.arc(x, y, 4.2, 0, Math.PI * 2); g.stroke();
    g.beginPath(); g.moveTo(x, y); g.lineTo(x, y - 3); g.moveTo(x, y); g.lineTo(x + 2.2, y + 1); g.stroke();
  } else { /* sparkle face: happy */
    g.beginPath(); g.arc(x - 1.8, y - 1, 0.9, 0, Math.PI * 2); g.fill();
    g.beginPath(); g.arc(x + 1.8, y - 1, 0.9, 0, Math.PI * 2); g.fill();
    g.beginPath(); g.arc(x, y + 1, 2.8, 0.15 * Math.PI, 0.85 * Math.PI); g.stroke();
  }
}
function starPath(g, cx, cy, ro, ri, n) {
  g.beginPath();
  for (var i = 0; i < n * 2; i++) {
    var r = (i % 2 === 0) ? ro : ri;
    var a = -Math.PI / 2 + (i * Math.PI) / n;
    var px = cx + Math.cos(a) * r, py = cy + Math.sin(a) * r;
    if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
  }
  g.closePath();
}

/* ---------- chunk-drawn tiles (not atlas sprites; cheap fills) ----------
 * (sx, sy) = NORTH tip of the tile diamond.
 */
function drawGrass(g, sx, sy, parity) {
  g.fillStyle = parity ? PAL.grassA : PAL.grassB;
  g.beginPath();
  g.moveTo(sx, sy); g.lineTo(sx + HW, sy + HH); g.lineTo(sx, sy + TH); g.lineTo(sx - HW, sy + HH);
  g.closePath(); g.fill();
}
function drawPlaza(g, sx, sy) {
  g.fillStyle = PAL.paver;
  g.beginPath();
  g.moveTo(sx, sy); g.lineTo(sx + HW, sy + HH); g.lineTo(sx, sy + TH); g.lineTo(sx - HW, sy + HH);
  g.closePath(); g.fill();
  g.strokeStyle = PAL.gold; g.globalAlpha = 0.25; g.lineWidth = 1;
  g.beginPath(); g.moveTo(sx - HW / 2, sy + HH * 0.75); g.lineTo(sx + HW / 2, sy + HH * 1.25); g.stroke();
  g.globalAlpha = 1;
}
function drawWater(g, sx, sy, frame, wmask) {
  /* wmask: water-neighbor bits N=1 E=2 S=4 W=8; foam only along land edges */
  g.fillStyle = PAL.water;
  g.beginPath();
  g.moveTo(sx, sy); g.lineTo(sx + HW, sy + HH); g.lineTo(sx, sy + TH); g.lineTo(sx - HW, sy + HH);
  g.closePath(); g.fill();
  if (wmask === 15) {
    g.fillStyle = PAL.waterDeep; g.globalAlpha = 0.55;
    g.beginPath();
    g.moveTo(sx, sy); g.lineTo(sx + HW, sy + HH); g.lineTo(sx, sy + TH); g.lineTo(sx - HW, sy + HH);
    g.closePath(); g.fill();
    g.globalAlpha = 1;
  } else {
    g.strokeStyle = PAL.foam; g.lineWidth = 1.6; g.lineCap = "round"; g.globalAlpha = 0.4;
    g.beginPath();
    if (!(wmask & 1)) { g.moveTo(sx, sy + 2); g.lineTo(sx + HW - 4, sy + HH); }
    if (!(wmask & 2)) { g.moveTo(sx + HW - 4, sy + HH); g.lineTo(sx, sy + TH - 2); }
    if (!(wmask & 4)) { g.moveTo(sx, sy + TH - 2); g.lineTo(sx - HW + 4, sy + HH); }
    if (!(wmask & 8)) { g.moveTo(sx - HW + 4, sy + HH); g.lineTo(sx, sy + 2); }
    g.stroke();
    g.globalAlpha = 1;
  }
  if (frame === 1) {
    g.strokeStyle = PAL.sparkle; g.lineWidth = 1.2; g.lineCap = "round"; g.globalAlpha = 0.9;
    g.beginPath(); g.moveTo(sx - 8, sy + HH - 3); g.lineTo(sx - 2, sy + HH - 3); g.stroke();
    g.beginPath(); g.moveTo(sx + 6, sy + HH + 5); g.lineTo(sx + 11, sy + HH + 5); g.stroke();
    g.globalAlpha = 1;
  }
}
/* sandstone path with curb + broken joint dashes, autotiled by 4-bit mask */
function drawPath(g, sx, sy, mask) {
  var cy = sy + HH;
  g.fillStyle = PAL.paver;
  g.beginPath();
  g.moveTo(sx, sy); g.lineTo(sx + HW, cy); g.lineTo(sx, sy + TH); g.lineTo(sx - HW, cy);
  g.closePath(); g.fill();
  g.fillStyle = PAL.paverMid; g.globalAlpha = 0.45;
  g.beginPath();
  g.moveTo(sx, sy + 5); g.lineTo(sx + HW - 10, cy); g.lineTo(sx, sy + TH - 5); g.lineTo(sx - HW + 10, cy);
  g.closePath(); g.fill();
  g.globalAlpha = 1;
  g.strokeStyle = PAL.joint; g.lineWidth = 1; g.globalAlpha = 0.6;
  g.setLineDash([3, 4]);
  g.beginPath(); g.moveTo(sx - HW / 2, cy - HH / 4); g.lineTo(sx + HW / 2, cy + HH / 4); g.stroke();
  g.setLineDash([]);
  g.globalAlpha = 1;
  /* curb on edges with NO connection. edge order: N=1 (up-right), E=2 (down-right), S=4 (down-left), W=8 (up-left) */
  g.strokeStyle = PAL.curb; g.lineWidth = 2; g.lineCap = "round";
  g.beginPath();
  if (!(mask & 1)) { g.moveTo(sx, sy + 1.5); g.lineTo(sx + HW - 2, cy); }
  if (!(mask & 2)) { g.moveTo(sx + HW - 2, cy); g.lineTo(sx, sy + TH - 1.5); }
  if (!(mask & 4)) { g.moveTo(sx, sy + TH - 1.5); g.lineTo(sx - HW + 2, cy); }
  if (!(mask & 8)) { g.moveTo(sx - HW + 2, cy); g.lineTo(sx, sy + 1.5); }
  g.stroke();
}
function drawLitter(g, sx, sy, count) {
  var cy = sy + HH;
  g.strokeStyle = PAL.outline; g.lineWidth = 1.4; g.lineCap = "round";
  for (var i = 0; i < Math.min(3, count); i++) {
    var ox = sx + ((i * 37) % 22) - 11, oy = cy + ((i * 23) % 10) - 5;
    if (i % 3 === 0) { /* crumpled cup */
      g.fillStyle = PAL.cream;
      g.beginPath(); g.moveTo(ox - 2.4, oy - 3); g.lineTo(ox - 1.6, oy + 2.4); g.lineTo(ox + 1.8, oy + 2.4); g.lineTo(ox + 2.6, oy - 3); g.closePath();
      g.fill(); g.stroke();
    } else if (i % 3 === 1) { /* wrapper */
      g.fillStyle = PAL.coral;
      g.beginPath(); g.moveTo(ox - 3, oy); g.lineTo(ox - 1, oy - 2.4); g.lineTo(ox + 1, oy + 1.4); g.lineTo(ox + 3, oy - 1.2); g.lineTo(ox + 1.4, oy + 2.6); g.closePath();
      g.fill(); g.stroke();
    } else { /* dropped cone */
      g.fillStyle = PAL.sunflower;
      g.beginPath(); g.moveTo(ox - 2, oy - 2); g.lineTo(ox + 2.6, oy - 0.6); g.lineTo(ox - 0.4, oy + 2.8); g.closePath();
      g.fill(); g.stroke();
      g.fillStyle = "#f4a4c0";
      g.beginPath(); g.arc(ox - 2.2, oy - 2.4, 1.7, 0, Math.PI * 2); g.fill(); g.stroke();
    }
  }
}
/* cliff faces for the floating island: drawn along south-west and south-east map edges */
function drawCliff(g, sx, sy, side) {
  var depth = 46;
  var c = side === 0 ? PAL.cliffL : PAL.cliffR;
  g.fillStyle = c;
  g.beginPath();
  if (side === 0) { /* SW edge face: from west corner to south corner */
    g.moveTo(sx - HW, sy + HH); g.lineTo(sx, sy + TH);
    g.lineTo(sx, sy + TH + depth); g.lineTo(sx - HW, sy + HH + depth);
  } else { /* SE edge face */
    g.moveTo(sx + HW, sy + HH); g.lineTo(sx, sy + TH);
    g.lineTo(sx, sy + TH + depth); g.lineTo(sx + HW, sy + HH + depth);
  }
  g.closePath(); g.fill();
  g.strokeStyle = PAL.strata; g.lineWidth = 2; g.globalAlpha = 0.7;
  for (var i = 1; i <= 2; i++) {
    var off = 12 * i + (side === 0 ? 4 : 9);
    g.beginPath();
    if (side === 0) { g.moveTo(sx - HW, sy + HH + off); g.lineTo(sx, sy + TH + off); }
    else { g.moveTo(sx, sy + TH + off); g.lineTo(sx + HW, sy + HH + off); }
    g.stroke();
  }
  g.globalAlpha = 1;
  /* overhanging grass lip */
  g.strokeStyle = PAL.grassLip; g.lineWidth = 3; g.lineCap = "round";
  g.beginPath();
  if (side === 0) { g.moveTo(sx - HW, sy + HH + 1); g.lineTo(sx, sy + TH + 1); }
  else { g.moveTo(sx, sy + TH + 1); g.lineTo(sx + HW, sy + HH + 1); }
  g.stroke();
}

/* ---------- scenery sprite painters ---------- */
reg("oak0", 44, 56, 22, 54, function (g) {
  post(g, 0, -8, -18, PAL.woodD);
  g.fillStyle = PAL.grassLip;
  g.beginPath(); g.arc(-9, -28, 12, 0, Math.PI * 2); g.arc(9, -26, 11, 0, Math.PI * 2); g.fill();
  g.fillStyle = PAL.grassA;
  g.beginPath(); g.arc(0, -36, 14, 0, Math.PI * 2); g.arc(-10, -25, 10, 0, Math.PI * 2); g.fill();
  g.fillStyle = lit(PAL.grassA);
  g.beginPath(); g.arc(-5, -40, 7, 0, Math.PI * 2); g.fill();
});
reg("oak1", 44, 52, 22, 50, function (g) {
  post(g, 0, -6, -16, PAL.woodD);
  g.fillStyle = PAL.grassLip;
  g.beginPath(); g.arc(7, -24, 12, 0, Math.PI * 2); g.fill();
  g.fillStyle = PAL.grassA;
  g.beginPath(); g.arc(-6, -30, 13, 0, Math.PI * 2); g.arc(4, -36, 9, 0, Math.PI * 2); g.fill();
  g.fillStyle = lit(PAL.grassA);
  g.beginPath(); g.arc(-9, -34, 6, 0, Math.PI * 2); g.fill();
});
reg("pine", 36, 62, 18, 60, function (g) {
  post(g, 0, -4, -12, PAL.woodD);
  var c3 = ["#3f8a4f", "#4a9b5e", "#58b06b"];
  for (var i = 0; i < 3; i++) {
    var w = 16 - i * 4, y = -14 - i * 13;
    g.fillStyle = c3[i];
    g.beginPath(); g.moveTo(0, y - 16); g.lineTo(w, y); g.lineTo(-w, y); g.closePath(); g.fill();
    g.fillStyle = lit(c3[i]); g.globalAlpha = 0.5;
    g.beginPath(); g.moveTo(0, y - 16); g.lineTo(-w, y); g.lineTo(-w * 0.4, y); g.closePath(); g.fill();
    g.globalAlpha = 1;
  }
});
reg("flower0", 36, 22, 18, 18, function (g) {
  isoBox(g, 14, 7, 5, PAL.woodL);
  g.fillStyle = PAL.grassA; diamondPath(g, 0, -12, 12, 5.4); g.fill();
  var cs = [PAL.raspberry, PAL.sunflower, PAL.raspberry, PAL.cream, PAL.sunflower];
  for (var i = 0; i < 5; i++) {
    g.fillStyle = cs[i];
    g.beginPath(); g.arc(-8 + i * 4, -12 + ((i % 2) * 3 - 1.4), 1.8, 0, Math.PI * 2); g.fill();
  }
});
reg("flower1", 36, 22, 18, 18, function (g) {
  isoBox(g, 14, 7, 5, PAL.woodL);
  g.fillStyle = PAL.grassA; diamondPath(g, 0, -12, 12, 5.4); g.fill();
  var cs = [PAL.grape, PAL.cream, PAL.coral, PAL.grape, PAL.coral];
  for (var i = 0; i < 5; i++) {
    g.fillStyle = cs[i];
    g.beginPath(); g.arc(-8 + i * 4, -12 + ((i % 2) * -3 + 1.4), 1.8, 0, Math.PI * 2); g.fill();
  }
});
reg("bench", 34, 26, 17, 22, function (g) {
  g.strokeStyle = PAL.cream; g.lineWidth = 2; g.lineCap = "round";
  g.beginPath(); g.moveTo(-11, -2); g.lineTo(-11, -10); g.moveTo(11, -2); g.lineTo(11, -10); g.stroke();
  g.fillStyle = PAL.woodL; g.fillRect(-14, -13, 28, 4.4);
  g.fillStyle = PAL.woodD; g.fillRect(-14, -20, 28, 3.4);
  g.fillStyle = lit(PAL.woodL); g.fillRect(-14, -13, 28, 1.2);
});
reg("bin", 22, 26, 11, 22, function (g) {
  g.fillStyle = shR(PAL.mint);
  g.beginPath(); g.moveTo(-7, -18); g.lineTo(-5.4, -2); g.lineTo(5.4, -2); g.lineTo(7, -18); g.closePath(); g.fill();
  g.fillStyle = PAL.mint;
  g.beginPath(); g.moveTo(-7, -18); g.lineTo(-5.4, -2); g.lineTo(0, -2); g.lineTo(0, -18); g.closePath(); g.fill();
  g.fillStyle = PAL.cream;
  g.beginPath(); g.ellipse(0, -19, 8, 3.4, 0, 0, Math.PI * 2); g.fill();
  g.fillStyle = shL(PAL.cream);
  g.beginPath(); g.ellipse(0, -19, 4.4, 1.8, 0, 0, Math.PI * 2); g.fill();
});
reg("lamp", 20, 56, 10, 52, function (g) {
  post(g, 0, 0, -34, PAL.cream);
  g.fillStyle = PAL.gold; g.globalAlpha = 0.22;
  g.beginPath(); g.arc(0, -38, 11, 0, Math.PI * 2); g.fill();
  g.globalAlpha = 1;
  g.fillStyle = PAL.sunflower;
  g.beginPath(); g.arc(0, -38, 4.4, 0, Math.PI * 2); g.fill();
  g.fillStyle = PAL.cream; g.fillRect(-2.4, -45, 4.8, 3);
});
reg("topiary", 30, 42, 15, 38, function (g) {
  isoBox(g, 9, 4.4, 6, PAL.woodL);
  g.fillStyle = PAL.grassLip;
  g.beginPath();
  g.arc(0, -20, 7, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = PAL.grassA;
  g.beginPath();
  g.arc(-1, -21, 6, 0, Math.PI * 2);
  g.arc(5, -28, 4.4, 0, Math.PI * 2);
  g.arc(8.4, -33, 2.6, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = PAL.cream;
  g.beginPath(); g.arc(4, -14, 1.6, 0, Math.PI * 2); g.fill();
});
reg("flagpole", 22, 60, 8, 56, function (g) {
  post(g, 0, 0, -46, PAL.cream);
  g.fillStyle = PAL.raspberry;
  g.beginPath(); g.moveTo(1, -46); g.lineTo(14, -42); g.lineTo(1, -38); g.closePath(); g.fill();
});
reg("fountain0", 72, 56, 36, 40, function (g) { fountainDraw(g, 0); });
reg("fountain1", 72, 56, 36, 40, function (g) { fountainDraw(g, 1); });
function fountainDraw(g, fr) {
  g.fillStyle = shL(PAL.cream); diamondPath(g, 0, -10, 32, 15); g.fill();
  g.fillStyle = PAL.water; diamondPath(g, 0, -10, 26, 12); g.fill();
  g.fillStyle = PAL.cream; isoBox(g, 6, 3, 12, PAL.cream);
  g.strokeStyle = PAL.foam; g.lineWidth = 2; g.lineCap = "round"; g.globalAlpha = 0.95;
  for (var i = 0; i < 4; i++) {
    var a = (i / 4) * Math.PI * 2 + fr * 0.4;
    var ex = Math.cos(a) * 16, ey = Math.sin(a) * 7 - 8;
    g.beginPath(); g.moveTo(0, -22); g.quadraticCurveTo(ex * 0.6, -30, ex, ey); g.stroke();
  }
  g.globalAlpha = 1;
  g.fillStyle = PAL.sparkle;
  g.beginPath(); g.arc(fr ? 10 : -12, -9, 1.4, 0, Math.PI * 2); g.fill();
}
reg("duck0", 16, 14, 8, 11, function (g) { duckDraw(g, 1); });
reg("duck1", 16, 14, 8, 11, function (g) { duckDraw(g, -1); });
function duckDraw(g, flip) {
  g.save(); g.scale(flip, 1);
  g.fillStyle = PAL.cream;
  g.beginPath(); g.ellipse(0, -3, 5.4, 3.6, 0, 0, Math.PI * 2); g.fill();
  g.beginPath(); g.arc(4, -7.4, 2.8, 0, Math.PI * 2); g.fill();
  g.fillStyle = PAL.sunflower;
  g.beginPath(); g.moveTo(6.4, -7.6); g.lineTo(9.4, -6.8); g.lineTo(6.4, -6); g.closePath(); g.fill();
  g.fillStyle = PAL.outline;
  g.beginPath(); g.arc(4.6, -8, 0.7, 0, Math.PI * 2); g.fill();
  g.strokeStyle = PAL.outline; g.lineWidth = 1; g.globalAlpha = 0.85;
  g.beginPath(); g.ellipse(0, -3, 5.6, 3.8, 0, 0, Math.PI * 2); g.stroke();
  g.globalAlpha = 1; g.restore();
}

/* ---------- stall painters (shared kit: 1x1 booth + scallop awning + finial) ---------- */
function stallBase(g, ca, cb, body) {
  isoBox(g, 24, 12, 22, body || PAL.cream);
  awning(g, 44, 7, -46, ca, cb, 6);
  post(g, -21, -4, -40, PAL.cream);
  post(g, 21, -4, -40, PAL.cream);
  /* counter window */
  g.fillStyle = shR("#9a8a78");
  g.fillRect(-12, -32, 24, 11);
  g.fillStyle = lit(PAL.cream);
  g.fillRect(-12, -21.4, 24, 2);
}
reg("stall_scoops", 64, 78, 32, 60, function (g) {
  stallBase(g, PAL.coral, PAL.cream);
  cone(g, 0, -52, 7, 14, PAL.sunflower, PAL.sunflower, 2);
  g.fillStyle = "#f4a4c0";
  g.beginPath(); g.arc(0, -66, 5.4, 0, Math.PI * 2); g.fill();
  g.fillStyle = PAL.cream;
  g.beginPath(); g.arc(-1.6, -68, 1.6, 0, Math.PI * 2); g.fill();
});
reg("stall_grill", 64, 80, 32, 60, function (g) {
  stallBase(g, PAL.raspberry, PAL.sunflower);
  g.fillStyle = shL("#8a8d99");
  g.fillRect(8, -64, 5, 16);
  g.fillStyle = lit("#8a8d99");
  g.fillRect(8, -64, 2, 16);
});
reg("stall_lemon", 64, 82, 32, 60, function (g) {
  stallBase(g, PAL.sunflower, PAL.sky);
  g.fillStyle = PAL.sunflower;
  g.beginPath(); g.arc(0, -58, 7, 0, Math.PI * 2); g.fill();
  g.fillStyle = PAL.cream;
  g.beginPath(); g.arc(0, -58, 5, 0, Math.PI * 2); g.fill();
  g.strokeStyle = PAL.sunflower; g.lineWidth = 1.4;
  for (var i = 0; i < 6; i++) {
    var a = (i / 6) * Math.PI * 2;
    g.beginPath(); g.moveTo(0, -58); g.lineTo(Math.cos(a) * 4.4, -58 + Math.sin(a) * 4.4); g.stroke();
  }
});
reg("stall_balloon", 56, 86, 28, 56, function (g) {
  isoBox(g, 18, 9, 14, PAL.cream, { topColor: PAL.sky });
  g.fillStyle = shR(PAL.woodL); g.fillRect(-2, -34, 3, 22);
  var cs = [PAL.raspberry, PAL.sunflower, PAL.sky, PAL.mint, PAL.grape, PAL.coral];
  for (var i = 0; i < 6; i++) {
    var bx = -14 + (i % 3) * 13 + (i > 2 ? 6 : 0), by = -52 - (i % 2) * 9 - (i > 2 ? 5 : 0);
    g.strokeStyle = PAL.outline; g.lineWidth = 0.8; g.globalAlpha = 0.7;
    g.beginPath(); g.moveTo(bx, by + 7); g.lineTo(0, -33); g.stroke();
    g.globalAlpha = 1;
    g.fillStyle = cs[i];
    g.beginPath(); g.ellipse(bx, by, 5, 6.2, 0, 0, Math.PI * 2); g.fill();
    g.fillStyle = lit(cs[i]);
    g.beginPath(); g.ellipse(bx - 1.6, by - 1.8, 1.6, 2.2, 0, 0, Math.PI * 2); g.fill();
  }
});
reg("stall_restroom", 60, 64, 30, 50, function (g) {
  isoBox(g, 22, 11, 24, PAL.mint, { topColor: lit(PAL.mint) });
  g.fillStyle = shR(PAL.cream); g.fillRect(-6, -26, 12, 18);
  g.fillStyle = shL(PAL.cream); g.fillRect(-6, -26, 5, 18);
  g.fillStyle = PAL.cream; g.fillRect(-3, -44, 6, 5);
  g.fillStyle = PAL.outline; g.font = "bold 8px sans-serif"; g.textAlign = "center";
  g.fillText("WC", 0, -30);
});
