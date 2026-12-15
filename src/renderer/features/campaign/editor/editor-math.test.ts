import { describe, expect, it } from 'vitest'
import { applyDesignOps } from '@shared/campaign/design-ops'
import { DESIGN_FIXTURE } from '@shared/campaign/fixtures/design-fixture'
import {
  bestEditTime,
  boxToScreen,
  clampBox,
  dragWindow,
  fontSizeToPx,
  hitTest,
  layerNames,
  newImageLayer,
  nudgeBox,
  pxToFontSize,
  renderOrder,
  reorderOps,
  resizeBox,
  screenToPct,
  settledVisible,
  snapBox,
  snapTargets,
  timeSnapper,
  timingOps,
  uniqueLayerId
} from './editor-math'

const frame = { width: 1080, height: 1920 }
const layer = (id: string) => DESIGN_FIXTURE.layers.find((l) => l.id === id)!

describe('px ↔ % conversion', () => {
  it('converts screen deltas through the stage scale', () => {
    // 0.5 scale: 54 screen px = 108 frame px = 10 % of 1080.
    expect(screenToPct(54, 96, frame, 0.5)).toEqual({ dx: 10, dy: 10 })
    expect(boxToScreen({ x: 10, y: 50, w: 50, h: 25 }, frame, 0.5)).toEqual({ left: 54, top: 480, width: 270, height: 240 })
  })
  it('maps type size between cqmin % and px of the min side', () => {
    expect(fontSizeToPx(6.4, { width: 1080, height: 1080 })).toBe(69)
    expect(pxToFontSize(69, { width: 1080, height: 1080 })).toBeCloseTo(6.39, 2)
    expect(pxToFontSize(1e6, frame)).toBe(60)
  })
  it('clamps to the schema limits and rounds', () => {
    expect(clampBox({ x: -80, y: 12.3456, w: 0.2, h: 500 })).toEqual({ x: -50, y: 12.35, w: 1, h: 200 })
  })
})

describe('resize', () => {
  const box = { x: 10, y: 10, w: 20, h: 10 }
  it('moves only the dragged edges', () => {
    expect(resizeBox(box, 'e', 5, 99, { frame })).toEqual({ x: 10, y: 10, w: 25, h: 10 })
    expect(resizeBox(box, 'nw', 5, 2, { frame })).toEqual({ x: 15, y: 12, w: 15, h: 8 })
  })
  it('keeps the pixel aspect from a corner and never inverts', () => {
    const r = resizeBox(box, 'se', 10, 0, { frame, keepAspect: true })
    expect(r.w).toBe(30)
    expect(r.h).toBeCloseTo(15)
    const tiny = resizeBox(box, 'w', 100, 0, { frame })
    expect(tiny.w).toBe(1)
    expect(tiny.x).toBe(29)
  })
})

describe('snapping', () => {
  const targets = snapTargets([{ x: 60, y: 20, w: 20, h: 20 }])
  it('snaps a moved box centre to the frame centre with a guide', () => {
    const r = snapBox({ x: 39.2, y: 70, w: 20, h: 10 }, targets, { x: 1, y: 1 }, null)
    expect(r.box.x).toBeCloseTo(40)
    expect(r.guides).toContainEqual({ axis: 'x', at: 50 })
  })
  it('snaps a resized edge to another layer edge only', () => {
    const r = snapBox({ x: 10, y: 10, w: 49.5, h: 10 }, targets, { x: 1, y: 1 }, 'e')
    expect(r.box.w).toBeCloseTo(50)
    expect(r.box.x).toBe(10)
    expect(r.guides).toEqual([{ axis: 'x', at: 60 }])
  })
  it('leaves boxes outside the threshold alone', () => {
    const r = snapBox({ x: 33, y: 33, w: 7, h: 3 }, targets, { x: 0.5, y: 0.5 }, null)
    expect(r.guides).toEqual([])
  })
})

