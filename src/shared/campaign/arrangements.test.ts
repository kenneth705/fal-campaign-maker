import { describe, expect, it } from 'vitest'
import {
  ARRANGEMENT_IDS,
  SLOT_ORDER,
  arrangementSlots,
  contextFromDoc,
  ghostWord,
  pickArrangement
} from './arrangements'
import { compositionSchema, gradientFillSchema, type CampaignComposition, type OutputSpec } from './composition'
import { ratioClassOf, type RatioClass } from './deliverables'
import { buildComposition, deriveFromMaster, type CreativeContent } from './layout'
import { applyOps } from './ops'
import { PLACEMENT_PRESETS } from './placements'
import { flattenFill, layerRect, resolveLayerBase, safeRegion, type Region } from './resolve'
import { estimateLines, estimateTextWidth, fitText } from './text-metrics'

const logo = { assetId: 'a-logo', revisionId: 'r-logo', width: 3904, height: 1540 }
const bg = { assetId: 'a-bg', revisionId: 'r-bg', width: 2048, height: 2048 }

const content = (headline: string, withImage = true): CreativeContent => ({
  headline,
  subhead: 'Renders faster than real time.',
  cta: 'Experience the triangle',
  palette: { background: '#0B0A10', text: '#FFFFFF', accent: '#8B5CF6', ctaText: '#FFFFFF', dust: '#8B5CF6', dustSecondary: '#2DD4BF' },
  fonts: {
    headline: { family: 'Focal', postscriptName: 'Focal-Medium', weight: 500 },
    body: { family: 'HAL Timezone', postscriptName: 'HALTimezone-Regular', weight: 400 }
  },
  logo,
  ...(withImage ? { background: bg } : {}),
  triangle: true,
  dust: true,
  dustSeed: 7
})

const HEADLINES = ['Pick three.', 'The fastest way to ship generative video at scale']

interface Target {
  cls: RatioClass
  output: OutputSpec
  label: string
}

/** Every static placement in the catalog + the masters. */
const TARGETS: Target[] = [
  { cls: 'square', label: 'still master', output: { kind: 'static', width: 1080, height: 1080, fps: 30, duration: 0, safeArea: [0.06, 0.06, 0.06, 0.06] } },
  ...PLACEMENT_PRESETS.map((p) => ({
    cls: ratioClassOf(p.width, p.height),
    label: p.id,
    output: { kind: 'static' as const, width: p.width, height: p.height, fps: 30, duration: 0, safeArea: p.safeArea }
  }))
]

function build(headline: string, t: Target, arrangement: string, withImage = true): CampaignComposition {
  return buildComposition(content(headline, withImage), { compositionId: 'd', deliverableId: 'd', ratioClass: t.cls, output: t.output }, { arrangement })
}

/** Estimated on-frame rect of a layer (text height from the shared estimate). */
function rectOf(doc: CampaignComposition, id: string): Region | null {
  const base = resolveLayerBase(doc).find((l) => l.id === id)
  const layer = doc.layers.find((l) => l.id === id)
  if (!base || !layer || !layer.visible) return null
  if (base.kind === 'text' && layer.kind === 'text') {
    const padX = base.background?.paddingX ?? 0
    const padY = base.background?.paddingY ?? 0
    const lines = estimateLines(base.text, { family: layer.style.fontFamily, weight: layer.style.fontWeight }, base.fontPx, Math.max(1, base.w - 2 * padX), layer.style.tracking)
    return layerRect(base, lines.length * base.lineHeightPx + 2 * padY)
  }
  return layerRect(base)
}

