import { describe, expect, it } from 'vitest'
import { campaignDesignSchema, resolveVariant, type DesignBox } from '@shared/campaign/design'
import { composeAfterFit, inkBox } from './design-compose'

/** The 2026-10-01 e2e still: headline, a rule at the plate's top edge, the subhead straddling both. */
function crowded() {
  return campaignDesignSchema.parse({
    format: 'campaign-design-v1', mechanism: 'split', seed: 1, fps: 30, duration: 8,
    background: { color: '#000000' }, base: { width: 1080, height: 1080 }, fonts: [],
    layers: [
      { id: 'plate', role: 'plate', kind: 'image', z: 0, box: { x: 0, y: 34, w: 100, h: 66 }, src: { revisionId: 'rev-p', slot: 'plate-square' }, fit: 'cover' },
      { id: 'rule', role: 'shape', kind: 'shape', z: 2, box: { x: 0, y: 33.6, w: 100, h: 0.4 }, style: { background: '#FFFFFF' } },
      { id: 'headline', role: 'headline', kind: 'text', z: 3, box: { x: 8, y: 4, w: 84, h: 26 }, text: 'One prompt. One take.', style: { fontSize: 10, lineHeight: 1, textAlign: 'center' } },
      { id: 'subhead', role: 'subhead', kind: 'text', z: 3, box: { x: 15, y: 32, w: 70, h: 7 }, text: 'Cinematic 1080p with synchronised sound, straight from the prompt.', style: { fontSize: 3, lineHeight: 1.2, textAlign: 'center' } },
      { id: 'cta', role: 'cta', kind: 'text', z: 3, box: { x: 64, y: 86, w: 30, h: 8 }, text: 'Try H3 Max', style: { fontSize: 3, background: '#FFFFFF', color: '#000000' } }
    ],
    audio: [], variants: {}, plateBriefs: [], mediaSlots: {}
  })
}

const clear = (ink: DesignBox, at: number, gap: number) => ink.y + ink.h + gap <= at + 0.01 || ink.y - gap >= at - 0.01

describe('copy clearance from rules and picture edges', () => {
  it('moves the subhead / rule / picture edge so no copy touches them', () => {
    const { design, notes } = composeAfterFit(crowded(), {}, { families: ['square'], motionFamily: null })
    const r = resolveVariant(design, 'square').layers
    const sub = r.find((l) => l.id === 'subhead')!
    const ink = inkBox(sub, 'square')
    const rule = r.find((l) => l.id === 'rule')!
    const plate = r.find((l) => l.id === 'plate')!
    expect(notes.join('\n')).toMatch(/clear|off/)
    if (rule.visible) expect(clear(ink, rule.box.y + rule.box.h / 2, 1.8)).toBe(true)
    expect(clear(ink, plate.box.y, 2.2)).toBe(true)
    const head = inkBox(r.find((l) => l.id === 'headline')!, 'square')
    if (rule.visible) expect(clear(head, rule.box.y, 2.2)).toBe(true)
  })

  it('leaves a clean layout alone', () => {
    const d = crowded()
    d.layers.find((l) => l.id === 'subhead')!.box = { x: 15, y: 22, w: 70, h: 7 }
    d.layers.find((l) => l.id === 'headline')!.box = { x: 8, y: 2, w: 84, h: 18 }
    const { notes } = composeAfterFit(d, {}, { families: ['square'], motionFamily: null })
    expect(notes.filter((n) => /clear|off the|rule/.test(n))).toEqual([])
  })

  it('keeps supporting type at the square ratio to the headline in other families', () => {
    const d = crowded()
    d.variants = { tall: { width: 1080, height: 1920, layers: { subhead: { fontSize: 9, box: { x: 8, y: 50, w: 84, h: 20 } } } } } as never
    const { design } = composeAfterFit(campaignDesignSchema.parse(d), {}, { families: ['square', 'tall'], motionFamily: null })
    const tall = resolveVariant(design, 'tall').layers
    const ratio = tall.find((l) => l.id === 'subhead')!.style.fontSize! / tall.find((l) => l.id === 'headline')!.style.fontSize!
    expect(ratio).toBeLessThanOrEqual((3 / 10) * 1.25 + 0.01)
  })
})