describe('layers', () => {
  it('nudges by one frame pixel (ten with shift)', () => {
    const b = { x: 10, y: 10, w: 10, h: 10 }
    expect(nudgeBox(b, 'ArrowRight', false, { width: 1000, height: 1000 })!.x).toBeCloseTo(10.1)
    expect(nudgeBox(b, 'ArrowUp', true, { width: 1000, height: 1000 })!.y).toBeCloseTo(9)
    expect(nudgeBox(b, 'a', false, frame)).toBeNull()
  })
  it('hit-tests top-down and skips layers hidden at this time', () => {
    const layers = DESIGN_FIXTURE.layers
    expect(hitTest(layers, { x: 10, y: 8 })).toBe('logo')
    expect(hitTest(layers, { x: 10, y: 8 }, new Set(['logo']))).toBe('plate')
    expect(hitTest(layers, { x: 200, y: 8 })).toBeNull()
  })
  it('names layers by role for nontechnical users', () => {
    const names = layerNames(DESIGN_FIXTURE.layers)
    expect(names).toMatchObject({ plate: 'Background', scrim: 'Shade', cta: 'Button', headline: 'Headline' })
  })
  it('builds reorder ops that apply and change the stacking', () => {
    const ops = reorderOps(DESIGN_FIXTURE.layers, 'headline', 'forward')
    const next = applyDesignOps(DESIGN_FIXTURE, ops)
    const order = renderOrder(next.layers).map((l) => l.id)
    expect(order.indexOf('headline')).toBeGreaterThan(order.indexOf('subhead'))
    expect(reorderOps(DESIGN_FIXTURE.layers, 'logo', 'forward')).toEqual([])
  })
  it('adds an image layer that validates, sized to the asset and on top', () => {
    const l = newImageLayer(DESIGN_FIXTURE, { revisionId: 'r-1', name: 'Pack shot', width: 2000, height: 1000 })
    const next = applyDesignOps(DESIGN_FIXTURE, [{ op: 'addLayer', layer: l }])
    const added = next.layers.find((x) => x.id === l.id)!
    expect(added.box.w / added.box.h).toBeCloseTo(2)
    expect(added.z).toBeGreaterThan(Math.max(...DESIGN_FIXTURE.layers.map((x) => x.z)))
    expect(uniqueLayerId('logo', DESIGN_FIXTURE)).toBe('logo-2')
  })
})

describe('timing', () => {
  it('opens motion masters where most layers are settled', () => {
    const t = bestEditTime(DESIGN_FIXTURE)
    expect(t).toBeGreaterThanOrEqual(2.3)
    expect(DESIGN_FIXTURE.layers.every((l) => settledVisible(l, t, DESIGN_FIXTURE.duration))).toBe(true)
  })
  it('moves and trims windows within the duration', () => {
    expect(dragWindow({ start: 1, end: 3 }, 'move', 10, 8)).toEqual({ start: 6, end: 8 })
    expect(dragWindow({ start: 1, end: 3 }, 'start', 5, 8)).toEqual({ start: 2.8, end: 3 })
    expect(dragWindow({ start: 1, end: 3 }, 'end', -1.5, 8)).toEqual({ start: 1, end: 1.5 })
  })
  it('keeps the entrance offset when the window moves (ops apply)', () => {
    const headline = layer('headline')
    const ops = timingOps(headline, { start: 2, end: 8 }, 8)
    expect(ops[0]).toEqual({ op: 'setTiming', layerId: 'headline', start: 2, end: 8 })
    const next = applyDesignOps(DESIGN_FIXTURE, ops).layers.find((l) => l.id === 'headline')!
    expect(next.motion?.enter?.at).toBe(2)
  })
  it('snaps times to tenths and nearby edges', () => {
    const snap = timeSnapper([1.83], 0.1)
    expect(snap(1.78)).toBe(1.83)
    expect(snap(1.44)).toBe(1.4)
  })
})