/** Text ink bounds (estimated line widths by alignment) — what a character overlay must not cover. */
function inkOf(doc: CampaignComposition, id: string): Region | null {
  const r = rectOf(doc, id)
  const layer = doc.layers.find((l) => l.id === id)
  const base = resolveLayerBase(doc).find((l) => l.id === id)
  if (!r || !layer || layer.kind !== 'text' || !base || base.kind !== 'text') return r
  const padX = base.background?.paddingX ?? 0
  const font = { family: layer.style.fontFamily, weight: layer.style.fontWeight }
  const lines = estimateLines(base.text, font, base.fontPx, Math.max(1, base.w - 2 * padX), layer.style.tracking)
  const ink = Math.min(r.w, Math.max(...lines.map((line) => estimateTextWidth(line, font, base.fontPx, layer.style.tracking))) + 2 * padX)
  const x = layer.style.align === 'left' ? r.x : layer.style.align === 'right' ? r.x + r.w - ink : r.x + (r.w - ink) / 2
  return { x, y: r.y, w: ink, h: r.h }
}

const overlap = (a: Region, b: Region) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

describe('gradient fills', () => {
  it('validates linear and radial gradients', () => {
    expect(gradientFillSchema.parse({ kind: 'linear', angle: 90, stops: [{ at: 0, color: '#000000' }, { at: 1, color: '#00000000' }] }).kind).toBe('linear')
    const radial = gradientFillSchema.parse({ kind: 'radial', stops: [{ at: 0, color: '#8B5CF680' }, { at: 1, color: '#8B5CF600' }] })
    expect(radial.kind === 'radial' && radial.center).toEqual([0.5, 0.5])
    expect(() => gradientFillSchema.parse({ kind: 'linear', angle: 0, stops: [{ at: 0, color: 'red' }, { at: 1, color: '#000' }] })).toThrow()
    expect(() => gradientFillSchema.parse({ kind: 'linear', angle: 0, stops: [{ at: 0, color: '#000000' }] })).toThrow()
  })

  it('passes through the resolver unchanged and flattens to a solid for AE', () => {
    const doc = build('Pick three.', TARGETS[0]!, 'edge')
    const scrim = resolveLayerBase(doc).find((l) => l.id === 'scrim')
    expect(scrim?.kind === 'shape' && typeof scrim.fill === 'object' && scrim.fill?.kind).toBe('linear')
    const flat = flattenFill({ kind: 'linear', angle: 0, stops: [{ at: 0, color: '#ff000000' }, { at: 1, color: '#ff0000ff' }] })
    expect(flat.gradient).toBe(true)
    expect(flat.color).toBe('#ff000080')
    expect(flattenFill('#123456')).toEqual({ color: '#123456', gradient: false })
  })
})

describe('text fit estimate', () => {
  it('fills the width with a short headline and wraps a long one within the line cap', () => {
    const font = { family: 'Focal', weight: 500 }
    const short = fitText({ text: 'Pick three.', font, boxW: 900, maxH: 2000, maxFontPx: 2000, minFontPx: 10, maxLines: 1, fill: 0.9, lineHeight: 1, tracking: 0 })
    expect(short.lines).toHaveLength(1)
    expect(short.width).toBeGreaterThan(900 * 0.85)
    expect(short.width).toBeLessThanOrEqual(900 * 0.9 + 0.5)
    const long = fitText({ text: HEADLINES[1]!, font, boxW: 600, maxH: 400, maxFontPx: 300, minFontPx: 10, maxLines: 3, fill: 0.95, lineHeight: 1.02, tracking: -22 })
    expect(long.lines.length).toBeLessThanOrEqual(3)
    expect(long.height).toBeLessThanOrEqual(400)
  })
})

