# RF-EDIT W5 spec — additive timeline ops: `insertGap` + `moveTrack`

Implementation spec for the ops half of W5 (docs/redesign-editor.md, phase W5). These two
ops land **dark**: no UI emits them yet (the interaction-controller lane wires them later).
Pure reducer work in `src/shared/editor/ops.ts` + append-only tests.

## Non-negotiable constraints

1. **Existing tests are characterization — NEVER edit or delete an existing test case.**
   Append new `describe`/`it` blocks only. `npm test` must pass with every pre-existing
   case byte-identical.
2. **Existing op semantics must not change.** Every current behavior (incl. error codes
   and messages) stays byte-identical. Reuse existing internal helpers
   (`shiftDownstream`, `withTimeline`, `finalize`) — do not fork variants of them.
3. No schema changes. `src/shared/editor/document.ts` is untouched — these ops introduce
   no new persisted fields.
4. `src/shared` is renderer-bundled — no `node:*` imports anywhere in it.
5. Touch ONLY: `src/shared/editor/ops.ts` and `src/shared/editor/ops.test.ts`. Do not
   touch: db migrations, `src/shared/assembly/`, IPC schema files, anything under
   `src/renderer/` (another lane is editing it), `src/renderer/spike/`, `opencut-classic/`.
6. Do not commit, push, or change git state. Do not add dependencies.

## Op 1 — `insertGap`

Extend the `TimelineOp` union (place the new members after `closeGap`, its inverse):

```ts
| { type: 'insertGap'; time: number; duration: number }
```

Semantics — the exact inverse of `closeGap`, built on the same helper:

- Every clip whose `timelineStart >= time - TIMELINE_EPSILON_SECONDS` on an **unlocked**
  track shifts right by `duration`. Implement via
  `shiftDownstream(document, document.timeline.clips, op.time, op.duration, new Set())` —
  all-unlocked-tracks ripple is the product semantic (docs/redesign-editor.md global
  decision 12); do NOT add per-track filtering.
- A clip that straddles `time` (starts before, ends after) stays where it is — no split,
  no trim. Same rule `shiftDownstream` already applies for `closeGap`/ripple trims.
- Markers are untouched (matches `closeGap`; assembly re-stamps its own markers).
- Locked tracks are skipped by `shiftDownstream` already — no extra guard needed.
- Return via `finalize(document, clips)` so links normalize and transitions whose cuts
  separated get dropped/clamped exactly like every other structural op.

Invariants (validated BEFORE any mutation, in this order):

- `duration` must be finite and `> 0` → `new EditorOpError('INVALID_GAP', 'Gap duration
  must be > 0')`. (A zero/negative gap is not a no-op — it is caller error; `closeGap` is
  the shrink direction.)
- `time` must be finite and `>= 0` → `new EditorOpError('NEGATIVE_TIME', 'Gap time cannot
  be before 0')`.

Notes:

- Since `delta > 0` always, `shiftDownstream` performs no overlap assertion — that is
  correct (moving right into a growing gap cannot create overlap) and matches its
  existing `delta < 0` guard. Do not add one.
- `RIPPLE_UNDERFLOW` is unreachable for a positive delta; no handling needed.

## Op 2 — `moveTrack`

```ts
| { type: 'moveTrack'; trackId: string; toIndex: number }
```

Semantics — pure track reorder; clips, transitions, markers, links are all untouched
(track identity is by id everywhere; index is only stacking/display order):

- Remove the track from its current position, re-insert at `toIndex` **clamped** to
  `[0, tracks.length - 1]` (clamp, don't throw — drag targets overshoot).
- Moving a track to its current index returns a document with the tracks array rebuilt
  the same order (fine), or the original document — either is acceptable, but do NOT
  short-circuit before the `TRACK_NOT_FOUND` check.
- Return via `withTimeline(document, { tracks })` — no `finalize` (clips unchanged; do
  not renormalize links/transitions for a pure reorder).

Invariants:

- Track must exist → existing code/message shape:
  `new EditorOpError('TRACK_NOT_FOUND', `Track not found: ${op.trackId}`)`.
- `toIndex` must be a finite number → clamp handles range; non-finite →
  `new EditorOpError('INVALID_TRACK_INDEX', 'Track index must be finite')`.
- **No type-grouping restriction** and **no assemblyManaged restriction**: any track,
  incl. managed ones, may reorder (the assembly executor addresses tracks by id, never
  index). Do not add guards the spec doesn't name.

## Reducer wiring

- Add both cases to the exhaustive `switch` in `applyOp` (no `default`; TypeScript's
  return-type check is the exhaustiveness audit).
- Style: one `applyInsertGap` / `applyMoveTrack` function each, same shape and placement
  conventions as the neighboring `applyCloseGap` / `applyAddTrack`.

## Tests (append-only, `src/shared/editor/ops.test.ts`)

Follow the file's existing fixture/builder helpers and its pattern of running
`validateDocument` on results. New describe blocks:

`describe('insertGap')`:
- Happy path: clips at/after `time` on multiple tracks shift right by `duration`; clips
  strictly before stay; result validates.
- Straddling clip: a clip spanning `time` does not move, split, or trim; the clip after
  it still shifts.
- Locked track: its clips do not move; other tracks' clips do.
- Linked A/V pair fully after `time`: both members shift, linkId intact.
- Transition across a cut where BOTH clips shift: transition survives (cut stays
  adjacent). Transition where only the right clip shifts (left clip straddles or is
  before `time`): cut separates → transition is dropped by normalize.
- `duration: 0` and negative → `INVALID_GAP`. Negative `time` → `NEGATIVE_TIME`.
- Boundary: a clip starting exactly at `time` shifts (>= semantics, epsilon-tolerant).
- Markers: user + assembly markers byte-identical before/after.

`describe('moveTrack')`:
- Reorder middle→first and first→last; clip `trackId`s unchanged; result validates.
- `toIndex` beyond `tracks.length` clamps to last; negative clamps to 0.
- Same-index move: document still validates, track order unchanged.
- Unknown track → `TRACK_NOT_FOUND`. Non-finite `toIndex` → `INVALID_TRACK_INDEX`.
- An assemblyManaged track CAN be moved (assert success — this pins the decision).
- Transitions/markers/clips arrays are reference-equal or deep-equal before/after
  (pure reorder touches only `tracks`).

## Verification

Run and report: `npm run typecheck && npm run lint && npm test`. All existing tests must
pass unmodified. Do not run `test:integration` (Electron ABI; the reviewer runs it).
