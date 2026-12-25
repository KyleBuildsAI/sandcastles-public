/* ---------- ride painters ----------
 * Footprint w x h tiles => base diamond half-width (w+h)/2*HW px at anchor
 * (south tip). All rides bake their animation as atlas frames; only the
 * drop-tower car and coaster train are positioned by code at render time.
 */

/* Carousel 2x2 - 6 rotation frames, horses bob on alternating frames */
function carouselDraw(g, fr) {
  var R = 38;
  g.fillStyle = shL(PAL.cream); diamondPath(g, 0, -32, 60, 30); g.fill();
  g.fillStyle = PAL.cream; diamondPath(g, 0, -34, 54, 27); g.fill();
  g.fillStyle = shR(PAL.cream);
  g.beginPath(); g.ellipse(0, -34, 42, 19, 0, 0, Math.PI * 2); g.fill();
  g.fillStyle = mix(PAL.cream, PAL.shadeTo, 0.08);
  g.beginPath(); g.ellipse(0, -36, 42, 19, 0, 0, Math.PI * 2); g.fill();
  post(g, 0, -36, -78, PAL.cream);
  var horseCols = [PAL.raspberry, PAL.sky, PAL.mint, PAL.grape, PAL.coral, PAL.sunflower];
  for (var i = 0; i < 6; i++) {
    var a = (i / 6) * Math.PI * 2 + (fr / 6) * (Math.PI / 3);
    var hx = Math.cos(a) * R * 0.86, hy = -36 + Math.sin(a) * R * 0.40;
    var bob = ((i + fr) % 2) * 2.4;
    var behind = Math.sin(a) < 0;
    g.globalAlpha = behind ? 0.45 : 1;
    post(g, hx, hy - 2, -66, mix(PAL.cream, PAL.shadeTo, behind ? 0.4 : 0.12));
    g.fillStyle = horseCols[i];
    g.beginPath(); g.ellipse(hx, hy - 16 - bob, 7, 4.6, 0, 0, Math.PI * 2); g.fill();
    g.beginPath(); g.arc(hx + 5.4, hy - 19.4 - bob, 2.8, 0, Math.PI * 2); g.fill();
    g.strokeStyle = horseCols[i]; g.lineWidth = 1.6; g.lineCap = "round";
    g.beginPath(); g.moveTo(hx - 3, hy - 12 - bob); g.lineTo(hx - 3.6, hy - 8 - bob);
    g.moveTo(hx + 3, hy - 12 - bob); g.lineTo(hx + 3.6, hy - 8 - bob); g.stroke();
    g.globalAlpha = 1;
  }
  cone(g, 0, -64, 46, 26, PAL.sunflower, PAL.raspberry, 10);
  g.fillStyle = PAL.gold;
  starPath(g, 0, -94, 5, 2.2, 5); g.fill();
}
for (var cf = 0; cf < 6; cf++) {
  (function (f) { reg("carousel" + f, 130, 110, 65, 102, function (g) { carouselDraw(g, f); }); })(cf);
}

