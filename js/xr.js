// WebXR layer for Hand Body Space (Meta Quest 3).
// The simulation in index.html stays the single source of truth. This module:
//   1. converts Quest's native XRHand joints into the simulation's 21-point hands,
//   2. drives the simulation from the XR frame loop (window rAF pauses in immersive VR),
//   3. renders the same state (membrane, light, masts, figures, hands) with three.js,
//   4. offers a finger-poke panel in VR (mode, seeds, movements, scale, exit).
// Simulation space: x, y horizontal, z up, metres.  three.js: (x, y, z)sim -> (x, z, -y).
import * as THREE from 'three';

const H = window.HBS;
const $ = (id) => document.getElementById(id);
const vrBtn = $('vrBtn'), prevBtn = $('prevBtn'), vrStat = $('vrstat');
const say = (t) => { vrStat.textContent = t; };

if (!H) { say('Simulation not found: index.html must load before js/xr.js.'); throw new Error('HBS missing'); }

// Model scale presets (1:s). Tensile is a table model; Body is a small room you can lean into.
const SCALES = [20, 10, 5, 1];
const scaleOf = { TENSILE: 20, BODY: 5 };
const MODE_GEO = { TENSILE: { cx: 0, cy: H.OY, rad: 13, grid: 26, div: 13 }, BODY: { cx: 0, cy: 0, rad: 5.5, grid: 11, div: 11 } };

// WebXR joint names in MediaPipe landmark order (0 wrist, 4 thumb tip, 8 index tip, 9 middle knuckle …)
const JN = ['wrist',
  'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip',
  'index-finger-phalanx-proximal', 'index-finger-phalanx-intermediate', 'index-finger-phalanx-distal', 'index-finger-tip',
  'middle-finger-phalanx-proximal', 'middle-finger-phalanx-intermediate', 'middle-finger-phalanx-distal', 'middle-finger-tip',
  'ring-finger-phalanx-proximal', 'ring-finger-phalanx-intermediate', 'ring-finger-phalanx-distal', 'ring-finger-tip',
  'pinky-finger-phalanx-proximal', 'pinky-finger-phalanx-intermediate', 'pinky-finger-phalanx-distal', 'pinky-finger-tip'];

const MAG = new THREE.Color(0xff4aa8), RED = new THREE.Color(0xff5a5a);
let renderer, scene, camera, root, scaler, content, built = false;
const V = {};
let session = null, frames = 0, needPlace = false, lastMode = null, previewing = false, floorOK = true;
const clock = new THREE.Clock();
const inv = new THREE.Matrix4(), tv = new THREE.Vector3(), tq = new THREE.Quaternion(), te = new THREE.Euler(0, 0, 0, 'YXZ');
const xrHands = [];

// ------------------------------------------------------------------ helpers
function glowTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const x = c.getContext('2d'), g = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(.18, 'rgba(255,255,255,.65)');
  g.addColorStop(.45, 'rgba(255,255,255,.14)'); g.addColorStop(1, 'rgba(255,255,255,0)');
  x.fillStyle = g; x.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
}
let TEX;
const ADD = { transparent: true, depthWrite: false, blending: THREE.AdditiveBlending };

// Dynamic line set written in simulation coordinates.
function lineSet(maxSegs, color, opacity) {
  const g = new THREE.BufferGeometry();
  const a = new Float32Array(maxSegs * 6);
  g.setAttribute('position', new THREE.BufferAttribute(a, 3).setUsage(THREE.DynamicDrawUsage));
  g.setDrawRange(0, 0);
  const o = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color, opacity, ...ADD }));
  o.frustumCulled = false;
  content.add(o);
  return { o, a, max: maxSegs, n: 0 };
}
function begin(L) { L.n = 0; }
function seg(L, ax, ay, az, bx, by, bz) {
  if (L.n >= L.max) return;
  const a = L.a, i = L.n * 6;
  a[i] = ax; a[i + 1] = az; a[i + 2] = -ay; a[i + 3] = bx; a[i + 4] = bz; a[i + 5] = -by;
  L.n++;
}
const segP = (L, p, q) => seg(L, p[0], p[1], p[2], q[0], q[1], q[2]);
function end(L) { L.o.geometry.setDrawRange(0, L.n * 2); L.o.geometry.attributes.position.needsUpdate = true; }

