import { describe, expect, it } from 'vitest'
import { decideQc, qcLayerSummary, qcPasses, qcResultSchema, safeQcOps } from './qc'
import { buildComposition } from './layout'
import { applyOps } from './ops'

const result = (over: Partial<Record<string, unknown>>) => qcResultSchema.parse({ verdict: 'fail', score: 5, issues: [], fixes: [], ...over })
const doc = buildComposition(
  {
    headline: 'Pick three.', subhead: 'Renders faster.', cta: 'Try it',
    palette: { background: '#0B0A10', text: '#FFFFFF', accent: '#8B5CF6', ctaText: '#FFFFFF', dust: '#8B5CF6', dustSecondary: null },
    fonts: { headline: { family: 'Focal', postscriptName: 'Focal-Medium', weight: 500 }, body: { family: 'HAL Timezone', postscriptName: 'HALTimezone-Regular', weight: 400 } },
    triangle: true, dust: false, dustSeed: 1
  },
  { compositionId: 'd', deliverableId: 'd', ratioClass: 'square', output: { kind: 'static', width: 1080, height: 1080, fps: 30, duration: 0, safeArea: [0.05, 0.05, 0.05, 0.05] } },
  { arrangement: 'edge' }
)

describe('QC decision', () => {
  it('passes only without blocking issues and with score ≥ 7', () => {
    expect(qcPasses(result({ score: 8 }))).toBe(true)
    expect(qcPasses(result({ score: 6.9 }))).toBe(false)
    expect(qcPasses(result({ score: 9, issues: [{ layer: 'subhead', problem: 'low-contrast', detail: 'white on cream' }] }))).toBe(false)
    expect(qcPasses(result({ score: 9, issues: [{ layer: 'dust', problem: 'cluttered', detail: 'minor' }] }))).toBe(true)
    // The model's own verdict word never overrides the rule.
    expect(decideQc(result({ verdict: 'fail', score: 8 }), 0, doc)).toEqual({ kind: 'pass' })
  })

  it('fixes with safe ops, and stops after two rounds', () => {
    const failing = result({
      score: 4,
      issues: [{ layer: 'headline', problem: 'low-contrast', detail: 'over the cake' }],
      fixes: [{ op: 'setScrim', target: 'headline', strength: 0.9 }]
    })
    const first = decideQc(failing, 0, doc)
    expect(first.kind).toBe('fix')
    expect(decideQc(failing, 1, doc).kind).toBe('fix')
    const capped = decideQc(failing, 2, doc)
    expect(capped.kind).toBe('needs-attention')
    expect(decideQc(result({ score: 3, issues: [{ layer: 'cta', problem: 'collision', detail: 'x' }] }), 0, doc).kind).toBe('needs-attention')
  })

  it('drops fixes aimed at other layers and never auto-fixes kinetic motion layers', () => {
    const wrong = result({ issues: [{ layer: 'headline', problem: 'collision', detail: 'edge' }], fixes: [
      { op: 'move', match: { roles: ['cta'] }, dx: 0, dy: -0.03 },
      { op: 'setScrim', target: 'copy', strength: 0.9 }
    ] })
    expect(decideQc(wrong, 0, doc)).toMatchObject({ kind: 'needs-attention' })
    const mixed = result({ ...wrong, fixes: [...wrong.fixes, { op: 'move', match: { roles: ['headline'] }, dx: 0.02, dy: 0 }] })
    expect(decideQc(mixed, 0, doc)).toMatchObject({ kind: 'fix', ops: [{ op: 'move', match: { roles: ['headline'] } }] })
    const motion = structuredClone(doc)
    motion.output.kind = 'video'
    motion.output.duration = 10
    expect(decideQc(result({ issues: [{ layer: 'beat-1', problem: 'off-safe-area', detail: 'off frame' }], fixes: [{ op: 'move', match: { roles: ['headline'] }, dx: 0, dy: 0.1 }] }), 0, motion).kind).toBe('needs-attention')
  })

  it('never auto-moves a character overlay (its position is the client art direction)', () => {
    const withCharacter = applyOps(doc, [{ op: 'addOverlay', media: { assetId: 'p', revisionId: 'p', width: 1024, height: 1024 }, position: 'bottom-left', motion: 'none' }]).doc
    const decision = decideQc(result({
      score: 4,
      issues: [{ layer: 'character-1', problem: 'collision', detail: 'Popper should be in the bottom-left per the brief' }, { layer: 'art-direction', problem: 'other', severity: 'minor', detail: 'not bottom-left' }],
      fixes: [{ op: 'setAnchor', match: { roles: ['character'] }, anchor: [0.08, 0.92] }, { op: 'scale', match: { layerIds: ['character-1'] }, factor: 0.85 }]
    }), 0, withCharacter)
    expect(decision.kind).toBe('needs-attention')
  })

  it('keeps only the safe op subset and strips textStyle to stroke/shadow', () => {
    const { ops, dropped } = safeQcOps([
      { op: 'setText', match: { roles: ['headline'] }, text: 'Buy now' },
      { op: 'replaceMedia', match: { roles: ['background'] }, media: { assetId: 'a', revisionId: 'r', width: 1, height: 1 } },
      { op: 'textStyle', match: { roles: ['headline'] }, color: '#ff0000', shadow: { color: '#000000', opacity: 0.7, distance: 0.004, size: 0.016 } },
      { op: 'textStyle', match: { roles: ['subhead'] }, color: '#ff0000' },
      { op: 'setScrim', target: 'headline', strength: 0.8 },
      { op: 'bogus' }
    ])
    expect(ops.map((o) => o.op)).toEqual(['textStyle', 'setScrim'])
    expect(ops[0]).not.toHaveProperty('color')
    expect(dropped).toBe(4)
  })

  it('describes layers with boxes and the safe area for the rubric prompt', () => {
    const doc = buildComposition(
      {
        headline: 'Pick three.',
        subhead: 'Renders faster than real time.',
        cta: 'Experience the triangle',
        palette: { background: '#0B0A10', text: '#FFFFFF', accent: '#8B5CF6', ctaText: '#FFFFFF', dust: '#8B5CF6', dustSecondary: null },
        fonts: { headline: { family: 'Focal', postscriptName: 'Focal-Medium', weight: 500 }, body: { family: 'HAL Timezone', postscriptName: 'HALTimezone-Regular', weight: 400 } },
        triangle: true,
        dust: false,
        dustSeed: 1
      },
      { compositionId: 'd', deliverableId: 'd', ratioClass: 'square', output: { kind: 'static', width: 1080, height: 1080, fps: 30, duration: 0, safeArea: [0.05, 0.05, 0.05, 0.05] } },
      { arrangement: 'edge' }
    )
    const text = qcLayerSummary(doc)
    expect(text).toContain('safe area: x 54–1026')
    expect(text).toContain('headline')
    expect(text).toContain('"Pick three."')
  })
})
