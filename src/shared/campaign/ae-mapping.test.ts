import { describe, expect, it } from 'vitest'
import type { CampaignComposition } from './composition'
import { toAeComp, type AeMappingOptions } from './ae-mapping'
import { buildComposition, type CreativeContent } from './layout'
import { applyOps } from './ops'
import { resolveCaption, resolveLayerBase } from './resolve'
import { layoutText } from './text-layout'

const content: CreativeContent = {
  headline: 'Experience the triangle',
  subhead: 'Fast. Affordable. Beautiful.',
  cta: 'Try H3 Max',
  palette: {
    background: '#123456', text: '#fff', accent: '#7c5cff', ctaText: '#fff',
    dust: '#7c5cff', dustSecondary: '#29d4c5'
  },
  fonts: {
    headline: { family: 'Inter', postscriptName: 'Inter-Medium', weight: 500 },
    body: { family: 'Inter', postscriptName: 'Inter-Regular', weight: 400 }
  },
  logo: { assetId: 'logo', revisionId: 'logo-r1', width: 400, height: 120 },
  background: { assetId: 'poster', revisionId: 'poster-r1', width: 1920, height: 1080 },
  footage: {
    media: { assetId: 'clip', revisionId: 'clip-r1', width: 1920, height: 1080 },
    mediaDuration: 6
  },
  triangle: true, dust: true, dustSeed: 42
}

function build(kind: 'video' | 'static' = 'video'): CampaignComposition {
  return buildComposition(content, {
    compositionId: 'doc-square', deliverableId: 'square', ratioClass: 'square',
    output: { kind, width: 1080, height: 1080, fps: 30, duration: kind === 'video' ? 6 : 0, safeArea: [0.05, 0.05, 0.05, 0.05] }
  })
}

// Deterministic measurements exercise mapping only, not real font metrics or AE.
function options(doc: CampaignComposition): AeMappingOptions {
  const textLayouts: AeMappingOptions['textLayouts'] = {}
  for (const base of resolveLayerBase(doc)) {
    if (base.kind === 'text') textLayouts[base.id] = layoutText(base, (text) => text.length * base.fontPx / 2)
  }
  return { compName: 'Square / A', footageIdFor: (revision) => `source-${revision}`, textLayouts }
}