// Dynamic point set with per-point colour (brightness = alpha under additive blending).
function pointSet(max, size) {
  const g = new THREE.BufferGeometry();
  const p = new Float32Array(max * 3), c = new Float32Array(max * 3);
  g.setAttribute('position', new THREE.BufferAttribute(p, 3).setUsage(THREE.DynamicDrawUsage));
  g.setAttribute('color', new THREE.BufferAttribute(c, 3).setUsage(THREE.DynamicDrawUsage));
  g.setDrawRange(0, 0);
  const m = new THREE.PointsMaterial({ size, map: TEX, vertexColors: true, sizeAttenuation: true, ...ADD });
  const o = new THREE.Points(g, m);
  o.frustumCulled = false;
  content.add(o);
  return { o, p, c, max, n: 0 };
}
function pt(S, x, y, z, r, g, b) {
  if (S.n >= S.max) return;
  const i = S.n * 3;
  S.p[i] = x; S.p[i + 1] = z; S.p[i + 2] = -y; S.c[i] = r; S.c[i + 1] = g; S.c[i + 2] = b;
  S.n++;
}
function ptEnd(S) {
  const g = S.o.geometry; g.setDrawRange(0, S.n);
  g.attributes.position.needsUpdate = true; g.attributes.color.needsUpdate = true;
}
const toThree = (obj, p) => obj.position.set(p[0], p[2], -p[1]);

// ------------------------------------------------------------------ build
function build() {
  if (built) return;
  built = true;
  renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.xr.enabled = true;
  renderer.xr.setFoveation(1);
  const c = renderer.domElement; c.id = 'xrc';
  $('c').after(c); // stacks above the 2D canvas, below the HTML panel
  addEventListener('resize', () => {
    if (renderer.xr.isPresenting) return;
    camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight);
  });

  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  camera = new THREE.PerspectiveCamera(70, innerWidth / innerHeight, 0.01, 200);
  scene.add(camera);
  root = new THREE.Group(); scaler = new THREE.Group(); content = new THREE.Group();
  root.add(scaler); scaler.add(content); scene.add(root);
  TEX = glowTexture();

  V.floor = new THREE.Group(); content.add(V.floor);
  V.mem = lineSet(H.MAXN * 2, 0xffffff, 0.16);
  V.rim = lineSet(120, 0xffffff, 0.6);
  V.ring = lineSet(120, 0xff4aa8, 0.85);
  V.mast = lineSet(120, 0xffffff, 0.55);
  V.cable = lineSet(240, 0xffffff, 0.2);
  V.rel = lineSet(1400, 0xffffff, 0.1);
  V.bones = lineSet(48, 0xffffff, 0.9);
  V.trail = lineSet(170, 0xff4aa8, 0.4);
  V.hand = lineSet(48, 0xffffff, 0.55);
  V.parts = pointSet(H.MAXF, 0.006);
  V.glow = pointSet(40, 0.02);
  V.hj = pointSet(48, 0.007);
  V.tips = pointSet(16, 0.022);

  const sph = new THREE.SphereGeometry(1, 14, 10);
  V.handles = Array.from({ length: 10 }, () => {
    const m = new THREE.Mesh(sph, new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.6 }));
    content.add(m); return m;
  });
  V.centerH = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0xff4aa8, wireframe: true }));
  content.add(V.centerH);
  const glowMat = () => new THREE.MeshBasicMaterial({ color: 0xff4aa8, ...ADD, opacity: 0.55 });
  V.pinch = [0, 1].map(() => { const m = new THREE.Mesh(sph, glowMat()); content.add(m); return m; });
  V.sing = new THREE.Mesh(sph, glowMat()); content.add(V.sing);
  V.fists = new THREE.Mesh(sph, new THREE.MeshBasicMaterial({ color: 0xffffff, ...ADD, opacity: 0.35 })); content.add(V.fists);

  for (let i = 0; i < 2; i++) {
    const group = renderer.xr.getHand(i);
    scene.add(group);
    const h = { group, src: null };
    group.addEventListener('connected', (e) => { h.src = e.data; });
    group.addEventListener('disconnected', () => { h.src = null; });
    xrHands.push(h);
  }
  buildPanel();
}

