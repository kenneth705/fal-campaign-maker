import { describe, expect, it } from 'vitest'
import {
  applyOps,
  buildComposition,
  contentHash,
  deriveFromMaster,
  ease,
  evaluateTrack,
  layerRect,
  ratioClassOf,
  resolveFrame,
  resolveLayerBase,
  resolveScope,
  type CampaignComposition,
  type CreativeContent,
  type Deliverable,
  type OutputSpec
} from './index'

const logo = { assetId: 'a-logo', revisionId: 'r-logo-1', width: 400, height: 120 }
const bg = { assetId: 'a-bg', revisionId: 'r-bg-1', width: 1920, height: 1080 }
const clip = { assetId: 'a-clip', revisionId: 'r-clip-1', width: 1920, height: 1080 }

const content: CreativeContent = {
  headline: 'Experience the triangle',
  subhead: 'Fast. Affordable. Beautiful.',
  cta: 'Try H3 Max',
  palette: { background: '#000', text: '#fff', accent: '#7c5cff', ctaText: '#fff', dust: '#7c5cff', dustSecondary: '#29d4c5' },
  fonts: {
    headline: { family: 'Inter', postscriptName: 'Inter-Medium', weight: 500 },
    body: { family: 'Inter', postscriptName: 'Inter-Regular', weight: 400 }
  },
  logo,
  background: bg,
  footage: { media: clip, poster: bg, mediaDuration: 6 },
  triangle: true,
  dust: true,
  dustSeed: 42
}

function out(kind: 'static' | 'video', width: number, height: number): OutputSpec {
  return { kind, width, height, fps: 30, duration: kind === 'video' ? 6 : 0, safeArea: [0.05, 0.05, 0.05, 0.05] }
}

function build(id: string, kind: 'static' | 'video', w: number, h: number): CampaignComposition {
  return buildComposition(content, { compositionId: `doc-${id}`, deliverableId: id, ratioClass: ratioClassOf(w, h), output: out(kind, w, h) })
}

function deliverable(id: string, kind: 'static' | 'video', platform: string, w: number, h: number): Deliverable {
  return {
    id,
    campaignId: 'c1',
    label: `${platform} ${w}×${h}`,
    platform,
    placement: 'feed',
    presetId: null,
    rules: { id: 'x', platform, placement: 'feed', label: 'x', kinds: [kind], width: w, height: h, formats: [], safeArea: [0, 0, 0, 0], source: { url: '', verified: '' }, status: 'custom' },
    kind,
    width: w,
    height: h,
    ratioClass: ratioClassOf(w, h),
    duration: kind === 'video' ? 6 : 0,
    creativeVersion: 'A',
    isMaster: false,
    documentId: `doc-${id}`,
    sort: 0
  }
}

describe('ratio classes', () => {
  it('classifies common ad sizes', () => {
    expect(ratioClassOf(1080, 1080)).toBe('square')
    expect(ratioClassOf(1080, 1350)).toBe('portrait')
    expect(ratioClassOf(1080, 1920)).toBe('tall')
    expect(ratioClassOf(1200, 628)).toBe('landscape')
    expect(ratioClassOf(728, 90)).toBe('banner')
    expect(ratioClassOf(160, 600)).toBe('skyscraper')
  })
})

describe('resolver', () => {
  it('keeps layers proportional across sizes of the same family (A06)', () => {
    const a = resolveLayerBase(build('a', 'static', 1080, 1080)).find((l) => l.id === 'logo')!
    const b = resolveLayerBase(build('b', 'static', 1200, 1200)).find((l) => l.id === 'logo')!
    expect(b.w / a.w).toBeCloseTo(1200 / 1080, 6)
  })

  it('places a pivot-top-left logo inside the safe area', () => {
    const logoLayer = resolveLayerBase(build('a', 'static', 1000, 1000)).find((l) => l.id === 'logo')!
    const r = layerRect(logoLayer)
    expect(r.x).toBeCloseTo(50)
    expect(r.y).toBeCloseTo(50)
  })

  it('is deterministic (dust nodes depend only on seed and box)', () => {
    const f1 = resolveFrame(build('a', 'static', 1080, 1080), 0)
    const f2 = resolveFrame(build('a', 'static', 1080, 1080), 0)
    expect(JSON.stringify(f1)).toBe(JSON.stringify(f2))
    const dust = f1.layers.find((l) => l.kind === 'dust')
    expect(dust && dust.kind === 'dust' && dust.nodes.length).toBeGreaterThan(20)
  })

  it('evaluates easing and holds end values', () => {
    expect(ease('linear', 0.5)).toBeCloseTo(0.5)
    expect(ease('easeOut', 0.5)).toBeGreaterThan(0.5)
    const track = { property: 'dx' as const, keys: [{ t: 0, value: -1, easing: 'linear' as const }, { t: 1, value: 0, easing: 'linear' as const }] }
    expect(evaluateTrack(track, -1)).toBe(-1)
    expect(evaluateTrack(track, 0.5)).toBeCloseTo(-0.5)
    expect(evaluateTrack(track, 5)).toBe(0)
  })
})

