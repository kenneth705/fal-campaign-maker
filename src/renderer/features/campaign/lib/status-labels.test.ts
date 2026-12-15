import { describe, expect, it } from 'vitest'
import { deliverableStatus, exportRowLabel } from './status-labels'
import { deliverable } from './fixtures.test-helpers'

describe('exportRowLabel', () => {
  it('exports the approved revision and flags a newer draft', () => {
    const l = exportRowLabel(deliverable({ headRevision: 5, approvedRevision: 3 }), 'approved')
    expect(l).toMatchObject({
      revision: 3,
      isDraft: false,
      tone: 'warn',
      text: 'approved r3 · newer draft r5 exists'
    })
  })
  it('says plainly when there is no approval', () => {
    const l = exportRowLabel(deliverable({ headRevision: 2, approvedRevision: null }), 'approved')
    expect(l).toMatchObject({
      revision: 2,
      isDraft: true,
      tone: 'warn',
      text: 'no approval — will export draft r2'
    })
  })
  it('is calm when the approved revision is current', () => {
    const l = exportRowLabel(
      deliverable({ headRevision: 3, approvedRevision: 3, status: 'approved' }),
      'approved'
    )
    expect(l).toMatchObject({ revision: 3, isDraft: false, tone: 'ok', text: 'approved r3' })
  })
  it('marks stale rows even when approved', () => {
    const l = exportRowLabel(
      deliverable({
        headRevision: 3,
        approvedRevision: 3,
        status: 'stale',
        staleReason: 'master still changed'
      }),
      'approved'
    )
    expect(l.tone).toBe('warn')
    expect(l.text).toBe('approved r3 · out of date (master still changed)')
  })
  it('latest drafts: exports head and never calls it approved', () => {
    expect(
      exportRowLabel(deliverable({ headRevision: 5, approvedRevision: 3 }), 'latest')
    ).toMatchObject({
      revision: 5,
      isDraft: true,
      text: 'draft r5 · approved r3 will not be used'
    })
    expect(
      exportRowLabel(deliverable({ headRevision: 2, approvedRevision: null }), 'latest')
    ).toMatchObject({
      revision: 2,
      isDraft: true,
      text: 'draft r2 · not approved'
    })
    expect(
      exportRowLabel(deliverable({ headRevision: 4, approvedRevision: 4 }), 'latest')
    ).toMatchObject({
      revision: 4,
      isDraft: false,
      text: 'approved r4'
    })
  })
})

describe('deliverableStatus', () => {
  it('covers draft, approved, newer draft, stale and failed', () => {
    expect(deliverableStatus(deliverable({ headRevision: 2 })).text).toBe('Draft r2')
    expect(deliverableStatus(deliverable({ headRevision: 3, approvedRevision: 3 })).text).toBe(
      'Approved r3'
    )
    expect(deliverableStatus(deliverable({ headRevision: 5, approvedRevision: 3 })).text).toBe(
      'Draft r5 · approved r3'
    )
    const stale = deliverableStatus(deliverable({ status: 'stale', staleReason: 'master changed' }))
    expect(stale).toMatchObject({ text: 'Out of date', detail: 'master changed', tone: 'warn' })
    expect(deliverableStatus(deliverable({ status: 'failed' })).tone).toBe('error')
  })
})
