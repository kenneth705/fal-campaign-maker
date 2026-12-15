import type { ChangeSet } from '@shared/campaign/domain'

/** Most recent still-applied edit (not itself an undo) that touched this deliverable. */
export function lastChangeFor(
  changeSets: readonly ChangeSet[],
  deliverableId: string
): ChangeSet | null {
  let best: ChangeSet | null = null
  for (const c of changeSets) {
    if (c.status !== 'applied' || c.undoOf !== null || !c.targetIds.includes(deliverableId))
      continue
    if (!best || c.at > best.at) best = c
  }
  return best
}
