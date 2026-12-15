import type { DeliverableView } from '@shared/campaign/domain'

export function deliverable(overrides: Partial<DeliverableView> = {}): DeliverableView {
  return {
    id: 'd1',
    label: 'Facebook Feed image 4:5',
    platform: 'Facebook',
    placement: 'Feed',
    kind: 'static',
    width: 1440,
    height: 1800,
    ratioClass: 'portrait',
    duration: 0,
    creativeVersion: 'A',
    isMaster: false,
    documentId: 'doc-1',
    headRevision: 1,
    approvedRevision: null,
    status: 'draft',
    staleReason: null,
    rulesStatus: 'verified',
    sourceUrl: 'https://example.com',
    qc: null,
    ...overrides
  }
}
