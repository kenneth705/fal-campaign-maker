import { describe, expect, it } from 'vitest'
import { campaignDesignSchema, type CampaignDesign, type DesignLayerInput } from './design'
import { DESIGN_FIXTURE_INPUT } from './fixtures/design-fixture'
import { END_CARD_TEXT_ONLY_DIRECTION, isDustLayer, stripDust, stripPreEndCardText, wantsEndCardTextOnly } from './design-guards'

const rev = '11111111-1111-4111-8111-111111111111'

function design(layers: DesignLayerInput[], duration = 15): CampaignDesign {
  const tall = layers.some((l) => l.id === 'dust-1') ? { 'dust-1': { visible: true } } : {}
  return campaignDesignSchema.parse({ ...DESIGN_FIXTURE_INPUT, duration, layers, variants: { tall: { width: 1080, height: 1920, layers: tall } } })
}

const shot = (id: string, start: number, end: number): DesignLayerInput => ({ id, role: 'footage', kind: 'image', z: 1, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: rev }, motion: { start, end } })
const text = (id: string, role: DesignLayerInput['role'], start: number, end = 15): DesignLayerInput => ({ id, role, kind: 'text', z: 10, box: { x: 10, y: 40, w: 80, h: 10 }, text: id, motion: { start, end } })

describe('wantsEndCardTextOnly', () => {
  it.each([
    'also no text on screen until the cta with just the mustang logo and Ride the Mustang',
    'Okay, can we remake the video ad with videos and no text other than the logo and the CTA, like I asked?',
    'no on-screen copy except the end card',
    END_CARD_TEXT_ONLY_DIRECTION
  ])('detects %s', (t) => expect(wantsEndCardTextOnly(t)).toBe(true))
  it.each(['make the headline bigger', 'no logo in the top corner', 'add text to the end card'])('ignores %s', (t) => expect(wantsEndCardTextOnly(t)).toBe(false))
})

describe('stripPreEndCardText', () => {
  it('removes captions and pre-end-card text, keeps the end card CTA and logo', () => {
    const d = design([
      shot('clip-a', 0, 3),
      text('headline', 'headline', 0, 4),
      text('chapter', 'other', 2, 5),
      text('captions-1', 'caption', 0.5, 3),
      text('end-caption', 'caption', 12.5, 14),
      { id: 'logo', role: 'logo', kind: 'image', z: 12, box: { x: 20, y: 30, w: 60, h: 12 }, src: { revisionId: rev }, motion: { start: 12, end: 15 } },
      text('tagline', 'cta', 12.2)
    ])
    const { design: out, removed } = stripPreEndCardText(d)
    expect(removed.sort()).toEqual(['captions-1', 'chapter', 'end-caption', 'headline'])
    expect(out.layers.map((l) => l.id)).toEqual(['clip-a', 'logo', 'tagline'])
    expect(campaignDesignSchema.safeParse(out).success).toBe(true)
  })
  it('moves a CTA that spans the whole spot onto the end card', () => {
    const d = design([shot('clip-a', 0, 12), { id: 'logo', role: 'logo', kind: 'image', z: 12, box: { x: 20, y: 30, w: 60, h: 12 }, src: { revisionId: rev }, motion: { start: 12, end: 15 } }, text('tagline', 'cta', 0)])
    const out = stripPreEndCardText(d).design
    expect(out.layers.find((l) => l.id === 'tagline')!.motion).toEqual({ start: 12, end: 15 })
  })
})

describe('glitch dust guard', () => {
  it('flags tiny squares and dust/node/pixel ids, not rules or pictures', () => {
    const sq = (id: string, w: number, h: number): DesignLayerInput => ({ id, role: 'shape', kind: 'shape', z: 3, box: { x: 5, y: 5, w, h }, style: { background: '#fff' } })
    const d = design([sq('dust-1', 0.9, 0.9), sq('px', 1.2, 1.2), sq('node-cluster', 6, 6), sq('accent-rule', 12, 0.4), sq('panel', 40, 30), shot('clip-a', 0, 3)])
    expect(d.layers.filter(isDustLayer).map((l) => l.id)).toEqual(['dust-1', 'px', 'node-cluster'])
    const out = stripDust(d)
    expect(out.layers.map((l) => l.id)).toEqual(['accent-rule', 'panel', 'clip-a'])
    expect(out.variants.tall?.layers['dust-1']).toBeUndefined()
  })
})