function rebuildFloor(mode) {
  const G = MODE_GEO[mode];
  for (const ch of [...V.floor.children]) { V.floor.remove(ch); ch.geometry?.dispose(); ch.material?.dispose(); }
  const disc = new THREE.Mesh(new THREE.CircleGeometry(G.rad, 72), new THREE.MeshBasicMaterial({ color: 0x0c0c0c }));
  disc.rotation.x = -Math.PI / 2;
  disc.position.set(G.cx, -0.02, -G.cy);
  const edge = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(
    Array.from({ length: 72 }, (_, i) => new THREE.Vector3(Math.cos(i / 72 * 2 * Math.PI) * G.rad, 0, Math.sin(i / 72 * 2 * Math.PI) * G.rad))),
  new THREE.LineBasicMaterial({ color: 0xff4aa8, transparent: true, opacity: 0.35 }));
  edge.position.copy(disc.position);
  const grid = new THREE.GridHelper(G.grid, G.div, 0x3a3a3a, 0x1e1e1e);
  grid.position.set(G.cx, 0, -G.cy);
  V.floor.add(disc, edge, grid);
  content.position.set(-G.cx, 0, G.cy);
}

// ------------------------------------------------------------------ placement
// Puts the model in front of the head: table height for scaled models, the floor at 1:1.
function place(headPos, yaw) {
  needPlace = false;
  const mode = H.get().MODE, s = scaleOf[mode], k = 1 / s;
  const radius = MODE_GEO[mode].rad * 0.75;
  const dist = s === 1 ? 0 : 0.3 + radius * k;
  const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
  let y;
  if (s === 1) y = floorOK ? 0 : headPos.y - 1.6;
  else y = floorOK ? Math.min(1.3, Math.max(0.55, headPos.y - 0.55)) : headPos.y - 0.55;
  root.position.set(headPos.x + fx * dist, y, headPos.z + fz * dist);
  root.rotation.set(0, yaw, 0);
  scaler.scale.setScalar(k);
  H.XR.k = k;
  // Panel: front-left of the head, slightly below eye level, facing the head.
  const lx = -Math.cos(yaw), lz = Math.sin(yaw);
  V.panel.position.set(headPos.x + fx * 0.42 + lx * 0.36, headPos.y - 0.18, headPos.z + fz * 0.42 + lz * 0.36);
  V.panel.lookAt(headPos.x, headPos.y - 0.1, headPos.z);
  V.panelDirty = true;
}
function headPose() {
  camera.getWorldPosition(tv);
  camera.getWorldQuaternion(tq); te.setFromQuaternion(tq, 'YXZ');
  return { pos: tv.clone(), yaw: te.y };
}
function placeFromHead() {
  if (previewing && !session) { place(new THREE.Vector3(0, 1.45, 0), 0); setPreviewCamera(); return; }
  const h = headPose(); place(h.pos, h.yaw);
}
function setPreviewCamera() {
  const mode = H.get().MODE, s = scaleOf[mode];
  if (s === 1) camera.position.set(0, 1.6, 6);
  else camera.position.set(0, 1.25, 0.25);
  camera.lookAt(root.position.x, root.position.y + 0.1, root.position.z);
}

// ------------------------------------------------------------------ hands in
function readJoints() {
  const out = [null, null];
  for (const xh of xrHands) {
    if (!xh.src || !xh.src.hand) continue;
    const idx = xh.src.handedness === 'right' ? 1 : 0;
    const J = xh.group.joints;
    const arr = [];
    let ok = true;
    for (const n of JN) {
      const j = J[n];
      if (!j || !j.visible) { ok = false; break; }
      tv.copy(j.position).applyMatrix4(inv);
      arr.push([tv.x, -tv.z, tv.y]);
    }
    if (ok) out[idx] = arr;
  }
  return out;
}

