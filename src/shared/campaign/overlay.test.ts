import { describe, expect, it } from 'vitest'
import { applyOps, buildComposition, deriveFromMaster, resolveFrame, type CreativeContent } from './index'
import { evaluateTrack } from './resolve'

const content: CreativeContent = {
  headline: 'Ride the tide',
  subhead: 'Build your fleet.',
  cta: 'Wishlist now',
  palette: { background: '#0E2A3A', text: '#FFFFFF', accent: '#F2B134', ctaText: '#0E2A3A', dust: '#FFFFFF', dustSecondary: null },
  fonts: { headline: { family: 'Inter', postscriptName: 'Inter-Bold', weight: 700 }, body: { family: 'Inter', postscriptName: 'Inter-Regular', weight: 400 } },
  logo: { assetId: 'logo', revisionId: 'logo-r', width: 1200, height: 800 },
  footage: { media: { assetId: 'clip', revisionId: 'clip-r', width: 1920, height: 1080 }, mediaDuration: 15 },
  triangle: false,
  dust: false,
  dustSeed: 1
}
const popper = { assetId: 'popper', revisionId: 'popper-r', width: 1024, height: 1024 }
const video = () => buildComposition(content, { compositionId: 'v', deliverableId: 'v', ratioClass: 'tall', output: { kind: 'video', width: 1080, height: 1920, fps: 30, duration: 12, safeArea: [0.1, 0.06, 0.2, 0.06] } }, { arrangement: 'edge' })

describe('character overlays (addOverlay op + idle preset)', () => {
  it('keeps an asset in only one layer', () => {
    const result = applyOps(video(), [{ op: 'addOverlay', media: content.logo!, position: 'bottom-left', motion: 'none' }])
    expect(result.doc.layers.filter((l) => (l.kind === 'image' || l.kind === 'video') && l.media.assetId === 'logo')).toHaveLength(1)
    expect(result.skipped[0]?.reason).toContain('already used')
  })
  it('adds a character on its corner slot with a pop entrance and a seek-safe idle bob', () => {
    const { doc, changes } = applyOps(video(), [{ op: 'addOverlay', media: popper, position: 'bottom-left', motion: 'pop', name: 'PopperLeft' }])
    const layer = doc.layers.find((l) => l.role === 'character')!
    expect(layer).toMatchObject({ id: 'character-1', slot: 'character-bottom-left', name: 'PopperLeft', visible: true })
    expect(changes[0]!.description).toContain('bottom-left')
    // Sits below the copy and logo in the stack.
    expect(doc.layers.indexOf(layer)).toBeLessThan(doc.layers.findIndex((l) => l.id === 'logo'))
    const scale = layer.tracks.find((t) => t.property === 'scale')!
    expect(evaluateTrack(scale, 0)).toBeCloseTo(0.2)
    const bob = layer.tracks.find((t) => t.property === 'dy')!
    expect(bob.source).toMatch(/^preset:idle:/)
    // Seek-safe: pure function of time, small amplitude, loops for the whole spot.
    const a = evaluateTrack(bob, 5.3)
    expect(evaluateTrack(bob, 5.3)).toBe(a)
    expect(Math.max(...bob.keys.map((k) => Math.abs(k.value)))).toBeLessThanOrEqual(0.01)
    expect(bob.keys.at(-1)!.t).toBeCloseTo(12)
    expect(resolveFrame(doc, 6).layers.some((l) => l.id === 'character-1')).toBe(true)
  })

  it('replaces the media of a character already in that corner instead of stacking', () => {
    const once = applyOps(video(), [{ op: 'addOverlay', media: popper, position: 'bottom-right', motion: 'idle' }]).doc
    const twice = applyOps(once, [{ op: 'addOverlay', media: { ...popper, assetId: 'other', revisionId: 'other-r' }, position: 'bottom-right', motion: 'none' }]).doc
    const characters = twice.layers.filter((l) => l.role === 'character')
    expect(characters).toHaveLength(1)
    expect(characters[0]!.kind === 'image' && characters[0]!.media.assetId).toBe('other')
    expect(characters[0]!.tracks).toEqual([])
  })

  it('statics get the character without motion', () => {
    const still = buildComposition({ ...content, footage: undefined, background: { assetId: 'bg', revisionId: 'bg-r', width: 2048, height: 2048 } }, { compositionId: 's', deliverableId: 's', ratioClass: 'square', output: { kind: 'static', width: 1080, height: 1080, fps: 30, duration: 0, safeArea: [0.06, 0.06, 0.06, 0.06] } }, { arrangement: 'band' })
    const { doc } = applyOps(still, [{ op: 'addOverlay', media: popper, position: 'top-right', motion: 'pop' }])
    expect(doc.layers.find((l) => l.role === 'character')!.tracks).toEqual([])
  })
})

