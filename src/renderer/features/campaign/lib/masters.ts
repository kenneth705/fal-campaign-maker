import type { DeliverableView } from '@shared/campaign/domain'

/** Every master exists and its CURRENT revision carries a human approval. */
export function mastersApproved(masters: readonly DeliverableView[]): boolean {
  return (
    masters.length > 0 &&
    masters.every(
      (m) =>
        m.approvedRevision !== null && m.approvedRevision === m.headRevision && m.status !== 'stale'
    )
  )
}

export function masterSubject(d: DeliverableView): 'master-still' | 'master-motion' {
  return d.kind === 'video' ? 'master-motion' : 'master-still'
}
