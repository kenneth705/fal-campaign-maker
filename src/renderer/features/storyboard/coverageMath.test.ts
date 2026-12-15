import { describe, expect, it } from 'vitest'
import type { SceneCard, SceneLedgerRow, SceneSetup } from '@shared/domain/scene-card'
import type { StoryboardClip } from '@shared/domain/storyboard'
import {
  aspectRatioNumber,
  coverageChipState,
  formatBlocking,
  ledgerStampState,
  parseBlocking,
  sortSetups,
  stampableRowCount
} from './coverageMath'

const AT = '2026-08-26T12:00:00.000Z'
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function setup(n: number, over: Partial<SceneSetup> = {}): SceneSetup {
  return {
    id: uuid(n),
    cardId: uuid(900),
    code: `S${n}`,
    name: `Setup ${n}`,
    kind: 'generated',
    framing: 'a framing',
    eyeline: '',
    cropRect: null,
    stillPrompt: 'a prompt',
    stillStatus: 'none',
    stillJobId: null,
    stillAssetRevisionId: null,
    approvedRevisionId: null,
    stale: false,
    error: null,
    orderKey: `k${n}`,
    attempts: [],
    createdAt: AT,
    updatedAt: AT,
    ...over
  }
}

function row(n: number, over: Partial<SceneLedgerRow> = {}): SceneLedgerRow {
  return {
    id: uuid(100 + n),
    cardId: uuid(900),
    clipId: uuid(200 + n),
    setupId: null,
    blocking: {},
    stateAxis: '',
    deltaPrompt: 'delta',
    originalVideoPrompt: null,
    createdAt: AT,
    updatedAt: AT,
    ...over
  }
}

function card(over: Partial<SceneCard> = {}): SceneCard {
  return {
    id: uuid(900),
    sceneId: uuid(901),
    status: 'approved',
    floorPlan: '',
    lineOfAction: '',
    fixedNotes: '',
    stateAxisLabel: '',
    modelId: 'anthropic/claude-opus-5',
    llmRawOutput: null,
    error: null,
    setups: [],
    ledger: [],
    createdAt: AT,
    updatedAt: AT,
    ...over
  }
}

const clip = (n: number, imageAssetRevisionId: string | null): StoryboardClip =>
  ({ id: uuid(200 + n), imageAssetRevisionId }) as unknown as StoryboardClip

const clipsMap = (...clips: StoryboardClip[]) => new Map(clips.map((c) => [c.id, c]))

describe('ledgerStampState', () => {
  const rev = uuid(500)

  it('unassigned without a setup', () => {
    expect(ledgerStampState(row(1), clip(1, null), undefined)).toBe('unassigned')
  })

  it('blocked until the setup still is approved', () => {
    expect(ledgerStampState(row(1, { setupId: uuid(2) }), clip(1, null), setup(2))).toBe(
      'blocked'
    )
  })

  it('pending once approved but never stamped', () => {
    const s = setup(2, { approvedRevisionId: rev })
    expect(ledgerStampState(row(1, { setupId: s.id }), clip(1, null), s)).toBe('pending')
  })

  it('stamped when the clip image IS the approved still', () => {
    const s = setup(2, { approvedRevisionId: rev })
    expect(ledgerStampState(row(1, { setupId: s.id }), clip(1, rev), s)).toBe('stamped')
  })

  it('drifted when it was stamped once and no longer matches', () => {
    const s = setup(2, { approvedRevisionId: rev })
    const r = row(1, { setupId: s.id, originalVideoPrompt: 'the pre-stamp prompt' })
    expect(ledgerStampState(r, clip(1, uuid(501)), s)).toBe('drifted')
  })

  it('re-approved setup drifts previously stamped clips', () => {
    const s = setup(2, { approvedRevisionId: uuid(502) })
    const r = row(1, { setupId: s.id, originalVideoPrompt: 'saved' })
    expect(ledgerStampState(r, clip(1, rev), s)).toBe('drifted')
  })
})