/* Whirl-a-Cup 2x2 - 4 platter frames, cups baked per frame */
function teacupDraw(g, fr) {
  g.fillStyle = shL(PAL.mint); diamondPath(g, 0, -30, 58, 29); g.fill();
  g.fillStyle = PAL.mint; diamondPath(g, 0, -32, 52, 26); g.fill();
  g.fillStyle = mix(PAL.mint, PAL.shadeTo, 0.18);
  g.beginPath(); g.ellipse(0, -32, 40, 18, 0, 0, Math.PI * 2); g.fill();
  g.fillStyle = lit(PAL.mint);
  g.beginPath(); g.ellipse(0, -34, 40, 18, 0, 0, Math.PI * 2); g.fill();
  var cupCols = [PAL.raspberry, PAL.grape, PAL.sky];
  for (var i = 0; i < 3; i++) {
    var a = (i / 3) * Math.PI * 2 + (fr / 4) * (Math.PI * 2 / 3);
    var cx = Math.cos(a) * 24, cy = -34 + Math.sin(a) * 11;
    g.fillStyle = shR(cupCols[i]);
    g.beginPath(); g.ellipse(cx, cy - 4, 10, 7, 0, 0, Math.PI); g.fill();
    g.fillStyle = cupCols[i];
    g.beginPath(); g.ellipse(cx, cy - 5, 10, 5.4, 0, 0, Math.PI * 2); g.fill();
    g.fillStyle = PAL.cream;
    g.beginPath(); g.ellipse(cx, cy - 5.4, 7, 3.6, 0, 0, Math.PI * 2); g.fill();
    g.strokeStyle = cupCols[i]; g.lineWidth = 2;
    g.beginPath(); g.arc(cx + 11, cy - 6, 3, -1, 2); g.stroke();
  }
  cone(g, 0, -52, 13, 11, PAL.grape, PAL.cream, 6);
}
for (var tf = 0; tf < 4; tf++) {
  (function (f) { reg("teacup" + f, 126, 78, 63, 70, function (g) { teacupDraw(g, f); }); })(tf);
}

/* Star Swinger 2x2 - 8 frames, chairs flare with speed */
function swingDraw(g, fr) {
  var spin = fr / 8;
  var flare = 0.45 + 0.55 * Math.sin(Math.min(1, fr / 4) * Math.PI / 2);
  g.fillStyle = shL(PAL.sky); diamondPath(g, 0, -28, 54, 27); g.fill();
  g.fillStyle = PAL.sky; diamondPath(g, 0, -30, 48, 24); g.fill();
  post(g, 0, -30, -86, PAL.cream);
  post(g, -2.4, -30, -84, shL(PAL.cream));
  cone(g, 0, -86, 26, 16, PAL.sunflower, PAL.sky, 8);
  for (var i = 0; i < 6; i++) {
    var a = (i / 6) * Math.PI * 2 + spin * Math.PI * 2;
    var r = 10 + flare * 24;
    var hx = Math.cos(a) * r, hy = -84 + Math.sin(a) * r * 0.42 + (1 - flare) * 4;
    var drop = 16 - flare * 7;
    var behind = Math.sin(a) < 0;
    g.globalAlpha = behind ? 0.5 : 1;
    g.strokeStyle = "#cfd2de"; g.lineWidth = 1;
    g.beginPath(); g.moveTo(Math.cos(a) * 10, -88 + Math.sin(a) * 4); g.lineTo(hx, hy + drop); g.stroke();
    g.fillStyle = [PAL.raspberry, PAL.mint, PAL.sunflower, PAL.grape, PAL.coral, PAL.sky][i];
    g.fillRect(hx - 3.4, hy + drop, 6.8, 5);
    g.globalAlpha = 1;
  }
  g.fillStyle = PAL.gold; starPath(g, 0, -104, 5.4, 2.4, 5); g.fill();
}
for (var sf = 0; sf < 8; sf++) {
  (function (f) { reg("swing" + f, 120, 120, 60, 112, function (g) { swingDraw(g, f); }); })(sf);
}

