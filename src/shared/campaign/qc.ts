/**
 * Advisory VLM legibility / composition QC: the pure half (result contract,
 * safe fix subset, decision rule, layer summary for the prompt). Main owns the
 * model call and persistence; nothing here can approve anything.
 */
import { z } from 'zod'
import { compositionOpSchema, type CompositionOp } from './ops'
import { QC_BLOCKING, QC_MAX_FIX_ROUNDS, QC_PASS_SCORE, qcIssueSchema, type QcIssue } from './domain'
import type { CampaignComposition } from './composition'
import { layerRect, resolveLayerBase, safeRegion } from './resolve'
import { estimateLines, type FontRef } from './text-metrics'

/** Ops a QC auto-fix may apply: contrast and placement only, never copy/media. */
export const QC_SAFE_OPS = new Set<CompositionOp['op']>(['setScrim', 'textBox', 'textStyle', 'move', 'setAnchor', 'scale', 'setArrangement', 'setOpacity'])

/**
 * Layers whose placement is the user's art direction (a character the user
 * asked for in a corner). QC reports problems with them but never moves,
 * scales or fades them — an auto-fix chasing the brief made new collisions.
 */
export const QC_PROTECTED_ROLES = new Set<string>(['character'])

/** Keep only safe ops; textStyle is reduced to its stroke/shadow fields. */
export function safeQcOps(ops: unknown[], limit = 8): { ops: CompositionOp[]; dropped: number } {
  const out: CompositionOp[] = []
  let dropped = 0
  for (const raw of ops) {
    const parsed = compositionOpSchema.safeParse(raw)
    if (!parsed.success || !QC_SAFE_OPS.has(parsed.data.op)) {
      dropped++
      continue
    }
    const op = parsed.data
    if (op.op === 'textStyle') {
      if (op.stroke === undefined && op.shadow === undefined) {
        dropped++
        continue
      }
      out.push({ op: 'textStyle', match: op.match, ...(op.stroke !== undefined ? { stroke: op.stroke } : {}), ...(op.shadow !== undefined ? { shadow: op.shadow } : {}) })
      continue
    }
    out.push(op)
  }
  // Bounded: a fix is a handful of ops, not a rewrite.
  return { ops: out.slice(0, limit), dropped: dropped + Math.max(0, out.length - limit) }
}

export const qcResultSchema = z.object({
  verdict: z.enum(['pass', 'fail']).catch('fail'),
  score: z.number().min(0).max(10).catch(0),
  issues: z.array(qcIssueSchema).default([]),
  fixes: z.array(z.unknown()).default([])
})
export type QcResult = z.infer<typeof qcResultSchema>

export type QcDecision =
  | { kind: 'pass' }
  | { kind: 'fix'; ops: CompositionOp[] }
  | { kind: 'needs-attention'; reason: string }

/** Pass = no blocking issue (contrast / size / collision) AND score ≥ 7. */
export function qcPasses(result: Pick<QcResult, 'score' | 'issues'>): boolean {
  return result.score >= QC_PASS_SCORE && !result.issues.some((i) => i.severity !== 'minor' && QC_BLOCKING.has(i.problem))
}

/**
 * The bounded loop: a failing render gets at most QC_MAX_FIX_ROUNDS automatic
 * fixes per lineage (round counts fixes already applied); then a human looks.
 */
export function decideQc(result: QcResult, round: number, doc: CampaignComposition): QcDecision {
  if (qcPasses(result)) return { kind: 'pass' }
  const failing = result.issues.filter((issue) => issue.severity !== 'minor')
  const named = (value: string): boolean => failing.some((issue) => issue.layer.trim().toLowerCase() === value.toLowerCase())
  const issueLayers = doc.layers.filter((layer) =>
    named(layer.id) || named(layer.role) || (layer.slot ? named(layer.slot) : false)
  )
  if (doc.output.kind === 'video' && (
    failing.some((issue) => /montage|beat|caption/i.test(issue.layer)) ||
    issueLayers.some((layer) => /montage|beat|caption/i.test(`${layer.id} ${layer.role} ${layer.slot ?? ''}`))
  )) return { kind: 'needs-attention', reason: 'motion beat or caption needs manual attention' }
  if (round >= QC_MAX_FIX_ROUNDS) return { kind: 'needs-attention', reason: `still failing after ${QC_MAX_FIX_ROUNDS} automatic fixes` }
  const safe = safeQcOps(result.fixes, result.fixes.length).ops
  const namedIds = new Set(issueLayers.map((layer) => layer.id))
  const ops = safe.filter((op) => {
    if (op.op === 'setScrim') {
      // A scrim only helps contrast; it does nothing for collisions or size.
      const lowContrastOn = (names: string[]) => failing.some((issue) => issue.problem === 'low-contrast' && names.includes(issue.layer.trim().toLowerCase()))
      return op.target === 'headline' ? lowContrastOn(['headline']) : op.target === 'copy' ? lowContrastOn(['headline', 'subhead', 'cta', 'copy']) : false
    }
    if (!('match' in op)) return false
    const targets = doc.layers.filter((layer) =>
      op.match.layerIds?.includes(layer.id) || op.match.roles?.includes(layer.role)
    )
    if (targets.some((layer) => QC_PROTECTED_ROLES.has(layer.role))) return false
    return targets.length > 0 && targets.every((layer) => namedIds.has(layer.id))
  }).slice(0, 8)
  if (ops.length === 0) return { kind: 'needs-attention', reason: 'no safe automatic fix proposed' }
  return { kind: 'fix', ops }
}

export function firstIssueText(issues: QcIssue[]): string {
  const i = issues.find((x) => x.severity !== 'minor') ?? issues[0]
  if (!i) return ''
  return `${i.layer ? `${i.layer}: ` : ''}${i.detail || i.problem}`
}

/** Layer list for the rubric prompt: what the VLM may reference in fixes. */
export function qcLayerSummary(doc: CampaignComposition): string {
  const safe = safeRegion(doc)
  const lines = [
    `Frame ${doc.output.width}×${doc.output.height} px (${doc.output.kind}), layout family ${doc.layoutFamily}, arrangement ${doc.arrangement ?? 'classic (centred)'}.`,
    `Platform safe area: x ${Math.round(safe.x)}–${Math.round(safe.x + safe.w)}, y ${Math.round(safe.y)}–${Math.round(safe.y + safe.h)} (text must stay inside).`,
    'Visible layers, bottom → top (id · role · box in frame px x,y,w,h · text):'
  ]
  const byId = new Map(doc.layers.map((l) => [l.id, l]))
  for (const base of resolveLayerBase(doc)) {
    const layer = byId.get(base.id)
    let h: number | undefined
    if (base.kind === 'text' && layer?.kind === 'text') {
      const font: FontRef = { family: layer.style.fontFamily, weight: layer.style.fontWeight }
      const n = estimateLines(base.text, font, base.fontPx, Math.max(1, base.w - 2 * (base.background?.paddingX ?? 0)), layer.style.tracking).length
      h = n * base.lineHeightPx + 2 * (base.background?.paddingY ?? 0)
    }
    const r = layerRect(base, h)
    const text = base.kind === 'text' ? ` · "${base.text.slice(0, 80)}" (${Math.round(base.fontPx)}px)` : ''
    lines.push(`- ${base.id} · ${base.role}${layer?.slot && layer.slot !== base.role ? `/${layer.slot}` : ''} · ${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.w)},${Math.round(r.h)}${base.opacity < 1 ? ` · opacity ${base.opacity.toFixed(2)}` : ''}${text}`)
  }
  return lines.join('\n')
}