describe('coverageChipState', () => {
  it('none / planning / failed / draft track card status', () => {
    expect(coverageChipState(null, clipsMap(), [])).toEqual({ kind: 'none' })
    expect(coverageChipState(card({ status: 'generating' }), clipsMap(), [])).toEqual({
      kind: 'planning'
    })
    expect(coverageChipState(card({ status: 'failed' }), clipsMap(), [])).toEqual({
      kind: 'failed'
    })
    expect(coverageChipState(card({ status: 'draft' }), clipsMap(), [])).toEqual({
      kind: 'draft'
    })
  })

  it('drift outranks everything on an approved card', () => {
    const s = setup(1, { kind: 'master', approvedRevisionId: uuid(500) })
    const c = card({
      setups: [s, setup(2)],
      ledger: [
        row(1, { setupId: s.id, originalVideoPrompt: 'saved' }), // drifted
        row(2) // unassigned too — drift still wins
      ]
    })
    const clips = clipsMap(clip(1, uuid(501)), clip(2, null))
    expect(coverageChipState(c, clips, [clip(1, null).id, clip(2, null).id])).toEqual({
      kind: 'off-setup',
      count: 1
    })
  })

  it('counts unassigned rows AND scene clips the ledger never covered', () => {
    const s = setup(1, { kind: 'master', approvedRevisionId: uuid(500) })
    const c = card({
      setups: [s],
      ledger: [row(1, { setupId: s.id }), row(2)] // row 2 unassigned
    })
    const newcomer = uuid(299) // clip added after the plan — no ledger row
    const clips = clipsMap(clip(1, null), clip(2, null))
    expect(
      coverageChipState(c, clips, [clip(1, null).id, clip(2, null).id, newcomer])
    ).toEqual({ kind: 'unassigned', count: 2 })
  })

  it('reports setup progress over ledger-REFERENCED setups only', () => {
    const master = setup(1, { kind: 'master', approvedRevisionId: uuid(500) })
    const cu = setup(2) // referenced, unapproved
    const orphan = setup(3) // kept after a re-plan, unreferenced — must not count
    const c = card({
      setups: [master, cu, orphan],
      ledger: [row(1, { setupId: master.id }), row(2, { setupId: cu.id })]
    })
    const clips = clipsMap(clip(1, null), clip(2, null))
    expect(
      coverageChipState(c, clips, [clip(1, null).id, clip(2, null).id])
    ).toEqual({ kind: 'setups', approved: 1, total: 2 })
  })

  it('covered once every referenced setup is approved', () => {
    const rev = uuid(500)
    const master = setup(1, { kind: 'master', approvedRevisionId: rev })
    const c = card({
      setups: [master],
      ledger: [row(1, { setupId: master.id }), row(2, { setupId: master.id })]
    })
    const clips = clipsMap(clip(1, rev), clip(2, rev))
    expect(
      coverageChipState(c, clips, [clip(1, null).id, clip(2, null).id])
    ).toEqual({ kind: 'covered' })
  })
})

describe('stampableRowCount / sortSetups', () => {
  it('counts only rows whose setup has an approved still', () => {
    const approved = setup(1, { approvedRevisionId: uuid(500) })
    const bare = setup(2)
    const c = card({
      setups: [approved, bare],
      ledger: [
        row(1, { setupId: approved.id }),
        row(2, { setupId: approved.id }),
        row(3, { setupId: bare.id }),
        row(4)
      ]
    })
    expect(stampableRowCount(c)).toBe(2)
  })

  it('sorts the master first regardless of order keys', () => {
    const a = setup(2, { orderKey: 'a' })
    const m = setup(9, { kind: 'master', orderKey: 'z' })
    expect(sortSetups([a, m]).map((s) => s.code)).toEqual(['S9', 'S2'])
  })
})

describe('blocking text round-trip', () => {
  it('parses and formats "Name: state" pairs', () => {
    const parsed = parseBlocking('Rob: standing; The Net: seated, first real concern')
    expect(parsed).toEqual({ Rob: 'standing', 'The Net': 'seated, first real concern' })
    expect(formatBlocking(parsed)).toBe('Rob: standing; The Net: seated, first real concern')
  })

  it('ignores garbage segments', () => {
    expect(parseBlocking('no-colon-here; : leading; Rob: ok')).toEqual({ Rob: 'ok' })
  })
})

describe('aspectRatioNumber', () => {
  it('parses W:H and rejects garbage', () => {
    expect(aspectRatioNumber('16:9')).toBeCloseTo(16 / 9)
    expect(aspectRatioNumber('2.39:1')).toBeCloseTo(2.39)
    expect(aspectRatioNumber(null)).toBeNull()
    expect(aspectRatioNumber('widescreen')).toBeNull()
    expect(aspectRatioNumber('0:9')).toBeNull()
  })
})
