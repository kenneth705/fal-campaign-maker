import type { DeliverableView } from '@shared/campaign/domain'
import {
  ALL,
  RATIO_CLASS_NAMES,
  distinct,
  type ApprovalFilter,
  type TileFilters
} from '../lib/tile-filters'

export function DeliverableFilters({
  deliverables,
  filters,
  onChange
}: {
  deliverables: readonly DeliverableView[]
  filters: TileFilters
  onChange: (next: TileFilters) => void
}) {
  const platforms = distinct(deliverables.map((d) => d.platform))
  const ratios = distinct(deliverables.map((d) => d.ratioClass))
  const versions = distinct(deliverables.map((d) => d.creativeVersion))
  const cls = 'hairline rounded-md bg-white/[0.06] px-2 py-1 text-xs text-neutral-200 transition-colors focus:border-accent/60 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50 [&>option]:bg-neutral-900'

  return (
    <div
      className="flex flex-wrap items-center gap-2"
      role="group"
      aria-label="Filter deliverables"
    >
      <select
        className={cls}
        aria-label="Platform"
        value={filters.platform}
        onChange={(e) => onChange({ ...filters, platform: e.target.value })}
      >
        <option value={ALL}>All platforms</option>
        {platforms.map((p) => (
          <option key={p} value={p}>
            {p}
          </option>
        ))}
      </select>
      <select
        className={cls}
        aria-label="Stills or videos"
        value={filters.kind}
        onChange={(e) =>
          onChange({
            ...filters,
            kind:
              e.target.value === 'static' ? 'static' : e.target.value === 'video' ? 'video' : 'all'
          })
        }
      >
        <option value="all">Stills and videos</option>
        <option value="static">Stills only</option>
        <option value="video">Videos only</option>
      </select>
      <select
        className={cls}
        aria-label="Shape"
        value={filters.ratioClass}
        onChange={(e) => onChange({ ...filters, ratioClass: e.target.value })}
      >
        <option value={ALL}>All shapes</option>
        {ratios.map((r) => (
          <option key={r} value={r}>
            {RATIO_CLASS_NAMES[r] ?? r}
          </option>
        ))}
      </select>
      {versions.length > 1 && (
        <select
          className={cls}
          aria-label="Creative version"
          value={filters.version}
          onChange={(e) => onChange({ ...filters, version: e.target.value })}
        >
          <option value={ALL}>All versions</option>
          {versions.map((v) => (
            <option key={v} value={v}>
              Version {v}
            </option>
          ))}
        </select>
      )}
      <select
        className={cls}
        aria-label="Approval"
        value={filters.approval}
        onChange={(e) => onChange({ ...filters, approval: e.target.value as ApprovalFilter })}
      >
        <option value="all">Any approval state</option>
        <option value="approved">Approved</option>
        <option value="draft">Not approved yet</option>
        <option value="newer-draft">Newer draft than approved</option>
        <option value="stale">Out of date</option>
      </select>
    </div>
  )
}
