# Voidulator: Motion: drift/wander noise, rings, emitters & formations

> Moved out of `CLAUDE.md` on 2026-11-17, unchanged, so it no longer loads into every session. Read this file when working on this area. Section references like "see X above" may point to another file in `docs/claude/`.

## Smooth randomness: `smoothNoise()`, Wander, Drift motion (v1.40)

`hash01`/`valueNoise1`/`smoothNoise` are a small deterministic value-noise generator (two octaves weighted 0.65/0.35 so the output stays in [0,1)). Deterministic in the phase, so nothing needs per-frame state beyond an advancing `t`. Two consumers:

- **`wander` modulation source** (`S.wander = {rate, t}`), listed in `MOD_SOURCES` next to LFO 1/2 and evaluated in `applyModulation`'s `src` map. **`S.wander.t` is deliberately NOT wrapped to a period** — it's noise, not a cycle, and wrapping would reintroduce the looping the source exists to avoid (it's bounded at 100000 only to protect float precision). Rate persists in the rig config (`saveModConfig`).
- **Trail drift motion** (`S.trails.driftMode` `'off'|'orbit'|'wander'`, plus `driftRate`/`driftAmount`, and runtime `driftAngle`/`driftPhase`). `updateTrailDrift()` writes `fbDriftX/Y`.

### Drift motion is a dot on an X/Y pad (v1.41)
`updateTrailDrift` maintains `driftPX/driftPY` — a position on a normalised `[-1,1]` pad — and outputs `fbDriftX/Y = pos * driftAmount`. **Why the pad, and not (as v1.40 had it) just an angle at fixed radius:** with Zoom on, the feedback transform's fixed point — the tunnel's vanishing point — sits at `uv = 0.5 - drift/fbZoom`. The drift vector is therefore a *position control for the tunnel*, and moving the dot around the pad flies the tunnel around the screen. (At `fbZoom == 0` there's no tunnel and drift is a plain translation.) Useful when reasoning about ranges: at `fbZoom -0.042` and `driftAmount 0.0085`, the vanishing point swings about ±0.2 of the screen.

Modes:
- `'orbit'` — angle advances, radius pinned at 1 (rides the rim).
- `'wander'` — steered particle. The noise drives the **turn rate**, not the heading: that is what produces a smooth turn radius (the dot arcs into a new direction rather than snapping), and driving the heading directly would also confine it to the noise's bounded range instead of letting it go anywhere. Speed is modulated by a second, decorrelated noise stream so it accelerates and coasts. Containment is a gradual steer toward centre past `DRIFT_RIM`, **not** a bounce — a bounce would put a hard corner in the path, defeating the smooth turn radius. A hard clamp remains as a backstop only.
- `'shape'` — walks the perimeter of an N-gon (`driftSides`, 2–12) interpolating along each edge, with the polygon slowly self-rotating. Correctness is easy to check from the traced radius range: it should span the polygon's apothem to 1 (hexagon `cos30 = 0.866`, triangle `cos60 = 0.5`, `sides=2` passes through 0).

**Since 2026-12-05 the three patterns live in `stepMover(st, mode, rate, sides, dt)`**, shared with the Particles attractor and spawn point (see particles.md, "Movers"); `updateTrailDrift` is now an adapter around it. Orbit and Shape accept a signed rate there; the trail drift still clamps to 0…1.

`dtSec` is clamped inside this function: a tab-restore frame spike must not teleport the dot across the pad.

### Ordering: it must run before `applyModulation()`
`updateTrailDrift(dtSec)` is called in `loopBody` immediately **before** `applyModulation()`, so the driven value becomes the base that matrix routes add to (and that `restoreModulation()` restores at end of frame). Move it after and `restoreModulation` would write back a stale base, with the two systems fighting over `fbDriftX/Y`.

**Testing note:** modulation is non-destructive — `restoreModulation()` runs at the end of every frame, so reading `S.*` after `Voidulator.step()` gives the *unmodulated* base and a naive test concludes a route "does nothing". Capture during the frame instead, e.g. by temporarily wrapping `Voidulator.MOD_PARAMS[target].set`. That setter fires twice per frame (apply, then restore), so consecutive samples alternate — don't compute frame-to-frame smoothness from that series.

## Rings system

`S.rings` (own panel) is an independent emission layer that coexists with beams — `renderBeamsGL` calls `buildRingGeometry()` whenever `rings.enabled`, before/alongside the beam loop (`S.beamCount` may be 0 for rings only). Key pieces:

- **Own emitters**: `S.rings.emittersNorm` (norm coords like beam emitters, teal dots in the overlay, draggable via `S.ringDraggingIdx`). `arrangeRingEmittersGeometric(anchor)` places N emitters as a regular polygon around the room center through the anchor dot (the most recently dragged one, `ringLastMoved`).
- **Folded-wavefront renderer**: `RING_RAYS` (240) rays per emitter traced once via `computePath` and cached (`ringRays`, keyed on geometry + ring-emitter positions + bounce cap). The ring at expansion distance `d` is the point at distance `d` along each folded ray. Fold detection skips connections > ~4× the expected arc gap.
- **Lifetime in legs**: per-ray death at `lifetime × ray.firstLeg` (1 = birth→wall, 2 = back at center…), then alpha fades over `rings.fade` seconds. Bounce cap for tracing = `ceil(lifetime/2)+4`, max 64.
- **Spawning**: `advanceRings` runs a randomized scheduler — activation every `randIn(interval)` s, each activation queues `randIn(perActivation)` rings spaced `randIn(spacing)` s apart (`pendingRings` countdowns). `activateRings()` is also the manual button / debug API. Rings are ALWAYS born at d=0 (at the emitter).
- **Dual-range sliders**: `makeDualRange(slotId, …)` builds the two-thumb min/max control; `randIn(range)` draws the value. Reuse this for any future [min,max] randomized parameter.
- Ring width floors at ~1.2px (sub-pixel quads alias into moiré). Taper uses per-ray life progress.

## Emitters & formation clusters

All three emission systems (beams, rings, wave field) keep their emitters as `{nx,ny}` norm coords and share one set of formation helpers (defined once, used by all):
- `normToRoomPx(arr)` / `writeNormFromPx(arr,i,px)` — convert between norm and room-px via `getRoomBounds()`.
- `roomCenter()` — circle centre or polygon **centroid** (the visual middle; for a triangle this is NOT the bbox centre — that distinction caused the wave-field off-centre bug, fixed by centring the field square on the centroid).
- `defaultFormationRadius()` — 0.28×min room dim; used so a collapsed (all-at-centre) formation spreads instead of stacking.
- `arrangeFormationGeometric(arr, anchorIdx)` — lay out as a regular polygon (2=line, 3=triangle, 4=square…) anchored on one dot; `centerFormation`, `uprightFormation`, `setFormationCount`, and `rotateFormationBy(arr, deltaDeg)` (rotate around centre, preserving radius — drives manual Rotation + auto Spin).

Per-system specifics:
- **Beams** (`S.emitters` / `S.emittersNorm`): cluster params `emitterGeo` (align/drag-follow on), `emitterRot` (deg), `emitterSpin` (deg/s), `emitterRadiusN`. `applyEmitterCluster()` lays them out; `moveEmitterSymmetric(idx,pos)` derives radius+rotation from a drag and re-applies so the rest follow. `setEmitterCount` / `randomizeEmitters` call the cluster when `emitterGeo`.
- **Rings** (`S.rings.emittersNorm`, teal dots) and **field** (`S.field.emittersNorm`, magenta dots): each has `geometric`, `rot`, `spin`; manual rotation applies the delta via `rotateFormationBy`, spin advances in `loopBody`. Field spin just relocates wave sources (cheap). **Ring spin used to re-trace the whole ray cache every frame** (emitters moved → `ensureRingRays` rebuilt), costing 3–9 ms/frame with 2+ ring emitters. Since v1.36 that is avoided in **circle rooms only**, via the rotation-equivariance argument below.

### Ring spin fast path (circle rooms, v1.36) — and the invariant it rests on

`ensureRingRays()` has two modes, tagged in `ringRaysKey.mode`:
- `'circleRot'` — a circle is rotationally symmetric about its centre, and `rotateFormationBy()` explicitly re-places each emitter at its *own preserved radius*, so spinning moves every emitter along a circle concentric with the room. The path traced from a rotated emitter is therefore **exactly** the path from the unrotated one, rotated by the same angle. So the cache is keyed on each emitter's **radius** (quarter-pixel buckets, matching the pre-existing position tolerance), rays are traced once from a canonical point at angle 0, and `ringRayRot[em]` (`cos`/`sin` about the room centre, plus `hueSteps`) rotates the points at draw time in `buildRingGeometry`. Pure spin never invalidates the cache.
- `'poly'` — everything else keeps the original behaviour (key on emitter positions, re-trace when they move), because non-circular rooms are **not** rotation-invariant.

Things that will silently break this if changed:
- **`rotateFormationBy` must keep preserving each emitter's radius.** If it ever moved emitters off their own concentric circle, the cached-and-rotated path would stop matching a fresh trace.
- **`roomCenter()` must stay the circle's own centre** for circles — it is the symmetry axis the whole argument depends on.
- **The rotation must be applied as an absolute angle** derived from the emitter's current position (`atan2`), never accumulated frame to frame, or float error would drift.
- **Both** places that read a cached point need the rotation: the drawn ring position *and* the phosphor wall-strike point. Rotating the interpolated point (rather than each endpoint) is deliberate and safe — rotation is affine, so it commutes with the lerp.
- **Rainbow hue** is keyed to a ray's *absolute* emission direction. Canonical ray `k` leaves at `a_k`; rotated by `ang` its real direction is `a_k + ang`, so the hue table is read `hueSteps` along to keep the colour pattern fixed in room space. Rounding to whole ray-steps adds no error the sampling didn't already have — the rays themselves are one step apart.

**This is an identity, not an approximation** — the distinction that matters, because approximating ring/beam geometry is exactly what caused the v1.29 jitter. It was verified that way too: frame-to-frame brightness discontinuity over 200 spinning frames is statistically identical to the old code (same count of >5% jumps, zero >15% jumps in both), and all room-shape × spin × emitter-count combinations still render. Note the output is *not* bit-identical to a fresh trace — tracing from `(cx+r, cy)` and rotating differs from tracing at the original coordinates by ~1e-13, which billiard dynamics amplify over 8–16 bounces. That is a different arrangement of the same chaotic system, not instability; the jitter measurement is what establishes it is not a regression, so **re-run that measurement rather than a pixel diff if you touch this.**
- Drag routing in the overlay pointer handlers: `S.draggingIdx` (beam), `S.ringDraggingIdx`, `S.fieldDraggingIdx`. Cluster params persist via scene/preset (beams explicitly; rings/field via whole-object JSON clone, defaulted in the apply migrations).
