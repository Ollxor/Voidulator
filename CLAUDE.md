# Voidulator — Claude Code Context

Feature-by-feature reference and bug history live in **`docs/claude/`**, not here. This file is the part every session needs; open a topic file when you work in that area:

| Working on… | Read |
|---|---|
| Render pipeline, trails, bloom, overlap, kaleidoscope, generative, vesica, beam glow/material/hue drift, blend modes, phosphor, stage aspect | `docs/claude/rendering.md` |
| Wave field (FDTD) | `docs/claude/wave-field.md` |
| Particles, **or adding any new exclusive emission mode** (wiring checklist at the end) | `docs/claude/particles.md` |
| Rings, emitters & formations, drift/wander noise | `docs/claude/motion.md` |
| Audio, beat detection, mic-free testing, video recording | `docs/claude/audio-video.md` |
| Scenes, presets, viewer links, undo/redo, per-effect presets | `docs/claude/scenes-presets.md` |
| Panel: tabs, mode chips, sticky nav, sliders/readouts, resets, clickable labels, collapsible groups, tooltips, Supabase shared gallery | `docs/claude/panel-ui.md` |
| Tests, the UI gates, CI | `docs/claude/testing-ci.md` |

When you add or fix something with a lesson worth keeping, write it into the matching topic file (not here). Only add to this file if it applies to every session.

## Architecture: intentional single-file design

Everything lives in `index.html` (~16,300 lines). This is not a shortcut — it is the deployment model. The app is meant to be droppable into any static host or opened directly from the filesystem. No build step, no bundler, no npm. Changing to a multi-file structure would break the offline/PWA use case and complicate the zero-dependency guarantee.

Supporting files:
- `manifest.json` — PWA manifest (icons, theme color, display mode)
- `sw.js` — Service worker (**network-first**, cache only as offline fallback — see Deployment)
- `icon.svg` — Source icon (512×512 vector)
- `apple-touch-icon.png` — Generated from icon.svg at 180×180 for iOS home screen

## State object: `S`

The entire application state is a single plain object `S`. Sliders, dropdowns, toggles, and animations all read from and write to `S`. Key sub-trees:

- `S.beams` — beam count, width, colors, per-beam rotation speeds/phases
- `S.segments` — beam-length cycle: `on`, global `wavelength`/`speed`, and `items[]` (each `{w, colInherit, col[3], opacity, soft, driftOn, speed, wavelength}`). Replaced the old `S.pulse` in v1.23; old pulse fields migrate via `readSegments()`
- `S.widthWave` — shape-effect on/off, shape type, density, size, flow, rotation
- `S.trails` — on/off, length, hue shift
- `S.emitters[]` — array of emitter positions and per-emitter state
- `S.scenes[]` — 8 save slots (each is a snapshot of S minus ephemeral state)
- `S.audio` — mic input state, sensitivity, smoothing; `S.audio.bands` (smoothed per-band energy: all/bass/mid/high) and `S.audio.raw` (unsmoothed, feeds the beat detector)
- `S.modRoutes[]` — modulation matrix routes `{source, target, amount, enabled}`
- `S.beat` — beat detector (enabled, envelope `env`, decay, sensitivity, on-beat actions)
- `S.midi` — WebMIDI state (`bindings`: CC key → param id, `noteBeat` flag)
- `S.rec` — video recorder state (active, recorder, chunks, dimensions)
- Mode/effect objects: `S.field`, `S.rings`, `S.particles`, `S.generative`, `S.kaleido`, `S.bloom`, `S.overlap`, `S.beamEdge`/`S.beamCore` (details in the topic docs below)
- `S.hueOffset` — runtime-only global hue rotation (degrees), applied to all beam colors in `renderBeamsGL`; driven by the matrix and beat hue-jumps, never persisted

`S` is serialized to `localStorage` on change (debounced 2 s, skipped when tab is hidden, flushed on `pagehide`). Factory-reset restores hardcoded defaults including 15 curated scenes.

## Parameter registry & modulation matrix

`MOD_PARAMS` is the single registry of programmatically drivable parameters (`{label, get, set, min, max(), range(), wrap?}`). Three systems plug into it — **add new modulatable parameters here, never as one-off switch statements**:

1. **Modulation matrix** (`applyModulation`/`restoreModulation`): routes in `S.modRoutes` add `source × amount × range` to each target. **Non-destructive** — base values are snapshotted into `modBase` before render and restored after (`restoreModulation` runs at the end of `loop()`), so sliders, autosave, and scenes only ever see unmodulated values. Sources: `all`/`bass`/`mid`/`high` (smoothed band energies) and `beat` (the beat envelope). Amounts are bipolar (−1…+1).
2. **MIDI CC bindings**: map a knob absolutely onto min→max of a registry param. CCs set *base* values (events arrive between frames, when bases are restored), so matrix modulation stacks on top.
3. **Beat actions** read/write state directly (`triggerBeatActions`: ripple spawn, hue jump).

Matrix routes + beat settings persist in `localStorage['voidulator-mod']` (global rig config, deliberately **not** per-scene — scenes are visual compositions, the matrix is the performance rig). They are also included in JSON preset export/import. MIDI bindings persist separately in `localStorage['voidulator-midi']`.

## Debug handle

`window.Voidulator` exposes `{S, MOD_PARAMS, triggerBeatActions, startRecording, stopRecording, renderModRoutes, syncBeatUI, onMidiMessage, renderMidiBindings}` for console debugging and testing without hardware — e.g. `Voidulator.S.beat.env = 1` simulates a beat, `Voidulator.onMidiMessage({data:[0xB0, 21, 64]})` simulates a CC message.

## WebGL2 specifics

- Requires WebGL2 (no fallback to WebGL1); shows `#fallbackMessage` if unavailable.
- Shaders are inlined as template-literal strings in the JS section.
- `ANGLE_instanced_arrays` is not used — each bounce layer is a separate draw call.
- The beam width uniform is modulated per-frame by pulse and audio values before upload.

## Rules that cut across features (each one was learned the hard way; details in the topic docs)

- **i18n lives in five places**: the inline HTML default plus all 4 `TRANSLATIONS` tables. Change every one, then run `node tests/i18n-audit.mjs`. Never put `data-i18n` on a button whose caption is state (On/Off).
- **A new scene field is one row in `SCENE_FIELDS`** (default, transition blend rule, optional clamp limits) plus its entry in `captureScene()`/`currentPreset()`. That table drives every loader (`loadSceneData()`, behind `applySceneInstant()`/`applyPreset()`/transition end), `lerpScene()` and `sanitizeScene()`. Never hand-write a loader that does `if (scene.X) {…}` or `Object.assign` over live state, or old scenes silently inherit whatever is live. (`scenes-presets.md`)
- **Controls must emit a real bubbling `input`/`change`/`click` inside `.panel`**: autosave and undo hang off one capture-phase delegated listener. Don't write `S` directly from a new control. Anything in that listener that reads `S` must be deferred with `requestAnimationFrame`. (`panel-ui.md`)
- **New exclusive mode or new hide-a-control axis**: follow the checklist in `particles.md`, re-audit every `S.xxx.enabled` exclusivity check, and add the axis to `tests/ui-gates.mjs` by hand.
- **Verify empirically, and distrust a test that agrees with you.** `gl.readPixels` rows are bottom-up (`screen_y = (drawingBufferHeight − y) / S.dpr`); check against a deliberately asymmetric case. Test colour effects on a saturated non-white beam. Read the canvas inside the same `page.evaluate` that rendered it (`preserveDrawingBuffer` is off). Never quote frame timings from headless SwiftShader. If the user re-reports something after being told it's fixed, suspect the test first.
- **When a grid cell holds a select or slider, `1fr` is a bug; use `minmax(0,1fr)`.**

## Tests and CI (summary; full notes in `docs/claude/testing-ci.md`)

- CI (`.github/workflows/smoke.yml`) runs `node tests/i18n-audit.mjs` (no deps, under a second) then `tests/smoke.mjs` (Playwright + SwiftShader).
- `node tests/ui-gates.mjs` (nine panel gates, `--only=2,5`, `--selftest`) is not in CI. Run it after any UI change.
- `tests/particles-spread.mjs` is slow and not in CI. Run it after touching particle physics.

## Panel layout: labels wrap, never clip

`.grid` and `.subgrid` both have a **fixed 112px** label column, so `label` uses `white-space: normal` + `overflow-wrap: break-word` — long labels wrap to a second line instead of running underneath their own control. Do not reintroduce `white-space: nowrap`: English labels are the *short* case, and translations are far longer (French "Sur le temps : saut de teinte" needs 223px), which is how 26 French labels ended up clipped through v1.26. Prefer short label text where a group's context already supplies the meaning — inside TRAILS, "Zoom/Spin/Drift X/Drift Y" beats "Feedback zoom/…". To re-check, measure `scrollWidth - clientWidth` over `.panel label` in all four languages; it must be 0.

