// Voidulator smoke test — loads the app in headless Chromium, drives frames
// via the Voidulator.step() debug API, and fails on console errors, GL
// errors, or a (nearly) black canvas. Run: node tests/smoke.mjs
import { chromium } from 'playwright';
import { startServer, stubOutsideNetwork } from './serve.mjs';

const server = await startServer();

// SwiftShader gives headless machines a software WebGL2 implementation
const browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await stubOutsideNetwork(page, server.url);

const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

await page.goto(server.url);
await page.waitForFunction(() => window.Voidulator, null, { timeout: 15000 });

const result = await page.evaluate(() => {
  const V = window.Voidulator;
  let t = performance.now();
  const drive = n => { for (let i = 0; i < n; i++) { t += 16.7; V.step(t); } };

  // Plain render
  drive(30);
  const gl = document.getElementById('gl');
  const ctx = gl.getContext('webgl2');
  const countLit = () => {
    const buf = new Uint8Array(gl.width * gl.height * 4);
    ctx.readPixels(0, 0, gl.width, gl.height, ctx.RGBA, ctx.UNSIGNED_BYTE, buf);
    let lit = 0;
    for (let i = 0; i < buf.length; i += 4) if (buf[i] + buf[i + 1] + buf[i + 2] > 10) lit++;
    return lit;
  };
  const litPlain = countLit();

  // Exercise the major render-path combinations
  V.S.trails.enabled = true; drive(10);
  V.S.bloom.enabled = true; V.S.phosphor.enabled = true; drive(10);
  const litKitchen = countLit();
  V.S.trails.enabled = false; V.S.phosphor.enabled = false;

  // Rings system: enable, activate, expand
  V.S.rings.enabled = true;
  V.activateRings();
  drive(20);
  const litRings = countLit();
  V.S.rings.enabled = false;

  // Wave field: enable, step the FDTD sim (tolerant of headless float support)
  V.S.field.enabled = true; V.S.showBeams = false;
  drive(40);
  const litField = countLit();
  V.S.field.enabled = false; V.S.showBeams = true;
  drive(3);

  // Exercise every room shape
  const shapes = ['regular-3', 'regular-6', 'random-5', 'blob', 'ellipse', 'parabolic', 'circle'];
  const sel = document.getElementById('shape');
  const shapeLit = {};
  for (const s of shapes) {
    sel.value = s;
    sel.dispatchEvent(new Event('change'));
    drive(5);
    shapeLit[s] = countLit();
  }

  // Hostile scene: shared-gallery rows and links are untrusted, so every
  // loader must clamp them (sanitizeScene). Without it this freezes or throws.
  const hostile = () => ({ ...V.captureScene(), maxBounces: 1e9, beamCount: 1e6, emittersNorm: 'x',
    beamPalette: null, perBeamSpeed: undefined, sides: -4, polygonType: 'evil',
    particles: { enabled: false, maxCount: 1e9, burstCount: 1e9, emittersNorm: [{ nx: 'a' }] },
    field: { res: 1e6, substeps: 1e6 }, trails: { length: 1e9, substeps: 99 }, kaleido: { segments: 1e9 } });
  const caps = () => ({ maxBounces: V.S.maxBounces, beamCount: V.S.beamCount, pmax: V.S.particles.maxCount,
    res: V.S.field.res, trails: V.S.trails.length, kseg: V.S.kaleido.segments });
  V.applySceneInstant(hostile()); drive(5);
  const hostileInstant = caps();
  V.applyPreset(hostile()); drive(5);
  const hostilePreset = caps();
  V.S.transitionDuration = 0.1; V.startTransition(hostile()); drive(12);
  const hostileTransition = caps();
  const litHostile = countLit();

  return { litPlain, litKitchen, litRings, litField, shapeLit, hostileInstant, hostilePreset, hostileTransition, litHostile,
    glError: ctx.getError(), canvas: gl.width + 'x' + gl.height };
});

