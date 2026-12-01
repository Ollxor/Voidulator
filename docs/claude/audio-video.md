# Voidulator: Audio analysis, beat detection, video recording

> Moved out of `CLAUDE.md` on 2026-11-17, unchanged, so it no longer loads into every session. Read this file when working on this area. Section references like "see X above" may point to another file in `docs/claude/`.

## Audio analysis & beat detection

### The `raw` vs `bands` split — do not collapse it (v1.38)

`updateAudio()` produces **two different signals per band, and mixing them up is what broke beat detection for several versions:**
- `S.audio.raw[band]` — **true acoustic energy, deliberately NOT multiplied by `S.audio.sensitivity` and NOT clamped.** Anything reasoning about *dynamics* must read this.
- `S.audio.bands[band]` — smoothed, sensitivity-scaled, soft-saturated 0–1. This is the display meter and the modulation-matrix source, where a bounded 0–1 is what's wanted.
- `S.audio.kick` — the narrow `KICK_HZ` (40–120 Hz) band, unscaled. The beat detector's actual input.

The bug: `raw` used to be `Math.min(energy * sensitivity, 1)`, and the beat detector read `raw.bass`. At the old default sensitivity of 4, normal music pinned it at exactly 1.0 (measured: 100% clipped, sd = 0). An adaptive threshold looking for a spike above a rolling mean finds nothing in a constant signal, so **beat detection never fired at the default setting** — and raising Sensitivity, the intuitive fix, made it worse. If you ever find yourself scaling `raw` by sensitivity again, this is what you are re-breaking.

`softKnee()` (linear below 0.7, easing asymptotically to 1.0 above, with matching derivative at the knee) replaced the hard clamp on `bands`, so a high Sensitivity now compresses instead of flattening the modulation sources.

### Auto gain (v1.39)
`S.audio.autoGain` derives the gain from a rolling loudness estimate (`agcPeak`, fast ~0.15 s attack / slow ~6 s release) instead of the Sensitivity slider, targeting `AGC_TARGET` (0.8, not 1.0, so peaks still have somewhere to move). It **replaces** Sensitivity rather than multiplying with it, and the slider greys out (`.ctrl-disabled`) so it doesn't look live but inert. `agcPeak` has a hard floor — without it, silence drives the estimate toward zero and the gain toward infinity, so the first sound after a pause would slam to full scale. Auto gain only affects `bands` (meters + modulation), never `raw`/`kick`, so beat detection is identical with it on or off.

### Rig config must load BEFORE any preset (v1.39)
`loadModConfig()` is called *before* the URL/autosave/startup-preset block in `init()`, not after. `applyPreset()` calls `saveModConfig()` whenever the payload carries routes or beat settings — if the rig config hasn't been read yet, that write persists the still-default values over the stored ones, and the subsequent load reads back what was just clobbered. This silently discarded saved audio calibration (and would do the same to matrix/beat settings). Don't move that call back down.

### Band edges are Hz, not bin fractions
`BANDS_HZ` / `KICK_HZ` declare real frequencies; `ensureBandBins()` resolves them to bin indices from the live `ctx.sampleRate` and `analyser.fftSize` (cached on `A.binKey`). The old code sliced the bin array by percentage, which meant the bands drifted with sample rate and fftSize — at `fftSize` 128 each bin spanned ~375 Hz and "bass" actually meant 0–3.4 kHz, so snares and vocals swamped the kick. **`fftSize` is 2048** (~23 Hz bins) for that reason; `smoothingTimeConstant` stays **0** because the analyser must not smear transients before the detector sees them (per-band smoothing happens afterwards in `updateAudio`).

### Detector
`updateBeat(dtSec)`: a beat fires when `S.audio.kick` exceeds its ~0.7 s rolling mean × `S.beat.sensitivity`, gated by a 0.18 s re-trigger interval and a 0.05 absolute floor. **The mean is computed over preceding frames only** — the current sample is pushed into `hist` *after* the comparison, because including it let a loud transient inflate the very average it was being tested against. On detect: `S.beat.env = 1` (decays as `exp(-decay·dt)`, usable as a matrix source) and `triggerBeatActions()` fires the enabled one-shots. MIDI note-on can fire the same path when `S.midi.noteBeat` is on.

### Testing this without a microphone
`getUserMedia` isn't available headless, but the calibration lives above the mic: stub `S.audio.analyser` with an object exposing `fftSize`, `frequencyBinCount` and `getByteFrequencyData(arr)` that writes a synthetic spectrum, set `S.audio.ctx = {sampleRate}` and `S.audio.active = true`, then drive `Voidulator.step()`. That exercises the real band-splitting and the real detector. Measured behaviour to regress against (synthetic 128 BPM techno, 20 s, 43 kicks): full detection at every Sensitivity 0.5–5; Beat Sensitivity usable across 1.05–1.8 and dropping beats from 2.0; correct at 100–174 BPM; zero false positives on silence or a sustained transient-free tone; and no double-triggering with a snare on 2 and 4. **Warm up ~40 frames before counting** — the first `step()` call's `dt` depends on real page-load time and will otherwise shift results run to run.

## Video recording

`startRecording()` overrides the device pixel ratio (`recDprOverride` in `resize()`) so the GL canvas backing store renders **natively** at the chosen height (480/720/1080/2160) — geometry is unaffected because the room works in CSS-pixel space via `S.dpr`. Width follows the window aspect (rounded to even for the encoder). Each frame `captureRecFrame()` composites `#gl` + `#overlay` into an offscreen canvas whose `captureStream(60)` feeds `MediaRecorder` (VP9 → VP8 → WebM fallback; bitrate scales 8–45 Mbps with resolution). Stop downloads a `.webm`. Recording auto-stops when the tab is hidden (the render loop is the frame source). Trail framebuffers re-size automatically on the resolution switch (dimension check in the FBO setup).