/* Grand Ferris Wheel 3x3 - 8 frames, gondolas stay upright */
function ferrisDraw(g, fr) {
  var R = 44, cy = -78;
  g.fillStyle = shL(PAL.cream); diamondPath(g, 0, -46, 88, 44); g.fill();
  g.fillStyle = PAL.cream; diamondPath(g, 0, -48, 80, 40); g.fill();
  g.strokeStyle = shR(PAL.cream); g.lineWidth = 5; g.lineCap = "round";
  g.beginPath(); g.moveTo(-26, -50); g.lineTo(0, cy); g.lineTo(26, -50); g.stroke();
  g.strokeStyle = PAL.cream; g.lineWidth = 4;
  g.beginPath(); g.moveTo(-30, -48); g.lineTo(0, cy); g.lineTo(30, -48); g.stroke();
  var rot = (fr / 8) * (Math.PI / 4);
  g.strokeStyle = mix(PAL.cream, PAL.shadeTo, 0.15); g.lineWidth = 2;
  for (var i = 0; i < 8; i++) {
    var a = rot + (i / 8) * Math.PI * 2;
    g.beginPath(); g.moveTo(0, cy); g.lineTo(Math.cos(a) * R, cy + Math.sin(a) * R); g.stroke();
  }
  g.strokeStyle = PAL.raspberry; g.lineWidth = 5;
  g.beginPath(); g.arc(0, cy, R, 0, Math.PI * 2); g.stroke();
  g.strokeStyle = lit(PAL.raspberry); g.lineWidth = 1.6;
  g.beginPath(); g.arc(0, cy, R + 2.4, -Math.PI * 0.8, -Math.PI * 0.2); g.stroke();
  var gcols = [PAL.sunflower, PAL.sky, PAL.mint, PAL.grape, PAL.coral, PAL.raspberry, PAL.cream, PAL.sunflower];
  for (var k = 0; k < 8; k++) {
    var ga = rot + (k / 8) * Math.PI * 2;
    var gx = Math.cos(ga) * R, gy = cy + Math.sin(ga) * R;
    g.fillStyle = gcols[k];
    g.beginPath();
    g.moveTo(gx - 5, gy + 2); g.lineTo(gx + 5, gy + 2); g.lineTo(gx + 4, gy + 10); g.lineTo(gx - 4, gy + 10);
    g.closePath(); g.fill();
    g.fillStyle = lit(gcols[k]); g.fillRect(gx - 5, gy + 2, 10, 2);
  }
  g.fillStyle = PAL.gold; starPath(g, 0, cy, 6, 2.6, 5); g.fill();
}
for (var ff = 0; ff < 8; ff++) {
  (function (f) { reg("ferris" + f, 190, 150, 95, 142, function (g) { ferrisDraw(g, f); }); })(ff);
}

/* Spook Manor 3x2 - 2 frames (window flicker) + ghost puff handled as particle */
function manorDraw(g, fr) {
  isoBox(g, 70, 35, 40, "#6a5090", { topColor: "#7a5fa6" });
  /* mansard roof */
  g.fillStyle = shL(PAL.grape);
  g.beginPath(); g.moveTo(-70, -75); g.lineTo(-46, -104); g.lineTo(0, -88); g.lineTo(0, -40); g.closePath(); g.fill();
  g.fillStyle = shR(PAL.grape);
  g.beginPath(); g.moveTo(70, -75); g.lineTo(46, -104); g.lineTo(0, -88); g.lineTo(0, -40); g.closePath(); g.fill();
  g.fillStyle = lit(PAL.grape);
  g.beginPath(); g.moveTo(-46, -104); g.lineTo(0, -118); g.lineTo(46, -104); g.lineTo(0, -88); g.closePath(); g.fill();
  /* crooked chimney */
  g.save(); g.translate(28, -106); g.rotate(0.18);
  g.fillStyle = shR("#4a3a60"); g.fillRect(-4, -16, 8, 16);
  g.fillStyle = "#4a3a60"; g.fillRect(-4, -16, 4, 16);
  g.restore();
  /* windows flicker warm */
  var wcol = fr === 1 ? PAL.sunflower : "#3a2f52";
  for (var i = 0; i < 3; i++) {
    g.fillStyle = i === 1 && fr === 0 ? PAL.sunflower : wcol;
    g.fillRect(-48 + i * 18, -64, 8, 11);
  }
  g.fillStyle = fr === 1 ? "#3a2f52" : PAL.sunflower;
  g.fillRect(20, -60, 9, 12);
  /* door */
  g.fillStyle = "#2c2440";
  g.beginPath(); g.moveTo(34, -28); g.lineTo(34, -46); g.arc(40, -46, 6, Math.PI, 0); g.lineTo(46, -28); g.closePath(); g.fill();
  awning(g, 30, 5, -52, PAL.coral, PAL.grape, 4);
}
reg("manor0", 170, 130, 85, 122, function (g) { manorDraw(g, 0); });
reg("manor1", 170, 130, 85, 122, function (g) { manorDraw(g, 1); });