// WebGL context loss → restore. Phones drop the context (backgrounding, low
// memory); without the handlers the canvas stays black forever. Lose it,
// step frames while lost (must not throw: gl.create* returns null then),
// restore, and check every render path re-allocates and draws again.
result.contextLoss = await page.evaluate(async () => {
  const V = window.Voidulator;
  let t = performance.now() + 1e5;
  const drive = n => { for (let i = 0; i < n; i++) { t += 16.7; V.step(t); } };
  const gl = document.getElementById('gl');
  const ctx = gl.getContext('webgl2');
  const countLit = () => {
    const buf = new Uint8Array(gl.width * gl.height * 4);
    ctx.readPixels(0, 0, gl.width, gl.height, ctx.RGBA, ctx.UNSIGNED_BYTE, buf);
    let lit = 0;
    for (let i = 0; i < buf.length; i += 4) if (buf[i] + buf[i + 1] + buf[i + 2] > 10) lit++;
    return lit;
  };
  const ext = ctx.getExtension('WEBGL_lose_context');
  if (!ext) return { skipped: 'no WEBGL_lose_context' };
  // Start with every lazily-allocated target alive, so restore has to replace them
  V.S.trails.enabled = true; V.S.bloom.enabled = true; drive(5);
  const once = (type) => new Promise((res, rej) => {
    gl.addEventListener(type, res, { once: true });
    setTimeout(() => rej(new Error('timed out waiting for ' + type)), 5000);
  });
  const lost = once('webglcontextlost');
  ext.loseContext();
  await lost;
  drive(10); // must be a no-op, not a crash
  await new Promise(r => setTimeout(r, 100));
  const restored = once('webglcontextrestored');
  ext.restoreContext();
  await restored;
  const litBeforeRedraw = countLit(); // fresh buffer: proves litBeams below is a new render
  drive(20);
  const litBeams = countLit();
  V.S.field.enabled = true; V.S.showBeams = false; drive(30);
  const litField = countLit();
  V.S.field.enabled = false; V.S.showBeams = true;
  V.S.particles.enabled = true; V.S.showBeams = false;
  for (let i = 0; i < 40; i++) V.spawnParticle?.(gl.clientWidth / 2, gl.clientHeight / 2, 0);
  drive(20);
  const litParticles = countLit();
  V.S.particles.enabled = false; V.S.showBeams = true; drive(5);
  return { litBeforeRedraw, litBeams, litField, litParticles, glError: ctx.getError(), isLost: ctx.isContextLost() };
});