// ------------------------------------------------------------------ visuals out
const relGrid = new Map();
function updateVisuals() {
  const g = H.get(), body = g.MODE === 'BODY', k = 1 / scaleOf[g.MODE];
  const { D, U, NR, px, py, pz, heat, fb, bal, st, fr, S, BD, J } = H;
  const N = g.N, NS = g.NS;

  // light particles
  const nf = Math.min(H.MAXF, S.flow), P = V.parts;
  P.n = 0;
  P.o.material.size = 0.004 + 0.03 * k;
  for (let i = 0; i < nf; i++) {
    const base = st[i] === 1 ? 0.9 : body ? (0.3 + 0.35 * fb[i]) * bal[i] : Math.sin(Math.PI * Math.min(1, Math.max(0, fr[i] / NR))) * 0.4 + 0.25;
    const a = Math.min(1, base + heat[i] * 0.4), h = Math.min(1, Math.max(0, (heat[i] - 0.2) / 0.5));
    pt(P, px[i], py[i], pz[i], a * (1 - h + h * MAG.r), a * (1 - h + h * MAG.g), a * (1 - h + h * MAG.b));
  }
  ptEnd(P);

  // relations between nearby light particles (capped for Quest)
  begin(V.rel);
  if (S.rel) {
    const d = body ? 0.42 : 0.75, dd = d * d; relGrid.clear();
    const key = (x, y, z) => ((x + 400) * 1000 + (y + 400)) * 1000 + (z + 400);
    for (let i = 0; i < nf; i += 2) {
      if (st[i] === 1) continue;
      const kk = key(Math.floor(px[i] / d), Math.floor(py[i] / d), Math.floor(pz[i] / d));
      let arr = relGrid.get(kk); if (!arr) relGrid.set(kk, arr = []); arr.push(i);
    }
    outer: for (const [kk, arr] of relGrid) {
      for (let a = 0; a < arr.length; a++) for (let b = a + 1; b < arr.length; b++) {
        const i = arr[a], j = arr[b], dx = px[i] - px[j], dy = py[i] - py[j], dz = pz[i] - pz[j];
        if (dx * dx + dy * dy + dz * dz < dd) { seg(V.rel, px[i], py[i], pz[i], px[j], py[j], pz[j]); if (V.rel.n >= V.rel.max) break outer; }
      }
    }
  }
  end(V.rel);

  // tensile membrane, rim, centre ring, masts and cables
  for (const L of [V.mem, V.rim, V.ring, V.mast, V.cable]) { begin(L); L.o.visible = !body; }
  if (!body && N) {
    const nd = (i) => [D[i * 3], D[i * 3 + 1], D[i * 3 + 2]];
    for (let r = 0; r < NR; r++) for (let s = 0; s < NS; s++) {
      const i = r * NS + s, j = r * NS + (s + 1) % NS, q = i + NS;
      if (U[i] >= 0.85 && U[j] >= 0.85) segP(V.mem, nd(i), nd(j));
      if (U[i] >= 0.85 && U[q] >= 0.85) segP(V.mem, nd(i), nd(q));
    }
    for (let s = 0; s < NS; s++) {
      const i = NR * NS + s, j = NR * NS + (s + 1) % NS;
      if (U[i] > 0.9 && U[j] > 0.9) segP(V.rim, nd(i), nd(j));
    }
    if (H.center.on) {
      V.ring.o.material.color.copy(H.center.remove ? RED : MAG);
      for (let s = 0; s < NS; s++) { const j = (s + 1) % NS; if (U[s] > 0.9 && U[j] > 0.9) segP(V.ring, nd(s), nd(j)); }
    }
    for (const e of H.elements()) segP(e.t === 'mast' ? V.mast : V.cable, e.a, e.b);
  }
  for (const L of [V.mem, V.rim, V.ring, V.mast, V.cable]) end(L);

  // anchor + centre handles
  const anchors = H.anchors(), hr = (r) => Math.max(r / k, 0.12);
  V.handles.forEach((m, i) => {
    const a = anchors[i];
    m.visible = !body && !!a;
    if (!m.visible) return;
    toThree(m, a.p);
    m.scale.setScalar(hr(0.007 + a.hot * 0.006));
    m.material.color.copy(a.del ? RED : a.hot ? MAG : new THREE.Color(0xffffff));
    m.material.opacity = a.hot ? 1 : 0.6;
  });
  V.centerH.visible = !body && H.center.on;
  if (V.centerH.visible) { toThree(V.centerH, [H.center.x, H.center.y, H.center.cz]); V.centerH.scale.setScalar(hr(0.014)); }

  // singularity (collapse) and two-fist reset charge
  V.sing.visible = !body && g.phase === 'COLLAPSE';
  if (V.sing.visible) { toThree(V.sing, g.sing); V.sing.scale.setScalar(hr(0.01 + 0.03 * Math.min(1, g.tc))); }
  const K = H.ST(), h0 = H.hands[0], h1 = H.hands[1];
  V.fists.visible = !body && g.fistsT > 0 && h0.present && h1.present;
  if (V.fists.visible) { toThree(V.fists, [(h0.palm[0] + h1.palm[0]) / 2, (h0.palm[1] + h1.palm[1]) / 2, (h0.palm[2] + h1.palm[2]) / 2]); V.fists.scale.setScalar(0.03 * Math.min(1, g.fistsT / K.fists) / k); }

  // body figures, trail and joint glows
  for (const L of [V.bones, V.trail]) { begin(L); L.o.visible = body; }
  V.glow.n = 0; V.glow.o.visible = body; V.glow.o.material.size = 0.006 + 0.04 * k;
  if (body) {
    for (const f of BD.figs) {
      const L = f.L;
      for (const [a, b] of H.BONES) segP(V.bones, L[a], L[b]);
      pt(V.glow, L[0][0], L[0][1], L[0][2], 0.9, 0.9, 0.9);
      for (const j of [J.wrL, J.wrR, J.anL, J.anR, J.pel]) pt(V.glow, L[j][0], L[j][1], L[j][2], MAG.r * 0.8, MAG.g * 0.8, MAG.b * 0.8);
    }
    if ((BD.m === 'WALK' || BD.m === 'RUN') && BD.trail.length > 2) {
      for (let i = 1; i < BD.trail.length; i++) seg(V.trail, BD.trail[i - 1][0], BD.trail[i - 1][1], 0.01, BD.trail[i][0], BD.trail[i][1], 0.01);
    }
  }
  end(V.bones); end(V.trail); ptEnd(V.glow);

  // hands (rendered from the simulation's own hand state, so what you see is what acts)
  begin(V.hand); V.hj.n = 0; V.tips.n = 0;
  H.hands.forEach((h, hi) => {
    const pin = V.pinch[hi];
    pin.visible = false;
    if (!h.present || !h.w) return;
    for (const [a, b] of H.HC) segP(V.hand, h.w[a], h.w[b]);
    for (const p of h.w) pt(V.hj, p[0], p[1], p[2], 0.7, 0.7, 0.7);
    if (h.fist) pt(V.tips, h.palm[0], h.palm[1], h.palm[2], MAG.r, MAG.g, MAG.b);
    else for (const p of h.tips) { const b = h.pinch ? 0.4 : 0.9; pt(V.tips, p[0], p[1], p[2], MAG.r * b, MAG.g * b, MAG.b * b); }
    if (!body && h.pinch) {
      pin.visible = true; toThree(pin, h.pinchPt);
      const prog = h.mode === 'pending' ? Math.min(1, h.pt / (h.cand ? K.grab : K.place)) : 1;
      pin.scale.setScalar((0.004 + 0.01 * prog) / k);
    }
  });
  end(V.hand); ptEnd(V.hj); ptEnd(V.tips);
  V.tips.o.material.size = H.hands.some((h) => h.fist) ? 0.05 : 0.022;
}