/* Sky Plummet 1x1 - static lattice tower; the car is a separate code-moved sprite */
reg("droptower", 56, 130, 28, 122, function (g) {
  g.fillStyle = shL(PAL.sky); diamondPath(g, 0, -14, 26, 13); g.fill();
  g.fillStyle = PAL.sky; diamondPath(g, 0, -15, 22, 11); g.fill();
  g.strokeStyle = PAL.cream; g.lineWidth = 2.6; g.lineCap = "round";
  g.beginPath(); g.moveTo(-7, -16); g.lineTo(-7, -112); g.moveTo(7, -16); g.lineTo(7, -112); g.stroke();
  g.strokeStyle = mix(PAL.cream, PAL.shadeTo, 0.25); g.lineWidth = 1.3;
  for (var i = 0; i < 8; i++) {
    var y = -22 - i * 11.6;
    g.beginPath(); g.moveTo(-7, y); g.lineTo(7, y - 6); g.moveTo(7, y); g.lineTo(-7, y - 6); g.stroke();
  }
  g.fillStyle = PAL.raspberry;
  g.beginPath(); g.arc(0, -116, 6.4, 0, Math.PI * 2); g.fill();
  g.fillStyle = PAL.gold; starPath(g, 0, -116, 3.4, 1.5, 5); g.fill();
});
reg("dropcar", 36, 16, 18, 12, function (g) {
  g.fillStyle = PAL.sky;
  g.beginPath(); g.ellipse(0, -5, 15, 6, 0, 0, Math.PI * 2); g.fill();
  g.fillStyle = lit(PAL.sky);
  g.beginPath(); g.ellipse(0, -7, 15, 5, 0, 0, Math.PI * 2); g.fill();
  for (var i = 0; i < 4; i++) {
    g.fillStyle = SKINS[i % SKINS.length];
    g.beginPath(); g.arc(-10 + i * 6.6, -9, 2.2, 0, Math.PI * 2); g.fill();
  }
});

