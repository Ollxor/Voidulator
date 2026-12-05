// Voidulator smoke test — loads the app in headless Chromium, drives frames
// via the Voidulator.step() debug API, and fails on console errors, GL
// errors, or a (nearly) black canvas. Run: node tests/smoke.mjs
import { chromium } from 'playwright';
import { createServer } from 'http';
import { readFile } from 'fs/promises';
import { extname, join, dirname } from 'path';
import { fileURLToPath } from 'url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon'
};

const server = createServer(async (req, res) => {
  try {
    let p = req.url.split('?')[0];
    if (p === '/') p = '/index.html';
    const data = await readFile(join(root, p));
    res.writeHead(200, { 'Content-Type': MIME[extname(p)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise(r => server.listen(8765, r));

// SwiftShader gives headless machines a software WebGL2 implementation
const browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

const errors = [];
page.on('pageerror', e => errors.push('pageerror: ' + e.message));
page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

await page.goto('http://localhost:8765/');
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
console.log('PASS');