// ------------------------------------------------------------------ VR panel (finger poke)
const PW = 0.42, PHh = 0.42, CW = 1024, CH = 1024;
const VOCAB = [
  ['open', 'OPEN HAND', 'fingertips pull the light'],
  ['fist', 'FIST → OPEN', 'gather light · open to release'],
  ['place', 'PINCH · HOLD', 'in empty space: place a point'],
  ['grab', 'PINCH A POINT', 'move it · up = mast · down = anchor'],
  ['del', 'BELOW THE TABLE', 'push a grabbed point under the table until red · release = delete'],
  ['center', 'TWO-HAND PINCH', 'height = cone / funnel · spread = ring'],
  ['reset', 'TWO FISTS · HOLD', 'collapse to a singularity, start again']
];
function buildPanel() {
  const c = document.createElement('canvas'); c.width = CW; c.height = CH;
  V.pctx = c.getContext('2d');
  V.ptex = new THREE.CanvasTexture(c); V.ptex.colorSpace = THREE.SRGBColorSpace;
  V.panel = new THREE.Mesh(new THREE.PlaneGeometry(PW, PHh), new THREE.MeshBasicMaterial({ map: V.ptex, transparent: true }));
  scene.add(V.panel);
  V.cursors = [0, 1].map(() => {
    const m = new THREE.Mesh(new THREE.CircleGeometry(0.006, 20), new THREE.MeshBasicMaterial({ color: 0xff4aa8, transparent: true, opacity: 0.9, depthTest: false }));
    m.renderOrder = 5; V.panel.add(m); return m;
  });
  V.poke = [0, 1].map(() => ({ armed: true, cool: 0 }));
  V.panelT = 0; V.panelDirty = true; V.flash = null; V.flashT = 0;
}
const cls = (sel) => document.querySelector(sel);
const isOn = (sel) => !!cls(sel)?.classList.contains('on');
const click = (sel) => cls(sel)?.click();
function setFlow(v) { const el = $('sFlow'); el.value = v; el.oninput && el.oninput(); }
function buttons() {
  const mode = H.get().MODE, list = [];
  const row = (y, items) => {
    const w = (CW - 48 - (items.length - 1) * 10) / items.length;
    items.forEach((it, i) => list.push({ ...it, x: 24 + i * (w + 10), y, w, h: 78 }));
  };
  row(560, [
    { label: 'HANDS→TENSILE', on: mode === 'TENSILE', act: () => click('#tabT') },
    { label: 'BODY→SPACE', on: mode === 'BODY', act: () => click('#tabB') },
    { label: `SCALE 1:${scaleOf[mode]}`, act: () => { const i = SCALES.indexOf(scaleOf[mode]); scaleOf[mode] = SCALES[(i + 1) % SCALES.length]; needPlace = true; } },
    { label: 'RECENTER', act: () => { needPlace = true; } },
    { label: 'EXIT VR', act: () => session && session.end() }
  ]);
  if (mode === 'TENSILE') {
    row(650, ['CONE', 'HYPAR', 'OCULUS', 'FUNNEL', 'WAVE', 'SAIL'].map((s) => ({ label: s, act: () => click(`#seeds [data-s="${s}"]`) })));
    row(740, [['none', 'FREE'], ['peak', 'PEAK'], ['ring', 'RING'], ['funnel', 'LOW PT']].map(([c, l]) => ({ label: l, on: isOn(`#cmodes [data-c="${c}"]`), act: () => click(`#cmodes [data-c="${c}"]`) }))
      .concat([{ label: 'RELATIONS', on: isOn('#tRel'), act: () => click('#tRel') }, { label: `LIGHT ${H.S.flow}`, act: () => cycleFlow() }]));
  } else {
    row(650, ['STAND', 'WALK', 'RUN', 'SIT', 'HUG', 'LIE'].map((m) => ({ label: m === 'LIE' ? 'LIE DOWN' : m, on: isOn(`.mv[data-m="${m}"]`), act: () => click(`.mv[data-m="${m}"]`) })));
    row(740, [{ label: 'AUTO SEQUENCE', on: isOn('#tCycle'), act: () => click('#tCycle') },
      { label: 'RELATIONS', on: isOn('#tRel'), act: () => click('#tRel') }, { label: `LIGHT ${H.S.flow}`, act: () => cycleFlow() }]);
  }
  return list;
}
function cycleFlow() { const L = [800, 1200, 1600, 2400], i = L.indexOf(H.S.flow); setFlow(L[(i + 1) % L.length] || 1200); }
function wrap(ctx, text, x, y, maxW, lh, maxLines) {
  const words = text.split(/\s+/); let line = '', n = 0;
  for (const w of words) {
    const t = line ? line + ' ' + w : w;
    if (ctx.measureText(t).width > maxW && line) { ctx.fillText(line, x, y + n * lh); line = w; if (++n >= maxLines) return; }
    else line = t;
  }
  if (line && n < maxLines) ctx.fillText(line, x, y + n * lh);
}
function drawPanel() {
  const ctx = V.pctx, mode = H.get().MODE;
  ctx.clearRect(0, 0, CW, CH);
  ctx.fillStyle = 'rgba(0,0,0,0.84)'; ctx.fillRect(0, 0, CW, CH);
  ctx.fillStyle = '#ff2d95'; ctx.fillRect(0, 0, CW, 8);
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ff4aa8'; ctx.font = '26px monospace'; ctx.fillText($('num').textContent, 24, 54);
  ctx.fillStyle = '#ffffff'; ctx.font = 'bold 52px Arial, sans-serif'; ctx.fillText($('title').textContent, 24, 116);
  ctx.fillStyle = '#b4b4b4'; ctx.font = '27px Arial, sans-serif'; wrap(ctx, $('desc').textContent, 24, 160, CW - 48, 34, 3);
  ctx.strokeStyle = '#2b2b2b'; ctx.beginPath(); ctx.moveTo(24, 268); ctx.lineTo(CW - 24, 268); ctx.stroke();
  if (mode === 'TENSILE') {
    const on = cls('.gi.on')?.dataset.k;
    VOCAB.forEach(([kk, a, b], i) => {
      const y = 306 + i * 34, act = kk === on;
      ctx.font = '23px monospace'; ctx.fillStyle = act ? '#ff4aa8' : '#e6e6e6'; ctx.fillText(a, 24, y);
      ctx.fillStyle = act ? '#ffffff' : '#8a8a8a'; ctx.fillText(b.length > 46 ? b.slice(0, 45) + '…' : b, 300, y);
    });
  } else {
    ctx.font = '25px monospace'; ctx.fillStyle = '#dddddd';
    $('formula').textContent.split('\n').slice(0, 5).forEach((l, i) => ctx.fillText(l, 24, 310 + i * 36));
    ctx.fillStyle = '#8a8a8a'; ctx.fillText('FINGERTIPS PULL THE LIGHT · FIST GATHERS · OPEN RELEASES', 24, 500);
  }
  const toast = $('toast');
  if (toast.style.opacity === '1') { ctx.fillStyle = '#ff4aa8'; ctx.font = 'bold 26px monospace'; ctx.fillText(toast.textContent, 24, 540); }
  for (const b of V.buttons = buttons()) {
    const fl = V.flash === b.label && V.flashT > 0;
    ctx.fillStyle = fl ? 'rgba(255,45,149,0.45)' : b.on ? 'rgba(255,45,149,0.2)' : 'rgba(255,255,255,0.04)';
    ctx.fillRect(b.x, b.y, b.w, b.h);
    ctx.strokeStyle = b.on || fl ? '#ff2d95' : '#555'; ctx.lineWidth = 2; ctx.strokeRect(b.x + 1, b.y + 1, b.w - 2, b.h - 2);
    ctx.fillStyle = b.on ? '#ffffff' : '#d0d0d0'; ctx.font = `${b.w < 150 ? 20 : 23}px monospace`; ctx.textAlign = 'center';
    ctx.fillText(b.label, b.x + b.w / 2, b.y + b.h / 2 + 8); ctx.textAlign = 'left';
  }
  ctx.font = '24px monospace'; ctx.fillStyle = '#9a9a9a';
  const t = (id) => $(id).textContent;
  const stats = mode === 'TENSILE'
    ? [`POINTS ${t('stP')}`, `MASTS ${t('stK')}`, `AREA ${t('stA')}`, `PEAK ${t('stH')}`, `HANDS ${t('stHd')}`, `LIGHT HELD ${t('stL')}`]
    : [`SPACE ${t('bsT')}`, `HEIGHT ${t('bsH')}`, `FOOTPRINT ${t('bsF')}`, `SPEED ${t('bsV')}`, `HANDS ${H.hands.filter((h) => h.present).length}`];
  stats.forEach((s, i) => ctx.fillText(s, 24 + (i % 3) * 330, 880 + Math.floor(i / 3) * 40));
  const nh = H.hands.filter((h) => h.present).length;
  ctx.fillStyle = nh ? '#666' : '#ff4aa8';
  ctx.fillText(nh ? 'POKE A BUTTON WITH YOUR INDEX FINGER' : 'NO HANDS: put controllers down · enable hand tracking', 24, 990);
  V.ptex.needsUpdate = true;
}
function updatePanel(dt, now) {
  V.flashT -= dt; V.panelT -= dt;
  xrHands.forEach((xh, i) => {
    const cur = V.cursors[i], tip = xh.src && xh.src.hand ? xh.group.joints['index-finger-tip'] : null;
    cur.visible = false;
    if (!tip || !tip.visible) return;
    const l = V.panel.worldToLocal(tv.copy(tip.position));
    const inside = Math.abs(l.x) < PW / 2 && Math.abs(l.y) < PHh / 2;
    if (inside && l.z < 0.06 && l.z > -0.04) { cur.visible = true; cur.position.set(l.x, l.y, 0.002); cur.scale.setScalar(l.z < 0.01 ? 1.6 : 1); }
    const P = V.poke[i];
    if (l.z > 0.025 || !inside) P.armed = true;
    if (P.armed && inside && l.z < 0.008 && l.z > -0.04 && now > P.cool) {
      const x = (l.x / PW + 0.5) * CW, y = (0.5 - l.y / PHh) * CH;
      const b = (V.buttons || []).find((q) => x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h);
      if (b) { b.act(); V.flash = b.label; V.flashT = 0.3; P.armed = false; P.cool = now + 450; V.panelDirty = true; }
    }
  });
  if (V.panelDirty || V.panelT <= 0) { V.panelDirty = false; V.panelT = 0.25; drawPanel(); }
}