## Deployment

Hosted at [voidulator.ollebjerkas.se](https://voidulator.ollebjerkas.se) via GitHub Pages (CNAME in repo). Push to `main` → live in seconds. No CI needed.

**Service worker is network-first** (`sw.js`): the network copy always wins when reachable; the cache is only an offline fallback. This is deliberate — a cache-first SW once served a broken `index.html` to all visitors indefinitely, regardless of deploys. Do not change the strategy back to cache-first. The `CACHE_NAME` version only matters for clearing old caches, not for delivering updates.

## License & collaboration (v1.66, 2026-08-16)

**Voidulator is AGPL-3.0** (`LICENSE`), not MIT — changed specifically to support giving collaborators (first one: Johanna, from a game-dev background) a fork to experiment freely in, while keeping the guarantee that improvements — hers, a future collaborator's, or a stranger's — stay open for Olle and everyone else to use, including commercially. The license only applies going forward: anyone who already has the MIT-licensed code keeps MIT rights to that snapshot.

- **`CONTRIBUTING.md`** — human-facing: what the project is, fork-and-play workflow (no collaborator invite needed, the repo is public), how contributions flow back (PR or just share the fork URL), and the license in plain language.
- **`CLAUDE-INTRO.md`** — a short on-ramp for an AI assistant joining a *fork*, written to front-load only what's needed to get unblocked (the single-file constraint is deliberate but not binding on a fork; where the proven reusable pieces are — wall collision, palette generation, trails/bloom/kaleidoscope; how to run the three test scripts). Deliberately NOT a replacement for this file — point a new session at both, this one for the deep reference.
- **This flips a rule in `RESEARCH.md`**: code under GPL/AGPL was previously ideas-only (MIT couldn't absorb copyleft code without conflict); now that Voidulator is itself AGPL, that category is fine to actually copy from. Re-read RESEARCH.md's intro block if reasoning about a specific entry's license compatibility — some individual entries still carry pre-2026-08-16 reasoning that needs re-checking against the new default, not just the shared intro block (already updated).

## What to watch out for

- The `S` object snapshot in `saveScene()` must deep-clone arrays (emitter positions, beam colors) — shallow copy causes all scenes to share references.
- `requestAnimationFrame` IDs are tracked in `rafId`; always cancel before re-requesting to avoid duplicate loops.
- Audio context must be created on a user gesture; `audioToggle` handles this gate. Same for `requestMIDIAccess` (the Enable MIDI button).
- The `spread` value (beam fan angle) is in degrees in `S` but converted to radians before the ray-trace loop.
- Beam shader uniforms are uploaded in exactly ONE place: `uploadBeamUniforms()`. It used to be three copy-pasted blocks, and a partial refactor of one copy black-screened the live site. Never duplicate it again. `drawBeamGeometry()` re-sets `u_segOn=0`/`u_edgeIntensity=0`/`u_coreIntensity=0` for the phosphor pass so wall glow ignores those.
- **`.stage` fullscreen CSS: `aspect-ratio` needs one dimension left `auto` (v1.31 fix).** `position:fixed; inset:0` pins all four edges, making width AND height definite — `aspect-ratio:1/1` then has nothing to compute and is silently ignored, stretching the room out of square (this is what broke Android fullscreen). The fix sizes the square directly instead — `width`/`height: min(100svw, 100svh)`, centred via `top/left:50% + translate(-50%,-50%)` — rather than relying on `aspect-ratio` to rescue an already-pinned box. Three separate `.stage` rules all apply in fullscreen (unconditional desktop, the `max-width:800px` mobile override, and `.hide-ui`) plus the native `:fullscreen`/`:-webkit-full-screen` pseudo-classes fire independently of the app's `.fullscreen-mode` class — any floor/ceiling (`min-height`, `max-height`, `max-width: calc(100vh - 16px)` from the base rule) left un-overridden in ANY of these will silently win via the normal box-sizing algorithm (floors/ceilings apply after `width`/`height` resolve, regardless of `!important` on the value they're capping) and re-break squareness on whichever screen shape happens to hit that rule. If you touch fullscreen sizing again, override `min-height`/`max-height`/`max-width` with `!important` in all three `.stage` rules, not just the one you're editing, and test a short/wide window in addition to phone portrait/landscape.