/* Wildflower Mouse 4x4 - static figure-8 track; train follows a baked polyline */
reg("mouse_track", 250, 150, 125, 142, function (g) {
  g.fillStyle = shL(PAL.grassA); diamondPath(g, 0, -62, 118, 59); g.fill();
  g.fillStyle = mix(PAL.grassA, PAL.cream, 0.12); diamondPath(g, 0, -62, 110, 55); g.fill();
  var pts = mousePoints();
  /* struts first */
  g.strokeStyle = PAL.cream; g.lineWidth = 2;
  for (var i = 0; i < pts.length; i += 7) {
    var p = pts[i];
    g.beginPath(); g.moveTo(p.x, p.y); g.lineTo(p.x, p.y + p.h); g.stroke();
  }
  /* rail shadow then rail */
  g.lineCap = "round"; g.lineJoin = "round";
  g.strokeStyle = shR(PAL.raspberry); g.lineWidth = 4.6;
  g.beginPath();
  for (var j = 0; j < pts.length; j++) {
    var q = pts[j];
    if (j === 0) g.moveTo(q.x, q.y + 1.6); else g.lineTo(q.x, q.y + 1.6);
  }
  g.closePath(); g.stroke();
  g.strokeStyle = PAL.raspberry; g.lineWidth = 3.4;
  g.beginPath();
  for (var k = 0; k < pts.length; k++) {
    var r = pts[k];
    if (k === 0) g.moveTo(r.x, r.y); else g.lineTo(r.x, r.y);
  }
  g.closePath(); g.stroke();
  /* station hut */
  isoBoxAt(g, 58, -34, 16, 8, 14, PAL.cream);
  awning(g, 28, 5, -56 + 8, PAL.raspberry, PAL.cream, 4);
});
function isoBoxAt(g, x, y, hw, hh, hg, c) {
  g.save(); g.translate(x, y); isoBox(g, hw, hh, hg, c); g.restore();
}
/* figure-8 lissajous in iso space; shared by painter and runtime train */
var MOUSE_PTS = null;
function mousePoints() {
  if (MOUSE_PTS) return MOUSE_PTS;
  MOUSE_PTS = [];
  for (var i = 0; i < 64; i++) {
    var t = (i / 64) * Math.PI * 2;
    var u = Math.sin(t) * 0.92;            /* -1..1 across */
    var v = Math.sin(t * 2) * 0.78;        /* figure 8 */
    var hgt = 26 + Math.sin(t * 2 + 1.2) * 14;
    MOUSE_PTS.push({
      x: (u - v) * 52,
      y: -62 + (u + v) * 26 - hgt,
      h: hgt,
      d: (u + v)                            /* depth hint -1..1 */
    });
  }
  return MOUSE_PTS;
}
reg("mouse_car", 26, 16, 13, 12, function (g) {
  g.fillStyle = PAL.mint;
  g.beginPath(); g.ellipse(0, -6, 10, 5.4, 0, 0, Math.PI * 2); g.fill();
  g.fillStyle = lit(PAL.mint);
  g.beginPath(); g.ellipse(0, -7.4, 10, 4.2, 0, 0, Math.PI * 2); g.fill();
  g.fillStyle = SKINS[1];
  g.beginPath(); g.arc(-3, -9, 2.2, 0, Math.PI * 2); g.fill();
  g.fillStyle = SKINS[0];
  g.beginPath(); g.arc(3, -9, 2.2, 0, Math.PI * 2); g.fill();
  /* mouse ears on the nose car */
  g.fillStyle = PAL.outline;
  g.beginPath(); g.arc(-8, -10, 2, 0, Math.PI * 2); g.arc(-5, -12, 2, 0, Math.PI * 2); g.fill();
});

/* Entrance arch (3 tiles wide) + gold 5-star variant */
function archDraw(g, gold) {
  var ca = gold ? PAL.gold : PAL.raspberry, cb = PAL.cream;
  g.strokeStyle = shR(cb); g.lineWidth = 4;
  g.beginPath(); g.moveTo(-46, 0); g.lineTo(-46, -52); g.moveTo(46, 0); g.lineTo(46, -52); g.stroke();
  g.strokeStyle = cb; g.lineWidth = 3;
  g.beginPath(); g.moveTo(-47.4, 0); g.lineTo(-47.4, -52); g.moveTo(44.6, 0); g.lineTo(44.6, -52); g.stroke();
  g.lineWidth = 13;
  g.strokeStyle = ca;
  g.beginPath(); g.moveTo(-46, -50); g.quadraticCurveTo(0, -94, 46, -50); g.stroke();
  g.lineWidth = 8; g.strokeStyle = cb; g.setLineDash([8, 13]);
  g.beginPath(); g.moveTo(-46, -50); g.quadraticCurveTo(0, -94, 46, -50); g.stroke();
  g.setLineDash([]);
  g.fillStyle = gold ? PAL.gold : PAL.cream;
  g.beginPath(); g.ellipse(0, -76, 34, 12, 0, 0, Math.PI * 2); g.fill();
  g.fillStyle = gold ? "#7a4a18" : PAL.outline;
  g.font = "bold 9px sans-serif"; g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText("SUNDROP", 0, -80);
  g.fillText("SPRINGS", 0, -71);
  g.fillStyle = PAL.raspberry;
  g.beginPath(); g.moveTo(-46, -64); g.lineTo(-34, -60); g.lineTo(-46, -56); g.closePath(); g.fill();
  g.fillStyle = PAL.sky;
  g.beginPath(); g.moveTo(46, -64); g.lineTo(34, -60); g.lineTo(46, -56); g.closePath(); g.fill();
  if (gold) { g.fillStyle = PAL.gold; starPath(g, 0, -96, 7, 3, 5); g.fill(); }
}
reg("arch", 130, 110, 65, 100, function (g) { archDraw(g, false); });
reg("arch_gold", 130, 110, 65, 100, function (g) { archDraw(g, true); });
reg("booth", 50, 60, 25, 52, function (g) {
  isoBox(g, 16, 8, 18, PAL.cream);
  awning(g, 30, 6, -38, PAL.gold, PAL.cream, 4);
  g.fillStyle = shR("#9a8a78"); g.fillRect(-8, -26, 16, 8);
});

