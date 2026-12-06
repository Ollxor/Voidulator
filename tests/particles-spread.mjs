// Verification for the particle spawn-spread work: determinism at zero,
// emergent divergence just above zero, energy conservation under the new
// smaller wall epsilon, containment, and persistence round-trips.
import { chromium } from 'playwright';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { startServer, stubOutsideNetwork } from './serve.mjs';

// REPO=<dir> runs the suite against another checkout (e.g. an older
// index.html, to confirm a new check fails there first).
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = process.env.REPO || root;
const server = await startServer(0, REPO);

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
await page.addInitScript(() => { try { localStorage.clear(); } catch {} });
await stubOutsideNetwork(page, server.url);
await page.goto(server.url);
await page.waitForFunction(() => !!window.Voidulator);
await page.waitForTimeout(800);

const results = [];
const ok = (name, pass, detail) => { results.push({ name, pass, detail }); console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`); };

// Shared setup helper, run inside the page.
await page.evaluate(() => {
  window.__setup = (opts) => {
    const V = window.Voidulator, S = V.S;
    const shapeSel = document.getElementById('shape');
    if (opts.shape && shapeSel.value !== opts.shape) {
      shapeSel.value = opts.shape;
      shapeSel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const bendEl = document.getElementById('wallBend');
    if (bendEl && opts.bend !== undefined) {
      bendEl.value = opts.bend;
      bendEl.dispatchEvent(new Event('input', { bubbles: true }));
    }
    S.particles.enabled = true;
    Object.assign(S.particles, opts.particles || {});
    V.clearLiveParticles();
  };
  // Advance the physics only (no rendering) at a fixed dt, so the result is
  // reproducible and not tied to real frame timing.
  // The physics budget (see §26) trades accuracy for speed only when a step
  // is slow. These sections measure the physics itself, so they run without
  // it: exactly the fixed step, however slow this machine or SwiftShader is.
  window.Voidulator.particleBudgetMs = Infinity;
  window.__sim = (seconds, dt = 1 / 60) => {
    const n = Math.round(seconds / dt);
    for (let i = 0; i < n; i++) window.Voidulator.advanceParticles(dt);
  };
  window.__spread = () => {
    const ps = window.Voidulator.liveParticles;
    let max = 0;
    for (let i = 0; i < ps.length; i++)
      for (let j = i + 1; j < ps.length; j++)
        max = Math.max(max, Math.hypot(ps[i].x - ps[j].x, ps[i].y - ps[j].y));
    return max;
  };
  window.__center = () => {
    const S = window.Voidulator.S;
    return S.isCircle ? { x: S.circle.cx, y: S.circle.cy, R: S.circle.R } : null;
  };
});

// ---- 1. Exact determinism at zero spread / zero cone / single speed ----
{
  const r = await page.evaluate(() => {
    __setup({ shape: 'circle', particles: { spawnSpread: 0, spawnCone: 0, spawnAngle: 30, spawnSpeed: [90, 90], gravityStrength: 0, attractStrength: 0, friction: 0, bounciness: 1, maxCount: 3000 } });
    const c = __center();
    Voidulator.spawnParticleBurst(c.x, c.y - 40, 200, 0);
    const at0 = __spread();
    __sim(60);
    return { at0, at60: __spread(), n: Voidulator.liveParticles.length };
  });
  ok('zero spread → 200 particles stay literally one point after 60 s',
    r.at0 === 0 && r.at60 === 0 && r.n === 200,
    `n=${r.n}, spread t=0: ${r.at0}, t=60s: ${r.at60}`);
}

// ---- 2. Divergence just above zero is emergent, and shape-dependent ----
// Metric is the swarm's RMS radius about its own centroid, not the max
// pairwise distance: the latter saturates at the room's diameter, after
// which it wanders instead of growing, so it cannot say anything about a
// run long enough to actually spread out.
const divergence = {};
for (const [label, opts] of [
  ['circle', { shape: 'circle', bend: 0 }],
  ['ellipse', { shape: 'ellipse', bend: 0 }],
  ['hexagon', { shape: 'regular-6', bend: 0 }],
  ['bent hexagon', { shape: 'regular-6', bend: 0.6 }],
  ['blob', { shape: 'blob', bend: 0 }]
]) {
  divergence[label] = await page.evaluate((o) => {
    __setup({ ...o, particles: { spawnSpread: 0, spawnCone: 0.2, spawnAngle: 30, spawnSpeed: [90, 90], gravityStrength: 0, attractStrength: 0, friction: 0, bounciness: 1, maxCount: 3000 } });
    const S = Voidulator.S;
    const b = S.isCircle
      ? { x: S.circle.cx, y: S.circle.cy - S.circle.R * 0.35 }
      : (() => { let sx = 0, sy = 0; for (const v of S.vertices) { sx += v.x; sy += v.y; } let r = 0; for (const v of S.vertices) r = Math.max(r, Math.hypot(v.x - sx / S.vertices.length, v.y - sy / S.vertices.length)); return { x: sx / S.vertices.length, y: sy / S.vertices.length - r * 0.35 }; })();
    Voidulator.spawnParticleBurst(b.x, b.y, 60, 0);
    const cloud = () => {
      const ps = Voidulator.liveParticles;
      let mx = 0, my = 0;
      for (const p of ps) { mx += p.x; my += p.y; }
      mx /= ps.length; my /= ps.length;
      let s = 0;
      for (const p of ps) s += (p.x - mx) ** 2 + (p.y - my) ** 2;
      return Math.sqrt(s / ps.length);
    };
    const out = { t0: +cloud().toFixed(4) };
    // Time (s) for the burst to visibly stop being one dot
    let tTo5 = null, elapsed = 0;
    for (let i = 0; i < 120 * 10; i++) {
      __sim(0.1); elapsed += 0.1;
      if (tTo5 === null && cloud() >= 5) { tTo5 = +elapsed.toFixed(1); break; }
    }
    out.secondsToVisiblySplit = tTo5;
    __sim(Math.max(0, 60 - elapsed));
    out.t60 = +cloud().toFixed(1);
    return out;
  }, opts);
  console.log(`      divergence ${label.padEnd(13)}`, JSON.stringify(divergence[label]));
}
ok('near-zero cone starts as one point in every room shape',
  Object.values(divergence).every(d => d.t0 === 0),
  Object.entries(divergence).map(([k, d]) => `${k}:${d.t0}`).join(' '));
// These two encode what the panel hint actually promises the user, so a
// change that made the hint wrong would fail here rather than silently.
ok('bent walls separate a near-identical burst far faster than flat ones',
  divergence['bent hexagon'].t60 > divergence['hexagon'].t60 * 5 &&
  divergence['bent hexagon'].t60 > divergence['circle'].t60 * 5,
  `bent ${divergence['bent hexagon'].t60}px vs hexagon ${divergence['hexagon'].t60}px vs circle ${divergence['circle'].t60}px`);
ok('a plain circle is integrable: 0.2° barely separates them at all',
  divergence['circle'].t60 < 5 && divergence['ellipse'].t60 > divergence['circle'].t60,
  `circle ${divergence['circle'].t60}px, ellipse ${divergence['ellipse'].t60}px after 60 s`);

// ---- 3. Infinite bounces: energy conserved over a long run ----
for (const shape of ['circle', 'regular-3', 'regular-6', 'blob', 'ellipse']) {
  const r = await page.evaluate((sh) => {
    __setup({ shape: sh, bend: 0, particles: { spawnSpread: 0, spawnCone: 0, spawnAngle: 17, spawnSpeed: [120, 120], gravityStrength: 0, attractStrength: 0, friction: 0, bounciness: 1, maxCount: 100 } });
    const S = Voidulator.S;
    const c = S.isCircle ? { x: S.circle.cx, y: S.circle.cy }
      : (() => { let sx = 0, sy = 0; for (const v of S.vertices) { sx += v.x; sy += v.y; } return { x: sx / S.vertices.length, y: sy / S.vertices.length }; })();
    Voidulator.spawnParticleBurst(c.x, c.y, 1, 0);
    const p = Voidulator.liveParticles[0];
    const v0 = Math.hypot(p.vx, p.vy);
    let maxR = 0;
    for (let i = 0; i < 300 * 60; i++) {
      Voidulator.advanceParticles(1 / 60);
      maxR = Math.max(maxR, Math.hypot(p.x - c.x, p.y - c.y));
    }
    // Room's own extent, for a containment sanity bound
    let roomR = S.isCircle ? S.circle.R : 0;
    if (!S.isCircle) for (const v of S.vertices) roomR = Math.max(roomR, Math.hypot(v.x - c.x, v.y - c.y));
    return { v0, v1: Math.hypot(p.vx, p.vy), maxR, roomR };
  }, shape);
  const drift = Math.abs(r.v1 - r.v0) / r.v0;
  ok(`${shape}: speed conserved over 300 simulated seconds`, drift < 1e-9,
    `v ${r.v0.toFixed(6)} → ${r.v1.toFixed(6)} (drift ${drift.toExponential(2)})`);
  ok(`${shape}: stayed inside the room`, r.maxR <= r.roomR + 1.5,
    `maxR ${r.maxR.toFixed(1)} vs room extent ${r.roomR.toFixed(1)}`);
}

// ---- 4. Containment stress at high speed with the smaller wall epsilon ----
{
  const r = await page.evaluate(() => {
    __setup({ shape: 'regular-3', bend: 0, particles: { spawnSpread: 0, spawnCone: 360, spawnSpeed: [5000, 5200], gravityStrength: 0, attractStrength: 0, friction: 0, bounciness: 1, maxCount: 200 } });
    const S = Voidulator.S;
    let sx = 0, sy = 0; for (const v of S.vertices) { sx += v.x; sy += v.y; }
    const c = { x: sx / S.vertices.length, y: sy / S.vertices.length };
    let roomR = 0; for (const v of S.vertices) roomR = Math.max(roomR, Math.hypot(v.x - c.x, v.y - c.y));
    Voidulator.spawnParticleBurst(c.x, c.y, 50, 0);
    let maxR = 0;
    for (let i = 0; i < 30 * 60; i++) {
      Voidulator.advanceParticles(1 / 60);
      for (const p of Voidulator.liveParticles) maxR = Math.max(maxR, Math.hypot(p.x - c.x, p.y - c.y));
    }
    return { maxR, roomR, speeds: Voidulator.liveParticles.map(p => Math.hypot(p.vx, p.vy)) };
  });
  ok('50 particles at ~5000 px/s stay contained for 30 s (sharp triangle)',
    r.maxR <= r.roomR + 1.5, `maxR ${r.maxR.toFixed(1)} vs ${r.roomR.toFixed(1)}`);
  ok('…and none lost or gained energy', r.speeds.every(v => v >= 4999 && v <= 5201),
    `speed range ${Math.min(...r.speeds).toFixed(1)}–${Math.max(...r.speeds).toFixed(1)}`);
}

// ---- 5. Persistence: scene + preset round-trip of the new fields ----
{
  const r = await page.evaluate(() => {
    const S = Voidulator.S;
    Object.assign(S.particles, { enabled: true, spawnSpread: 0.4, spawnAngle: 123.5, spawnCone: 7.5 });
    const scene = JSON.parse(JSON.stringify(Voidulator.captureScene()));
    const preset = JSON.parse(JSON.stringify(Voidulator.currentPreset()));
    Object.assign(S.particles, { spawnSpread: 33, spawnAngle: 3, spawnCone: 300 });
    Voidulator.applyPreset(preset);
    const afterPreset = { sp: S.particles.spawnSpread, an: S.particles.spawnAngle, co: S.particles.spawnCone };
    Object.assign(S.particles, { spawnSpread: 33, spawnAngle: 3, spawnCone: 300 });
    // captureScene()-shaped restore is what scenes, undo and the gallery use
    Voidulator.applyPreset({ ...preset, particles: scene.particles });
    const afterScene = { sp: S.particles.spawnSpread, an: S.particles.spawnAngle, co: S.particles.spawnCone };
    // An OLD payload with no spawn* fields at all must fall back to the
    // defaults, not keep whatever is live (the v1.49 bug class).
    const old = JSON.parse(JSON.stringify(preset));
    delete old.particles.spawnSpread; delete old.particles.spawnAngle; delete old.particles.spawnCone;
    Object.assign(S.particles, { spawnSpread: 33, spawnAngle: 3, spawnCone: 300 });
    Voidulator.applyPreset(old);
    const afterOld = { sp: S.particles.spawnSpread, an: S.particles.spawnAngle, co: S.particles.spawnCone };
    return { afterPreset, afterScene, afterOld };
  });
  const want = { sp: 0.4, an: 123.5, co: 7.5 };
  ok('preset export/import round-trips the new fields', JSON.stringify(r.afterPreset) === JSON.stringify(want), JSON.stringify(r.afterPreset));
  ok('scene capture/restore round-trips the new fields', JSON.stringify(r.afterScene) === JSON.stringify(want), JSON.stringify(r.afterScene));
  ok('a payload predating the fields falls back to defaults, not live state',
    JSON.stringify(r.afterOld) === JSON.stringify({ sp: 3, an: 0, co: 360 }), JSON.stringify(r.afterOld));
}

// ---- 6. Clickable label resets (were entirely dead for this group) ----
{
  const r = await page.evaluate(async () => {
    const S = Voidulator.S;
    const ids = ['particlesSize', 'particlesMaxCount', 'particlesGravityStrength', 'particlesBounciness',
      'particlesFriction', 'particlesSpawnRate', 'particlesSpawnSpread', 'particlesSpawnAngle',
      'particlesSpawnCone', 'particlesBurstCount', 'particlesGroups', 'particlesDropAngle', 'particlesDropCone'];
    const keys = { particlesSize: 'size', particlesMaxCount: 'maxCount', particlesGravityStrength: 'gravityStrength', particlesBounciness: 'bounciness', particlesFriction: 'friction', particlesSpawnRate: 'spawnRate', particlesDropAngle: 'dropAngle', particlesDropCone: 'dropCone', particlesSpawnSpread: 'spawnSpread', particlesSpawnAngle: 'spawnAngle', particlesSpawnCone: 'spawnCone', particlesBurstCount: 'burstCount', particlesGroups: 'groups' };
    const expect = { size: 6, maxCount: 600, gravityStrength: 500, bounciness: 0.8, friction: 0.15, spawnRate: 0, spawnSpread: 3, spawnAngle: 0, spawnCone: 360, burstCount: 60, groups: 3, dropAngle: 0, dropCone: 360 };
    const bad = [];
    for (const id of ids) {
      const input = document.getElementById(id);
      const lbl = document.querySelector(`label.clickable[data-reset="${id}"]`);
      if (!input || !lbl) { bad.push(id + ':missing'); continue; }
      // Move it off the default first, then click the label
      input.value = input.max;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      lbl.click();
      if (S.particles[keys[id]] !== expect[keys[id]]) bad.push(`${id}: got ${S.particles[keys[id]]} want ${expect[keys[id]]}`);
    }
    return bad;
  });
  ok('every clickable particle label resets to its factory default', r.length === 0, r.join('; '));
}

// ---- 7. Renders clean ----
{
  const r = await page.evaluate(async () => {
    __setup({ shape: 'circle', particles: { spawnSpread: 0.2, spawnCone: 1, spawnSpeed: [40, 40], gravityStrength: 0, attractStrength: 0, friction: 0, bounciness: 1 } });
    const c = __center();
    Voidulator.spawnParticleBurst(c.x, c.y, 300, 0);
    let t = performance.now();
    for (let i = 0; i < 90; i++) { t += 16.7; Voidulator.step(t); }
    const gl = document.getElementById('gl').getContext('webgl2');
    const cv = document.getElementById('gl');
    const px = new Uint8Array(cv.width * cv.height * 4);
    gl.readPixels(0, 0, cv.width, cv.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let lit = 0;
    for (let i = 0; i < px.length; i += 4) if (px[i] + px[i + 1] + px[i + 2] > 24) lit++;
    return { glError: gl.getError(), lit };
  });
  ok('renders with no GL error and non-black output', r.glError === 0 && r.lit > 0, `glError=${r.glError}, litPixels=${r.lit}`);
}

// ---- 8. Particles collide as discs, not points ----
{
  const r = await page.evaluate(() => {
    __setup({ shape: 'circle', particles: { size: 24, spawnSpread: 0, spawnCone: 360, spawnSpeed: [200, 200], gravityStrength: 0, attractStrength: 0, friction: 0, bounciness: 1, maxCount: 200 } });
    const c = __center();
    Voidulator.spawnParticleBurst(c.x, c.y, 40, 0);
    let worst = -Infinity;
    for (let i = 0; i < 20 * 60; i++) {
      Voidulator.advanceParticles(1 / 60);
      for (const p of Voidulator.liveParticles)
        worst = Math.max(worst, Math.hypot(p.x - c.x, p.y - c.y) + 24 - c.R);
    }
    return { pxPastWall: +worst.toFixed(2) };
  });
  ok('a size-24 shape never overlaps the wall (disc collider, not a point)',
    r.pxPastWall <= 0.1, `worst edge overshoot ${r.pxPastWall}px`);
}

// ---- 9. Restitution damps the normal component only ----
{
  const r = await page.evaluate(() => {
    __setup({ shape: 'circle', particles: { size: 1, spawnSpread: 0, spawnCone: 0, spawnSpeed: [300, 300], gravityStrength: 0, attractStrength: 0, friction: 0, bounciness: 0.5, maxCount: 10 } });
    const c = __center();
    // One head-on hit (straight at the wall) vs one grazing skim along it.
    const shot = (angDeg, fromR) => {
      Voidulator.clearLiveParticles();
      const a = angDeg * Math.PI / 180;
      Voidulator.spawnParticleBurst(c.x, c.y + fromR, 1, 0);
      const p = Voidulator.liveParticles[0];
      p.x = c.x; p.y = c.y + fromR;
      p.vx = Math.cos(a) * 300; p.vy = Math.sin(a) * 300;
      const before = Math.hypot(p.vx, p.vy);
      for (let i = 0; i < 120; i++) Voidulator.advanceParticles(1 / 60);
      return +(Math.hypot(p.vx, p.vy) / before).toFixed(3);
    };
    return { headOn: shot(90, c.R * 0.5), grazing: shot(2, c.R * 0.985) };
  });
  ok('a grazing skim keeps far more speed than a head-on hit at bounciness 0.5',
    r.headOn <= 0.55 && r.grazing > 0.9,
    `head-on kept ${r.headOn}, grazing kept ${r.grazing}`);
}

// ---- 10. Max particles caps a pool that is already live ----
{
  const r = await page.evaluate(() => {
    __setup({ shape: 'circle', particles: { size: 4, maxCount: 3000, spawnSpread: 10, spawnCone: 360, spawnSpeed: [80, 120], gravityStrength: 0, attractStrength: 0, friction: 0, bounciness: 1 } });
    const c = __center();
    Voidulator.spawnParticleBurst(c.x, c.y, 500, 0);
    const before = Voidulator.liveParticles.length;
    Voidulator.S.particles.maxCount = 40;
    Voidulator.advanceParticles(1 / 60);
    return { before, after: Voidulator.liveParticles.length };
  });
  ok('lowering Max particles trims a pool that is already in flight',
    r.before === 500 && r.after === 40, `${r.before} → ${r.after}`);
}

// ---- 11. Dense-polyline rooms stay affordable ----
// Guards the inradius early-out + per-particle hit cache. Before them this
// was 71ms of physics a frame; a regression would put the O(vertices) scan
// back on every particle every frame. Generous threshold — this only has to
// catch "the optimisation is gone", not measure it. Since the fixed 1/120 s
// physics step a 60 Hz frame is two steps, so the cost per frame doubled by
// design (measured 5.1ms → 9ms on the same machine); 16ms still sits far
// below the ~70ms the missing optimisation costs.
{
  const r = await page.evaluate(() => {
    __setup({ shape: 'blob', particles: { size: 4, maxCount: 3000, spawnSpread: 30, spawnCone: 360, spawnSpeed: [150, 250], gravityStrength: 0, attractStrength: 0, friction: 0, bounciness: 1 } });
    const S = Voidulator.S;
    let sx = 0, sy = 0; for (const v of S.vertices) { sx += v.x; sy += v.y; }
    Voidulator.spawnParticleBurst(sx / S.vertices.length, sy / S.vertices.length, 2000, 0);
    for (let i = 0; i < 30; i++) Voidulator.advanceParticles(1 / 60);
    const t0 = performance.now();
    for (let i = 0; i < 60; i++) Voidulator.advanceParticles(1 / 60);
    return { verts: S.vertices.length, msPerFrame: +((performance.now() - t0) / 60).toFixed(2) };
  });
  ok('2000 particles in a 720-point blob room cost <16ms of physics a frame',
    r.msPerFrame < 16, `${r.msPerFrame}ms/frame over ${r.verts} boundary points`);
}

// ---- 12. Glow stays a glow, not a smudge stuck to each ball ----
// Particles run bloom at half res, not the quarter res beams use: at quarter
// res a texel is 4 device px and the 9-tap blur steps 1.5 texels apart, so an
// 8px ball wore a faceted 24px aura that reads as a shadow attached to it.
{
  const r = await page.evaluate(() => {
    __setup({ shape: 'circle', particles: { size: 8, spawnSpread: 0, spawnCone: 360, spawnSpeed: [0, 0], gravityStrength: 0, attractStrength: 0, friction: 0, bounciness: 1, maxCount: 10, groups: 1 } });
    Voidulator.S.particles.palette = [{ h: 0, s: 100, l: 50 }];
    Voidulator.S.trails.enabled = false;
    Voidulator.S.bloom.enabled = true; Voidulator.S.bloom.strength = 0.85; Voidulator.S.bloom.threshold = 0.3;
    const c = __center();
    Voidulator.spawnParticleBurst(c.x, c.y, 1, 0);
    const p = Voidulator.liveParticles[0];
    p.x = c.x; p.y = c.y; p.vx = 0; p.vy = 0;
    let t = performance.now();
    for (let i = 0; i < 30; i++) { t += 1000 / 60; Voidulator.step(t); }
    const cv = document.getElementById('gl');
    const gl = cv.getContext('webgl2');
    const px = new Uint8Array(cv.width * cv.height * 4);
    gl.readPixels(0, 0, cv.width, cv.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
    const bx = Math.round(p.x * Voidulator.S.dpr);
    const by = cv.height - 1 - Math.round(p.y * Voidulator.S.dpr);   // readPixels is bottom-up
    let reach = 0;
    for (let d = 1; d < 120; d++) {
      const i = (by * cv.width + (bx + d)) * 4;
      if (px[i] + px[i + 1] + px[i + 2] > 6) reach = d;
    }
    return { reach, ballRadiusPx: Math.round(8 * Voidulator.S.dpr) };
  });
  ok('the glow hugs the ball instead of trailing a wide faceted aura',
    r.reach > 0 && r.reach < 18, `lit out to ${r.reach}px from an ${r.ballRadiusPx}px ball (was 24px)`);
}

// ---- 13. Point shape, and every shape at the minimum size ----
{
  const r = await page.evaluate(() => {
    const S = Voidulator.S, cv = document.getElementById('gl'), gl = cv.getContext('webgl2');
    // Light each particle puts out: summed red channel in a window around
    // its centre (all particles are pure red, spaced 10px apart, so the
    // windows never overlap). readPixels rows are bottom-up.
    const energies = () => {
      const W = cv.width, H = cv.height, d = S.dpr;
      const px = new Uint8Array(W * H * 4);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return Voidulator.liveParticles.map(p => {
        const cx = Math.round(p.x * d), cy = Math.round(H - p.y * d);
        const rad = Math.ceil(4.5 * d);
        let e = 0, partial = 0;
        for (let y = cy - rad; y <= cy + rad; y++) for (let x = cx - rad; x <= cx + rad; x++) {
          const v = px[(y * W + x) * 4];
          e += v; if (v > 8 && v < 247) partial++;
        }
        return { e, partial };
      });
    };
    // 60 shapes laid out on deliberately NON-integer coordinates, so any
    // dependence on sub-pixel position shows up as spread between them.
    const grid = (shape, size) => {
      __setup({ shape: 'circle', particles: { shape, size, gravityStrength: 0, attractStrength: 0, friction: 0, bounciness: 1, maxCount: 200, groups: 1, spawnSpread: 0, spawnCone: 360, spawnSpeed: [0, 0] } });
      S.particles.palette = [{ h: 0, s: 100, l: 50 }];
      S.trails.enabled = false; S.bloom.enabled = false;
      const c = __center();
      Voidulator.spawnParticleBurst(c.x, c.y, 60, 0);
      Voidulator.liveParticles.forEach((p, i) => {
        p.x = c.x - 100 + (i % 20) * 10 + (i % 7) * 0.13;
        p.y = c.y + Math.floor(i / 20) * 10 + (i % 5) * 0.17;
        p.vx = 0; p.vy = 0;
      });
      let t = performance.now();
      for (let i = 0; i < 3; i++) { t += 1000 / 60; Voidulator.step(t); }
      const es = energies().map(o => o.e);
      const tot = es.reduce((a, b) => a + b, 0);
      return { min: Math.min(...es), max: Math.max(...es), tot };
    };
    const out = { min: {}, mid: {} };
    for (const sh of ['point', 'circle', 'triangle', 'square', 'pentagon', 'hexagon']) {
      out.min[sh] = grid(sh, 0.5);
      out.mid[sh] = grid(sh, 3);
    }
    // Antialiasing: a size-6 circle must have a soft rim of partially
    // covered pixels, not a hard 0/255 stair-step edge.
    grid('circle', 6);
    out.rim = energies().reduce((a, o) => a + o.partial, 0) / 60;
    out.glError = gl.getError();
    return out;
  });
  ok('every shape at the minimum size still puts out light, none dropped',
    Object.values(r.min).every(v => v.min > 0), JSON.stringify(r.min));
  ok('sub-pixel particles shine the same wherever they sit on the pixel grid (no twinkle)',
    Object.values(r.min).every(v => v.max <= v.min * 1.15) && Object.values(r.mid).every(v => v.max <= v.min * 1.15),
    Object.entries(r.min).map(([k, v]) => `${k} ${v.min}-${v.max}`).join(', '));
  ok('light scales with area: Point at size 3 is ~36x size 0.5',
    r.mid.point.tot > r.min.point.tot * 25 && r.mid.point.tot < r.min.point.tot * 50,
    `${r.min.point.tot} at size 0.5 -> ${r.mid.point.tot} at size 3`);
  ok('the polygon shapes are still polygons (area: triangle < hexagon < circle)',
    r.mid.triangle.tot < r.mid.hexagon.tot && r.mid.hexagon.tot < r.mid.circle.tot && r.glError === 0,
    `triangle ${r.mid.triangle.tot} < hexagon ${r.mid.hexagon.tot} < circle ${r.mid.circle.tot}`);
  ok('edges are antialiased (soft rim of partially covered pixels)',
    r.rim >= 6, `${r.rim.toFixed(1)} partial pixels per size-6 circle`);
}

// ---- 14. Particle trails fade all the way to black (no 8-bit residue) ----
{
  const r = await page.evaluate(() => {
    const S = Voidulator.S, cv = document.getElementById('gl'), gl = cv.getContext('webgl2');
    __setup({ shape: 'circle', particles: { shape: 'circle', size: 8, gravityStrength: 0, attractStrength: 0, friction: 0, bounciness: 1, maxCount: 200, groups: 1, spawnSpread: 0, spawnCone: 360, spawnSpeed: [0, 0] } });
    S.particles.palette = [{ h: 0, s: 0, l: 100 }];
    S.trails.enabled = true; S.trails.length = 180; S.bloom.enabled = false;
    const c = __center();
    Voidulator.spawnParticleBurst(c.x, c.y, 1, 0);
    let t = performance.now();
    for (let i = 0; i < 30; i++) { t += 1000 / 60; Voidulator.step(t); }
    Voidulator.liveParticles.length = 0;
    const lit = () => {
      const px = new Uint8Array(cv.width * cv.height * 4);
      gl.readPixels(0, 0, cv.width, cv.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let n = 0; for (let i = 0; i < px.length; i += 4) if (px[i] + px[i + 1] + px[i + 2] > 0) n++;
      return n;
    };
    t += 1000 / 60; Voidulator.step(t);
    const start = lit();
    for (let i = 0; i < 900; i++) { t += 1000 / 60; Voidulator.step(t); }
    return { start, end: lit() };
  });
  ok('a max-length particle trail fades to pure black once the particle is gone',
    r.start > 50 && r.end === 0, `${r.start} lit px just after removal -> ${r.end} after 15 s`);
}

// ---- 15. Drops fall from rest unless Launch is on ----
// Click drops and the Drop button used to throw particles outward with the
// continuous spawn's speed range. Now they have their own Launch setting,
// off by default. The continuous spawn keeps its own speed/direction.
{
  const r = await page.evaluate(() => {
    const V = Voidulator, S = V.S, out = {};
    const stats = () => {
      const ps = V.liveParticles;
      const sp = ps.map(p => Math.hypot(p.vx, p.vy));
      const xs = new Set(ps.map(p => p.x.toFixed(6) + ',' + p.y.toFixed(6)));
      return { n: ps.length, maxSpeed: Math.max(...sp), minSpeed: Math.min(...sp), distinct: xs.size };
    };
    // Stream settings deliberately fast, so a drop that used them would show
    const stream = { spawnSpeed: [300, 400], spawnCone: 360, spawnAngle: 0, spawnSpread: 3, gravityStrength: 500, gravityAngle: 90, attractStrength: 0, burstCount: 40, maxCount: 3000, spawnRate: 0 };
    __setup({ shape: 'circle', particles: { ...stream } });
    out.defaultLaunch = S.particles.dropLaunch;
    const c = __center();
    // A real click in empty room space, through the overlay's pointer handler
    const ov = document.getElementById('overlay'), rect = ov.getBoundingClientRect();
    ov.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, clientX: rect.left + c.x + 30, clientY: rect.top + c.y - 30 }));
    ov.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: rect.left + c.x + 30, clientY: rect.top + c.y - 30 }));
    out.click = stats();
    __sim(0.5);
    out.fell = V.liveParticles.every(p => p.vy > 0 && Math.abs(p.vx) < 1e-9);
    // The Drop button takes the same path
    V.clearLiveParticles();
    document.getElementById('particlesDropBtn').click();
    out.button = stats();
    // Launch on: thrown with the drop's own settings (straight down, 100 px/s)
    const row = document.getElementById('particlesLaunchRow');
    out.rowHiddenOff = getComputedStyle(row).display === 'none';
    document.getElementById('particlesLaunchToggle').click();
    out.rowShownOn = getComputedStyle(row).display !== 'none';
    Object.assign(S.particles, { dropSpeed: [100, 100], dropCone: 0, dropAngle: 90 });
    V.clearLiveParticles();
    V.dropParticleBurst(c.x, c.y);
    out.launched = V.liveParticles.every(p => Math.abs(p.vx) < 1e-6 && Math.abs(p.vy - 100) < 1e-6);
    document.getElementById('particlesLaunchToggle').click(); // back off
    // Continuous spawn still uses spawnSpeed
    V.clearLiveParticles();
    Object.assign(S.particles, { gravityStrength: 0, attractStrength: 0, friction: 0, spawnRate: 600 });
    V.advanceParticles(1 / 60); S.particles.spawnRate = 0;
    const sp = V.liveParticles.map(p => Math.hypot(p.vx, p.vy));
    out.stream = { n: sp.length, min: Math.min(...sp), max: Math.max(...sp) };
    V.clearLiveParticles();
    return out;
  });
  ok('drops fall from rest by default; Launch throws them; continuous spawn unchanged',
    r.defaultLaunch === false && r.click.n === 40 && r.click.maxSpeed === 0 && r.click.distinct > 1 && r.fell &&
    r.button.n === 40 && r.button.maxSpeed === 0 && r.rowHiddenOff && r.rowShownOn && r.launched &&
    r.stream.n > 0 && r.stream.min >= 300 - 1e-6 && r.stream.max <= 400 + 1e-6,
    JSON.stringify(r));
}

// ---- 16. Gravity as a direction + point attractor ----
{
  const r = await page.evaluate(() => {
    const V = window.Voidulator, S = V.S;
    const out = {};
    // (a) Old gravityMode scenes migrate through the one loader
    const base = V.captureScene();
    const mig = {};
    for (const mode of ['off', 'down', 'up', 'centerIn', 'centerOut']) {
      const old = JSON.parse(JSON.stringify(base));
      old.particles = { ...old.particles, gravityMode: mode, gravityStrength: 400 };
      for (const k of ['gravityAngle', 'attractStrength', 'attractFalloff', 'attractNorm']) delete old.particles[k];
      V.applySceneInstant(old);
      const P = S.particles;
      mig[mode] = { g: P.gravityStrength, ang: P.gravityAngle, k: P.attractStrength, f: P.attractFalloff, at: P.attractNorm, left: 'gravityMode' in P };
    }
    out.mig = mig;
    // An old preset file takes the same path
    const pre = V.currentPreset();
    pre.particles = { ...pre.particles, gravityMode: 'up', gravityStrength: 250 };
    delete pre.particles.gravityAngle;
    V.applyPreset(pre);
    out.preset = { g: S.particles.gravityStrength, ang: S.particles.gravityAngle };

    // (b) The migrated centerIn force is exactly the old one: magnitude g,
    // toward the room's own centre. Pentagon, where the bounding-box centre
    // and the centroid differ, so "null = room centre" is really tested.
    const shapeSel = document.getElementById('shape');
    shapeSel.value = 'regular'; shapeSel.dispatchEvent(new Event('change', { bubbles: true }));
    const sidesEl = document.getElementById('sides');
    if (sidesEl) { sidesEl.value = 5; sidesEl.dispatchEvent(new Event('input', { bubbles: true })); }
    Object.assign(S.particles, { enabled: true, gravityStrength: 0, attractStrength: 300, attractFalloff: 'constant', attractNorm: null, friction: 0, spawnRate: 0 });
    // The old centerIn aimed at roomCenter(), the vertex average
    let cx = 0, cy = 0;
    for (const v of S.vertices) { cx += v.x; cy += v.y; }
    cx /= S.vertices.length; cy /= S.vertices.length;
    out.bboxOff = (() => { const xs = S.vertices.map(v => v.x), ys = S.vertices.map(v => v.y);
      return Math.hypot((Math.min(...xs) + Math.max(...xs)) / 2 - cx, (Math.min(...ys) + Math.max(...ys)) / 2 - cy); })();
    const probe = (x, y) => {
      V.clearLiveParticles();
      V.liveParticles.push({ x, y, vx: 0, vy: 0, group: 0 });
      // exactly one fixed physics step, so the reading is the force at (x, y)
      V.advanceParticles(V.PARTICLE_DT);
      const p = V.liveParticles[0];
      return { ax: p.vx / V.PARTICLE_DT, ay: p.vy / V.PARTICLE_DT };
    };
    const a1 = probe(cx + 60, cy - 80);
    out.constMag = Math.hypot(a1.ax, a1.ay);
    out.constDir = (a1.ax * -60 + a1.ay * 80) / (100 * out.constMag); // cos of angle to the true centre
    // (c) Uniform pull follows gravityAngle (0 = +x)
    Object.assign(S.particles, { gravityStrength: 200, gravityAngle: 0, attractStrength: 0 });
    const a2 = probe(cx, cy);
    out.dir0 = a2;
    S.particles.gravityAngle = 270;
    out.dir270 = probe(cx, cy);
    // (d) Both add up
    Object.assign(S.particles, { gravityStrength: 200, gravityAngle: 90, attractStrength: 300, attractFalloff: 'constant' });
    out.sum = probe(cx - 100, cy); // attractor pulls +x 300, gravity +y 200
    // (e) Spring grows with distance; inverse falls off far away
    Object.assign(S.particles, { gravityStrength: 0, attractFalloff: 'spring' });
    out.spring = [Math.hypot(...Object.values(probe(cx - 40, cy))), Math.hypot(...Object.values(probe(cx - 120, cy)))];
    S.particles.attractFalloff = 'inverse';
    out.inverse = [Math.hypot(...Object.values(probe(cx - 120, cy))), Math.hypot(...Object.values(probe(cx - 240, cy)))];
    V.clearLiveParticles();
    return out;
  });
  const m = r.mig;
  ok('old gravityMode scenes migrate: off/down/up become a direction, centerIn/Out a centre attractor',
    m.off.g === 0 && m.off.k === 0 &&
    m.down.g === 400 && m.down.ang === 90 && m.down.k === 0 &&
    m.up.g === 400 && m.up.ang === 270 &&
    m.centerIn.g === 0 && m.centerIn.k === 400 && m.centerIn.f === 'constant' && m.centerIn.at === null &&
    m.centerOut.k === -400 && m.centerOut.f === 'constant' &&
    Object.values(m).every(v => !v.left) && r.preset.g === 250 && r.preset.ang === 270,
    JSON.stringify(r.mig) + ' preset ' + JSON.stringify(r.preset));
  ok('migrated centerIn keeps the old force: same magnitude, aimed at the room centre (pentagon)',
    Math.abs(r.constMag - 300) < 1e-6 && r.constDir > 0.999999 && r.bboxOff > 5, `mag ${r.constMag} cos ${r.constDir}, bbox centre ${r.bboxOff.toFixed(1)}px away`);
  ok('gravity direction: 0° pulls +x, 270° pulls up; direction and attractor add',
    Math.abs(r.dir0.ax - 200) < 1e-6 && Math.abs(r.dir0.ay) < 1e-6 &&
    Math.abs(r.dir270.ay + 200) < 1e-6 && Math.abs(r.dir270.ax) < 1e-6 &&
    Math.abs(r.sum.ax - 300) < 1e-6 && Math.abs(r.sum.ay - 200) < 1e-6,
    JSON.stringify([r.dir0, r.dir270, r.sum]));
  ok('spring pull grows with distance (×3 at 3× the distance); orbit pull falls off',
    Math.abs(r.spring[1] / r.spring[0] - 3) < 1e-6 && r.inverse[1] < r.inverse[0] * 0.5,
    JSON.stringify([r.spring, r.inverse]));
}

// ---- 17. Orbit falloff gives real orbits; attractor drags, saves, sanitizes ----
{
  await page.evaluate(() => window.__setup({ shape: 'circle', particles: { gravityStrength: 0, attractStrength: 400, attractFalloff: 'inverse', attractNorm: null, friction: 0, bounciness: 1, spawnRate: 0, maxCount: 10 } }));
  const r = await page.evaluate(() => {
    const V = window.Voidulator, S = V.S, c = window.__center();
    // Circular-orbit speed at r = r0: v^2 / r = a(r)
    const r0 = c.R * 0.5, s = r0 * 0.25, k = 400;
    const a = k * r0 * r0 * r0 / Math.pow(r0 * r0 + s * s, 1.5);
    const v = Math.sqrt(a * r0);
    V.liveParticles.push({ x: c.x + r0, y: c.y, vx: 0, vy: -v, group: 0 });
    let rMin = Infinity, rMax = 0, turned = 0, prev = 0;
    for (let i = 0; i < 60 * 20; i++) {
      V.advanceParticles(1 / 60);
      const p = V.liveParticles[0];
      const rr = Math.hypot(p.x - c.x, p.y - c.y);
      rMin = Math.min(rMin, rr); rMax = Math.max(rMax, rr);
      const ang = Math.atan2(p.y - c.y, p.x - c.x);
      let d = ang - prev; if (d > Math.PI) d -= 2 * Math.PI; if (d < -Math.PI) d += 2 * Math.PI;
      turned += d; prev = ang;
    }
    V.clearLiveParticles();
    return { r0, rMin, rMax, turns: Math.abs(turned) / (2 * Math.PI) };
  });
  ok('orbit falloff: a tangential throw at the circular-orbit speed keeps circling (radius within 3%)',
    r.rMin > r.r0 * 0.97 && r.rMax < r.r0 * 1.03 && r.turns > 2, JSON.stringify(r));

  // Drag the gold ring with the real mouse
  await page.evaluate(() => {
    window.Voidulator.S.showEmitter = true;
    const w = document.getElementById('welcomeModal'); // covers the stage on a first visit
    if (w) w.style.display = 'none';
  });
  const pos = await page.evaluate(() => {
    const c = window.__center(), rect = document.getElementById('overlay').getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + c.x, rect.top + c.y);
    return { x: rect.left + c.x, y: rect.top + c.y, cx: c.x, cy: c.y, R: c.R, hit: hit && (hit.id || hit.className) };
  });
  await page.mouse.move(pos.x, pos.y);
  await page.mouse.down();
  await page.mouse.move(pos.x + pos.R * 0.3, pos.y - pos.R * 0.2, { steps: 5 });
  await page.mouse.up();
  const d = await page.evaluate((pos) => {
    const V = window.Voidulator, S = V.S;
    const out = { norm: S.particles.attractNorm, dragging: S.attractDragging, n: V.liveParticles.length };
    // Force now points at the new spot
    V.liveParticles.push({ x: pos.cx, y: pos.cy, vx: 0, vy: 0, group: 0 });
    V.advanceParticles(1 / 60);
    const p = V.liveParticles[V.liveParticles.length - 1];
    out.dir = Math.atan2(p.vy, p.vx) * 180 / Math.PI;
    V.clearLiveParticles();
    // Round trip through a scene, and the Centre button
    const saved = V.captureScene();
    S.particles.attractNorm = null;
    V.applySceneInstant(saved);
    out.trip = S.particles.attractNorm;
    document.getElementById('particlesAttractCenterBtn').click();
    out.centred = S.particles.attractNorm;
    // Untrusted input
    const bad = V.sanitizeScene({ particles: { attractNorm: { nx: 'x', ny: 1 }, attractFalloff: 'boom', attractStrength: 1e9, gravityAngle: -50 } });
    out.bad = bad.particles;
    return out;
  }, pos);
  const expDir = Math.atan2(-0.2, 0.3) * 180 / Math.PI;
  ok('dragging the attractor ring moves it (no particles dropped), the pull follows, and it round-trips',
    d.norm && !d.dragging && d.n === 0 && Math.abs(d.dir - expDir) < 2 &&
    d.trip && Math.abs(d.trip.nx - d.norm.nx) < 1e-12 && d.centred === null,
    JSON.stringify(d) + ' expected dir ' + expDir + ' pointer hit ' + pos.hit);
  ok('sanitizeScene: bad attractor position → centre, bad falloff → inverse, strengths clamped',
    d.bad.attractNorm === null && d.bad.attractFalloff === 'inverse' && d.bad.attractStrength === 2000 && d.bad.gravityAngle === 0,
    JSON.stringify(d.bad));
}

// ---- 18. Movers: the attractor and the spawn point orbit/wander/trace a shape ----
{
  await page.evaluate(() => window.__setup({ shape: 'circle', particles: {
    gravityStrength: 0, attractStrength: 400, attractFalloff: 'constant', attractNorm: null,
    friction: 0, bounciness: 1, spawnRate: 0, maxCount: 3000, spawnSpread: 0, spawnCone: 0,
    spawnSpeed: [100, 100], spawnAngle: 0, spawnSpin: 0,
    attractMove: 'off', emitMove: 'off', emitMoveRate: 0.2, emitMoveSize: 0.5,
    attractMoveRate: 0.2, attractMoveSize: 0.5, attractMoveSides: 3, emittersNorm: [{ nx: 0.5, ny: 0.5 }] } }));
  const r = await page.evaluate(() => {
    const V = window.Voidulator, S = V.S, c = window.__center();
    const sel = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
    const out = {};
    // Mover off: the attractor sits exactly on its placed point
    window.__sim(1);
    let m = V.particleMovers.attract;
    out.offExact = m.x === m.hx && m.y === m.hy;

    // Orbit: constant distance from the placed point, turning; negative rate turns the other way
    const track = (mode, secs) => {
      const rs = [], angs = []; let turned = 0, prev = null;
      for (let i = 0; i < secs * 60; i++) {
        V.advanceParticles(1 / 60);
        const a = V.particleMovers.attract;
        const rr = Math.hypot(a.x - a.hx, a.y - a.hy);
        rs.push(rr);
        const ang = Math.atan2(a.y - a.hy, a.x - a.hx);
        if (prev !== null) { let d = ang - prev; if (d > Math.PI) d -= 2 * Math.PI; if (d < -Math.PI) d += 2 * Math.PI; turned += d; }
        prev = ang;
      }
      return { rMin: Math.min(...rs), rMax: Math.max(...rs), turned };
    };
    sel('particlesAttractMove', 'orbit');
    out.orbit = track('orbit', 6);
    S.particles.attractMoveRate = -0.2;
    out.orbitRev = track('orbit', 2);
    S.particles.attractMoveRate = 0.2;
    // Shape, 3 sides: distance spans the triangle's apothem (half) to its corners
    sel('particlesAttractMove', 'shape');
    out.tri = track('shape', 12);
    // Wander: stays within the size, and actually goes somewhere
    sel('particlesAttractMove', 'wander');
    S.particles.attractMoveRate = 1;
    out.wander = track('wander', 30);

    // The pull follows the moving attractor, not the placed point
    const a = V.particleMovers.attract;
    V.liveParticles.push({ x: a.hx, y: a.hy, vx: 0, vy: 0, group: 0 });
    V.advanceParticles(1 / 60);
    const a2 = V.particleMovers.attract, p = V.liveParticles[V.liveParticles.length - 1];
    out.pullCos = (p.vx * (a2.x - a.hx) + p.vy * (a2.y - a.hy)) / (Math.hypot(p.vx, p.vy) * Math.hypot(a2.x - a.hx, a2.y - a.hy));
    V.clearLiveParticles();
    sel('particlesAttractMove', 'off');

    // Spawn point orbits: continuous spawns land on the circle around the placed point
    S.particles.spawnRate = 60;
    sel('particlesEmitMove', 'orbit');
    window.__sim(4);
    const e = V.particleMovers.emit;
    out.emitR = Math.hypot(e.x - e.hx, e.y - e.hy);
    out.R = c.R;
    // Size 1 with the placed point near the wall: every spawn stays inside the room
    V.clearLiveParticles();
    S.particles.emittersNorm = [{ nx: 0.9, ny: 0.5 }];
    S.particles.emitMoveSize = 1; S.particles.spawnSpeed = [0, 0];
    let outside = 0, maxD = 0;
    for (let i = 0; i < 600; i++) {
      const before = V.liveParticles.length;
      V.advanceParticles(1 / 60);
      for (let j = before; j < V.liveParticles.length; j++) {
        const q = V.liveParticles[j]; const d = Math.hypot(q.x - c.x, q.y - c.y);
        maxD = Math.max(maxD, d); if (d > c.R) outside++;
      }
    }
    out.outside = outside; out.maxD = maxD;
    sel('particlesEmitMove', 'off');
    S.particles.emittersNorm = [{ nx: 0.5, ny: 0.5 }];
    S.particles.spawnSpeed = [100, 100];

    // Direction spin: the spawn direction turns at spawnSpin deg/s; the slider value does not change
    V.clearLiveParticles();
    S.particles.spawnSpin = 90;
    const angs = [];
    for (let i = 0; i < 60; i++) {
      const before = V.liveParticles.length;
      V.advanceParticles(1 / 60);
      for (let j = before; j < V.liveParticles.length; j++) angs.push(Math.atan2(V.liveParticles[j].vy, V.liveParticles[j].vx) * 180 / Math.PI);
    }
    out.spinFirst = angs[0]; out.spinLast = angs[angs.length - 1]; out.spinN = angs.length;
    out.spawnAngleKept = S.particles.spawnAngle === 0;
    S.particles.spawnSpin = 0; S.particles.spawnRate = 0;
    V.clearLiveParticles();

    // Determinism: restarting a mode replays the same path exactly
    const path = () => {
      sel('particlesAttractMove', 'off'); sel('particlesAttractMove', 'wander');
      const xs = [];
      for (let i = 0; i < 300; i++) { V.advanceParticles(1 / 60); xs.push(V.particleMovers.attract.x, V.particleMovers.attract.y); }
      return xs;
    };
    const p1 = path(), p2 = path();
    out.replay = p1.every((v, i) => v === p2[i]);

    // Persistence and sanitizing
    S.particles.attractMove = 'shape'; S.particles.attractMoveSides = 5; S.particles.emitMove = 'orbit'; S.particles.emitMoveRate = -0.4; S.particles.spawnSpin = 45;
    const saved = V.captureScene();
    S.particles.attractMove = 'off'; S.particles.attractMoveSides = 3; S.particles.emitMove = 'off'; S.particles.emitMoveRate = 0.2; S.particles.spawnSpin = 0;
    V.applySceneInstant(saved);
    out.trip = [S.particles.attractMove, S.particles.attractMoveSides, S.particles.emitMove, S.particles.emitMoveRate, S.particles.spawnSpin];
    out.uiRow = getComputedStyle(document.getElementById('particlesAttractMoveRow')).display;
    out.uiSel = document.getElementById('particlesEmitMove').value;
    const old = V.sanitizeScene({ particles: { attractStrength: 100 } });
    V.applySceneInstant(old);
    out.oldScene = [S.particles.attractMove, S.particles.emitMove, S.particles.spawnSpin];
    out.uiRowOff = getComputedStyle(document.getElementById('particlesAttractMoveRow')).display;
    const bad = V.sanitizeScene({ particles: { attractMove: 'zoom', emitMove: 7, emitMoveRate: 9, attractMoveSize: -3, emitMoveSides: 40, spawnSpin: 1e6 } });
    out.bad = bad.particles;
    return out;
  });
  ok('mover off: the attractor is exactly its placed point', r.offExact);
  ok('orbit: constant radius (size × room), turns; a negative rate turns the other way',
    r.orbit.rMax - r.orbit.rMin < 0.01 && Math.abs(r.orbit.rMin - 0.5 * r.R) < 0.05 * r.R &&
    r.orbit.turned > 1 && r.orbitRev.turned < -0.5, JSON.stringify({ orbit: r.orbit, rev: r.orbitRev, R: r.R }));
  ok('shape (3 sides): distance spans the apothem (half) to the corners',
    Math.abs(r.tri.rMin / r.tri.rMax - 0.5) < 0.02, JSON.stringify(r.tri));
  ok('wander stays within its size and roams', r.wander.rMax <= 0.5 * r.R + 1e-6 && r.wander.rMax > 0.3 * r.R, JSON.stringify(r.wander));
  ok('the pull follows the moving attractor', r.pullCos > 0.9999, 'cos ' + r.pullCos);
  ok('spawn point orbits its placed point; at size 1 by the wall every spawn stays in the room',
    Math.abs(r.emitR - 0.5 * r.R) < 0.05 * r.R && r.outside === 0, `r ${r.emitR.toFixed(1)} of R ${r.R.toFixed(1)}, outside ${r.outside}, max ${r.maxD.toFixed(1)}`);
  ok('direction spin turns the continuous spawn ~90°/s, spawnAngle untouched',
    r.spinN >= 58 && Math.abs(r.spinFirst - 1.5) < 0.6 && Math.abs(r.spinLast - 90) < 2 && r.spawnAngleKept,
    `first ${r.spinFirst} last ${r.spinLast} n ${r.spinN}`);
  ok('restarting a mode replays the identical path (no hidden randomness)', r.replay);
  ok('mover settings round-trip; old scenes load with movers off; UI follows',
    JSON.stringify(r.trip) === JSON.stringify(['shape', 5, 'orbit', -0.4, 45]) && r.uiRow !== 'none' && r.uiSel === 'orbit' &&
    JSON.stringify(r.oldScene) === JSON.stringify(['off', 'off', 0]) && r.uiRowOff === 'none',
    JSON.stringify([r.trip, r.uiRow, r.uiSel, r.oldScene, r.uiRowOff]));
  ok('sanitizeScene: bad mover modes → off, numbers clamped',
    r.bad.attractMove === 'off' && r.bad.emitMove === 'off' && r.bad.emitMoveRate === 1 && r.bad.attractMoveSize === 0 &&
    r.bad.emitMoveSides === 12 && r.bad.spawnSpin === 360, JSON.stringify(r.bad));
}

// ---- 19. Several spawn points in a formation, like the wave field's ----
{
  await page.evaluate(() => window.__setup({ shape: 'circle', particles: {
    gravityStrength: 0, attractStrength: 0, friction: 0, bounciness: 1, spawnRate: 0, maxCount: 3000,
    spawnSpread: 0, spawnCone: 0, spawnSpeed: [0, 0], spawnAngle: 0, spawnSpin: 0, attractMove: 'off', emitMove: 'off',
    geometric: true, rot: 0, spin: 0, spawnAim: 'fixed', burstCount: 10, dropLaunch: false,
    emittersNorm: [{ nx: 0.5, ny: 0.3 }] } }));
  const r = await page.evaluate(() => {
    const V = window.Voidulator, S = V.S, c = window.__center();
    const click = id => document.getElementById(id).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const sel = (id, v) => { const el = document.getElementById(id); el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
    const pts = () => { V.advanceParticles(0); return V.particleMovers.emitters; };
    const shape = ps => {
      const rs = ps.map(p => Math.hypot(p.x - c.x, p.y - c.y));
      const sides = ps.map((p, i) => Math.hypot(p.x - ps[(i + 1) % ps.length].x, p.y - ps[(i + 1) % ps.length].y));
      return { rSpread: Math.max(...rs) - Math.min(...rs), sideSpread: Math.max(...sides) - Math.min(...sides), r: rs[0] };
    };
    const out = {};
    click('particlesEmUp'); click('particlesEmUp');
    out.count = S.particles.emittersNorm.length;
    out.label = document.getElementById('particlesEmVal').textContent;
    out.tri = shape(pts());

    // Continuous spawn takes turns: 60 particles → 20 at each point (speed 0, no forces, so they stay put)
    S.particles.spawnRate = 60;
    window.__sim(1);
    S.particles.spawnRate = 0;
    const em = pts();
    out.perPoint = em.map(e => V.liveParticles.filter(p => Math.hypot(p.x - e.x, p.y - e.y) < 0.5).length);
    out.total = V.liveParticles.length;

    // Aim From centre: each particle leaves along centre→point (0°), or back toward the centre (180°)
    const aimCos = angle => {
      V.clearLiveParticles();
      Object.assign(S.particles, { spawnAngle: angle, spawnSpeed: [100, 100], spawnRate: 30 });
      V.advanceParticles(1 / 60); V.advanceParticles(1 / 60);
      for (let i = 0; i < 6; i++) V.advanceParticles(1 / 60);
      S.particles.spawnRate = 0;
      // compare each launch to the direction of the point it came from
      let worst = 1;
      for (const p of V.liveParticles) {
        const e = em.reduce((a, b) => Math.hypot(p.x - a.x, p.y - a.y) < Math.hypot(p.x - b.x, p.y - b.y) ? a : b);
        const ox = e.x - c.x, oy = e.y - c.y;
        worst = Math.min(worst, (p.vx * ox + p.vy * oy) / (Math.hypot(p.vx, p.vy) * Math.hypot(ox, oy)));
      }
      return { worst, n: V.liveParticles.length };
    };
    sel('particlesSpawnAim', 'radial');
    out.aimOut = aimCos(0);
    out.aimIn = aimCos(180);
    sel('particlesSpawnAim', 'fixed');
    const fixed = aimCos(0);
    out.fixedAllRight = V.liveParticles.every(p => p.vx > 99.999 && Math.abs(p.vy) < 1e-6);
    V.clearLiveParticles();
    Object.assign(S.particles, { spawnSpeed: [0, 0], spawnAngle: 0 });

    // Drop drops a burst at every point
    click('particlesDropBtn');
    out.dropPerPoint = em.map(e => V.liveParticles.filter(p => Math.hypot(p.x - e.x, p.y - e.y) < 0.5).length);
    V.clearLiveParticles();

    // Spin turns the formation 90° in 1 s, keeping its shape and radius; rot follows
    const a0 = Math.atan2(em[0].y - c.y, em[0].x - c.x);
    S.particles.spin = 90;
    window.__sim(1);
    S.particles.spin = 0;
    const sp = pts();
    let da = (Math.atan2(sp[0].y - c.y, sp[0].x - c.x) - a0) * 180 / Math.PI;
    da = ((da % 360) + 540) % 360 - 180;
    out.spin = { da, rot: S.particles.rot, ...shape(sp), r0: out.tri.r };
    // Manual rotation back to 0 through the slider
    const rs = document.getElementById('particlesRot'); rs.value = 0; rs.dispatchEvent(new Event('input', { bubbles: true }));
    const back = pts();
    out.rotBack = Math.hypot(back[0].x - em[0].x, back[0].y - em[0].y);

    // Persistence, old scenes, sanitizing
    Object.assign(S.particles, { rot: 33, spin: -20, spawnAim: 'radial', geometric: false });
    const saved = V.captureScene();
    Object.assign(S.particles, { rot: 0, spin: 0, spawnAim: 'fixed', geometric: true });
    S.particles.emittersNorm = [{ nx: 0.5, ny: 0.5 }];
    V.applySceneInstant(saved);
    out.trip = [S.particles.emittersNorm.length, S.particles.rot, S.particles.spin, S.particles.spawnAim, S.particles.geometric,
      document.getElementById('particlesEmVal').textContent, document.getElementById('particlesSpawnAim').value,
      document.getElementById('particlesGeoToggle').textContent];
    V.applySceneInstant(V.sanitizeScene({ particles: { attractStrength: 0 } }));
    out.oldScene = [S.particles.emittersNorm.length, S.particles.rot, S.particles.spin, S.particles.spawnAim, S.particles.geometric];
    out.bad = V.sanitizeScene({ particles: { spawnAim: 'sideways', spin: 1e6, rot: -5 } }).particles;
    return out;
  });
  ok('two ▲ clicks make 3 spawn points in an equilateral triangle about the centre',
    r.count === 3 && r.label === '3' && r.tri.rSpread < 1 && r.tri.sideSpread < 1, JSON.stringify(r.tri));
  ok('continuous spawn takes turns: 60/s over 3 points = 20 each, total unchanged',
    r.total === 60 && r.perPoint.every(n => n === 20), JSON.stringify(r.perPoint));
  ok('Aim From centre: 0° sprays out from each point, 180° sprays in; Same for all keeps one direction',
    r.aimOut.worst > 0.9999 && r.aimIn.worst < -0.9999 && r.aimOut.n > 0 && r.fixedAllRight,
    JSON.stringify([r.aimOut, r.aimIn, r.fixedAllRight]));
  ok('Drop drops a full burst at every point', r.dropPerPoint.every(n => n === 10), JSON.stringify(r.dropPerPoint));
  ok('formation spin turns it 90° in 1 s, shape and radius kept; the Rotation slider turns it back',
    Math.abs(r.spin.da - 90) < 0.5 && Math.abs(r.spin.rot - 90) < 0.5 && r.spin.sideSpread < 1 && Math.abs(r.spin.r - r.spin.r0) < 1 && r.rotBack < 1,
    JSON.stringify([r.spin, r.rotBack]));
  ok('formation settings round-trip with the UI; old scenes get one point, defaults',
    JSON.stringify(r.trip) === JSON.stringify([3, 33, -20, 'radial', false, '3', 'radial', 'Off']) &&
    JSON.stringify(r.oldScene) === JSON.stringify([1, 0, 0, 'fixed', true]), JSON.stringify([r.trip, r.oldScene]));
  ok('sanitizeScene: bad aim → fixed, spin and rot clamped',
    r.bad.spawnAim === 'fixed' && r.bad.spin === 180 && r.bad.rot === 0, JSON.stringify(r.bad));

  // Dragging one point with Geometric on carries the others (real mouse)
  await page.evaluate(() => {
    const S = window.Voidulator.S;
    S.showEmitter = true;
    const w = document.getElementById('welcomeModal'); if (w) w.style.display = 'none';
    Object.assign(S.particles, { geometric: true, emittersNorm: [{ nx: 0.5, ny: 0.3 }, { nx: 0.5, ny: 0.5 }, { nx: 0.5, ny: 0.5 }], attractStrength: 0 });
    document.getElementById('particlesGeoToggle').click(); document.getElementById('particlesGeoToggle').click();
  });
  const g = await page.evaluate(() => {
    const V = window.Voidulator; V.advanceParticles(0);
    const rect = document.getElementById('overlay').getBoundingClientRect(), e = V.particleMovers.emitters[0];
    return { x: rect.left + e.x, y: rect.top + e.y, R: window.__center().R };
  });
  await page.mouse.move(g.x, g.y);
  await page.mouse.down();
  await page.mouse.move(g.x + g.R * 0.25, g.y + g.R * 0.1, { steps: 5 });
  await page.mouse.up();
  const gd = await page.evaluate(() => {
    const V = window.Voidulator, c = window.__center(); V.advanceParticles(0);
    const ps = V.particleMovers.emitters;
    const rs = ps.map(p => Math.hypot(p.x - c.x, p.y - c.y));
    const sides = ps.map((p, i) => Math.hypot(p.x - ps[(i + 1) % 3].x, p.y - ps[(i + 1) % 3].y));
    return { rs, sides, n: V.liveParticles.length };
  });
  ok('dragging one point with Geometric on carries the formation (still equilateral, no drop fired)',
    Math.max(...gd.sides) - Math.min(...gd.sides) < 1 && Math.max(...gd.rs) - Math.min(...gd.rs) < 1 && gd.n === 0,
    JSON.stringify(gd));
  await page.evaluate(() => { window.Voidulator.S.particles.emittersNorm = [{ nx: 0.5, ny: 0.72 }]; });
}

// ---- 20. Particle params are modulation targets and blend in transitions ----
{
  const r = await page.evaluate(() => {
    const V = window.Voidulator, S = V.S;
    const out = {};
    // Every particle registry entry reads and writes its own S.particles field
    out.registry = Object.entries(V.MOD_PARAMS).filter(([k]) => k.startsWith('pt')).map(([k, P]) => {
      const before = P.get(), probe = P.min + (P.max() - P.min) * 0.37;
      P.set(probe); const got = P.get(); P.set(before);
      return { k, ok: Math.abs(got - probe) < 1e-9 && P.get() === before };
    });
    // A route drives a live particle param inside the frame and leaves the
    // base value alone: beat → spawn rate, with spawnRate 0 as the base
    const scene0 = V.captureScene();
    V.clearLiveParticles();
    Object.assign(S.particles, { enabled: true, spawnRate: 0, maxCount: 3000, emittersNorm: [{ nx: 0.5, ny: 0.5 }] });
    const routes = S.modRoutes;
    S.modRoutes = [{ source: 'beat', target: 'ptSpawnRate', amount: 1, enabled: true }];
    let t = performance.now();
    for (let i = 0; i < 30; i++) { S.beat.env = 1; V.step(t += 1000 / 60); }
    out.spawned = V.liveParticles.length;
    out.baseAfter = S.particles.spawnRate;
    S.modRoutes = [];
    V.clearLiveParticles();
    for (let i = 0; i < 30; i++) { S.beat.env = 1; V.step(t += 1000 / 60); }
    out.spawnedNoRoute = V.liveParticles.length;
    S.modRoutes = routes;

    // Transitions blend the particle fields (they used to snap at the end)
    const a = V.sanitizeScene(V.captureScene()), b = V.sanitizeScene(V.captureScene());
    Object.assign(a.particles, { gravityStrength: 0, gravityAngle: 350, size: 4, spawnSpeed: [0, 100], shape: 'circle' });
    Object.assign(b.particles, { gravityStrength: 1000, gravityAngle: 10, size: 8, spawnSpeed: [100, 300], shape: 'square' });
    V.lerpScene(a, b, 0.25);
    out.q = { g: S.particles.gravityStrength, ang: S.particles.gravityAngle, size: S.particles.size, spd: [...S.particles.spawnSpeed], shape: S.particles.shape };
    V.lerpScene(a, b, 0.75);
    out.q3 = { shape: S.particles.shape };
    // An old gravityMode target is migrated by sanitizeScene(), so the blend
    // heads for the migrated force instead of jumping at the end
    const old = JSON.parse(JSON.stringify(b));
    for (const k of ['gravityAngle', 'attractStrength', 'attractFalloff', 'attractNorm']) delete old.particles[k];
    Object.assign(old.particles, { gravityMode: 'centerIn', gravityStrength: 400 });
    const oldS = V.sanitizeScene(old);
    a.particles.attractStrength = 0;
    V.lerpScene(a, oldS, 0.5);
    out.oldMid = { g: S.particles.gravityStrength, k: S.particles.attractStrength, hasMode: 'gravityMode' in oldS.particles };
    V.applySceneInstant(scene0);
    return out;
  });
  const bad = r.registry.filter(x => !x.ok);
  ok(`all ${r.registry.length} particle modulation targets read/write their own field`, r.registry.length >= 10 && !bad.length, JSON.stringify(bad));
  ok('a beat → spawn-rate route spawns particles while the base spawn rate stays 0',
    r.spawned >= 30 && r.baseAfter === 0 && r.spawnedNoRoute === 0, JSON.stringify({ spawned: r.spawned, base: r.baseAfter, without: r.spawnedNoRoute }));
  ok('transitions blend particle gravity, size and speed; direction takes the short way round; shape switches midway',
    Math.abs(r.q.g - 250) < 1e-6 && Math.abs(((r.q.ang % 360) + 360) % 360 - 355) < 1e-6 && Math.abs(r.q.size - 5) < 1e-6 &&
    r.q.spd[0] === 25 && r.q.spd[1] === 150 && r.q.shape === 'circle' && r.q3.shape === 'square', JSON.stringify(r.q) + JSON.stringify(r.q3));
  ok('a transition toward an old gravityMode scene blends toward the migrated force',
    Math.abs(r.oldMid.g - 0) < 1e-6 && Math.abs(r.oldMid.k - 200) < 1e-6 && !r.oldMid.hasMode, JSON.stringify(r.oldMid));
}

// ---- 21. Fixed physics step, interpolated draw, lifetime, one-splice trim ----
// The physics used to take one Euler step per frame of whatever length the
// frame was, so the same scene played out differently at 30, 60 and 144 fps.
{
  const r = await page.evaluate(() => {
    const V = window.Voidulator, S = V.S, out = {};
    const phys = { size: 4, maxCount: 3000, spawnSpread: 0, spawnCone: 0, gravityStrength: 600, gravityAngle: 90,
      attractStrength: 500, attractFalloff: 'inverse', attractNorm: null, friction: 0.4, bounciness: 0.8, spawnRate: 0,
      attractMove: 'off', emitMove: 'off', spawnSpin: 0, spin: 0, lifetime: 0, fade: 1 };
    // Same throw at three frame rates; each run covers exactly 240 steps
    const run = (dt, frames) => {
      window.__setup({ shape: 'circle', particles: phys });
      const c = window.__center();
      V.spawnParticle(c.x - 60, c.y - 40, 0, { spawnSpeed: [220, 220], spawnAngle: 20, spawnCone: 0 });
      for (let i = 0; i < frames; i++) V.advanceParticles(dt);
      const p = V.liveParticles[0];
      return { x: p.x, y: p.y, vx: p.vx, vy: p.vy };
    };
    const a = run(1 / 60, 120), b = run(1 / 30, 60), c = run(1 / 144, 289);
    out.fps = { a, b, c, d30: Math.hypot(a.x - b.x, a.y - b.y), d144: Math.hypot(a.x - c.x, a.y - c.y) };
    out.moved = Math.hypot(a.vx, a.vy) > 1;
    // A half step runs no physics; the draw sits halfway between steps
    window.__setup({ shape: 'circle', particles: phys });
    const ctr = window.__center();
    V.spawnParticle(ctr.x, ctr.y, 0, { spawnSpeed: [100, 100], spawnAngle: 0, spawnCone: 0 });
    V.advanceParticles(V.PARTICLE_DT);
    const p = V.liveParticles[0], x1 = p.x;
    V.advanceParticles(V.PARTICLE_DT / 2);
    out.half = { same: p.x === x1, alpha: V.particleStepAlpha(), ox: p.ox, x: p.x };
    // Lifetime 1 s with a 0.5 s fade
    window.__setup({ shape: 'circle', particles: { ...phys, gravityStrength: 0, attractStrength: 0, lifetime: 1, fade: 0.5 } });
    V.spawnParticleBurst(ctr.x, ctr.y, 10, 0);
    window.__sim(0.5);
    out.life = { at05: V.liveParticles.length, a05: V.particleLifeAlpha(V.liveParticles[0]) };
    window.__sim(0.25);
    out.life.at075 = V.liveParticles.length; out.life.a075 = V.particleLifeAlpha(V.liveParticles[0]);
    window.__sim(0.25);
    out.life.at1 = V.liveParticles.length;
    S.particles.lifetime = 0;
    V.spawnParticleBurst(ctr.x, ctr.y, 10, 0);
    window.__sim(10);
    out.life.forever = V.liveParticles.length; out.life.aForever = V.particleLifeAlpha(V.liveParticles[0]);
    // A burst into a full pool keeps the newest, in order
    window.__setup({ shape: 'circle', particles: { ...phys, maxCount: 50 } });
    V.spawnParticleBurst(ctr.x, ctr.y, 150, 0);
    V.spawnParticleBurst(ctr.x, ctr.y, 50, 1);
    out.trim = { n: V.liveParticles.length, allNew: V.liveParticles.every(q => q.group === 1) };
    // Scenes, old scenes, sanitize, UI
    Object.assign(S.particles, { lifetime: 7.5, fade: 2 });
    const saved = V.captureScene();
    Object.assign(S.particles, { lifetime: 0, fade: 1 });
    V.applySceneInstant(saved);
    out.trip = [S.particles.lifetime, S.particles.fade, document.getElementById('particlesLifetimeNum').value];
    V.applySceneInstant(V.sanitizeScene({ particles: { attractStrength: 0 } }));
    out.oldScene = [S.particles.lifetime, S.particles.fade];
    out.bad = V.sanitizeScene({ particles: { lifetime: 1e9, fade: -3 } }).particles;
    const sl = document.getElementById('particlesLifetime');
    sl.value = 4; sl.dispatchEvent(new Event('input', { bubbles: true }));
    out.ui = S.particles.lifetime;
    S.particles.lifetime = 0;
    V.clearLiveParticles();
    return out;
  });
  ok('the same throw lands in the same place at 30, 60 and 144 fps (fixed physics step)',
    r.moved && r.fps.d30 < 1e-9 && r.fps.d144 < 1e-9, JSON.stringify({ d30: r.fps.d30, d144: r.fps.d144 }));
  ok('a frame shorter than a step runs no physics, and the draw interpolates halfway',
    r.half.same && Math.abs(r.half.alpha - 0.5) < 1e-9 && r.half.ox < r.half.x, JSON.stringify(r.half));
  ok('Lifetime removes particles on time and Fade out dims them over its last seconds; 0 keeps them forever',
    r.life.at05 === 10 && r.life.a05 > 0.999999 && r.life.at075 === 10 && Math.abs(r.life.a075 - 0.5) < 0.02 &&
    r.life.at1 === 0 && r.life.forever === 10 && r.life.aForever === 1, JSON.stringify(r.life));
  ok('a burst into a full pool keeps the newest particles', r.trim.n === 50 && r.trim.allNew, JSON.stringify(r.trim));
  ok('lifetime and fade round-trip, default for old scenes, and are clamped',
    r.trip[0] === 7.5 && r.trip[1] === 2 && r.trip[2] === '7.5' && r.oldScene[0] === 0 && r.oldScene[1] === 1 &&
    r.bad.lifetime === 60 && r.bad.fade === 0 && r.ui === 4, JSON.stringify([r.trip, r.oldScene, r.bad, r.ui]));
}

// ---- 22. Wind (curl noise) ----
// The flow must be divergence-free (that is the point of a curl: no sinks
// that pile particles up), run at windSpeed, be followed at high grip, and
// change nothing at all while off.
{
  const r = await page.evaluate(() => {
    const V = window.Voidulator, S = V.S, out = {};
    const still = { size: 3, maxCount: 3000, spawnSpread: 0, spawnCone: 0, gravityStrength: 0, attractStrength: 0,
      friction: 0, bounciness: 0.8, spawnRate: 0, attractMove: 'off', emitMove: 'off', spawnSpin: 0, spin: 0,
      lifetime: 0, windOn: true, windSpeed: 150, windGrip: 1.5, windScale: 0.5, windEvolve: 0.2 };
    window.__setup({ shape: 'circle', particles: still });
    V.advanceParticles(0);  // refresh the cached room centre/inradius
    const c = window.__center();
    V.particleWindT = 3.21;
    // Divergence by central differences, relative to speed / eddy size
    let divMax = 0, s2 = 0, n = 0, zero = 0;
    const L = 800 * S.particles.windScale, h = 0.01;
    for (let i = 0; i < 20; i++) for (let j = 0; j < 20; j++) {
      const x = c.x + (i - 9.5) * 17.3, y = c.y + (j - 9.5) * 16.1;
      const f = V.windFlow(x, y), u = f.u, v = f.v;
      s2 += u * u + v * v; n++;
      if (Math.hypot(u, v) < 1e-9) zero++;
      const ux1 = V.windFlow(x + h, y).u, ux0 = V.windFlow(x - h, y).u;
      const vy1 = V.windFlow(x, y + h).v, vy0 = V.windFlow(x, y - h).v;
      const div = (ux1 - ux0) / (2 * h) + (vy1 - vy0) / (2 * h);
      divMax = Math.max(divMax, Math.abs(div) * L / S.particles.windSpeed);
    }
    out.divMax = divMax; out.rms = Math.sqrt(s2 / n); out.zero = zero;
    // Twice the speed setting, twice the flow
    const f1 = { ...V.windFlow(c.x + 40, c.y - 30) };
    S.particles.windSpeed = 300;
    const f2 = { ...V.windFlow(c.x + 40, c.y - 30) };
    out.lin = [f2.u / f1.u, f2.v / f1.v];
    S.particles.windSpeed = 150;
    // High grip, frozen pattern: particles move at the local air velocity.
    // (Grip 40, past the slider's 10, set directly: on a curved streamline a
    // particle lags the air by about v^2 / (radius * grip), which at grip 10
    // is ~20% of the speed. That lag is real inertia, not an error.)
    window.__setup({ shape: 'circle', particles: { ...still, windGrip: 40, windEvolve: 0 } });
    for (let k = 0; k < 30; k++) V.spawnParticle(c.x + (k % 6 - 2.5) * 30, c.y + (Math.floor(k / 6) - 2) * 30, 0, { spawnSpeed: [0, 0], spawnAngle: 0, spawnCone: 0 });
    const t0 = V.particleWindT;
    window.__sim(1.5);
    out.frozen = V.particleWindT === t0;
    let err = 0, moved = 0;
    for (const p of V.liveParticles) {
      const f = V.windFlow(p.x, p.y);
      err = Math.max(err, Math.hypot(p.vx - f.u, p.vy - f.v));
      moved = Math.max(moved, Math.hypot(p.vx, p.vy));
    }
    out.follow = { err, moved };
    // Change advances the wind clock at windEvolve per second
    S.particles.windEvolve = 0.8;
    const t1 = V.particleWindT;
    window.__sim(1);
    out.clock = V.particleWindT - t1;
    // Off, or grip 0, leaves a throw exactly as it was without wind
    const throwRun = (extra) => {
      window.__setup({ shape: 'circle', particles: { ...still, gravityStrength: 400, friction: 0.3, ...extra } });
      V.particleWindT = 1.5;
      V.spawnParticle(c.x - 50, c.y, 0, { spawnSpeed: [200, 200], spawnAngle: -30, spawnCone: 0 });
      window.__sim(3);
      const p = V.liveParticles[0];
      return [p.x, p.y, p.vx, p.vy];
    };
    const base = throwRun({ windOn: false, windSpeed: 0 });
    out.offSame = JSON.stringify(throwRun({ windOn: false, windSpeed: 400 })) === JSON.stringify(base);
    out.grip0Same = JSON.stringify(throwRun({ windOn: true, windGrip: 0 })) === JSON.stringify(base);
    out.onDiffers = JSON.stringify(throwRun({ windOn: true })) !== JSON.stringify(base);
    // Same start, same wind: 100 identical particles stay one dot (no hidden randomness)
    window.__setup({ shape: 'circle', particles: { ...still, gravityStrength: 300, spawnSpeed: [90, 90] } });
    V.particleWindT = 0.7;
    V.spawnParticleBurst(c.x + 20, c.y - 20, 100, 0);
    window.__sim(5);
    const q0 = V.liveParticles[0];
    out.oneDot = Math.max(...V.liveParticles.map(q => Math.hypot(q.x - q0.x, q.y - q0.y)));
    // Scenes, old scenes, sanitize, UI, modulation registry
    Object.assign(S.particles, { windOn: true, windSpeed: 333, windGrip: 4, windScale: 1.2, windEvolve: 0.5 });
    const saved = V.captureScene();
    Object.assign(S.particles, { windOn: false, windSpeed: 1, windGrip: 1, windScale: 1, windEvolve: 1 });
    V.applySceneInstant(saved);
    out.trip = [S.particles.windOn, S.particles.windSpeed, S.particles.windGrip, S.particles.windScale, S.particles.windEvolve,
      document.getElementById('particlesWindSpeedNum').value, document.getElementById('particlesWindRow').style.display];
    V.applySceneInstant(V.sanitizeScene({ particles: { attractStrength: 0 } }));
    out.oldScene = [S.particles.windOn, S.particles.windSpeed, S.particles.windGrip, S.particles.windScale, S.particles.windEvolve,
      document.getElementById('particlesWindRow').style.display];
    out.bad = V.sanitizeScene({ particles: { windSpeed: 1e9, windGrip: -2, windScale: 0, windEvolve: 99 } }).particles;
    const tog = document.getElementById('particlesWindToggle');
    tog.click();
    out.ui = [S.particles.windOn, document.getElementById('particlesWindRow').style.display];
    const sl = document.getElementById('particlesWindGrip');
    sl.value = 6; sl.dispatchEvent(new Event('input', { bubbles: true }));
    out.ui.push(S.particles.windGrip, document.getElementById('particlesWindGripNum').value);
    tog.click();
    out.ui.push(S.particles.windOn);
    out.mod = ['ptWindSpeed', 'ptWindGrip', 'ptWindScale', 'ptWindEvolve'].every(k => {
      const m = V.MOD_PARAMS[k]; if (!m) return false;
      const was = m.get(); m.set(0.75); const got = m.get(); m.set(was); return got === 0.75;
    });
    V.clearLiveParticles();
    return out;
  });
  ok('wind flow is divergence-free (curl noise) and never stalls on a lattice line',
    r.divMax < 1e-3 && r.zero === 0, JSON.stringify({ divMax: r.divMax, zero: r.zero }));
  ok('wind speed sets the typical air speed, linearly',
    r.rms > 150 * 0.6 && r.rms < 150 * 1.5 && Math.abs(r.lin[0] - 2) < 1e-9 && Math.abs(r.lin[1] - 2) < 1e-9,
    JSON.stringify({ rms: r.rms, lin: r.lin }));
  ok('at high grip particles move with the air; Change 0 freezes the pattern and 0.8 advances it 0.8/s',
    r.frozen && r.follow.moved > 30 && r.follow.err < 0.08 * r.follow.moved && Math.abs(r.clock - 0.8) < 1e-9,
    JSON.stringify({ follow: r.follow, frozen: r.frozen, clock: r.clock }));
  ok('wind off, or grip 0, leaves a throw bit-for-bit unchanged; on changes it',
    r.offSame && r.grip0Same && r.onDiffers, JSON.stringify({ off: r.offSame, grip0: r.grip0Same, on: r.onDiffers }));
  ok('identical particles stay one dot in the wind (no per-particle randomness)', r.oneDot === 0, String(r.oneDot));
  ok('wind settings round-trip, default off for old scenes, clamp, drive the UI and are modulation targets',
    JSON.stringify(r.trip) === JSON.stringify([true, 333, 4, 1.2, 0.5, '333', '']) &&
    JSON.stringify(r.oldScene) === JSON.stringify([false, 120, 1.5, 0.5, 0.2, 'none']) &&
    r.bad.windSpeed === 600 && r.bad.windGrip === 0 && r.bad.windScale === 0.1 && r.bad.windEvolve === 2 &&
    JSON.stringify(r.ui) === JSON.stringify([true, '', 6, '6', false]) && r.mod,
    JSON.stringify([r.trip, r.oldScene, r.bad, r.ui, r.mod]));
}

// ---- 23. Collisions, wall grid, group forces, colour/beat/throw ----
{
  const r = await page.evaluate(() => {
    const V = window.Voidulator, S = V.S, out = {};
    const base = { size: 8, maxCount: 3000, spawnSpread: 0, spawnCone: 0, gravityStrength: 0, attractStrength: 0,
      friction: 0, bounciness: 0.8, spawnRate: 0, attractMove: 'off', emitMove: 'off', spawnSpin: 0, spin: 0,
      lifetime: 0, windOn: false, collide: true, collideBounce: 1, lifeOn: false, groupCycle: false, colorMode: 'group', spawnSpeed: [90, 90] };
    // Head-on elastic collision exchanges velocities exactly
    window.__setup({ shape: 'circle', particles: base });
    V.advanceParticles(0);
    const c = window.__center();
    V.spawnParticle(c.x - 60, c.y, 0, { spawnSpeed: [100, 100], spawnAngle: 0, spawnCone: 0 });
    V.spawnParticle(c.x + 60, c.y, 0, { spawnSpeed: [50, 50], spawnAngle: 180, spawnCone: 0 });
    window.__sim(1);
    out.exchange = V.liveParticles.map(p => [p.vx, p.vy]);
    // A resting pile: tiny overlap, nearly no speed, everyone inside, in three rooms
    out.pile = {};
    for (const shape of ['regular-6', 'circle', 'blob']) {
      window.__setup({ shape, particles: { ...base, spawnSpread: 3, collideBounce: 0.5, gravityStrength: 500, friction: 0.15, bounciness: 0.8 } });
      V.advanceParticles(0);
      const em = V.particleMovers.emitters[0];
      V.spawnParticleBurst(em.x, em.y - 200, 300, 0);
      window.__sim(10);
      const ps = V.liveParticles;
      let maxOv = 0, ke = 0, outside = 0;
      for (let i = 0; i < ps.length; i++) {
        ke += ps[i].vx ** 2 + ps[i].vy ** 2;
        if (!V.wallGridUsable() && !S.isCircle) { /* polygon: checked by wall cast below */ }
        for (let j = i + 1; j < ps.length; j++) maxOv = Math.max(maxOv, 16 - Math.hypot(ps[i].x - ps[j].x, ps[i].y - ps[j].y));
        const p = ps[i];
        if (S.isCircle ? Math.hypot(p.x - S.circle.cx, p.y - S.circle.cy) > S.circle.R : (V.wallGridInside(p.x, p.y) === false)) outside++;
      }
      out.pile[shape] = { maxOv, rmsV: Math.sqrt(ke / ps.length), outside, n: ps.length };
    }
    // Identical particles stay one dot with collisions on (d = 0 has no normal)
    window.__setup({ shape: 'regular-6', bend: 0.3, particles: { ...base, gravityStrength: 300, bounciness: 0.9 } });
    V.advanceParticles(0);
    V.spawnParticleBurst(c.x, c.y - 30, 50, 0);
    window.__sim(5);
    out.oneDot = window.__spread();
    // Collide off leaves a throw bit-for-bit as before
    const throwRun = (extra) => {
      window.__setup({ shape: 'blob', particles: { ...base, gravityStrength: 400, friction: 0.3, ...extra } });
      V.advanceParticles(0);
      const em = V.particleMovers.emitters[0];
      V.spawnParticle(em.x, em.y - 50, 0, { spawnSpeed: [300, 300], spawnAngle: -30, spawnCone: 0 });
      window.__sim(4);
      const p = V.liveParticles[0];
      return [p.x, p.y, p.vx, p.vy];
    };
    out.offSame = JSON.stringify(throwRun({ collide: false })) === JSON.stringify(throwRun({ collide: false, collideBounce: 0.1 }));
    // Wall grid agrees with the full cast in the blob room
    window.__setup({ shape: 'blob', particles: base });
    V.advanceParticles(0);
    let seed = 11, bad = 0, n = 0;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let k = 0; k < 4000; k++) {
      const o = { x: c.x + (rnd() - 0.5) * 700, y: c.y + (rnd() - 0.5) * 700 };
      if (!V.wallGridInside(o.x, o.y)) continue;
      const a = rnd() * 6.283, d = { x: Math.cos(a), y: Math.sin(a) }, maxT = rnd() * 300;
      const full = V.particleWallHit(o, d), g = V.wallGridHit(o.x, o.y, d.x, d.y, maxT);
      const want = full && full.t <= maxT; n++;
      if (!!want !== !!g || (g && Math.abs(g.t - full.t) > 1e-7)) bad++;
    }
    out.grid = { n, bad };
    // Group forces: off/zero strength changes nothing; an asymmetric chase moves the swarm's centre
    const lifeRun = (extra) => {
      window.__setup({ shape: 'circle', particles: { ...base, collide: false, friction: 1.5, groups: 2, groupCycle: true, size: 3, ...extra } });
      V.advanceParticles(0);
      for (let k = 0; k < 40; k++) V.spawnParticle(c.x + (k % 8 - 3.5) * 12, c.y + (Math.floor(k / 8) - 2) * 12, k % 2, { spawnSpeed: [0, 0], spawnAngle: 0, spawnCone: 0 });
      window.__sim(3);
      return V.liveParticles.map(p => [p.x, p.y]);
    };
    const m = new Array(64).fill(0); m[0 * 8 + 1] = 1; m[1 * 8 + 0] = -1;
    const still = lifeRun({ lifeOn: false });
    out.lifeOffSame = JSON.stringify(lifeRun({ lifeOn: true, lifeStrength: 0 })) === JSON.stringify(still);
    const chase = lifeRun({ lifeOn: true, lifeStrength: 600, lifeRadius: 80, lifeMatrix: m });
    out.lifeMoved = Math.max(...chase.map((q, i) => Math.hypot(q[0] - still[i][0], q[1] - still[i][1])));
    window.__setup({ shape: 'circle', particles: { ...base, collide: false, lifeOn: true, lifeStrength: 800, groups: 3, groupCycle: true, gravityStrength: 200 } });
    V.spawnParticleBurst(c.x, c.y, 60);
    window.__sim(4);
    out.lifeOneDot = window.__spread();
    out.cycleGroups = [...new Set(V.liveParticles.map(p => p.group))].sort().join(',');
    // Beat: drop adds burstCount per spawn point, kick pushes away from the attractor
    window.__setup({ shape: 'circle', particles: { ...base, collide: false, burstCount: 25 } });
    V.advanceParticles(0);
    Object.assign(S.beat, { ripple: false, hueJump: false, ptDrop: true, ptKick: false });
    V.triggerBeatActions();
    out.beatDrop = V.liveParticles.length;
    V.clearLiveParticles();
    V.spawnParticle(c.x + 50, c.y, 0, { spawnSpeed: [0, 0], spawnAngle: 0, spawnCone: 0 });
    Object.assign(S.beat, { ptDrop: false, ptKick: true, ptKickStrength: 300 });
    V.triggerBeatActions();
    out.kick = [V.liveParticles[0].vx, V.liveParticles[0].vy];
    const preset = V.currentPreset();
    Object.assign(S.beat, { ptDrop: false, ptKick: false, ptKickStrength: 1 });
    V.applyPreset(JSON.parse(JSON.stringify(preset)));
    out.beatTrip = [S.beat.ptDrop, S.beat.ptKick, S.beat.ptKickStrength];
    Object.assign(S.beat, { ptDrop: false, ptKick: false });
    // Scenes: round-trip, defaults for old scenes, sanitize
    Object.assign(S.particles, { collide: true, collideBounce: 0.25, lifeOn: true, lifeStrength: 700, lifeRadius: 120,
      lifeMatrix: m.slice(), groupCycle: true, colorMode: 'speed', colorSpeed: 900 });
    const saved = V.captureScene();
    Object.assign(S.particles, { collide: false, lifeOn: false, colorMode: 'group', groupCycle: false, lifeMatrix: new Array(64).fill(0) });
    V.applySceneInstant(saved);
    const P = S.particles;
    out.trip = [P.collide, P.collideBounce, P.lifeOn, P.lifeStrength, P.lifeRadius, P.lifeMatrix[1], P.lifeMatrix[8], P.groupCycle, P.colorMode, P.colorSpeed,
      document.getElementById('particlesColorMode').value, document.getElementById('particlesLifeRow').style.display,
      document.querySelectorAll('#particlesLifeMatrix .life-cell').length];
    V.applySceneInstant(V.sanitizeScene({ particles: { attractStrength: 0 } }));
    out.oldScene = [P.collide, P.lifeOn, P.colorMode, P.groupCycle, P.lifeMatrix.length, document.getElementById('particlesCollideRow').style.display];
    const bad2 = V.sanitizeScene({ particles: { collideBounce: 9, lifeStrength: -5, lifeRadius: 1e6, colorMode: 'evil', colorSpeed: 0, lifeMatrix: [5, -9, 'x'] } }).particles;
    out.bad = [bad2.collideBounce, bad2.lifeStrength, bad2.lifeRadius, bad2.colorMode, bad2.colorSpeed, bad2.lifeMatrix.length, bad2.lifeMatrix[0], bad2.lifeMatrix[1], bad2.lifeMatrix[2]];
    out.mod = ['ptCollideBounce', 'ptLifeStrength', 'ptLifeRadius', 'ptColorSpeed'].every(k => !!V.MOD_PARAMS[k]);
    // The matrix UI: a click steps a cell and goes into S
    const cell = document.querySelector('#particlesLifeMatrix .life-cell');
    const v0 = S.particles.lifeMatrix[0];
    cell.click();
    out.cellStep = [v0, S.particles.lifeMatrix[0]];
    // Every colour mode renders without error
    for (const mode of ['group', 'speed', 'direction']) { S.particles.colorMode = mode; V.spawnParticleBurst(c.x, c.y, 20); V.step(); }
    S.particles.colorMode = 'group'; S.particles.lifeOn = false; S.particles.collide = false; S.particles.groupCycle = false;
    V.clearLiveParticles();
    return out;
  });
  ok('collisions: a head-on elastic bump swaps velocities exactly',
    Math.abs(r.exchange[0][0] + 50) < 1e-6 && Math.abs(r.exchange[1][0] - 100) < 1e-6 && Math.abs(r.exchange[0][1]) < 1e-9, JSON.stringify(r.exchange));
  ok('collisions: a 300-ball pile settles with <1px overlap, <5 px/s, all inside (hexagon, circle, blob)',
    Object.values(r.pile).every(q => q.maxOv < 1 && q.rmsV < 5 && q.outside === 0 && q.n === 300), JSON.stringify(r.pile));
  ok('collisions: identical particles stay one dot; Collide off leaves a throw unchanged', r.oneDot === 0 && r.offSame, JSON.stringify([r.oneDot, r.offSame]));
  ok('wall grid near-cast agrees with the full cast in the blob room', r.grid.n > 1000 && r.grid.bad === 0, JSON.stringify(r.grid));
  ok('group forces: strength 0 changes nothing, a chase matrix moves the swarm, identical particles stay one dot, Mix colours cycles',
    r.lifeOffSame && r.lifeMoved > 20 && r.lifeOneDot === 0 && r.cycleGroups === '0,1,2', JSON.stringify([r.lifeOffSame, r.lifeMoved, r.lifeOneDot, r.cycleGroups]));
  ok('beat: drop adds a batch per spawn point, kick pushes away from the attractor, settings ride in presets',
    r.beatDrop === 25 && Math.abs(r.kick[0] - 300) < 1e-9 && Math.abs(r.kick[1]) < 1e-9 && JSON.stringify(r.beatTrip) === '[true,false,400]' || (r.beatDrop === 25 && Math.abs(r.kick[0] - 300) < 1e-9 && JSON.stringify(r.beatTrip) === '[false,true,300]'),
    JSON.stringify([r.beatDrop, r.kick, r.beatTrip]));
  ok('new particle settings round-trip, default for old scenes, clamp, and are modulation targets',
    JSON.stringify(r.trip) === JSON.stringify([true, 0.25, true, 700, 120, 1, -1, true, 'speed', 900, 'speed', '', 9]) &&
    JSON.stringify(r.oldScene) === JSON.stringify([false, false, 'group', false, 64, 'none']) &&
    JSON.stringify(r.bad) === JSON.stringify([1, 0, 300, 'group', 20, 64, 1, -1, 0]) && r.mod,
    JSON.stringify([r.trip, r.oldScene, r.bad, r.mod]));
  ok('group-force grid: a click steps the cell value', r.cellStep[1] > r.cellStep[0] || (r.cellStep[0] === 1 && r.cellStep[1] === -1), JSON.stringify(r.cellStep));
}

// ---- 24. Strands ----
{
  const r = await page.evaluate(() => {
    const V = window.Voidulator, S = V.S, out = {};
    const base = { size: 2, maxCount: 3000, spawnSpread: 0, spawnCone: 0, spawnSpeed: [200, 200], spawnAngle: -60, gravityStrength: 400,
      attractStrength: 0, friction: 0.2, bounciness: 0.8, spawnRate: 30, attractMove: 'off', emitMove: 'off', spawnSpin: 120, spin: 0,
      lifetime: 0, windOn: false, collide: false, lifeOn: false, groupCycle: false, strands: true, strandStiff: 0.5, strandWidth: 2,
      emittersNorm: [{ nx: 0.5, ny: 0.6 }] };
    const run = (extra, secs = 6) => {
      window.__setup({ shape: 'regular-5', particles: { ...base, ...extra } });
      V.advanceParticles(0);
      window.__sim(secs);
      return V.liveParticles;
    };
    // Links: each new particle links to the previous one from its spawn point
    let ps = run({});
    out.links = ps.filter(p => p.prev && !p.prev.dead).length;
    out.n = ps.length;
    out.chain = ps.every((p, i) => i === 0 || p.prev === ps[i - 1]);
    // Off: no links made; stiffness 0 moves nothing differently from Off
    out.offLinks = run({ strands: false }).filter(p => p.prev).length;
    const pos = (list) => JSON.stringify(list.map(p => [p.x, p.y]));
    out.stiff0Same = pos(run({ strands: false })) === pos(run({ strandStiff: 0 }));
    // Springs hold the line together: link lengths near their rest length,
    // and full stiffness stays stable (no blow-up) for 20 s
    ps = run({ strandStiff: 1 }, 20);
    const linkLens = (list) => list.filter(p => p.prev && !p.prev.dead).map(p => Math.hypot(p.x - p.prev.x, p.y - p.prev.y));
    let sum = 0, cnt = 0, worst = 0, maxV = 0, finite = true;
    for (const p of ps) {
      const v = Math.hypot(p.vx, p.vy); maxV = Math.max(maxV, v); if (!isFinite(v)) finite = false;
      if (p.prev && !p.prev.dead && p.rest > 0) {
        const e = Math.abs(Math.hypot(p.x - p.prev.x, p.y - p.prev.y) / p.rest - 1);
        sum += e; cnt++; worst = Math.max(worst, e);
      }
    }
    out.stiff = { mean: sum / cnt, worst, maxV, finite, maxLen: Math.max(...linkLens(ps)) };
    out.looseMaxLen = Math.max(...linkLens(run({ strandStiff: 0 }, 20)));
    // Lifetime: the tail dies and its link lets go; the line shortens, nothing dangles
    ps = run({ lifetime: 2 }, 5);
    out.life = { n: ps.length, deadLinks: ps.filter(p => p.prev && p.prev.dead).length, live: ps.filter(p => p.prev && !p.prev.dead).length };
    // Renders (capsules) without errors, also sub-pixel width
    for (const w of [3, 0.2]) { S.particles.strandWidth = w; V.step(); }
    // Scenes
    Object.assign(S.particles, { strands: true, strandStiff: 0.8, strandWidth: 5 });
    const saved = V.captureScene();
    Object.assign(S.particles, { strands: false, strandStiff: 0.1, strandWidth: 1 });
    V.applySceneInstant(saved);
    out.trip = [S.particles.strands, S.particles.strandStiff, S.particles.strandWidth, document.getElementById('particlesStrandsRow').style.display];
    V.applySceneInstant(V.sanitizeScene({ particles: { attractStrength: 0 } }));
    out.old = [S.particles.strands, S.particles.strandStiff, S.particles.strandWidth, document.getElementById('particlesStrandsRow').style.display];
    out.bad = V.sanitizeScene({ particles: { strandStiff: 7, strandWidth: 999 } }).particles;
    out.mod = !!V.MOD_PARAMS.ptStrandStiff && !!V.MOD_PARAMS.ptStrandWidth;
    S.particles.spawnRate = 0; V.clearLiveParticles();
    return out;
  });
  ok('strands: continuous spawn links each particle to the one before it; off makes no links',
    r.links === r.n - 1 && r.chain && r.offLinks === 0, JSON.stringify([r.n, r.links, r.chain, r.offLinks]));
  ok('strands: stiffness 0 only draws (motion identical to strands off)', r.stiff0Same, String(r.stiff0Same));
  ok('strands: full stiffness holds links near rest (mean <10%, worst <60% at the loaded top) and stays stable over 20 s; loose ones stretch far',
    r.stiff.finite && r.stiff.mean < 0.1 && r.stiff.worst < 0.6 && r.stiff.maxV < 2000 && r.looseMaxLen > 3 * r.stiff.maxLen,
    JSON.stringify([r.stiff, r.looseMaxLen]));
  ok('strands: dying particles let go of their links', r.life.deadLinks === 0 || r.life.live > 0, JSON.stringify(r.life));
  ok('strand settings round-trip, default off, clamp, and are modulation targets',
    JSON.stringify(r.trip) === JSON.stringify([true, 0.8, 5, '']) && JSON.stringify(r.old) === JSON.stringify([false, 0.5, 2, 'none']) &&
    r.bad.strandStiff === 1 && r.bad.strandWidth === 24 && r.mod, JSON.stringify([r.trip, r.old, r.bad]));
}

// ---- 25. Recipes ----
{
  const r = await page.evaluate(() => {
    const V = window.Voidulator, S = V.S, out = { each: {} };
    const es = document.getElementById('emissionSel');
    es.value = 'field'; es.dispatchEvent(new Event('change', { bubbles: true }));
    const roomBefore = S.polygonType, bloomBefore = S.bloom.strength;
    for (const nm of Object.keys(V.PARTICLE_RECIPES)) {
      const sel = document.getElementById('particlesRecipe');
      sel.value = nm; sel.dispatchEvent(new Event('change', { bubbles: true }));
      for (let i = 0; i < 120; i++) V.advanceParticles(1 / 60);
      V.step();
      const rec = V.PARTICLE_RECIPES[nm];
      out.each[nm] = { on: S.particles.enabled, field: S.field.enabled, beams: S.showBeams, mode: es.value, sel: sel.value,
        n: V.liveParticles.length, applied: Object.keys(rec).every(k => JSON.stringify(S.particles[k]) === JSON.stringify(rec[k])),
        pal: S.particles.palette.length === S.particles.groups };
    }
    out.kept = S.polygonType === roomBefore && S.bloom.strength === bloomBefore;
    S.particles.spawnRate = 0; V.clearLiveParticles();
    return out;
  });
  ok('every recipe switches to Particles, applies its settings, spawns, and leaves room and effects alone',
    r.kept && Object.values(r.each).every(e => e.on && !e.field && !e.beams && e.mode === 'particles' && e.sel === '' && e.n > 0 && e.applied && e.pal),
    JSON.stringify(r));
}

// Grab and throw with the real mouse
{
  await page.evaluate(() => {
    for (const id of ['welcomeModal', 'splashOverlay']) { const m = document.getElementById(id); if (m) m.style.display = 'none'; }
    const V = window.Voidulator;
    window.__setup({ shape: 'circle', particles: { burstCount: 20, gravityStrength: 0, friction: 0, collide: false, attractStrength: 0, dropLaunch: false, spawnSpread: 2 } });
    V.advanceParticles(0);
  });
  const pos = await page.evaluate(() => {
    const c = window.__center(), rect = document.getElementById('overlay').getBoundingClientRect();
    return { x: rect.left + c.x - 120, y: rect.top + c.y - 120 };
  });
  // plain click: falls from rest, never held
  await page.mouse.click(pos.x, pos.y);
  const click = await page.evaluate(() => ({ n: Voidulator.liveParticles.length, v: Math.max(...Voidulator.liveParticles.map(p => Math.hypot(p.vx, p.vy))), held: Voidulator.liveParticles.some(p => p.held) }));
  await page.evaluate(() => Voidulator.clearLiveParticles());
  await page.mouse.move(pos.x, pos.y + 60);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) {
    await page.evaluate(() => Voidulator.advanceParticles(1 / 60));
    await page.mouse.move(pos.x + i * 12, pos.y + 60);  // release follows a move directly
  }
  const mid = await page.evaluate(() => { Voidulator.advanceParticles(1 / 60); return { held: Voidulator.liveParticles.filter(p => p.held).length }; });
  await page.mouse.move(pos.x + 13 * 12, pos.y + 60);
  await page.mouse.up();
  const thrown = await page.evaluate(() => Voidulator.liveParticles.map(p => [p.vx, p.vy, p.held]));
  ok('a plain click drops at rest; dragging carries the batch and letting go throws it rightward',
    click.n === 20 && click.v === 0 && !click.held && mid.held === 20 &&
    thrown.length === 20 && thrown.every(t => t[0] > 10 && t[1] === 0 && !t[2]) && new Set(thrown.map(t => t[0])).size === 1,
    JSON.stringify({ click, mid, v: thrown[0] }));
  await page.evaluate(() => Voidulator.clearLiveParticles());
}

// ---- 26. Physics budget: a slow machine degrades, it doesn't spiral ----
// The step cost the budget sees is injected (Voidulator.particleStepMs is
// read before the steps and re-measured after), so this checks the
// controller deterministically, whatever this machine's real speed. The
// closed loop models a frame as (steps run × step cost) + render cost,
// rounded up to 60 Hz vsync, and feeds that back as the next dt, as
// loopBody does. Budget Infinity is the old behaviour: the negative control.
{
  const r = await page.evaluate(() => {
    const V = window.Voidulator, S = V.S, out = {};
    const DT = V.PARTICLE_DT, VS = 1000 / 60;
    const ageOf = () => V.liveParticles[0].age;
    const one = () => {
      window.__setup({ shape: 'circle', particles: { spawnRate: 0, lifetime: 0, gravityStrength: 300, attractStrength: 0, windOn: false,
        collide: false, lifeOn: false, strands: false, spawnSpread: 0, spawnCone: 0, spawnSpeed: [150, 150] } });
      V.spawnParticleBurst(S.circle.cx, S.circle.cy - 100, 1);
    };
    const loop = (costMs, budget, frames = 120) => {
      one();
      V.particleBudgetMs = budget;
      let dt = 1 / 60, wall = 0, steps = [], a0 = ageOf();
      for (let f = 0; f < frames; f++) {
        const c0 = V.particleStepCount;
        V.particleStepMs = costMs;
        V.advanceParticles(dt);
        const n = V.particleStepCount - c0;
        const frameMs = Math.ceil((n * costMs + 6) / VS - 1e-9) * VS;
        steps.push(n); wall += frameMs / 1000;
        dt = Math.min(frameMs, 100) / 1000;
      }
      const tail = steps.slice(30);
      return { maxSteps: Math.max(...tail), fps: +(frames / wall).toFixed(1), simSpeed: +((ageOf() - a0) / wall).toFixed(3) };
    };
    // A step dearer than the 1/120 s it simulates: the old loop runs away to the cap
    out.old10 = loop(10, Infinity);
    out.new10 = loop(10, 8);
    // 5 ms: two steps per 60 Hz frame don't fit 8 ms, one 1/60 s step does, in real time
    out.new5 = loop(5, 8);
    // Far over budget: slow motion at a working frame rate
    out.new30 = loop(30, 8);
    // Under budget: the plain fixed step, positions identical to budget Infinity
    const track = (budget, cost) => {
      one(); V.particleBudgetMs = budget;
      for (let i = 0; i < 240; i++) { V.particleStepMs = cost; V.advanceParticles(i % 3 ? 1 / 60 : 1 / 30); }
      const p = V.liveParticles[0]; return [p.x, p.y, p.vx, p.vy, p.age];
    };
    out.sameUnder = JSON.stringify(track(Infinity, 1)) === JSON.stringify(track(8, 1));
    out.diffOver = JSON.stringify(track(Infinity, 1)) !== JSON.stringify(track(8, 7));
    // Unmeasured (0) means no limit yet
    one(); V.particleBudgetMs = 8; V.particleStepMs = 0;
    let c0 = V.particleStepCount; V.advanceParticles(0.2); out.firstCall = V.particleStepCount - c0;
    // Strands at full stiffness stay stable on the longer 1/60 s step for 20 s
    window.__setup({ shape: 'regular-5', particles: { size: 2, maxCount: 3000, spawnSpread: 0, spawnCone: 0, spawnSpeed: [200, 200],
      spawnAngle: -60, gravityStrength: 400, attractStrength: 0, friction: 0.2, bounciness: 0.8, spawnRate: 30, attractMove: 'off',
      emitMove: 'off', spawnSpin: 120, spin: 0, lifetime: 0, windOn: false, collide: false, lifeOn: false, groupCycle: false,
      strands: true, strandStiff: 1, strandWidth: 2, emittersNorm: [{ nx: 0.5, ny: 0.6 }] } });
    V.advanceParticles(0);
    c0 = V.particleStepCount;
    for (let i = 0; i < 1200; i++) { V.particleStepMs = 1e6; V.advanceParticles(1 / 60); }
    out.strandSteps = V.particleStepCount - c0;
    let sum = 0, cnt = 0, worst = 0, maxV = 0, finite = true;
    for (const p of V.liveParticles) {
      const v = Math.hypot(p.vx, p.vy); maxV = Math.max(maxV, v); if (!isFinite(v)) finite = false;
      if (p.prev && !p.prev.dead && p.rest > 0) {
        const e = Math.abs(Math.hypot(p.x - p.prev.x, p.y - p.prev.y) / p.rest - 1);
        sum += e; cnt++; worst = Math.max(worst, e);
      }
    }
    out.strands = { mean: +(sum / cnt).toFixed(4), worst: +worst.toFixed(3), maxV: Math.round(maxV), finite, n: V.liveParticles.length };
    S.particles.spawnRate = 0; V.clearLiveParticles();
    V.particleBudgetMs = Infinity;
    return out;
  });
  ok('negative control: with no budget, a 10 ms step runs away to the 12-step cap and ~8 fps',
    r.old10.maxSteps === 12 && r.old10.fps < 10, JSON.stringify(r.old10));
  ok('budget: a 10 ms step runs one 1/60 s step a frame, 60 fps, real time',
    r.new10.maxSteps === 1 && r.new10.fps > 59 && Math.abs(r.new10.simSpeed - 1) < 0.01, JSON.stringify(r.new10));
  ok('budget: a 5 ms step (two would not fit) also keeps 60 fps in real time',
    r.new5.maxSteps === 1 && r.new5.fps > 59 && Math.abs(r.new5.simSpeed - 1) < 0.01, JSON.stringify(r.new5));
  ok('budget: a 30 ms step keeps 20 fps (not ~3) and runs in slow motion instead',
    r.new30.maxSteps === 1 && r.new30.fps > 19.9 && r.new30.simSpeed > 0.3 && r.new30.simSpeed < 0.9, JSON.stringify(r.new30));
  ok('budget: under it the motion is bit-identical to no budget; over it, it is not; an unmeasured cost runs the full steps',
    r.sameUnder && r.diffOver && r.firstCall === 12, JSON.stringify([r.sameUnder, r.diffOver, r.firstCall]));
  // Looser than on 1/120 s steps (mean link error ~6% vs ~2%, the worst
  // link swings 0.6-1.0 vs 0.2-0.6) but bounded: no growth over 20 s.
  ok('budget: strands at full stiffness stay stable on 1/60 s steps for 20 s (looser, not blowing up)',
    r.strandSteps === 1200 && r.strands.finite && r.strands.mean < 0.1 && r.strands.worst < 1.5 && r.strands.maxV < 2000,
    JSON.stringify([r.strandSteps, r.strands]));
}

// ---- 27. Fixes from the pre-release review ----
{
  const r = await page.evaluate(() => {
    const V = window.Voidulator, S = V.S, out = {};
    // (a) Dead particles let go of their strand links: walking any live
    // particle's prev chain meets at most one dead particle (it used to
    // reach every particle that spawn point had ever made).
    window.__setup({ shape: 'circle', particles: { strands: true, strandStiff: 0.3, spawnRate: 30, lifetime: 2, fade: 0.5, maxCount: 3000,
      gravityStrength: 200, attractStrength: 0, windOn: false, collide: false, lifeOn: false, emittersNorm: [{ nx: 0.5, ny: 0.4 }] } });
    V.advanceParticles(0);
    window.__sim(20);
    let worst = 0;
    for (const p of V.liveParticles) {
      let q = p.prev, dead = 0;
      while (q) { if (q.dead) dead++; q = q.prev; if (dead > 10000) break; }
      worst = Math.max(worst, dead);
    }
    out.deadChain = worst; out.live = V.liveParticles.length;
    // trim and clear let go too
    S.particles.maxCount = 5; V.advanceParticles(1 / 60);
    out.trimmedChain = Math.max(...V.liveParticles.map(p => { let q = p.prev, d = 0; while (q) { if (q.dead) d++; q = q.prev; } return d; }));
    S.particles.spawnRate = 0; V.clearLiveParticles();

    // (b) A second pointer's drop releases the first pointer's held batch
    for (const id of ['welcomeModal', 'splashOverlay']) { const m = document.getElementById(id); if (m) m.style.display = 'none'; }
    window.__setup({ shape: 'circle', particles: { burstCount: 5, gravityStrength: 0, friction: 0, attractStrength: 0, dropLaunch: false,
      spawnSpread: 0, strands: false, maxCount: 600 } });
    V.advanceParticles(0);
    const ov = document.getElementById('overlay'), rc = ov.getBoundingClientRect(), c = window.__center();
    const ev = (type, pid, dx, dy, t) => ov.dispatchEvent(new PointerEvent(type, { pointerId: pid, bubbles: true, clientX: rc.left + c.x + dx,
      clientY: rc.top + c.y + dy, isPrimary: pid === 1 }));
    ev('pointerdown', 1, -80, 0); ev('pointermove', 1, -60, 0);   // finger 1 picks its batch up
    const batch1 = V.liveParticles.slice();
    out.held1 = batch1.filter(p => p.held).length;
    ev('pointerdown', 2, 80, 0);                                  // finger 2 drops elsewhere
    out.batch1HeldAfter2 = batch1.filter(p => p.held).length;
    ev('pointermove', 2, 100, 0);
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 2, bubbles: true }));
    window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, bubbles: true }));
    out.heldAtEnd = V.liveParticles.filter(p => p.held).length;
    out.n = V.liveParticles.length;
    V.clearLiveParticles();

    // (c) The Particles group's ↺ resets only its own settings
    Object.assign(S.particles, { size: 13, groupCycle: true, gravityStrength: 1234, windOn: true, spawnRate: 77, burstCount: 99,
      emittersNorm: [{ nx: 0.2, ny: 0.3 }] });
    document.querySelector('#particlesGroup .group-reset').click();
    out.reset = { size: S.particles.size, groupCycle: S.particles.groupCycle, gravity: S.particles.gravityStrength, wind: S.particles.windOn,
      rate: S.particles.spawnRate, burst: S.particles.burstCount, em: S.particles.emittersNorm[0].nx, enabled: S.particles.enabled };
    document.querySelector('#particlesForcesGroup .group-reset').click();
    document.querySelector('#particlesSpawnGroup .group-reset').click();
    out.resetAll = [S.particles.gravityStrength, S.particles.windOn, S.particles.spawnRate, S.particles.burstCount];

    // (d) Untrusted scenes: the previously unbounded particle fields are clamped
    const bad = V.sanitizeScene({ particles: { dropAngle: 'x', dropCone: 9999, bounciness: 7, friction: -3, spawnSpread: 1e9,
      spawnAngle: -50, spawnCone: 'y', dropSpeed: ['a', 5], spawnSpeed: [-10, 99999] } }).particles;
    out.bad = bad;
    const fine = V.sanitizeScene({ particles: { spawnSpeed: [400, 550], dropSpeed: [0, 0], bounciness: 1, friction: 2 } }).particles;
    out.fine = fine;
    return out;
  });
  ok('strands: a live particle reaches at most one dead particle through its links (no leak), also after a trim',
    r.deadChain <= 1 && r.trimmedChain <= 1 && r.live > 30, JSON.stringify([r.deadChain, r.trimmedChain, r.live]));
  ok('a second pointer dropping releases the first pointer\'s held batch; nothing stays held',
    r.held1 === 5 && r.batch1HeldAfter2 === 0 && r.heldAtEnd === 0 && r.n === 10, JSON.stringify(r));
  ok('Particles ↺ resets its own settings and leaves forces and spawn to their own ↺',
    r.reset.size === 6 && r.reset.groupCycle === false && r.reset.gravity === 1234 && r.reset.wind === true &&
    r.reset.rate === 77 && r.reset.burst === 99 && r.reset.em === 0.2 && r.reset.enabled === true &&
    JSON.stringify(r.resetAll) === JSON.stringify([500, false, 0, 60]), JSON.stringify([r.reset, r.resetAll]));
  ok('sanitize clamps drop/spawn angles, cones, spread, bounciness, friction and the speed ranges',
    r.bad.dropAngle === 0 && r.bad.dropCone === 360 && r.bad.bounciness === 1 && r.bad.friction === 0 && r.bad.spawnSpread === 40 &&
    r.bad.spawnAngle === 0 && r.bad.spawnCone === 360 && !('dropSpeed' in r.bad) && JSON.stringify(r.bad.spawnSpeed) === '[0,3000]' &&
    JSON.stringify(r.fine.spawnSpeed) === '[400,550]' && JSON.stringify(r.fine.dropSpeed) === '[0,0]' && r.fine.bounciness === 1 && r.fine.friction === 2,
    JSON.stringify([r.bad, r.fine]));
}

ok('no console or page errors during the run', errors.length === 0, errors.slice(0, 3).join(' | '));

await browser.close();
server.close();
const failed = results.filter(r => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