// ------------------------------------------------------------------ loops
function syncMode() {
  const m = H.get().MODE;
  if (m !== lastMode) { lastMode = m; rebuildFloor(m); needPlace = true; }
}
function xrLoop() {
  const dt = Math.min(0.05, clock.getDelta()), now = performance.now();
  frames++;
  syncMode();
  if (needPlace && frames > 12) placeFromHead();
  root.updateMatrixWorld(true);
  inv.copy(content.matrixWorld).invert();
  H.step(dt); // hands are read inside, through H.XR.src
  syncMode();
  updateVisuals();
  updatePanel(dt, now);
  renderer.render(scene, camera);
}
function previewLoop() {
  syncMode();
  if (needPlace) placeFromHead();
  updateVisuals();
  updatePanel(0.016, performance.now());
  renderer.render(scene, camera);
}

// ------------------------------------------------------------------ session
async function enterVR() {
  build();
  vrBtn.disabled = true; say('Starting VR…');
  let s;
  try {
    s = await navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor', 'bounded-floor', 'hand-tracking'] });
  } catch (e) { vrBtn.disabled = false; say('Could not start VR: ' + (e.message || e.name)); return; }
  const ef = s.enabledFeatures;
  floorOK = !ef || ef.includes('local-floor');
  renderer.xr.setReferenceSpaceType(floorOK ? 'local-floor' : 'local');
  try { await renderer.xr.setSession(s); }
  catch (e) { say('VR reference space failed: ' + (e.message || e.name)); try { await s.end(); } catch { } vrBtn.disabled = false; return; }
  session = s;
  s.addEventListener('end', onEnd);
  if (H.CAM.on) H.stopCamera();           // no webcam inference while in VR
  H.mouse.in = false; H.mouse.grab = null; H.mouse.orbit = null;
  H.resetHands();
  H.XR.src = readJoints; H.XR.on = true;
  frames = 0; needPlace = true; lastMode = null; clock.getDelta();
  vrBtn.textContent = '■ EXIT VR'; vrBtn.disabled = false;
  say(ef && !ef.includes('hand-tracking')
    ? 'In VR, but hand tracking was not granted: Quest Settings → Movement tracking → Hand tracking.'
    : 'In VR. Put the controllers down and hold your hands over the model.');
  renderer.setAnimationLoop(xrLoop);
}
function onEnd() {
  session = null;
  H.XR.on = false; H.XR.src = null;
  H.resetHands();
  renderer.setAnimationLoop(previewing ? previewLoop : null);
  if (previewing) { camera.fov = 70; onResizePreview(); needPlace = true; }
  vrBtn.textContent = '◎ ENTER VR · QUEST 3'; vrBtn.disabled = false;
  say('Left VR. Desktop mode is active again.');
}
function onResizePreview() { camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight); }