/* ---------- guests: 12 variants x 4 dirs x 2 frames + sit; janitor; balloons ---------- */
function guestDraw(g, skin, shirt, pants, dir, frame, pose) {
  /* dir: 0=NE(back,right) 1=SE(front,right) 2=SW(front,left) 3=NW(back,left) */
  var facing = (dir === 1 || dir === 2);
  var flip = (dir === 2 || dir === 3) ? -1 : 1;
  g.save(); g.scale(flip, 1);
  var step = pose === "sit" ? 0 : (frame === 0 ? 1.6 : -1.6);
  g.strokeStyle = pants; g.lineWidth = 2.6; g.lineCap = "round";
  if (pose === "sit") {
    g.beginPath(); g.moveTo(-1.6, -7); g.lineTo(1.6, -4); g.moveTo(1.4, -7); g.lineTo(3.6, -4); g.stroke();
  } else {
    g.beginPath(); g.moveTo(-1.4, -8); g.lineTo(-1.4 + step, -0.6); g.stroke();
    g.beginPath(); g.moveTo(1.4, -8); g.lineTo(1.4 - step, -0.6); g.stroke();
  }
  g.fillStyle = shirt;
  g.beginPath();
  g.moveTo(-3.6, -14.6); g.lineTo(3.6, -14.6); g.lineTo(3, -7); g.lineTo(-3, -7);
  g.closePath(); g.fill();
  g.fillStyle = lit(shirt); g.globalAlpha = 0.6;
  g.fillRect(-3.6, -14.6, 2.2, 7);
  g.globalAlpha = 1;
  g.fillStyle = skin;
  g.beginPath(); g.arc(0, -18.4, 4, 0, Math.PI * 2); g.fill();
  if (facing) {
    g.fillStyle = PAL.outline;
    g.beginPath(); g.arc(1, -19, 0.8, 0, Math.PI * 2); g.arc(3.2, -19, 0.8, 0, Math.PI * 2); g.fill();
  } else {
    g.fillStyle = mix(skin, PAL.shadeTo, 0.3);
    g.beginPath(); g.arc(-1.4, -19.4, 3, 0, Math.PI * 2); g.fill();
  }
  g.strokeStyle = PAL.outline; g.lineWidth = 1; g.globalAlpha = 0.75;
  g.beginPath(); g.arc(0, -18.4, 4.4, 0, Math.PI * 2); g.stroke();
  g.beginPath();
  g.moveTo(-4, -14.6); g.lineTo(4, -14.6); g.lineTo(3.4, -6.8); g.lineTo(-3.4, -6.8); g.closePath(); g.stroke();
  g.globalAlpha = 1;
  g.restore();
}
var GUEST_VARIANTS = [];
(function () {
  for (var v = 0; v < 12; v++) {
    var skin = SKINS[v % 4], shirt = SHIRTS[v % 8], pants = PANTS[v % 2];
    GUEST_VARIANTS.push({ skin: skin, shirt: shirt, pants: pants });
    for (var d = 0; d < 4; d++) {
      for (var f = 0; f < 2; f++) {
        (function (sk, sh, pa, dd, ffr) {
          reg("g" + v + "_" + dd + "_" + ffr, 18, 26, 9, 25, function (g) { guestDraw(g, sk, sh, pa, dd, ffr, "walk"); });
        })(skin, shirt, pants, d, f);
      }
    }
    (function (sk, sh, pa, vv) {
      reg("g" + vv + "_sit", 18, 26, 9, 25, function (g) { guestDraw(g, sk, sh, pa, 1, 0, "sit"); });
    })(skin, shirt, pants, v);
  }
  for (var d2 = 0; d2 < 4; d2++) {
    for (var f2 = 0; f2 < 2; f2++) {
      (function (dd, ffr) {
        reg("jan_" + dd + "_" + ffr, 20, 28, 10, 27, function (g) {
          guestDraw(g, SKINS[1], PAL.cream, "#3a4060", dd, ffr, "walk");
          g.fillStyle = PAL.grape;
          g.beginPath(); g.arc(0, -21.4, 3.6, Math.PI, 0); g.fill();
          g.fillRect(-3.6, -21.8, 7.2, 1.6);
          g.strokeStyle = PAL.woodL; g.lineWidth = 1.6; g.lineCap = "round";
          g.beginPath(); g.moveTo(5, -13); g.lineTo(8, -2); g.stroke();
          g.strokeStyle = PAL.sunflower; g.lineWidth = 3;
          g.beginPath(); g.moveTo(7.4, -3.4); g.lineTo(9.4, 0); g.stroke();
        });
      })(d2, f2);
    }
  }
  reg("jan_sweep", 20, 28, 10, 27, function (g) {
    guestDraw(g, SKINS[1], PAL.cream, "#3a4060", 1, 0, "walk");
    g.fillStyle = PAL.grape;
    g.beginPath(); g.arc(0, -21.4, 3.6, Math.PI, 0); g.fill();
    g.strokeStyle = PAL.woodL; g.lineWidth = 1.6; g.lineCap = "round";
    g.beginPath(); g.moveTo(4, -12); g.lineTo(10, -1); g.stroke();
    g.strokeStyle = PAL.sunflower; g.lineWidth = 3;
    g.beginPath(); g.moveTo(9, -2.4); g.lineTo(12, 0.6); g.stroke();
  });
  var balCols = [PAL.raspberry, PAL.sunflower, PAL.sky, PAL.mint, PAL.grape, PAL.coral];
  for (var b = 0; b < 6; b++) {
    (function (bc) {
      reg("bal" + bc, 12, 20, 6, 19, function (g) {
        var c = balCols[bc];
        g.strokeStyle = PAL.outline; g.lineWidth = 0.8; g.globalAlpha = 0.7;
        g.beginPath(); g.moveTo(0, -8); g.lineTo(0, 0); g.stroke();
        g.globalAlpha = 1;
        g.fillStyle = c;
        g.beginPath(); g.ellipse(0, -13, 4.6, 5.6, 0, 0, Math.PI * 2); g.fill();
        g.fillStyle = lit(c);
        g.beginPath(); g.ellipse(-1.4, -15, 1.5, 2, 0, 0, Math.PI * 2); g.fill();
      });
    })(b);
  }
  for (var bi = 0; bi < 8; bi++) {
    (function (k) {
      reg("bub" + k, 20, 30, 10, 28, function (g) { bubbleIcon(g, k, 0, -18); });
    })(bi);
  }
})();

