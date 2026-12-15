import type { SceneCard, SceneLedgerRow, SceneSetup } from '@shared/domain/scene-card'
import type { StoryboardClip } from '@shared/domain/storyboard'

// Pure state math for the coverage UI. Everything here derives from fetched
// data (card + draft clips) — no component state feeds it, so a stage remount
// or event-driven refetch can never desynchronize a chip from the truth.

export type LedgerStampState =
  | 'unassigned' // no setup picked for this clip
  | 'blocked' // setup exists but its still is not approved yet
  | 'pending' // setup approved, clip never stamped
  | 'stamped' // clip's image IS the setup's approved still
  | 'drifted' // was stamped once, image no longer matches the setup

export function ledgerStampState(
  row: SceneLedgerRow,
  clip: StoryboardClip | undefined,
  setup: SceneSetup | undefined
): LedgerStampState {
  if (!row.setupId || !setup) return 'unassigned'
  if (!setup.approvedRevisionId) return 'blocked'
  if (clip?.imageAssetRevisionId === setup.approvedRevisionId) return 'stamped'
  // originalVideoPrompt is written on the FIRST stamp and survives re-stamps,
  // so its presence means "this clip was on-setup once" — a mismatch now is
  // drift (user regenerated the image, or the setup was re-approved).
  if (row.originalVideoPrompt != null) return 'drifted'
  return 'pending'
}

export type CoverageChipState =
  | { kind: 'none' }
  | { kind: 'planning' }
  | { kind: 'failed' }
  | { kind: 'draft' }
  | { kind: 'off-setup'; count: number }
  | { kind: 'unassigned'; count: number }
  | { kind: 'setups'; approved: number; total: number }
  | { kind: 'covered' }

/**
 * One chip state per scene. Priority: live plan run > failure > unapproved
 * card > drift (amber — the consistency contract is broken) > clips the
 * ledger doesn't cover > setup progress > covered.
 */
export function coverageChipState(
  card: SceneCard | null | undefined,
  clipsById: ReadonlyMap<string, StoryboardClip>,
  sceneClipIds: readonly string[]
): CoverageChipState {
  if (!card) return { kind: 'none' }
  if (card.status === 'generating') return { kind: 'planning' }
  if (card.status === 'failed') return { kind: 'failed' }
  if (card.status === 'draft') return { kind: 'draft' }

  const setupById = new Map(card.setups.map((s) => [s.id, s]))
  const ledgeredClipIds = new Set(card.ledger.map((r) => r.clipId))

  let drifted = 0
  for (const row of card.ledger) {
    const state = ledgerStampState(
      row,
      clipsById.get(row.clipId),
      row.setupId ? setupById.get(row.setupId) : undefined
    )
    if (state === 'drifted') drifted += 1
  }
  if (drifted > 0) return { kind: 'off-setup', count: drifted }

  // Rows without a setup + scene clips the ledger never covered (added after
  // the plan) both mean "this clip inherits nothing" — surface them together.
  const unassigned =
    card.ledger.filter((r) => !r.setupId).length +
    sceneClipIds.filter((id) => !ledgeredClipIds.has(id)).length
  if (unassigned > 0) return { kind: 'unassigned', count: unassigned }

  // Progress counts only setups the ledger actually uses — an orphaned setup
  // (kept after a re-plan) must not hold the scene at "Setups n/m" forever.
  const referenced = card.setups.filter((s) =>
    card.ledger.some((r) => r.setupId === s.id)
  )
  const approved = referenced.filter((s) => s.approvedRevisionId != null).length
  if (referenced.length > 0 && approved < referenced.length) {
    return { kind: 'setups', approved, total: referenced.length }
  }
  return { kind: 'covered' }
}

/** Ledger rows that Stamp coverage would touch right now. */
export function stampableRowCount(card: SceneCard): number {
  const setupById = new Map(card.setups.map((s) => [s.id, s]))
  return card.ledger.filter(
    (r) => r.setupId && setupById.get(r.setupId)?.approvedRevisionId != null
  ).length
}

/** The setups table sorts the master first, then by authored order. */
export function sortSetups(setups: readonly SceneSetup[]): SceneSetup[] {
  return [...setups].sort((a, b) => {
    if (a.kind === 'master' && b.kind !== 'master') return -1
    if (b.kind === 'master' && a.kind !== 'master') return 1
    return a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : 0
  })
}

/** "Rob: standing; The Net: seated" ⇄ { Rob: 'standing', 'The Net': 'seated' } */
export function formatBlocking(blocking: Record<string, string>): string {
  return Object.entries(blocking)
    .map(([name, state]) => `${name}: ${state}`)
    .join('; ')
}

export function parseBlocking(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of text.split(/[;\n]/)) {
    const idx = part.indexOf(':')
    if (idx <= 0) continue
    const name = part.slice(0, idx).trim()
    const state = part.slice(idx + 1).trim()
    if (name && state) out[name] = state
  }
  return out
}

/** "16:9" → 16/9; null/garbage → null (crop editor falls back to free-form). */
export function aspectRatioNumber(aspect: string | null | undefined): number | null {
  if (!aspect) return null
  const m = /^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/.exec(aspect.trim())
  if (!m) return null
  const w = Number(m[1])
  const h = Number(m[2])
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
  return w / h
}