prevBtn.addEventListener('click', () => {
  build();
  previewing = !previewing;
  prevBtn.classList.toggle('on', previewing);
  renderer.domElement.style.display = previewing ? 'block' : 'none';
  if (session) return;
  if (previewing) { lastMode = null; needPlace = true; onResizePreview(); renderer.setAnimationLoop(previewLoop); say('3D preview of the VR scene (desktop hands and mouse still drive the simulation).'); }
  else { renderer.setAnimationLoop(null); say('Preview off.'); }
});

vrBtn.addEventListener('click', () => { if (session) session.end(); else enterVR(); });

(async () => {
  if (!window.isSecureContext) { vrBtn.textContent = 'VR NEEDS HTTPS'; say('Open the https://…github.io link (not a local file) for VR.'); return; }
  if (!navigator.xr) { vrBtn.textContent = 'VR NOT AVAILABLE'; say('No WebXR in this browser. On Quest 3 open this link in Meta Quest Browser. Desktop mode works as before.'); return; }
  let ok = false;
  try { ok = await navigator.xr.isSessionSupported('immersive-vr'); } catch { ok = false; }
  if (!ok) { vrBtn.textContent = 'VR NOT SUPPORTED HERE'; say('No headset detected — normal on a desktop. On Quest 3 open this link in Meta Quest Browser.'); return; }
  vrBtn.disabled = false; vrBtn.textContent = '◎ ENTER VR · QUEST 3';
  say('Ready. Press Enter VR, put the controllers down and use your hands.');
})();

// Debug/automation hook (used by tests): run the XR pipeline without a headset.
window.__xrDebug = { build: () => build(), readJointsFrom: null, get scaleOf() { return scaleOf; }, place: (x, y, z, yaw) => { build(); syncMode(); place(new THREE.Vector3(x, y, z), yaw); root.updateMatrixWorld(true); inv.copy(content.matrixWorld).invert(); }, toSim: (x, y, z) => { tv.set(x, y, z).applyMatrix4(inv); return [tv.x, -tv.z, tv.y]; } };