describe('arrangements', () => {
  it('defines a template for every slot in every arrangement of every family', () => {
    for (const t of TARGETS) {
      for (const arrangement of ARRANGEMENT_IDS) {
        const doc = build('Pick three.', t, arrangement)
        const slots = arrangementSlots(t.cls, arrangement, contextFromDoc(doc))
        for (const slot of SLOT_ORDER) expect(slots[slot], `${t.label} ${arrangement} ${slot}`).toBeDefined()
      }
    }
  })

  it('keeps copy inside the platform safe area and clear of the logo and concept graphic', () => {
    for (const t of TARGETS) {
      for (const arrangement of ARRANGEMENT_IDS) {
        for (const headline of HEADLINES) {
          const doc = build(headline, t, arrangement)
          const safe = safeRegion(doc)
          const where = `${t.label} ${t.output.width}×${t.output.height} ${arrangement} "${headline.slice(0, 12)}"`
          const head = rectOf(doc, 'headline')!
          expect(head, where).not.toBeNull()
          for (const id of ['headline', 'subhead', 'cta']) {
            const r = rectOf(doc, id)
            if (!r) continue
            expect(r.x, `${where} ${id} left`).toBeGreaterThanOrEqual(safe.x - 1)
            expect(r.x + r.w, `${where} ${id} right`).toBeLessThanOrEqual(safe.x + safe.w + 1)
            expect(r.y, `${where} ${id} top`).toBeGreaterThanOrEqual(safe.y - 1)
            expect(r.y + r.h, `${where} ${id} bottom`).toBeLessThanOrEqual(safe.y + safe.h + 1)
          }
          for (const id of ['logo', 'triangle']) {
            const r = rectOf(doc, id)
            if (r) expect(overlap(r, head), `${where} ${id} vs headline`).toBe(false)
          }
          const logoRect = rectOf(doc, 'logo')
          const tri = rectOf(doc, 'triangle')
          if (logoRect && tri) expect(overlap(logoRect, tri), `${where} logo vs triangle`).toBe(false)
          // Text blocks never overlap each other.
          const sub = rectOf(doc, 'subhead')
          const cta = rectOf(doc, 'cta')
          if (sub) expect(overlap(sub, head), `${where} subhead vs headline`).toBe(false)
          if (cta) expect(overlap(cta, head), `${where} cta vs headline`).toBe(false)
          if (sub && cta) expect(overlap(sub, cta), `${where} subhead vs cta`).toBe(false)
        }
      }
    }
  })

  it('puts a contrast element behind the copy whenever imagery is behind it', () => {
    for (const t of TARGETS) {
      for (const arrangement of ARRANGEMENT_IDS) {
        const doc = build('Pick three.', t, arrangement)
        const head = rectOf(doc, 'headline')!
        const contrast = ['scrim', 'panel'].map((id) => rectOf(doc, id)).filter((r): r is Region => r !== null)
        expect(contrast.some((r) => overlap(r, head)), `${t.label} ${arrangement}`).toBe(true)
        // No imagery → no scrim.
        const plain = build('Pick three.', t, arrangement, false)
        expect(plain.layers.find((l) => l.id === 'scrim')?.visible).toBe(false)
      }
    }
  })

  it('derives the master arrangement to every output, keeping structure and content', () => {
    const master = build('Pick three.', TARGETS[0]!, 'split')
    const tall = deriveFromMaster(master, { compositionId: 't', deliverableId: 't', ratioClass: 'tall', masterRevision: 2, output: { kind: 'static', width: 1440, height: 2560, fps: 30, duration: 0, safeArea: [0.14, 0.06, 0.35, 0.06] } })
    expect(tall.arrangement).toBe('split')
    expect(tall.layers.find((l) => l.id === 'panel')?.visible).toBe(true)
    expect(tall.layers.find((l) => l.id === 'headline' && l.kind === 'text' && l.text === 'Pick three.')).toBeDefined()
    // Legacy masters derive exactly as before (no arrangement, no structure).
    const legacy = buildComposition(content('Pick three.'), { compositionId: 'l', deliverableId: 'l', ratioClass: 'square', output: TARGETS[0]!.output })
    const legacyTall = deriveFromMaster(legacy, { compositionId: 't', deliverableId: 't', ratioClass: 'tall', masterRevision: 1, output: tall.output })
    expect(legacyTall.arrangement).toBeUndefined()
    expect(legacyTall.layers.some((l) => l.id === 'scrim')).toBe(false)
  })

  it('keeps burned-in captions clear of the copy in arrangement videos', () => {
    for (const [cls, width, height, safe] of [['tall', 1080, 1920, [0.14, 0.12, 0.3, 0.06]], ['tall', 1440, 2560, [0.14, 0.06, 0.35, 0.06]], ['landscape', 1920, 1080, [0.05, 0.05, 0.05, 0.05]], ['square', 1080, 1080, [0.05, 0.05, 0.05, 0.05]]] as const) {
      for (const arrangement of ARRANGEMENT_IDS) for (const characters of [undefined, [{ media: { assetId: 'p', revisionId: 'p', width: 1024, height: 1024 }, position: 'bottom-left' as const }]]) {
        const captions = {
          segments: [{ start: 0, end: 2, text: 'Faster than real time, every single frame' }],
          sourceAudioRevisionId: null,
          burnIn: true,
          style: { fontFamily: 'HAL Timezone', postscriptName: 'HALTimezone-Regular', fontWeight: 400, italic: false, fontSize: 0.05, lineHeight: 1.18, tracking: 0, align: 'center' as const, color: '#FFFFFF', uppercase: false, background: { color: '#000000A6', paddingX: 0.022, paddingY: 0.012, radius: 0.012 } },
          placement: { anchor: [0.5, 0.56] as [number, number], offset: [0, 0] as [number, number], pivot: [0.5, 1] as [number, number], size: { basis: 'region' as const, w: 0.86 }, relativeTo: 'safe' as const }
        }
        const doc = buildComposition(
          { ...content('Pick three.'), footage: { media: bg, mediaDuration: 6 }, captions, ...(characters ? { characters } : {}) },
          { compositionId: 'v', deliverableId: 'v', ratioClass: cls, output: { kind: 'video', width, height, fps: 30, duration: 6, safeArea: [...safe] as [number, number, number, number] } },
          { arrangement }
        )
        const head = rectOf(doc, 'headline')!
        const p = doc.captions!.placement
        const S = safeRegion(doc)
        const u = Math.min(S.w, S.h)
        const capH = 2 * 0.05 * u * 1.18 + 2 * 0.012 * u
        const cx = S.x + p.anchor[0] * S.w
        const bottom = S.y + p.anchor[1] * S.h
        const box = { x: cx - (p.size.w * S.w) / 2, y: bottom - capH, w: p.size.w * S.w, h: capH }
        expect(overlap(box, head), `${cls} ${arrangement}`).toBe(false)
      }
    }
  })

  it('picks deterministically from concept hints, else a stable hash', () => {
    expect(pickArrangement({ id: 'x', hints: 'Giant poster typography over the render' })).toBe('band')
    expect(pickArrangement({ id: 'x', hints: 'A split frame: brand panel beside the image' })).toBe('split')
    expect(pickArrangement({ id: 'c-1' })).toBe(pickArrangement({ id: 'c-1' }))
    expect(ARRANGEMENT_IDS).toContain(pickArrangement({ id: 'c-2' }))
    expect(ghostWord('Pick three.')).toBe('THREE')
  })
})