describe('toAeComp (pure mapping, NOT native AE validation)', () => {
  it('exports a fly-in as editable pixel position keys, starting entirely off-frame', () => {
    const original = build()
    const doc = applyOps(original, [{
      op: 'animate', match: { roles: ['logo'] }, preset: 'flyInLeft', start: 0, duration: 1, easing: 'easeOut'
    }]).doc
    const before = JSON.stringify(doc)
    const base = resolveLayerBase(doc).find((layer) => layer.id === 'logo')!
    const comp = toAeComp(doc, options(doc))
    const logo = comp.layers.find((layer) => layer.id === 'logo')!
    const first = logo.keys.position![0]!
    const last = logo.keys.position!.at(-1)!
    const boxAnchorX = base.pivot[0] * base.w
    expect(first.value[0] + (base.w - boxAnchorX)).toBeLessThan(0)
    expect(last.value).toEqual(base.anchor)
    expect(first.easing).toBe('easeOut')
    expect(logo.keys.scale).toBeUndefined()
    expect(JSON.stringify(doc)).toBe(before)
    expect(comp).toMatchObject({
      name: 'Square / A', deliverableId: 'square', width: 1080, height: 1080,
      fps: 30, duration: 6, bgColor: [0x12 / 255, 0x34 / 255, 0x56 / 255]
    })
  })

  it('rejects static deliverables', () => {
    const doc = build('static')
    expect(() => toAeComp(doc, options(doc))).toThrow(/video composition/)
  })

  it('requires renderer text layouts, but only for visible layers, preserving stacking', () => {
    const doc = build()
    const opts = options(doc)
    delete opts.textLayouts.headline
    expect(() => toAeComp(doc, opts)).toThrow(/headline/)
    doc.layers.find((layer) => layer.id === 'headline')!.visible = false
    expect(toAeComp(doc, opts).layers.map((layer) => layer.id)).toEqual(
      doc.layers.filter((layer) => layer.visible).map((layer) => layer.id)
    )
  })

  it('maps a cover crop in native source pixels and emits its layer-space mask', () => {
    const doc = build()
    const footage = doc.layers.find((layer) => layer.kind === 'video')!
    footage.placement.pivot = [0.25, 0.75]
    const ae = toAeComp(doc, options(doc)).layers.find((layer) => layer.id === footage.id)!
    expect(ae).toMatchObject({
      kind: 'footage', footageId: 'source-clip-r1',
      anchorPoint: [690, 810], position: [540, 540], scale: [100, 100],
      mask: { left: 420, top: 0, width: 1080, height: 1080 }
    })
    const logo = toAeComp(doc, options(doc)).layers.find((layer) => layer.id === 'logo')!
    expect(logo.kind).toBe('still')
    expect(logo.scale[0]).toBeCloseTo(48.6)
    expect(logo.mask).toBeUndefined()
  })

  it('maps source trim independently from visibility and clamps to source duration', () => {
    const doc = build()
    const footage = doc.layers.find((layer) => layer.kind === 'video')!
    footage.mediaIn = 2
    footage.timing = { start: 1, end: 6 }
    const ae = toAeComp(doc, options(doc)).layers.find((layer) => layer.id === footage.id)!
    expect(ae).toMatchObject({ startTime: -1, inPoint: 1, outPoint: 5 })
    footage.mediaIn = footage.mediaDuration
    expect(() => toAeComp(doc, options(doc))).toThrow(/no playable time window/)
  })

  it('uses base text geometry once and maps animated scaling only to transform keys', () => {
    const doc = build()
    const cta = doc.layers.find((layer) => layer.role === 'cta')!
    cta.transform.scale = 1.5
    cta.tracks = [{ property: 'scale', keys: [
      { t: 0, value: 0.5, easing: 'easeInOut' }, { t: 2, value: 1, easing: 'linear' }
    ] }]
    const opts = options(doc)
    const layout = opts.textLayouts[cta.id]!
    const base = resolveLayerBase(doc).find((layer) => layer.id === cta.id)!
    if (base.kind !== 'text') throw new Error('fixture needs text')
    const ae = toAeComp(doc, opts).layers.find((layer) => layer.id === cta.id)!
    expect(ae.anchorPoint).toEqual([base.pivot[0] * base.w, base.pivot[1] * layout.visualHeight])
    expect(ae.scale).toEqual([100, 100])
    expect(ae.text).toMatchObject({
      lines: layout.lines, boxWidth: base.w, boxHeight: layout.visualHeight,
      fontSizePx: base.fontPx, leadingPx: base.lineHeightPx, tracking: base.style.tracking,
      background: { width: layout.visualWidth, height: layout.visualHeight, radius: base.background!.radius }
    })
    expect(ae.keys.scale).toEqual([
      { t: 0, value: [50, 50], easing: 'easeInOut' }, { t: 2, value: [100, 100], easing: 'linear' }
    ])
  })

  it('samples the union of key times and keeps easing local to the leaving property key', () => {
    const doc = build()
    const logo = doc.layers.find((layer) => layer.id === 'logo')!
    logo.transform.rotation = 15
    logo.transform.opacity = 0.5
    logo.tracks = [
      { property: 'dx', keys: [{ t: 0, value: -0.5, easing: 'easeOut' }, { t: 2, value: 0, easing: 'linear' }] },
      { property: 'dy', keys: [{ t: 1, value: 0.25, easing: 'easeIn' }, { t: 2, value: 0, easing: 'linear' }] },
      { property: 'rotation', keys: [{ t: 0, value: 0, easing: 'easeIn' }, { t: 2, value: 90, easing: 'linear' }] },
      { property: 'opacity', keys: [{ t: 0, value: 0, easing: 'linear' }, { t: 2, value: 1, easing: 'linear' }] }
    ]
    const ae = toAeComp(doc, options(doc)).layers.find((layer) => layer.id === logo.id)!
    expect(ae.keys.position!.map((key) => key.t)).toEqual([0, 1, 2])
    expect(ae.keys.position!.map((key) => key.easing)).toEqual(['easeOut', 'easeIn', 'linear'])
    expect(ae.keys.position![0]!.value).toEqual([-486, 324])
    expect(ae.keys.rotation!.map((key) => key.easing)).toEqual(['easeIn', 'linear', 'linear'])
    expect(ae.keys.rotation!.at(-1)!.value).toBe(105)
    expect(ae.keys.opacity!.map((key) => key.value)).toEqual([0, 25, 50])
    expect(ae.keys.scale).toBeUndefined()
  })

  it('applies scale keys relative to the native media base scale', () => {
    const doc = build()
    const logo = doc.layers.find((layer) => layer.id === 'logo')!
    logo.transform.scale = 2
    logo.tracks = [{ property: 'scale', keys: [
      { t: 0, value: 0.5, easing: 'linear' }, { t: 1, value: 1.5, easing: 'linear' }
    ] }]
    const ae = toAeComp(doc, options(doc)).layers.find((layer) => layer.id === logo.id)!
    expect(ae.scale[0]).toBeCloseTo(97.2)
    expect(ae.keys.scale![0]!.value[0]).toBeCloseTo(48.6)
    expect(ae.keys.scale![1]!.value[0]).toBeCloseTo(145.8)
  })

  it('preserves native shape dimensions and deterministic dust nodes and palettes', () => {
    const doc = build()
    const comp = toAeComp(doc, options(doc))
    for (const base of resolveLayerBase(doc)) {
      const ae = comp.layers.find((layer) => layer.id === base.id)!
      if (base.kind === 'shape') {
        expect(ae.shape).toEqual({
          type: 'triangle', width: base.w, height: base.h, fill: base.fill, stroke: base.stroke,
          strokeWidth: base.strokeWidthPx, cornerRadius: base.cornerRadiusPx
        })
        expect(ae.anchorPoint).toEqual([base.w * base.pivot[0], base.h! * base.pivot[1]])
      }
      if (base.kind === 'dust') {
        expect(ae.dust!.nodes.map(([x, y, colorIndex]) => ({ x, y, color: ae.dust!.colors[colorIndex] }))).toEqual(base.nodes)
        expect(ae.dust!.nodePx).toBe(base.nodeDrawPx)
      }
    }
  })

  it('maps every audio stem with source offsets, gain, fades and mute state', () => {
    const doc = build()
    doc.audio = (['vo', 'music', 'sfx'] as const).map((role, i) => ({
      id: role, name: `${role} take`, role, media: { assetId: role, revisionId: `${role}-r1`, durationSec: 12 },
      start: 2, mediaIn: 3, duration: 4, gainDb: -6, fadeIn: 0.25, fadeOut: 0.5, muted: i === 1
    }))
    const audio = toAeComp(doc, options(doc)).audio
    expect(audio).toHaveLength(3)
    expect(audio[1]).toEqual({
      id: 'music', name: 'music take', role: 'music', footageId: 'source-music-r1',
      startTime: -1, inPoint: 2, outPoint: 6, gainDb: -6, fadeIn: 0.25, fadeOut: 0.5, muted: true
    })
  })

  it('uses caption layouts and the resolver placement for a single stable caption box', () => {
    const doc = build()
    const headline = doc.layers.find((layer) => layer.kind === 'text')!
    doc.captions = {
      segments: [{ start: 1, end: 2, text: 'First' }, { start: 3, end: 5, text: 'Two\nlines' }],
      sourceAudioRevisionId: 'vo-r1', burnIn: true, style: headline.style, placement: headline.placement
    }
    const opts = options(doc)
    expect(() => toAeComp(doc, opts)).toThrow(/caption segment/)
    opts.captionLayouts = doc.captions.segments.map((segment) => layoutText(resolveCaption(doc, segment.start)!, (text) => text.length * 20))
    const base = resolveCaption(doc, 1)!
    const captions = toAeComp(doc, opts).captions!
    const height = opts.captionLayouts[1]!.visualHeight
    expect(captions.segments).toEqual([
      { start: 1, end: 2, lines: ['First'] }, { start: 3, end: 5, lines: ['Two', 'lines'] }
    ])
    expect(captions.layer.position).toEqual(base.anchor)
    expect(captions.layer.anchorPoint).toEqual([base.pivot[0] * base.w, base.pivot[1] * height])
    expect(captions.layer.text!.boxHeight).toBe(height)
    expect(captions.layer.keys).toEqual({})
    doc.layers.push({ ...headline, id: 'headline-outro', timing: { start: 4, end: doc.output.duration } })
    opts.textLayouts['headline-outro'] = opts.textLayouts[headline.id]!
    expect(toAeComp(doc, opts).captions!.segments).toEqual([
      { start: 1, end: 2, lines: ['First'] }, { start: 3, end: 4, lines: ['Two', 'lines'] }
    ])
    expect(doc.captions.segments[1]!.end).toBe(5)
    doc.captions.burnIn = false
    expect(toAeComp(doc, opts).captions).not.toBeNull()
    opts.captionLayouts.pop()
    expect(() => toAeComp(doc, opts)).toThrow(/caption segment/)
  })

  it('supports short RGB background hex without leaking invalid colors into AE', () => {
    const doc = build()
    doc.background = '#aB0'
    expect(toAeComp(doc, options(doc)).bgColor).toEqual([170 / 255, 187 / 255, 0])
    doc.background = 'red'
    expect(() => toAeComp(doc, options(doc))).toThrow(/RGB hex/)
  })
})
