import { describe, expect, it } from 'vitest'
import type { QcCheck } from '@shared/campaign/domain'
import { qcRoundFor, summarizeQc } from './qc-repo'

let n = 0
const row = (revision: number, verdict: QcCheck['verdict'], round = 0, issues = 1): QcCheck => ({
  id: `q${++n}`,
  campaignId: 'c',
  documentId: 'd',
  revision,
  round,
  verdict,
  score: verdict === 'pass' ? 8 : 4,
  issues: Array.from({ length: issues }, () => ({ layer: 'headline', problem: 'low-contrast' as const, detail: 'x', severity: 'blocking' as const })),
  fixChangeSetId: verdict === 'fixed' ? `cs-${revision}` : null,
  model: 'm',
  images: [],
  createdAt: `2026-09-30T00:00:0${n % 10}.000Z`
})

describe('QC summaries and rounds', () => {
  it('marks an unchecked head as pending', () => {
    expect(summarizeQc([], 3)).toMatchObject({ pending: true, revision: 3, fixedCount: 0 })
    expect(summarizeQc([row(2, 'pass')], 3).pending).toBe(true)
  })

  it('reports a pass after an auto-fix chain with the number of fixed issues', () => {
    const checks = [row(1, 'fixed', 0, 2), row(2, 'fixed', 1, 1), row(3, 'pass', 2, 0)]
    expect(summarizeQc(checks, 3)).toMatchObject({ verdict: 'pass', pending: false, fixedCount: 3 })
    // The fixed revision is pending re-check until its successor is judged.
    expect(summarizeQc([row(1, 'fixed')], 2)).toMatchObject({ pending: true, fixedCount: 1 })
  })

  it('counts rounds only across consecutive QC fixes', () => {
    expect(qcRoundFor([], 1)).toBe(0)
    expect(qcRoundFor([row(1, 'fixed', 0)], 2)).toBe(1)
    expect(qcRoundFor([row(1, 'fixed', 0), row(2, 'fixed', 1)], 3)).toBe(2)
    // A human edit in between (no fixed row right before) resets the lineage.
    expect(qcRoundFor([row(1, 'fixed', 0), row(2, 'needs-attention', 1)], 4)).toBe(0)
  })
})