// Scene round trip. A scene must come back from save -> load unchanged, and
// loading one must not keep anything from what was live before (the
// "old scenes silently inherit live state" bug class; see SCENE_FIELDS).
result.sceneRoundTrip = await page.evaluate(() => {
  const V = window.Voidulator;
  const bad = [];
  const json = o => JSON.parse(JSON.stringify(o));
  const get = (o, f) => (f.grp ? o?.[f.grp]?.[f.key] : o?.[f.key]);
  const same = (a, b) => (typeof a === 'number' && typeof b === 'number')
    ? Math.abs(a - b) < 1e-9 : JSON.stringify(a) === JSON.stringify(b);
  // First differing path between two captures, for a readable failure
  const diff = (a, b, path = '') => {
    if (same(a, b)) return null;
    if (a && b && typeof a === 'object' && typeof b === 'object') {
      for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const d = diff(a[k], b[k], path ? path + '.' + k : k);
        if (d) return d;
      }
    }
    return `${path || '(root)'}: ${JSON.stringify(a)?.slice(0, 80)} vs ${JSON.stringify(b)?.slice(0, 80)}`;
  };

  // 1. Every table field, moved off its default, survives capture -> JSON -> load.
  //    A row missing from captureScene() comes back undefined here.
  const varied = json(V.captureScene());
  for (const f of V.SCENE_FIELDS) {
    const o = f.grp ? (varied[f.grp] ??= {}) : varied;
    let v;
    if (typeof f.def === 'boolean') v = !f.def;
    else if (typeof f.def === 'number') {
      v = f.min !== undefined ? f.min + (f.max - f.min) * 0.37 : (f.def ? f.def * 0.8 : 0.13);
      if (f.int) v = Math.round(v);
      if (v === f.def) v = f.int ? v + 1 : v + 0.01;
    } else if (Array.isArray(f.def)) v = f.def.map((x, i) => i === 0 ? x * 0.5 : x);
    else continue; // strings are enums; covered by the shipped scenes below
    o[f.key] = v;
  }
  V.applySceneInstant(json(varied));
  const got = json(V.captureScene());
  for (const f of V.SCENE_FIELDS) {
    if (!same(get(got, f), get(varied, f))) bad.push(`field ${f.path}: saved ${JSON.stringify(get(varied, f))}, loaded ${JSON.stringify(get(got, f))}`);
  }
  // Same through the preset path (export file, ?state= links)
  const preset = json(V.currentPreset());
  V.applyPreset(json(preset));
  const d0 = diff(json(V.currentPreset()), preset);
  if (d0) bad.push('preset round trip: ' + d0);

  // 2. Loading an empty scene over that must give table defaults, not leftovers.
  V.applySceneInstant({});
  const blank = json(V.captureScene());
  for (const f of V.SCENE_FIELDS) {
    if (!same(get(blank, f), f.def)) bad.push(`field ${f.path} leaked: expected default ${JSON.stringify(f.def)}, got ${JSON.stringify(get(blank, f))}`);
  }

  // 3. Every shipped scene: load is idempotent, and the result doesn't
  //    depend on which scene was live before it.
  const scenes = V.DEFAULT_SCENES_DB.scenes;
  const canon = scenes.map(sc => {
    V.applySceneInstant({});
    V.applySceneInstant(json(sc.data));
    const c1 = json(V.captureScene());
    V.applySceneInstant(json(c1));
    const d = diff(json(V.captureScene()), c1);
    if (d) bad.push(`"${sc.name}" not idempotent: ${d}`);
    return c1;
  });
  scenes.forEach((sc, i) => {
    V.applySceneInstant(json(varied));
    V.applySceneInstant(json(scenes[(i + 1) % scenes.length].data));
    V.applySceneInstant(json(sc.data));
    const d = diff(json(V.captureScene()), canon[i]);
    if (d) bad.push(`"${sc.name}" depends on the previous scene: ${d}`);
  });
  let t = performance.now();
  for (let i = 0; i < 5; i++) { t += 16.7; V.step(t); }
  return { scenes: scenes.length, fields: V.SCENE_FIELDS.length, bad };
});

// Panel rebuilds must not pile up listeners or nodes. Loading a scene
// rebuilds the beam swatches, speed inputs, per-beam chips, segment strip
// and particle group swatches; the mod-route and MIDI lists rebuild on their
// own. Rebuilding the SAME state again and again must leave both counts flat
// (different scenes legitimately differ: beam counts set the swatch count).
{
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const counts = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    const m = Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map(x => [x.name, x.value]));
    return { listeners: m.JSEventListeners, nodes: m.Nodes };
  };
  const churn = n => page.evaluate(n => {
    const V = window.Voidulator, sc = V.DEFAULT_SCENES_DB.scenes[0].data;
    for (let i = 0; i < n; i++) { V.applySceneInstant(sc); V.renderModRoutes(); V.renderMidiBindings(); }
  }, n);
  await churn(5);
  const before = await counts();
  await churn(100);
  const after = await counts();
  result.rebuildLeak = { before, after };
}