describe('arrangement ops', () => {
  const square = TARGETS[0]!

  it('setArrangement re-lays out, keeps copy and user scale, and respects pins', () => {
    const doc = applyOps(build('Pick three.', square, 'edge'), [{ op: 'scale', match: { roles: ['logo'] }, factor: 1.1 }]).doc
    const r = applyOps(doc, [{ op: 'setArrangement', arrangement: 'band' }])
    expect(r.changed).toBe(true)
    expect(r.doc.arrangement).toBe('band')
    expect(r.doc.layers.find((l) => l.id === 'ghost')?.visible).toBe(true)
    expect(r.doc.layers.find((l) => l.id === 'logo')?.transform.scale).toBeCloseTo(1.1)
    expect(r.doc.layers.find((l) => l.id === 'headline' && l.kind === 'text')?.kind === 'text' && (r.doc.layers.find((l) => l.id === 'headline') as { text: string }).text).toBe('Pick three.')
    const pinned = applyOps(doc, [{ op: 'setPinned', match: { roles: ['logo'] }, pinned: true }]).doc
    const r2 = applyOps(pinned, [{ op: 'setArrangement', arrangement: 'split' }], { respectPins: true })
    expect(r2.doc.layers.find((l) => l.id === 'logo')!.placement).toEqual(pinned.layers.find((l) => l.id === 'logo')!.placement)
    expect(r2.skipped.some((s) => s.layerId === 'logo')).toBe(true)
  })

  it('setArrangement on a legacy document adds the structure it needs', () => {
    const legacy = buildComposition(content('Pick three.'), { compositionId: 'l', deliverableId: 'l', ratioClass: 'square', output: square.output })
    const r = applyOps(legacy, [{ op: 'setArrangement', arrangement: 'split' }])
    expect(r.doc.arrangement).toBe('split')
    for (const slot of ['panel', 'rule', 'scrim', 'glow', 'ghost']) expect(r.doc.layers.some((l) => (l.slot ?? l.role) === slot)).toBe(true)
    expect(() => compositionSchema.parse(r.doc)).not.toThrow()
  })

  it('setScrim creates a scrim when missing and sets strength; copy also firms the panel', () => {
    const legacy = buildComposition(content('Pick three.'), { compositionId: 'l', deliverableId: 'l', ratioClass: 'square', output: square.output })
    const r = applyOps(legacy, [{ op: 'setScrim', target: 'headline', strength: 0.8 }])
    const scrim = r.doc.layers.find((l) => l.slot === 'scrim')!
    expect(scrim.visible).toBe(true)
    expect(scrim.transform.opacity).toBeCloseTo(0.8)
    // Directly above the background, below the text.
    expect(r.doc.layers.indexOf(scrim)).toBe(1)
    const split = build('Pick three.', square, 'split')
    const r2 = applyOps(split, [{ op: 'setScrim', target: 'copy', strength: 0.3 }])
    expect(r2.doc.layers.find((l) => l.id === 'panel')!.transform.opacity).toBeCloseTo(0.6)
  })

  it('textBox sets and removes a box behind text', () => {
    const doc = build('Pick three.', square, 'edge')
    const on = applyOps(doc, [{ op: 'textBox', match: { roles: ['subhead'] }, background: { color: '#0B0A10CC', paddingX: 0.02, paddingY: 0.01, radius: 0.01 } }]).doc
    const sub = on.layers.find((l) => l.id === 'subhead')!
    expect(sub.kind === 'text' && sub.style.background?.color).toBe('#0B0A10CC')
    const off = applyOps(on, [{ op: 'textBox', match: { roles: ['subhead'] }, background: null }]).doc
    const sub2 = off.layers.find((l) => l.id === 'subhead')!
    expect(sub2.kind === 'text' && sub2.style.background).toBeUndefined()
  })
})

