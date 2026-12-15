import { useMemo, useState, type MouseEvent } from 'react'
import { LayoutGrid, RefreshCw } from 'lucide-react'
import type { DeliverableView } from '@shared/campaign/domain'
import { Button, EmptyState } from '../../../ui/kit'
import { useCampaignStore } from '../campaignStore'
import { DEFAULT_FILTERS, filterTiles, type TileFilters } from '../lib/tile-filters'
import { DeploymentPicker } from '../brief/DeploymentPicker'
import { DeliverableFilters } from './DeliverableFilters'
import { DeliverableTile } from './DeliverableTile'
import { Inspector } from './Inspector'
import { DesignEditor } from '../editor/DesignEditor'

const EMPTY: DeliverableView[] = []

export function DeliverablesPane({ projectId }: { projectId: string }) {
  const all = useCampaignStore((s) => s.state?.deliverables ?? EMPTY)
  const selection = useCampaignStore((s) => s.selection)
  const focusedId = useCampaignStore((s) => s.focusedId)
  const select = useCampaignStore((s) => s.select)
  const focus = useCampaignStore((s) => s.focus)
  const refreshStale = useCampaignStore((s) => s.refreshStale)
  const [filters, setFilters] = useState<TileFilters>(DEFAULT_FILTERS)
  const [refreshing, setRefreshing] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)

  const derived = useMemo(() => all.filter((d) => !d.isMaster), [all])
  const visible = useMemo(() => filterTiles(derived, filters), [derived, filters])
  const visibleIds = useMemo(() => visible.map((d) => d.id), [visible])
  const staleIds = useMemo(
    () => derived.filter((d) => d.status === 'stale').map((d) => d.id),
    [derived]
  )
  const selected = useMemo(() => new Set(selection), [selection])
  const focused = focusedId ? (all.find((d) => d.id === focusedId) ?? null) : null

  const pick = (id: string, e: MouseEvent<HTMLButtonElement>) => {
    if (e.shiftKey) select(id, 'range', visibleIds)
    else if (e.metaKey || e.ctrlKey) select(id, 'toggle')
    else select(id, 'replace')
  }

  const refresh = async (ids: string[]) => {
    setRefreshing(true)
    await refreshStale(ids)
    setRefreshing(false)
  }

  if (derived.length === 0) {
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-4 p-5">
        <div className="glass-panel">
          <EmptyState
            icon={<LayoutGrid size={28} aria-hidden />}
            title="No deliverables yet"
            description="Once the masters are approved, pick the sizes below and build. Each size is adapted from the approved masters."
          />
        </div>
        <DeploymentPicker title="Choose sizes to build" />
      </div>
    )
  }

  return (
    <div className="flex min-h-full">
      <div className="flex min-w-0 flex-1 flex-col gap-3 p-5">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-sm font-medium text-white">
            Deliverables{' '}
            <span className="text-neutral-500">
              ({visible.length} of {derived.length})
            </span>
          </h2>
          <DeliverableFilters deliverables={derived} filters={filters} onChange={setFilters} />
          {staleIds.length > 0 && (
            <Button
              size="sm"
              className="ml-auto"
              icon={<RefreshCw size={12} aria-hidden />}
              busy={refreshing}
              onClick={() => void refresh(staleIds)}
              title="Rebuild out-of-date items from the current approved masters"
            >
              Refresh out of date ({staleIds.length})
            </Button>
          )}
        </div>
        <p className="text-[11px] text-neutral-500">
          Click to select · Shift-click for a range · ⌘-click to add or remove · Double-click to edit. The chat applies
          changes to your selection.
        </p>

        {visible.length === 0 ? (
          <p className="py-10 text-center text-sm text-neutral-500">
            Nothing matches these filters.
          </p>
        ) : (
          <ul
            className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-3"
            aria-label="Deliverables"
          >
            {visible.map((d) => (
              <li key={d.id}>
                <DeliverableTile
                  deliverable={d}
                  selected={selected.has(d.id)}
                  focused={focusedId === d.id}
                  onPick={(e) => pick(d.id, e)}
                  onEdit={() => {
                    select(d.id, 'replace')
                    setEditingId(d.id)
                  }}
                />
              </li>
            ))}
          </ul>
        )}

        <details className="glass-panel mt-2 p-3">
          <summary className="cursor-pointer text-xs text-neutral-400">Add or change sizes</summary>
          <div className="mt-3">
            <DeploymentPicker title="Sizes" />
          </div>
        </details>
      </div>

      {focused && (
        <Inspector
          key={focused.id}
          projectId={projectId}
          deliverable={focused}
          onClose={() => focus(null)}
          onRefresh={() => void refresh([focused.id])}
          refreshing={refreshing}
          onEdit={() => setEditingId(focused.id)}
        />
      )}
      {editingId && all.some((d) => d.id === editingId) && (
        <DesignEditor projectId={projectId} masterId={editingId} onClose={() => setEditingId(null)} />
      )}
    </div>
  )
}
