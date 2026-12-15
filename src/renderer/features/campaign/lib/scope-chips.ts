import type { DeliverableView } from '@shared/campaign/domain'

export interface ScopeSummary {
  /** Short chip text, e.g. "3 selected". Null when nothing is selected. */
  label: string | null
  /** Longer plain-language breakdown for the tooltip. */
  detail: string
  count: number
}

export const NO_SELECTION_HINT =
  "No tiles selected — say 'all statics', 'all videos', or pick tiles"

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

/**
 * Selection → the scope chip shown above the chat input. Ids that no longer
 * exist are ignored, so a stale selection never claims more than it targets.
 */
export function selectionScope(
  selection: readonly string[],
  deliverables: readonly DeliverableView[]
): ScopeSummary {
  const wanted = new Set(selection)
  const picked = deliverables.filter((d) => wanted.has(d.id))
  if (picked.length === 0) return { label: null, detail: NO_SELECTION_HINT, count: 0 }
  if (picked.length === 1) {
    const only = picked[0]!
    return {
      label: only.label,
      detail: `Only ${only.label} (${only.width}×${only.height})`,
      count: 1
    }
  }
  const statics = picked.filter((d) => d.kind === 'static').length
  const videos = picked.length - statics
  const parts: string[] = []
  if (statics) parts.push(plural(statics, 'still', 'stills'))
  if (videos) parts.push(plural(videos, 'video', 'videos'))
  return { label: `${picked.length} selected`, detail: parts.join(', '), count: picked.length }
}