describe('character overlay slots', () => {
  const popper = { assetId: 'a-popper', revisionId: 'r-popper', width: 1024, height: 1024 }
  const positions = ['bottom-left', 'bottom-right', 'top-left', 'top-right', 'center'] as const

  it('every arrangement of every format: requested corner (inset zone allowed), shrink before moving, never beside the logo', () => {
    let visible = 0
    let inRequested = 0
    let total = 0
    for (const t of TARGETS) {
      for (const arrangement of ARRANGEMENT_IDS) {
        for (const headline of HEADLINES) {
          for (const position of positions) {
            const doc = buildComposition(
              { ...content(headline), triangle: false, dust: false, characters: [{ media: popper, position, name: 'Popper' }] },
              { compositionId: 'd', deliverableId: 'd', ratioClass: t.cls, output: t.output },
              { arrangement }
            )
            const where = `${t.label} ${t.output.width}×${t.output.height} ${arrangement} ${position} "${headline.slice(0, 10)}"`
            const layer = doc.layers.find((l) => l.role === 'character')
            expect(layer, where).toBeDefined()
            expect(layer!.slot).toBe(`character-${position}`)
            total++
            const r = rectOf(doc, layer!.id)
            if (!r) continue // no room: hidden (and reported), never colliding or parked by the logo
            visible++
            const W = t.output.width
            const H = t.output.height
            const margin = 0.035 * Math.min(W, H)
            expect(r.x, `${where} left margin`).toBeGreaterThanOrEqual(margin - 1)
            expect(r.y, `${where} top margin`).toBeGreaterThanOrEqual(margin - 1)
            expect(r.x + r.w, `${where} right margin`).toBeLessThanOrEqual(W - margin + 1)
            expect(r.y + r.h, `${where} bottom margin`).toBeLessThanOrEqual(H - margin + 1)
            for (const id of ['headline', 'subhead', 'cta', 'rule']) {
              const other = inkOf(doc, id)
              if (other) expect(overlap(r, other), `${where} character vs ${id}`).toBe(false)
            }
            const logoR = rectOf(doc, 'logo')
            if (logoR) {
              const berth = 0.06 * Math.min(W, H)
              expect(overlap({ x: r.x - berth, y: r.y - berth, w: r.w + 2 * berth, h: r.h + 2 * berth }, logoR), `${where} beside the logo`).toBe(false)
              for (const id of ['headline', 'subhead', 'cta']) {
                const other = rectOf(doc, id)
                if (other) expect(overlap(logoR, other), `${where} logo vs ${id}`).toBe(false)
              }
            }
            // Same row as requested (bottom stays bottom, top stays top).
            if (position.startsWith('bottom')) expect(r.y + r.h, `${where} bottom row`).toBeGreaterThan(H * 0.6)
            if (position.startsWith('top')) expect(r.y, `${where} top row`).toBeLessThan(H * 0.4)
            if (position.endsWith('left') && r.x < W / 2) inRequested++
            else if (position.endsWith('right') && r.x + r.w > W / 2) inRequested++
            else if (position === 'center') inRequested++
          }
        }
      }
    }
    expect(visible / total).toBeGreaterThan(0.6)
    expect(inRequested / visible).toBeGreaterThan(0.6)
  })

  it('square, Stories and tall masters put a bottom-left character in the bottom-left corner (inset zone allowed)', () => {
    for (const [cls, width, height, safe] of [['square', 1080, 1080, [0.06, 0.06, 0.06, 0.06]], ['tall', 1080, 1920, [0.06, 0.06, 0.06, 0.06]], ['tall', 1440, 2560, [0.14, 0.06, 0.35, 0.06]], ['portrait', 1440, 1800, [0.05, 0.05, 0.05, 0.05]]] as const) {
      for (const arrangement of ['edge', 'band'] as const) {
        const doc = buildComposition(
          { ...content('Clean the ocean. Get rich.'), dust: false, triangle: false, characters: [{ media: popper, position: 'bottom-left' }] },
          { compositionId: 'd', deliverableId: 'd', ratioClass: cls, output: { kind: 'static', width, height, fps: 30, duration: 0, safeArea: [...safe] as [number, number, number, number] } },
          { arrangement }
        )
        const r = rectOf(doc, 'character-1')
        const where = `${cls} ${width}×${height} ${arrangement}`
        expect(r, where).not.toBeNull()
        expect(r!.x, `${where} left`).toBeLessThan(width * 0.1)
        expect(height - (r!.y + r!.h), `${where} bottom`).toBeLessThan(0.06 * Math.min(width, height))
        expect(r!.h, `${where} min size`).toBeGreaterThanOrEqual(0.18 * Math.min(width, height) - 1)
      }
    }
  })

  it('derives characters to other outputs on the same corner slot', () => {
    const master = buildComposition(
      { ...content('Ride the tide.'), dust: false, characters: [{ media: popper, position: 'bottom-right' }] },
      { compositionId: 'm', deliverableId: 'm', ratioClass: 'square', output: TARGETS[0]!.output },
      { arrangement: 'split' }
    )
    const tall = deriveFromMaster(master, { compositionId: 't', deliverableId: 't', ratioClass: 'tall', masterRevision: 1, output: { kind: 'static', width: 1080, height: 1920, fps: 30, duration: 0, safeArea: [0.14, 0.06, 0.3, 0.06] } })
    const layer = tall.layers.find((l) => l.role === 'character')!
    expect(layer.slot).toBe('character-bottom-right')
    expect(rectOf(tall, layer.id)).not.toBeNull()
  })
})
