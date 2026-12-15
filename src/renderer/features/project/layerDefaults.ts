import type { GenerationDefaults, ProjectSnapshot } from '@shared/domain/hierarchy'
import { useProjectStore } from './projectStore'
import * as cmd from './commands'

// One serialized write path for the generation-defaults editors.
//
// `layer.setDefaults` REPLACES the whole defaults JSON, so every partial edit
// has to merge onto the layer's CURRENT values. Two things used to break that:
//
//  - the editors merged onto their render-time `defaults` prop, which is a
//    snapshot from before the first write;
//  - `projectStore.execute` is not serialized, so changing two different
//    selects inside one IPC round trip ran both merges against the same stale
//    copy — the second write put the first key's old value back.
//
// So: writes queue per layer, and each one reads the freshest snapshot at the
// moment it actually runs. The inverse command captured for undo is then the
// true predecessor too.

export type DefaultsOwnerType = 'project' | 'act' | 'scene' | 'slot'

/** The layer's defaults as the store currently holds them (`{}` when unknown). */
export function defaultsForLayer(
  snapshot: ProjectSnapshot | null,
  ownerType: DefaultsOwnerType,
  ownerId: string
): GenerationDefaults | null {
  if (!snapshot) return null
  switch (ownerType) {
    case 'project':
      return snapshot.project.id === ownerId ? (snapshot.project.defaultSettings ?? {}) : null
    case 'act':
      return snapshot.acts.find((a) => a.id === ownerId)?.defaultSettings ?? null
    case 'scene':
      return snapshot.scenes.find((s) => s.id === ownerId)?.defaultSettings ?? null
    case 'slot':
      return snapshot.clipSlots.find((c) => c.id === ownerId)?.defaultSettings ?? null
  }
}

const chains = new Map<string, Promise<void>>()

/** Runs `task` after every task already queued under `key`. Exported for tests. */
export function enqueueByKey(key: string, task: () => Promise<void>): Promise<void> {
  const previous = chains.get(key) ?? Promise.resolve()
  const next = previous.then(task)
  // The chain must survive a rejected task, otherwise one failure strands every
  // later edit on that layer.
  const settled = next.then(
    () => undefined,
    () => undefined
  )
  chains.set(key, settled)
  void settled.then(() => {
    if (chains.get(key) === settled) chains.delete(key)
  })
  return next
}

/**
 * Change one or more generation defaults on a layer without disturbing its
 * siblings — merged against the freshest snapshot, one write at a time.
 * `fallback` covers the layer being absent from the snapshot (nothing else to
 * merge onto).
 */
export function patchLayerDefaults(
  ownerType: DefaultsOwnerType,
  ownerId: string,
  fallback: GenerationDefaults,
  patch: Partial<GenerationDefaults>
): Promise<void> {
  return enqueueByKey(`${ownerType}:${ownerId}`, async () => {
    const store = useProjectStore.getState()
    const current = defaultsForLayer(store.snapshot, ownerType, ownerId) ?? fallback
    await store.execute(cmd.patchDefaults(ownerType, ownerId, current, patch))
  })
}