// Trail fade is time-based, not per frame: the same half second must fade
// a trail by the same amount at 30 and 144 Hz. Before the fix a 144 Hz
// screen kept 0.43 of a Length-180 beam trail where 60 Hz kept 0.75.
// Fresh page per run, so both start from identical state.
result.trailRate = {};
for (const mode of ['beams', 'particles']) {
  for (const hz of [30, 144]) {
    const p = await browser.newPage({ viewport: { width: 800, height: 700 } });
    await stubOutsideNetwork(p, server.url);
    p.on('pageerror', e => errors.push('pageerror: ' + e.message));
    await p.goto(server.url);
    await p.waitForFunction(() => window.Voidulator, null, { timeout: 15000 });
    result.trailRate[mode + hz] = await p.evaluate(({ mode, hz }) => {
      const V = window.Voidulator, S = V.S;
      let t = 1000; V.step(t);
      const step = (dt, n) => { for (let i = 0; i < n; i++) { t += dt; V.step(t); } };
      Object.assign(S.trails, { enabled: true, length: 180, cutoff: 0 });
      if (mode === 'particles') {
        Object.assign(S.particles, { enabled: true, gravityStrength: 0, attractStrength: 0, spawnRate: 0 });
        for (let i = 0; i < 40; i++) V.spawnParticle(200 + i * 8, 300);
      }
      step(1000 / 60, 30);  // lay the trail down at 60 Hz in both runs
      if (mode === 'particles') V.clearLiveParticles(); else S.showBeams = false;
      const gl = document.getElementById('gl'), ctx = gl.getContext('webgl2');
      const total = () => {
        const b = new Uint8Array(gl.width * gl.height * 4);
        ctx.readPixels(0, 0, gl.width, gl.height, ctx.RGBA, ctx.UNSIGNED_BYTE, b);
        let s = 0; for (let i = 0; i < b.length; i += 4) s += b[i] + b[i + 1] + b[i + 2];
        return s;
      };
      step(1000 / hz, Math.round(0.1 * hz)); const a = total();
      step(1000 / hz, Math.round(0.5 * hz)); const b = total();
      return a > 0 ? b / a : -1;
    }, { mode, hz });
    await p.close();
  }
}

await browser.close();
server.close();

console.log('Smoke result:', JSON.stringify(result, null, 2));
{
  const c = result.contextLoss;
  if (!c.skipped && (c.isLost || c.glError !== 0 || c.litBeforeRedraw !== 0 || c.litBeams < 50 || c.litParticles < 50)) {
    console.error('FAIL: no recovery after WebGL context loss: ' + JSON.stringify(c));
    process.exit(1);
  }
}
if (errors.length) {
  console.error('FAIL: page/console errors:\n' + errors.join('\n'));
  process.exit(1);
}
if (result.glError !== 0) {
  console.error('FAIL: WebGL error code ' + result.glError);
  process.exit(1);
}
if (result.litPlain < 50) {
  console.error('FAIL: canvas (nearly) black on plain render — lit=' + result.litPlain);
  process.exit(1);
}
if (result.litRings < 50) {
  console.error('FAIL: rings system rendered (nearly) nothing — lit=' + result.litRings);
  process.exit(1);
}
const blackShapes = Object.entries(result.shapeLit).filter(([, lit]) => lit < 50);
if (blackShapes.length) {
  console.error('FAIL: black canvas for shapes: ' + blackShapes.map(([s]) => s).join(', '));
  process.exit(1);
}
for (const k of ['hostileInstant', 'hostilePreset', 'hostileTransition']) {
  const c = result[k];
  if (!(c.maxBounces <= 375 && c.beamCount <= 24 && c.pmax <= 3000 && c.res <= 448 && c.trails <= 180 && c.kseg <= 16)) {
    console.error(`FAIL: ${k} not clamped: ` + JSON.stringify(c));
    process.exit(1);
  }
}
if (result.litHostile < 50) {
  console.error('FAIL: black canvas after loading a hostile scene — lit=' + result.litHostile);
  process.exit(1);
}
{
  const r = result.sceneRoundTrip;
  if (r.scenes < 1 || r.bad.length) {
    console.error(`FAIL: scene round trip (${r.bad.length} problems):\n  ` + r.bad.slice(0, 30).join('\n  '));
    process.exit(1);
  }
}
{
  const { before, after } = result.rebuildLeak;
  if (after.listeners > before.listeners || after.nodes > before.nodes) {
    console.error('FAIL: panel rebuilds leak listeners or nodes: ' + JSON.stringify(result.rebuildLeak));
    process.exit(1);
  }
}
for (const mode of ['beams', 'particles']) {
  const lo = result.trailRate[mode + 30], hi = result.trailRate[mode + 144];
  if (!(lo > 0.3 && hi > 0.3 && Math.abs(lo - hi) < 0.03)) {
    console.error(`FAIL: ${mode} trail fade depends on frame rate: kept ${lo} at 30 Hz, ${hi} at 144 Hz over 0.5 s`);
    process.exit(1);
  }
}
console.log('PASS');
