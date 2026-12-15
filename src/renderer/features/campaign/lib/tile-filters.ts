import type { DeliverableView } from '@shared/campaign/domain'

export type ApprovalFilter = 'all' | 'approved' | 'draft' | 'newer-draft' | 'stale'

export interface TileFilters {
  platform: string
  kind: 'all' | 'static' | 'video'
  ratioClass: string
  version: string
  approval: ApprovalFilter
}

export const ALL = 'all'

export const DEFAULT_FILTERS: TileFilters = {
  platform: ALL,
  kind: 'all',
  ratioClass: ALL,
  version: ALL,
  approval: 'all'
}

function approvalMatches(d: DeliverableView, approval: ApprovalFilter): boolean {
  switch (approval) {
    case 'all':
      return true
    case 'approved':
      return (
        d.approvedRevision !== null && d.approvedRevision === d.headRevision && d.status !== 'stale'
      )
    case 'draft':
      return d.approvedRevision === null && d.status !== 'stale'
    case 'newer-draft':
      return d.approvedRevision !== null && d.headRevision > d.approvedRevision
    case 'stale':
      return d.status === 'stale'
  }
}

export function filterTiles(all: readonly DeliverableView[], f: TileFilters): DeliverableView[] {
  return all.filter(
    (d) =>
      (f.platform === ALL || d.platform === f.platform) &&
      (f.kind === 'all' || d.kind === f.kind) &&
      (f.ratioClass === ALL || d.ratioClass === f.ratioClass) &&
      (f.version === ALL || d.creativeVersion === f.version) &&
      approvalMatches(d, f.approval)
  )
}

export function distinct(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b))
}

export const RATIO_CLASS_NAMES: Record<string, string> = {
  skyscraper: 'Skyscraper',
  tall: 'Tall (9:16)',
  portrait: 'Portrait (4:5)',
  square: 'Square',
  landscape: 'Landscape',
  banner: 'Banner'
}