describe('directed brand typography and ornament slots', () => {
  it('keeps a directed logo anchored at the top through derived layouts', () => {
    const master = buildComposition({ ...content, logoPosition: 'top', characters: [{ media: content.logo!, position: 'top-right' }, { media: popper, position: 'bottom-left' }] },
      { compositionId: 'm', deliverableId: 'm', ratioClass: 'square', output: { kind: 'static', width: 1080, height: 1080, fps: 30, duration: 0, safeArea: [0.06, 0.06, 0.06, 0.06] } }, { arrangement: 'band' })
    expect(master.layers.filter((l) => (l.kind === 'image' || l.kind === 'video') && l.media.assetId === 'logo')).toHaveLength(1)
    expect(master.layers.find((l) => l.id === 'logo')?.placement.anchor).toEqual([0.5, 0.045])
    const derived = deriveFromMaster(master, { compositionId: 'd', deliverableId: 'd', ratioClass: 'portrait', output: { kind: 'static', width: 1080, height: 1350, fps: 30, duration: 0, safeArea: [0.06, 0.06, 0.06, 0.06] }, masterRevision: 1 })
    expect(derived.layers.find((l) => l.id === 'logo')?.placement.anchor).toEqual([0.5, 0.045])
  })

  it('uses the selected font in text and captions, with its PostScript name', () => {
    const base = video()
    const headline = base.layers.find((l) => l.id === 'headline')
    if (!headline || headline.kind !== 'text') throw new Error('headline missing')
    base.captions = { segments: [{ start: 0, end: 12, text: 'A spoken line' }], sourceAudioRevisionId: 'vo-r', burnIn: true,
      style: { ...headline.style, align: 'center' },
      placement: { anchor: [0.5, 0.5], offset: [0, 0], pivot: [0.5, 1], size: { basis: 'region', w: 0.8 }, relativeTo: 'safe' } }
    const result = applyOps(base, [
      { op: 'setFont', match: { roles: ['headline', 'cta'] }, family: 'Drybrush', postscriptName: 'Drybrush-Regular', fontWeight: 400 },
      { op: 'setCaptionFont', family: 'Drybrush', postscriptName: 'Drybrush-Regular', fontWeight: 400 }
    ])
    expect(result.doc.layers.filter((l) => l.kind === 'text' && ['headline', 'cta'].includes(l.role)).every((l) => l.kind === 'text' && l.style.fontFamily === 'Drybrush' && l.style.postscriptName === 'Drybrush-Regular')).toBe(true)
    expect(result.doc.captions?.style).toMatchObject({ fontFamily: 'Drybrush', postscriptName: 'Drybrush-Regular' })
  })

  it('hides a non-fal glow and keeps the ghost only when the directed display face is used', () => {
    const doc = buildComposition({ ...content, fonts: { ...content.fonts, headline: { family: 'Drybrush', postscriptName: 'Drybrush-Regular', weight: 400 } }, showGlow: false, showGhost: true },
      { compositionId: 's', deliverableId: 's', ratioClass: 'square', output: { kind: 'static', width: 1080, height: 1080, fps: 30, duration: 0, safeArea: [0.06, 0.06, 0.06, 0.06] } }, { arrangement: 'band' })
    expect(doc.layers.find((l) => l.id === 'glow')?.visible).toBe(false)
    const ghost = doc.layers.find((l) => l.id === 'ghost')
    expect(ghost?.kind === 'text' && ghost.style.fontFamily).toBe('Drybrush')
    expect(ghost?.transform.opacity).toBeLessThan(0.11)
    const derived = deriveFromMaster(doc, { compositionId: 'd', deliverableId: 'd', ratioClass: 'portrait', output: { kind: 'static', width: 1080, height: 1350, fps: 30, duration: 0, safeArea: [0.06, 0.06, 0.06, 0.06] }, masterRevision: 1 })
    expect(derived.layers.find((l) => l.id === 'glow')?.visible).toBe(false)
  })
})
