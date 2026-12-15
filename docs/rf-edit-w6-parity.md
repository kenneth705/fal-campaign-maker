# RF-EDIT W6 — Compositor parity checklist

Contract: `docs/redesign-editor.md` W6 — every item below must pass before
`falmm.compositorEngine` defaults ON (escape hatch `=0` for one release).

Verified 2026-08-20 on the PACKAGED app (CDP, port 9222), project
**SU: Rabbit Copy Copy** (test bed), docs *Timeline 1* (33 clips / 4 transitions)
and *Full film* (159 clips, 33 video, ~282s). All automated evidence is from
the build that includes the **stale-frame fix** (see Findings below) — earlier
W4-era pixel probes are superseded.

## Automated items — ALL PASS

| item | evidence |
| --- | --- |
| Frame-exact cuts | 3 hard cuts probed at ±half-frame (24fps): distinct, non-black frames on each side. Planning parity pinned edge-for-edge by `preview-engine/timing.test.ts` vs the DOM scheduler. |
| Transition windows vs derive fixtures | Live at all 4 Timeline 1 transitions: dissolve = 2 items/2 textures; dip-to-black = 2 plate items and full black AT the midpoint (correct); wipe-left = 2 items + 1 mask texture. Fixture parity in `timing.test.ts`. |
| Warm seek < 100ms | Warm forward seeks render in ~6ms (measured seek→rendered-pixels, twice). |
| Scrub storms | 33 seeks across Full film's video clips: 33/33 unique pixel sums, 33/33 non-black. |
| 20+ clip memory w/ LRU sink eviction | Same storm: `totalSinks` peaked and held at exactly 12 (`MAX_SINKS`). |
| J/K/L incl. reverse | Trusted CDP keys: L = +1x (0.80s in 800ms), K stops, J = −1x, J again = −2x, K stops. Audio stays 1x-only by design. |
| Slates | Placeholder→slate (never a texture layer) pinned by `timing.test.ts`; slate div verified live in W4. |
| Fades | Video edge fade plates + audio envelope ramps pinned by `timing.test.ts` parity vs scheduler/derive. |
| Doc-switch leak check | Timeline 1 (9 sinks) → Full film via UI picker: fresh engine (frame counter reset), old sinks dropped to 1, `__compositorEngine` re-minted. |
| Degraded-GPU banner | Built this session (was missing). Live-verified under `--disable-gpu` (adapter NULL): init failure → `markCompositorFailed` → engine hot-swaps to DOM `PlaybackEngine` (no remount) → amber banner "GPU compositor unavailable — previewing with the compatibility engine." DOM fallback plays (timecode advanced). Support state machine unit-tested (`compositorSupport.test.ts`). |
| Playback advances real pixels | Play at 54s: time + pixel sums advance together. (rAF freezes when the window is occluded — environmental, both engines identical.) |

## Findings fixed during this pass

1. **Stale-frame freeze on paused seeks (CRITICAL, fixed).** `Compositor.
   syncExternalTexture` skipped the GPU upload when the source canvas was
   reference-equal — but mediabunny's `CanvasSink` recycles a pool of ~3
   canvases, so a re-seek returns the SAME canvas object holding NEW pixels.
   Every paused seek within a clip rendered the first-decoded frame forever
   (earlier probes passed because they only asserted non-black). Fix: external
   textures carry a `contentKey` (decoded frame timestamp); the skip requires
   source AND key match. Regression pinned by `compositor.test.ts`.
2. **No degraded-GPU handling (fixed).** Init failure used to dead-end on a
   slate. Now: `compositorSupport.ts` (sticky per-session status, probes
   `navigator.gpu` at load), `useTransport` re-selects the engine through
   `useSyncExternalStore` (live fallback mid-session, resumes at the session
   playhead), `PreviewPanel` shows the banner while degraded.

## Human-gated items — signed off by the user 2026-08-20

- [x] **A/V sync ≤ 1 frame** — dialogue lips / cuts against beats.
- [x] **Audio audibility** — clips, fades, volume, mute; shuttle silence.
- [x] General picture sanity at full size.

## Cutover — DONE 2026-08-20

1. `compositorWanted()` in `compositorSupport.ts` flipped `=== '1'` → `!== '0'`
   (default ON; storage failure also defaults ON).
2. Escape hatch for one release: `localStorage falmm.compositorEngine = '0'`
   keeps the DOM `PlaybackEngine`. Remove the hatch + consider deleting the
   DOM engine's video pool path when W9 (compositor export) ships.
