import { useMemo } from 'react'
import { Chip } from '../../../ui/kit'
import { useCampaignStore } from '../campaignStore'
import { selectionScope } from '../lib/scope-chips'

const EMPTY: never[] = []

/** The current conversational scope, derived from the tile selection. */
export function ScopeBar() {
  const selection = useCampaignStore((s) => s.selection)
  const deliverables = useCampaignStore((s) => s.state?.deliverables ?? EMPTY)
  const clearSelection = useCampaignStore((s) => s.clearSelection)
  const scope = useMemo(() => selectionScope(selection, deliverables), [selection, deliverables])

  return (
    <div className="flex min-h-6 items-center gap-1.5 text-[11px]" aria-live="polite">
      {scope.label ? (
        <>
          <span className="text-neutral-500">Applies to</span>
          <Chip
            tone="accent"
            title={scope.detail}
            onRemove={clearSelection}
            removeLabel="Clear selection"
          >
            {scope.label}
          </Chip>
        </>
      ) : (
        <span className="text-neutral-500">{scope.detail}</span>
      )}
    </div>
  )
}