/* ---------- toolbar icons (24x24, drawn to standalone canvases) ---------- */
var ICON_FNS = {
  inspect: function (g) {
    g.strokeStyle = "#e6e7ee"; g.lineWidth = 2; g.lineCap = "round"; g.lineJoin = "round";
    g.beginPath(); g.moveTo(7, 4); g.lineTo(7, 18); g.lineTo(11, 14); g.lineTo(14, 20); g.lineTo(16.4, 18.8); g.lineTo(13.4, 13); g.lineTo(18, 12.4); g.closePath(); g.stroke();
  },
  path: function (g) {
    g.fillStyle = PAL.paver; g.strokeStyle = PAL.curb; g.lineWidth = 1.6;
    diamondPath(g, 12, 8, 7, 3.6); g.fill(); g.stroke();
    diamondPath(g, 12, 15, 7, 3.6); g.fill(); g.stroke();
  },
  bulldoze: function (g) {
    g.strokeStyle = PAL.danger; g.lineWidth = 2.6; g.lineCap = "round";
    g.beginPath(); g.moveTo(6, 6); g.lineTo(18, 18); g.moveTo(18, 6); g.lineTo(6, 18); g.stroke();
  },
  rides: function (g) {
    g.strokeStyle = PAL.raspberry; g.lineWidth = 2;
    g.beginPath(); g.arc(12, 11, 7, 0, Math.PI * 2); g.stroke();
    g.strokeStyle = PAL.cream; g.lineWidth = 1.2;
    g.beginPath(); g.moveTo(12, 4); g.lineTo(12, 18); g.moveTo(5, 11); g.lineTo(19, 11); g.stroke();
    g.fillStyle = PAL.gold;
    g.beginPath(); g.arc(12, 11, 2, 0, Math.PI * 2); g.fill();
    g.beginPath(); g.moveTo(8, 19); g.lineTo(12, 13); g.lineTo(16, 19); g.stroke();
  },
  food: function (g) {
    g.fillStyle = PAL.sunflower;
    g.beginPath(); g.moveTo(8, 11); g.lineTo(16, 11); g.lineTo(12, 20); g.closePath(); g.fill();
    g.fillStyle = "#f4a4c0";
    g.beginPath(); g.arc(12, 8.4, 4.4, 0, Math.PI * 2); g.fill();
  },
  scenery: function (g) {
    g.fillStyle = PAL.woodD; g.fillRect(11, 14, 2.4, 6);
    g.fillStyle = PAL.grassA;
    g.beginPath(); g.arc(12, 10, 6, 0, Math.PI * 2); g.fill();
    g.fillStyle = lit(PAL.grassA);
    g.beginPath(); g.arc(10, 8, 2.6, 0, Math.PI * 2); g.fill();
  },
  janitor: function (g) {
    g.fillStyle = PAL.grape;
    g.beginPath(); g.arc(12, 10, 5.4, Math.PI, 0); g.fill();
    g.fillRect(5.4, 9.6, 13.2, 2.4);
    g.strokeStyle = PAL.woodL; g.lineWidth = 2; g.lineCap = "round";
    g.beginPath(); g.moveTo(16, 13); g.lineTo(19, 20); g.stroke();
  },
  tickets: function (g) {
    g.fillStyle = PAL.gold;
    g.fillRect(5, 8, 14, 9);
    g.fillStyle = "#161b28";
    g.beginPath(); g.arc(5, 12.5, 2, 0, Math.PI * 2); g.arc(19, 12.5, 2, 0, Math.PI * 2); g.fill();
    g.strokeStyle = "#7a4a18"; g.lineWidth = 1; g.setLineDash([2, 2]);
    g.beginPath(); g.moveTo(12, 8); g.lineTo(12, 17); g.stroke(); g.setLineDash([]);
  },
  save: function (g) {
    g.strokeStyle = "#e6e7ee"; g.lineWidth = 2; g.lineCap = "round"; g.lineJoin = "round";
    g.strokeRect(6, 6, 12, 12);
    g.fillStyle = PAL.sky; g.fillRect(9, 6, 6, 5);
    g.fillStyle = "#e6e7ee"; g.fillRect(9, 14, 6, 4);
  }
};
function iconDataUrl(name) {
  var cv = document.createElement("canvas");
  cv.width = 24; cv.height = 24;
  var g = cv.getContext("2d");
  ICON_FNS[name](g);
  return cv.toDataURL();
}
