import { describe, expect, it } from 'vitest'
import { campaignDesignSchema, resolveVariant } from '@shared/campaign/design'
import { applyDesignOps } from '@shared/campaign/design-ops'
import { DESIGN_FIXTURE } from '@shared/campaign/fixtures/design-fixture'
import { captionRetimeOps } from './design-assemble'

const subhead = DESIGN_FIXTURE.layers.find((l) => l.id === 'subhead')!
const caption = (n: number, start: number, end: number, text: string) => ({ ...subhead, id: `caption-${n}`, role: 'caption' as const, text, motion: { start, end } })
const withCaptions = campaignDesignSchema.parse({
  ...DESIGN_FIXTURE,
  layers: [...DESIGN_FIXTURE.layers, caption(1, 0.6, 2, 'Old one'), caption(2, 2, 4, 'Old two'), caption(3, 4, 6, 'Old three')],
  variants: {
    ...DESIGN_FIXTURE.variants,
    tall: { width: 1080, height: 1920, layers: { ...(DESIGN_FIXTURE.variants.tall?.layers ?? {}), 'caption-1': { box: { x: 8, y: 70, w: 84, h: 5 } } } }
  }
})

describe('captionRetimeOps', () => {
  it('re-times captions to the new VO cues (fewer cues remove the surplus)', () => {
    const ops = captionRetimeOps(withCaptions, [{ start: 0, end: 1.2, text: 'New first line' }, { start: 1.3, end: 2.5, text: 'New second' }], 0.6)
    const next = applyDesignOps(withCaptions, ops)
    const caps = next.layers.filter((l) => l.role === 'caption')
    expect(caps.map((c) => [c.text, c.motion?.start, c.motion?.end])).toEqual([
      ['New first line', 0.6, 1.8],
      ['New second', 1.9, 3.1]
    ])
  })

  it('adds extra cues as copies of the first caption, keeping its per-family box', () => {
    const cues = [0, 1, 2, 3].map((i) => ({ start: i, end: i + 0.9, text: `Cue ${i + 1}` }))
    const next = applyDesignOps(withCaptions, captionRetimeOps(withCaptions, cues, 0.5))
    const caps = next.layers.filter((l) => l.role === 'caption')
    expect(caps).toHaveLength(4)
    const added = caps.find((c) => c.text === 'Cue 4')!
    expect(added.motion?.start).toBe(3.5)
    expect(resolveVariant(next, 'tall').layers.find((l) => l.id === added.id)?.box).toEqual({ x: 8, y: 70, w: 84, h: 5 })
  })

  it('does nothing without caption layers or cues', () => {
    expect(captionRetimeOps(DESIGN_FIXTURE, [{ start: 0, end: 1, text: 'x' }], 0.4)).toEqual([])
    expect(captionRetimeOps(withCaptions, [], 0.4)).toEqual([])
  })
})

describe('bannerLayout', () => {
  it('lays a leaderboard out as one readable row: logo · headline · CTA · picture', async () => {
    const { bannerLayout, rebaseDesign } = await import('./design-assemble')
    const rebased = { ...rebaseDesign(DESIGN_FIXTURE, 'landscape'), base: { width: 728, height: 90 } }
    const out = bannerLayout(rebased, 'landscape', { width: 728, height: 90 })
    const shown = resolveVariant(out, 'landscape').layers.filter((l) => l.visible)
    const roles = shown.map((l) => l.role).sort()
    expect(roles).toEqual(expect.arrayContaining(['cta', 'headline', 'logo']))
    expect(roles).not.toContain('subhead')
    for (const l of shown) {
      expect(l.box.x).toBeGreaterThanOrEqual(0)
      expect(l.box.x + l.box.w).toBeLessThanOrEqual(100.01)
      expect(l.box.y).toBeGreaterThanOrEqual(0)
      expect(l.box.y + l.box.h).toBeLessThanOrEqual(100.01)
    }
    const h = shown.find((l) => l.role === 'headline')!
    // ≥ 22 px type on a 90 px banner (fontSize is % of the short side)
    expect(((h.style.fontSize ?? 0) / 100) * 90).toBeGreaterThanOrEqual(22)
  })

  it('leaves ordinary aspects alone', async () => {
    const { bannerLayout } = await import('./design-assemble')
    expect(bannerLayout(DESIGN_FIXTURE, 'square', { width: 300, height: 250 })).toBe(DESIGN_FIXTURE)
  })
})
