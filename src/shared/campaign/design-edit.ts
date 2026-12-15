/**
 * Design-edit dataset records (`campaign-design-edit.v1`).
 *
 * Every human correction of an agent-designed ad becomes one structured,
 * reviewable example: document revision before → after, who made it (editor /
 * chat / undo), the verbatim request, the design ops and a per-layer diff,
 * plus the agent design's provenance. Approvals are separate records (the
 * strongest signal); approval is never inferred.
 *
 * Pure and dependency-free (type-only imports) so the main process and the
 * read-only `scripts/export-design-edits.mjs` backfill share one definition.
 * Inputs are deliberately loose: the backfill feeds raw stored JSON.
 */
import type { ChangeSetOrigin } from './domain'

export const DESIGN_EDIT_SCHEMA = 'campaign-design-edit.v1'
export const HUMAN_ORIGINS: readonly ChangeSetOrigin[] = ['editor', 'chat', 'undo']

type Json = unknown
type Obj = Record<string, Json>

export interface LayerChange {
  /** Layer / audio id, or null for document-level fields. */
  layerId: string | null
  role: string | null
  kind: string | null
  /** e.g. `box`, `text`, `style.color`, `motion.start`, `visible`, `(layer)` (added/removed), `variant.tall.box`. */
  field: string
  before: Json
  after: Json
}

export interface EditPlacement {
  deliverableId: string
  label: string
  platform: string
  placement: string
  presetId: string | null
  kind: string
  width: number
  height: number
  family: 'square' | 'tall' | 'landscape'
  isMaster: boolean
}

export interface AgentDesignMeta {
  run: string | null
  mechanism: string | null
  seed: number | null
  model: string | null
  promptVersion: string | null
}

export interface CaptureRef {
  path: string
  /** Filled by a later `capture` record (async) — null in the edit record itself. */
  sha256: string | null
}

export interface DesignEditRecord {
  schema: typeof DESIGN_EDIT_SCHEMA
  kind: 'edit'
  /** Stable: `<changeSetId>:<documentId>` (one change set can touch several documents). */
  id: string
  changeSetId: string
  at: string
  projectId: string
  campaignId: string
  documentId: string
  placement: EditPlacement | null
  revisionBefore: number
  revisionAfter: number
  origin: ChangeSetOrigin | 'unknown'
  /** Verbatim chat message (chat origin only). */
  userText: string | null
  /** Editor action label (editor origin), e.g. "Moved Logo". */
  editorAction: string | null
  /** The change set's request text as stored. */
  request: string
  undoOf: string | null
  /** Status of the change set when recorded (a later undo appends its own record). */
  status: string
  targetCount: number
  /** Design ops (inner ops of `design` composition ops) or legacy composition ops. */
  ops: Json[]
  diff: LayerChange[]
  isDesignDocument: boolean
  agentDesign: AgentDesignMeta
  /** Always null when written live; the export joins later approval records. */
  approvedAfter: null | { approvalId: string; revision: number; at: string; exact: boolean }
  captures: { before: CaptureRef | null; after: CaptureRef | null }
  source: 'live' | 'backfill'
}

export interface DesignApprovalRecord {
  schema: typeof DESIGN_EDIT_SCHEMA
  kind: 'approval'
  id: string
  approvalId: string
  at: string
  projectId: string
  campaignId: string
  subject: string
  documentId: string | null
  placement: EditPlacement | null
  revision: number
  contentHash: string
  note: string
  by: 'human'
  capture: CaptureRef | null
  source: 'live' | 'backfill'
}

export interface DesignCaptureRecord {
  schema: typeof DESIGN_EDIT_SCHEMA
  kind: 'capture'
  id: string
  at: string
  projectId: string
  documentId: string
  revision: number
  path: string
  sha256: string
  width: number
  height: number
}

export type DesignDatasetRecord = DesignEditRecord | DesignApprovalRecord | DesignCaptureRecord

// ---------------------------------------------------------------------------
// Diff

const isObj = (v: Json): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)

