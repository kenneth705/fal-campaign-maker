import type { DeliverableView } from '@shared/campaign/domain'

export type LabelTone = 'ok' | 'neutral' | 'warn' | 'error'

export interface StatusLabel {
  text: string
  tone: LabelTone
  /** Longer explanation for a tooltip. */
  detail?: string
}

/** Tile status in plain language: draft / approved r3 / out of date / newer draft. */
export function deliverableStatus(d: DeliverableView): StatusLabel {
  if (d.status === 'failed')
    return {
      text: 'Failed',
      tone: 'error',
      detail: 'The last attempt to build this did not finish.'
    }
  if (d.status === 'stale') {
    return {
      text: 'Out of date',
      tone: 'warn',
      detail: d.staleReason ?? 'Something this was made from has changed since.'
    }
  }
  if (d.approvedRevision !== null) {
    if (d.headRevision > d.approvedRevision) {
      return {
        text: `Draft r${d.headRevision} · approved r${d.approvedRevision}`,
        tone: 'warn',
        detail: `A newer draft (r${d.headRevision}) exists than the one you approved (r${d.approvedRevision}).`
      }
    }
    return { text: `Approved r${d.approvedRevision}`, tone: 'ok' }
  }
  return { text: `Draft r${d.headRevision}`, tone: 'neutral', detail: 'Not approved yet.' }
}

export type ExportPreference = 'approved' | 'latest'

export interface ExportRowLabel extends StatusLabel {
  /** Exact revision this row will export. */
  revision: number
  /** True when the revision exported is not an approved one. */
  isDraft: boolean
}

/**
 * Which exact revision the export will use, and how to say so (spec §3.3):
 * default to the latest approved revision, visibly flag a newer draft, and
 * never pass a draft off as approved.
 */
export function exportRowLabel(d: DeliverableView, prefer: ExportPreference): ExportRowLabel {
  const approved = d.approvedRevision
  const head = d.headRevision
  const staleNote =
    d.status === 'stale' ? ` · out of date${d.staleReason ? ` (${d.staleReason})` : ''}` : ''
  if (prefer === 'approved') {
    if (approved === null) {
      return {
        revision: head,
        isDraft: true,
        tone: 'warn',
        text: `no approval — will export draft r${head}${staleNote}`
      }
    }
    if (head > approved) {
      return {
        revision: approved,
        isDraft: false,
        tone: 'warn',
        text: `approved r${approved} · newer draft r${head} exists${staleNote}`
      }
    }
    return {
      revision: approved,
      isDraft: false,
      tone: staleNote ? 'warn' : 'ok',
      text: `approved r${approved}${staleNote}`
    }
  }
  if (approved === head) {
    return {
      revision: head,
      isDraft: false,
      tone: staleNote ? 'warn' : 'ok',
      text: `approved r${head}${staleNote}`
    }
  }
  if (approved === null) {
    return {
      revision: head,
      isDraft: true,
      tone: 'warn',
      text: `draft r${head} · not approved${staleNote}`
    }
  }
  return {
    revision: head,
    isDraft: true,
    tone: 'warn',
    text: `draft r${head} · approved r${approved} will not be used${staleNote}`
  }
}