describe('scoped edits', () => {
  const ds = [
    deliverable('fb-feed', 'static', 'Facebook', 1080, 1080),
    deliverable('li', 'static', 'LinkedIn', 1200, 628),
    deliverable('fb-reel', 'video', 'Facebook', 1080, 1920),
    deliverable('tt', 'video', 'TikTok', 1080, 1920)
  ]

  it('resolves all statics / all videos', () => {
    const s = resolveScope({ kind: 'filter', mediaKind: 'static', expect: 'any' }, ds)
    expect(s.status === 'ok' && s.ids).toEqual(['fb-feed', 'li'])
    const v = resolveScope({ kind: 'filter', mediaKind: 'video', expect: 'any' }, ds)
    expect(v.status === 'ok' && v.label).toBe('All videos (2)')
  })

  it('asks when "the Facebook one" is ambiguous (A09)', () => {
    const r = resolveScope({ kind: 'filter', platforms: ['facebook'], expect: 'one' }, ds)
    expect(r.status).toBe('ambiguous')
    const r2 = resolveScope({ kind: 'filter', platforms: ['facebook'], mediaKind: 'static', expect: 'one' }, ds)
    expect(r2.status === 'ok' && r2.ids).toEqual(['fb-feed'])
  })

  it('scales the logo 10% exactly once and touches nothing else (A07)', () => {
    const doc = build('fb-feed', 'static', 1080, 1080)
    const { doc: next, changed } = applyOps(doc, [{ op: 'scale', match: { roles: ['logo'] }, factor: 1.1 }])
    expect(changed).toBe(true)
    expect(next.layers.find((l) => l.id === 'logo')!.transform.scale).toBeCloseTo(1.1)
    const others = (d: CampaignComposition) => d.layers.filter((l) => l.id !== 'logo')
    expect(contentHash(others(next))).toBe(contentHash(others(doc)))
    const media = (d: CampaignComposition) => {
      const l = d.layers.find((x) => x.id === 'logo')!
      return l.kind === 'image' ? l.media : null
    }
    expect(media(next)).toEqual(media(doc))
  })

  it('adds a left fly-in only on video documents (A08)', () => {
    const video = build('tt', 'video', 1080, 1920)
    const still = build('li', 'static', 1200, 628)
    const op = { op: 'animate' as const, match: { roles: ['logo' as const] }, preset: 'flyInLeft' as const, start: 0.2, duration: 0.8, easing: 'easeOut' as const }
    const v = applyOps(video, [op])
    const logoLayer = v.doc.layers.find((l) => l.id === 'logo')!
    expect(logoLayer.tracks[0]!.property).toBe('dx')
    // Starts fully off-frame to the left, ends at rest.
    const start = resolveFrame(v.doc, 0.2).layers.find((l) => l.id === 'logo')!
    expect(layerRect(start).x + layerRect(start).w).toBeLessThan(0)
    const end = resolveFrame(v.doc, 1.5).layers.find((l) => l.id === 'logo')!
    expect(end.anchor[0]).toBeCloseTo(resolveLayerBase(video).find((l) => l.id === 'logo')!.anchor[0])
    const s = applyOps(still, [op])
    expect(s.changed).toBe(false)
    expect(s.skipped[0]!.reason).toMatch(/static/)
  })

  it('respects pinned layers in batch edits', () => {
    const doc = applyOps(build('a', 'static', 1080, 1080), [{ op: 'setPinned', match: { roles: ['logo'] }, pinned: true }]).doc
    const r = applyOps(doc, [{ op: 'scale', match: { roles: ['logo'] }, factor: 1.1 }], { respectPins: true })
    expect(r.changed).toBe(false)
    expect(r.skipped[0]!.reason).toMatch(/pinned/)
  })
})

describe('derivation', () => {
  it('adapts a still master to a tall layout and keeps user scale', () => {
    const master = applyOps(build('m', 'static', 1080, 1080), [{ op: 'scale', match: { roles: ['logo'] }, factor: 1.2 }]).doc
    const tall = deriveFromMaster(master, { compositionId: 'doc-t', deliverableId: 't', ratioClass: 'tall', output: out('static', 1080, 1920), masterRevision: 3 })
    const logoLayer = tall.layers.find((l) => l.id === 'logo')!
    expect(logoLayer.transform.scale).toBeCloseTo(1.2)
    expect(logoLayer.placement.anchor).toEqual([0.5, 0])
    expect(tall.dependsOn).toEqual({ masterDocumentId: 'doc-m', masterRevision: 3 })
  })

  it('regenerates fly-in keys for the new geometry', () => {
    const master = applyOps(build('m', 'video', 1080, 1080), [
      { op: 'animate', match: { roles: ['logo'] }, preset: 'flyInLeft', start: 0, duration: 1, easing: 'easeOut' }
    ]).doc
    const wide = deriveFromMaster(master, { compositionId: 'doc-w', deliverableId: 'w', ratioClass: 'landscape', output: out('video', 1920, 1080), masterRevision: 1 })
    const first = resolveFrame(wide, 0).layers.find((l) => l.id === 'logo')!
    expect(layerRect(first).x + layerRect(first).w).toBeLessThan(0)
  })

  it('refuses to derive a video from a still master', () => {
    const master = build('m', 'static', 1080, 1080)
    expect(() => deriveFromMaster(master, { compositionId: 'x', deliverableId: 'x', ratioClass: 'tall', output: out('video', 1080, 1920), masterRevision: 1 })).toThrow()
  })
})

describe('balanced text wrap', () => {
  it('avoids a one-word orphan while keeping the line count', async () => {
    const { balancedLines, wrapLines } = await import('./text-layout')
    const measure = (s: string) => s.length * 10
    const text = 'Pick two. Or pick all.'
    expect(wrapLines(text, 190, measure)).toEqual(['Pick two. Or pick', 'all.'])
    const balanced = balancedLines(text, 190, measure)
    expect(balanced).toHaveLength(2)
    expect(balanced[1]!.split(' ').length).toBeGreaterThan(1)
  })
})
