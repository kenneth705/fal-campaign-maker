import { describe, expect, it } from 'vitest'
import { DESIGN_FIXTURE } from '@shared/campaign/fixtures/design-fixture'
import { applyDesignOps } from '@shared/campaign/design-ops'
import { resolveVariant } from '@shared/campaign/design'
import { applyOps } from '@shared/campaign/ops'
import { compositionSchema, COMPOSITION_SCHEMA } from '@shared/campaign/composition'
import { rebaseDesign } from './design-assemble'
import { designChatIntentSchema, docsForApply, familiesOf, protectApproved, summarizeDesignDoc } from './design-chat'

const still = rebaseDesign(DESIGN_FIXTURE, 'square')
const tall = rebaseDesign(DESIGN_FIXTURE, 'tall')

describe('design chat intent', () => {
  it('parses an edit with design ops and defaults apply to all', () => {
    const v = designChatIntentSchema.parse({ kind: 'edit', ops: [{ op: 'setVisible', layerId: 'logo', visible: false }], reply: 'Removed the logo.' })
    expect(v).toMatchObject({ kind: 'edit', apply: 'all', media: [] })
    const m = designChatIntentSchema.parse({ kind: 'edit', apply: 'everything', media: [{ role: 'background', prompt: 'a rainy neon street', edit: false }], reply: 'x' })
    expect(m.kind === 'edit' && m.apply).toBe('all')
  })

  it('rejects an empty edit and invalid ops', () => {
    expect(designChatIntentSchema.safeParse({ kind: 'edit', ops: [], reply: 'x' }).success).toBe(false)
    expect(designChatIntentSchema.safeParse({ kind: 'edit', ops: [{ op: 'explode', layerId: 'logo' }], reply: 'x' }).success).toBe(false)
    expect(designChatIntentSchema.safeParse({ kind: 'redesign', direction: 'bolder, type-led', reply: 'ok' }).success).toBe(true)
  })

  it('targets still / motion documents and never returns nothing', () => {
    const docs = [{ id: 's', kind: 'static' as const }, { id: 'm', kind: 'video' as const }]
    expect(docsForApply(docs, 'all').map((d) => d.id)).toEqual(['s', 'm'])
    expect(docsForApply(docs, 'still').map((d) => d.id)).toEqual(['s'])
    expect(docsForApply(docs, 'motion').map((d) => d.id)).toEqual(['m'])
    expect(docsForApply([docs[0]!], 'motion').map((d) => d.id)).toEqual(['s'])
  })

  it('summarizes layers with ids, copy and a box per family', () => {
    expect(familiesOf(tall)[0]).toBe('tall')
    const text = summarizeDesignDoc({ id: 'doc', label: 'Motion master', kind: 'video', design: tall })
    expect(text).toContain('- logo | logo | image')
    expect(text).toMatch(/headline \| headline \| text .*"/)
    expect(text).toMatch(/tall: x7 y58 w86 h14/)
    expect(text).toContain('audio: vo (vo)')
  })
})

describe('design ops on rebased masters (base edits reach every family)', () => {
  it('setVisible hides a layer in every family override', () => {
    const next = applyDesignOps(still, [{ op: 'setVisible', layerId: 'logo', visible: false }])
    for (const f of ['square', 'tall', 'landscape'] as const) {
      expect(resolveVariant(next, f).layers.find((l) => l.id === 'logo')!.visible).toBe(false)
    }
  })

  it('setBox without family moves the base and the own-family override; with family only that family', () => {
    const moved = applyDesignOps(still, [{ op: 'setBox', layerId: 'cta', box: { x: 70, y: 5 } }])
    expect(resolveVariant(moved, 'square').layers.find((l) => l.id === 'cta')!.box).toMatchObject({ x: 70, y: 5 })
    expect(resolveVariant(moved, 'tall').layers.find((l) => l.id === 'cta')!.box).toMatchObject({ x: 7, y: 82 })
    const tallMove = applyDesignOps(still, [{ op: 'setBox', layerId: 'cta', box: { x: 50, y: 4 }, family: 'tall' }])
    expect(resolveVariant(tallMove, 'tall').layers.find((l) => l.id === 'cta')!.box).toMatchObject({ x: 50, y: 4 })
    expect(resolveVariant(tallMove, 'square').layers.find((l) => l.id === 'cta')!.box).toEqual(resolveVariant(still, 'square').layers.find((l) => l.id === 'cta')!.box)
    // family === own frame edits the base too (what the master preview shows).
    const own = applyDesignOps(tall, [{ op: 'setBox', layerId: 'cta', box: { x: 50 }, family: 'tall' }])
    expect(own.layers.find((l) => l.id === 'cta')!.box.x).toBe(50)
  })

  it('setStyle fontSize sets the own family and scales the others', () => {
    const before = resolveVariant(still, 'tall').layers.find((l) => l.id === 'headline')!.style.fontSize!
    const base = resolveVariant(still, 'square').layers.find((l) => l.id === 'headline')!.style.fontSize!
    const next = applyDesignOps(still, [{ op: 'setStyle', layerId: 'headline', style: { fontSize: base * 1.2, color: '#FFD400' } }])
    expect(resolveVariant(next, 'square').layers.find((l) => l.id === 'headline')!.style).toMatchObject({ color: '#FFD400' })
    expect(resolveVariant(next, 'square').layers.find((l) => l.id === 'headline')!.style.fontSize).toBeCloseTo(base * 1.2, 5)
    expect(resolveVariant(next, 'tall').layers.find((l) => l.id === 'headline')!.style.fontSize).toBeCloseTo(before * 1.2, 1)
  })

  it('lenient design op skips layers a document lacks, documentIds restricts documents', () => {
    const doc = compositionSchema.parse({
      schema: COMPOSITION_SCHEMA, id: 'still', deliverableId: 'd', layoutFamily: 'design',
      output: { kind: 'static', width: 1080, height: 1080, fps: 30, duration: 0 }, background: '#000000', layers: [], design: still
    })
    const ops = [{ op: 'setVisible' as const, layerId: 'logo', visible: false }, { op: 'setText' as const, layerId: 'caption-1', text: 'x' }]
    expect(() => applyOps(doc, [{ op: 'design', ops }])).toThrow(/unknown layer caption-1/)
    const r = applyOps(doc, [{ op: 'design', ops, lenient: true }])
    expect(r.doc.design!.layers.find((l) => l.id === 'logo')!.visible).toBe(false)
    expect(r.skipped[0]!.reason).toMatch(/caption-1/)
    const other = applyOps(doc, [{ op: 'design', ops, lenient: true, documentIds: ['motion'] }])
    expect(other.doc.design).toEqual(doc.design)
  })
})

describe('protectApproved (approved masters are never replaced unless named)', () => {
  const still = { kind: 'static' as const, label: 'still', approved: true }
  const motion = { kind: 'video' as const, label: 'motion', approved: false }
  it('skips an approved master on an unselected "all" edit', () => {
    const r = protectApproved([still, motion], { apply: 'all', includeApproved: false, selected: false })
    expect(r.targets).toEqual([motion])
    expect(r.leftAlone).toEqual([still])
  })
  it('edits an approved master when the user names it or includeApproved is set', () => {
    expect(protectApproved([still, motion], { apply: 'still', includeApproved: false, selected: false }).targets).toEqual([still])
    expect(protectApproved([still, motion], { apply: 'all', includeApproved: true, selected: false }).targets).toEqual([still, motion])
  })
  it('a selection is explicit', () => {
    expect(protectApproved([still], { apply: 'all', includeApproved: false, selected: true }).targets).toEqual([still])
  })
  it('"redesign the motion one based on the still" never replaces the still', () => {
    const unapprovedStill = { ...still, approved: false }
    const r = protectApproved([unapprovedStill, motion], { apply: 'all', includeApproved: false, basis: 'still', selected: false })
    expect(r.targets).toEqual([motion])
    expect(r.leftAlone).toEqual([unapprovedStill])
    expect(protectApproved([still, motion], { apply: 'motion', includeApproved: true, basis: 'still', selected: false }).targets).toEqual([motion])
  })
  it('everything protected → no targets', () => {
    expect(protectApproved([still], { apply: 'all', includeApproved: false, selected: false }).targets).toEqual([])
  })
})

describe('design chat intents', () => {
  it('parses the talking-character media role and redesign scope with safe defaults', () => {
    const edit = designChatIntentSchema.parse({ kind: 'edit', apply: 'motion', media: [{ role: 'character', prompt: 'lively' }], reply: 'ok' })
    expect(edit.kind === 'edit' && edit.includeApproved).toBe(false)
    const re = designChatIntentSchema.parse({ kind: 'redesign', direction: 'based on the still', reply: 'ok', basis: 'still', apply: 'motion' })
    expect(re.kind === 'redesign' && [re.apply, re.basis, re.includeApproved]).toEqual(['motion', 'still', false])
    const bare = designChatIntentSchema.parse({ kind: 'redesign', direction: 'new', reply: 'ok' })
    expect(bare.kind === 'redesign' && [bare.apply, bare.basis]).toEqual(['all', null])
  })
})

describe('setLayerMedia', () => {
  it('turns the character image into a fit-contain video without the idle bob, keeping box and enter', () => {
    const next = applyDesignOps(DESIGN_FIXTURE, [{ op: 'setLayerMedia', layerId: 'character', kind: 'video', revisionId: 'keyed-r', fit: 'contain' }])
    const l = next.layers.find((x) => x.id === 'character')!
    const before = DESIGN_FIXTURE.layers.find((x) => x.id === 'character')!
    expect([l.kind, l.src?.revisionId, l.fit, l.motion?.loop]).toEqual(['video', 'keyed-r', 'contain', undefined])
    expect(l.box).toEqual(before.box)
    expect(l.motion?.enter).toEqual(before.motion?.enter)
    const back = applyDesignOps(next, [{ op: 'setLayerMedia', layerId: 'character', kind: 'image', revisionId: 'rev-character' }])
    expect(back.layers.find((x) => x.id === 'character')!.kind).toBe('image')
  })
})