function stable(v: Json): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`
  return JSON.stringify(v) ?? 'null'
}
const same = (a: Json, b: Json): boolean => stable(a) === stable(b)

/** Keep diffs readable: long strings are cut, numbers rounded to 0.01. */
function compact(v: Json): Json {
  if (typeof v === 'string') return v.length > 400 ? `${v.slice(0, 400)}…` : v
  if (typeof v === 'number') return Math.round(v * 100) / 100
  if (Array.isArray(v)) return v.length > 20 ? [...v.slice(0, 20).map(compact), `…${v.length - 20} more`] : v.map(compact)
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, compact(x)]))
  return v ?? null
}

/** Objects whose keys are diffed one level down (style.color, motion.start …). */
const EXPAND = new Set(['style', 'motion', 'transform', 'src', 'media'])

function layerSummary(l: Obj): Obj {
  const out: Obj = { kind: l['kind'] ?? null, role: l['role'] ?? null }
  if (l['text'] !== undefined) out['text'] = l['text']
  if (l['box'] !== undefined) out['box'] = l['box']
  if (l['name'] !== undefined) out['name'] = l['name']
  return compact(out) as Obj
}

function diffItems(before: Obj[], after: Obj[], idKey: string, prefix = ''): LayerChange[] {
  const out: LayerChange[] = []
  const b = new Map(before.map((l) => [String(l[idKey]), l]))
  const a = new Map(after.map((l) => [String(l[idKey]), l]))
  const meta = (l: Obj) => ({ role: (l['role'] as string | undefined) ?? null, kind: (l['kind'] as string | undefined) ?? (prefix ? 'audio' : null) })
  for (const [id, prev] of b) {
    const next = a.get(id)
    if (!next) {
      out.push({ layerId: id, ...meta(prev), field: `${prefix}(layer)`, before: layerSummary(prev), after: null })
      continue
    }
    const keys = [...new Set([...Object.keys(prev), ...Object.keys(next)])].filter((k) => k !== idKey).sort()
    for (const k of keys) {
      const x = prev[k]
      const y = next[k]
      if (same(x, y)) continue
      if (EXPAND.has(k) && (isObj(x) || x === undefined) && (isObj(y) || y === undefined)) {
        const xo = (x ?? {}) as Obj
        const yo = (y ?? {}) as Obj
        for (const sk of [...new Set([...Object.keys(xo), ...Object.keys(yo)])].sort()) {
          if (same(xo[sk], yo[sk])) continue
          out.push({ layerId: id, ...meta(next), field: `${prefix}${k}.${sk}`, before: compact(xo[sk] ?? null), after: compact(yo[sk] ?? null) })
        }
        continue
      }
      out.push({ layerId: id, ...meta(next), field: `${prefix}${k}`, before: compact(x ?? null), after: compact(y ?? null) })
    }
  }
  for (const [id, next] of a) {
    if (!b.has(id)) out.push({ layerId: id, ...meta(next), field: `${prefix}(layer)`, before: null, after: layerSummary(next) })
  }
  return out
}

const arr = (v: Json): Obj[] => (Array.isArray(v) ? v.filter(isObj) : [])

/**
 * Per-layer changes between two stored composition bodies (design documents
 * diff their `design`, legacy compositions their `layers`). Own-family
 * variant overrides that just mirror the base edit are left out; other
 * families' override changes are reported as `variant.<family>.<key>`.
 */
export function diffDocuments(before: Json, after: Json): LayerChange[] {
  const bd = isObj(before) && isObj(before['design']) ? before['design'] : null
  const ad = isObj(after) && isObj(after['design']) ? after['design'] : null
  if (!bd || !ad) {
    const bl = isObj(before) ? arr(before['layers']) : []
    const al = isObj(after) ? arr(after['layers']) : []
    const out = diffItems(bl, al, 'id')
    for (const k of ['captions', 'audio']) {
      const x = isObj(before) ? before[k] : undefined
      const y = isObj(after) ? after[k] : undefined
      if (!same(x, y)) out.push({ layerId: null, role: null, kind: null, field: k, before: compact(x ?? null), after: compact(y ?? null) })
    }
    return out
  }
  const out = diffItems(arr(bd['layers']), arr(ad['layers']), 'id')
  out.push(...diffItems(arr(bd['audio']), arr(ad['audio']), 'id', 'audio.'))
  for (const k of ['background', 'duration', 'mechanism', 'plateBriefs', 'fonts']) {
    if (!same(bd[k], ad[k])) out.push({ layerId: null, role: null, kind: null, field: `design.${k}`, before: compact(bd[k] ?? null), after: compact(ad[k] ?? null) })
  }
  const base = isObj(ad['base']) ? ad['base'] : {}
  const self = familyOf(Number(base['width']) || 1, Number(base['height']) || 1)
  const bv = isObj(bd['variants']) ? bd['variants'] : {}
  const av = isObj(ad['variants']) ? ad['variants'] : {}
  const roles = new Map(arr(ad['layers']).concat(arr(bd['layers'])).map((l) => [String(l['id']), l]))
  for (const fam of ['square', 'tall', 'landscape']) {
    if (fam === self) continue
    const x = isObj(bv[fam]) && isObj((bv[fam] as Obj)['layers']) ? ((bv[fam] as Obj)['layers'] as Obj) : {}
    const y = isObj(av[fam]) && isObj((av[fam] as Obj)['layers']) ? ((av[fam] as Obj)['layers'] as Obj) : {}
    for (const id of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) {
      const xo = isObj(x[id]) ? (x[id] as Obj) : {}
      const yo = isObj(y[id]) ? (y[id] as Obj) : {}
      for (const k of [...new Set([...Object.keys(xo), ...Object.keys(yo)])].sort()) {
        if (same(xo[k], yo[k])) continue
        const l = roles.get(id)
        out.push({ layerId: id, role: (l?.['role'] as string) ?? null, kind: (l?.['kind'] as string) ?? null, field: `variant.${fam}.${k}`, before: compact(xo[k] ?? null), after: compact(yo[k] ?? null) })
      }
    }
  }
  return out
}

/** Aspect → design family (mirrors design.ts `familyFor`; 4:5 counts as square). */
export function familyOf(width: number, height: number): 'square' | 'tall' | 'landscape' {
  const r = width / height
  if (r < 0.8) return 'tall'
  if (r <= 1.25) return 'square'
  return 'landscape'
}

/** Design ops of a change set's composition ops (the inner ops of `design` ops), else the ops themselves. */
export function flattenOps(ops: Json): Json[] {
  const out: Json[] = []
  for (const op of arr(ops)) {
    if (op['op'] === 'design' && Array.isArray(op['ops'])) out.push(...(op['ops'] as Json[]))
    else out.push(op)
  }
  return out
}

/** The design run id a document descends from (`master-still-<run>` / dependsOn master). */
export function designRunOf(documentId: string, doc: Json): string | null {
  const direct = /^master-(?:still|motion)-(.+)$/.exec(documentId)
  if (direct) return direct[1]!
  const dep = isObj(doc) && isObj(doc['dependsOn']) ? String(doc['dependsOn']['masterDocumentId'] ?? '') : ''
  const m = /^master-(?:still|motion)-(.+)$/.exec(dep)
  return m ? m[1]! : null
}

export function placementOf(d: {
  id: string
  label: string
  platform: string
  placement: string
  presetId?: string | null
  kind: string
  width: number
  height: number
  isMaster?: boolean
}): EditPlacement {
  return {
    deliverableId: d.id,
    label: d.label,
    platform: d.platform,
    placement: d.placement,
    presetId: d.presetId ?? null,
    kind: d.kind,
    width: d.width,
    height: d.height,
    family: familyOf(d.width, d.height),
    isMaster: d.isMaster ?? false
  }
}

export function captureRelPath(documentId: string, revision: number): string {
  return `captures/${documentId.replace(/[^A-Za-z0-9._-]/g, '_')}-r${revision}.jpg`
}

export interface EditRecordInput {
  projectId: string
  changeSet: {
    id: string
    campaignId: string
    request: string
    ops: Json
    before: Record<string, number>
    after: Record<string, number>
    status?: string
    undoOf?: string | null
    at: string
    origin?: ChangeSetOrigin
    userText?: string
    editorAction?: string
    targetIds?: string[]
  }
  documentId: string
  placement: EditPlacement | null
  beforeDoc: Json
  afterDoc: Json
  agentDesign: AgentDesignMeta
  /** Whether before/after captures are (to be) taken — null refs otherwise. */
  captures: boolean
  source: 'live' | 'backfill'
}

export function buildEditRecord(input: EditRecordInput): DesignEditRecord {
  const cs = input.changeSet
  const revisionBefore = cs.before[input.documentId]!
  const revisionAfter = cs.after[input.documentId]!
  const isDesign = isObj(input.afterDoc) && isObj(input.afterDoc['design'])
  const ref = (rev: number): CaptureRef | null => (input.captures && isDesign ? { path: captureRelPath(input.documentId, rev), sha256: null } : null)
  return {
    schema: DESIGN_EDIT_SCHEMA,
    kind: 'edit',
    id: `${cs.id}:${input.documentId}`,
    changeSetId: cs.id,
    at: cs.at,
    projectId: input.projectId,
    campaignId: cs.campaignId,
    documentId: input.documentId,
    placement: input.placement,
    revisionBefore,
    revisionAfter,
    origin: cs.origin ?? 'unknown',
    userText: cs.userText ?? null,
    editorAction: cs.editorAction ?? null,
    request: cs.request,
    undoOf: cs.undoOf ?? null,
    status: cs.status ?? 'applied',
    targetCount: cs.targetIds?.length ?? Object.keys(cs.after).length,
    ops: flattenOps(cs.ops).map(compact),
    diff: diffDocuments(input.beforeDoc, input.afterDoc),
    isDesignDocument: isDesign,
    agentDesign: input.agentDesign,
    approvedAfter: null,
    captures: { before: ref(revisionBefore), after: ref(revisionAfter) },
    source: input.source
  }
}

export function buildApprovalRecord(input: {
  projectId: string
  campaignId: string
  approval: { id: string; subject: string; subjectId: string; revision: number; contentHash: string; note: string; at: string }
  documentId: string | null
  placement: EditPlacement | null
  isDesign: boolean
  captures: boolean
  source: 'live' | 'backfill'
}): DesignApprovalRecord {
  const a = input.approval
  return {
    schema: DESIGN_EDIT_SCHEMA,
    kind: 'approval',
    id: `approval:${a.id}`,
    approvalId: a.id,
    at: a.at,
    projectId: input.projectId,
    campaignId: input.campaignId,
    subject: a.subject,
    documentId: input.documentId,
    placement: input.placement,
    revision: a.revision,
    contentHash: a.contentHash,
    note: a.note,
    by: 'human',
    capture: input.captures && input.isDesign && input.documentId ? { path: captureRelPath(input.documentId, a.revision), sha256: null } : null,
    source: input.source
  }
}

/**
 * First human approval of the same document at or after an edit's result
 * revision (export-time join; the live log is append-only). `exact` = the
 * approved revision IS the edited result.
 */
export function approvalAfter(
  edit: Pick<DesignEditRecord, 'documentId' | 'revisionAfter' | 'at'>,
  approvals: Array<Pick<DesignApprovalRecord, 'approvalId' | 'documentId' | 'revision' | 'at'>>
): DesignEditRecord['approvedAfter'] {
  const hit = approvals
    .filter((a) => a.documentId === edit.documentId && a.revision >= edit.revisionAfter && a.at >= edit.at)
    .sort((x, y) => x.revision - y.revision || x.at.localeCompare(y.at))[0]
  return hit ? { approvalId: hit.approvalId, revision: hit.revision, at: hit.at, exact: hit.revision === edit.revisionAfter } : null
}
