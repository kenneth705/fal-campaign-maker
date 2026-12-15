/**
 * Pending-edit registry: the await point between "the user typed something" and
 * "we submitted work based on it".
 *
 * The storyboard prompt lives in a contenteditable DOM and is only persisted
 * when the field commits. Generate, apply, assemble and enhance all read
 * PERSISTED state (the project snapshot's slot, or the draft row) — several
 * async hops downstream. So a click that lands in the same tick as the blur
 * submitted the PREVIOUS prompt: the user watched their new text on screen
 * while the old text went to fal.
 *
 * Anything that submits work therefore awaits `flushPendingEdits()` first.
 * Editors register a flusher; the registry is module-level rather than a
 * prop-drilled ref because the editor panel is a SIBLING of the board (three
 * prop chains for one invariant) and because the panel is keyed on clip id, so
 * a ref is null exactly when an in-flight edit needs flushing.
 */

/** Resolves once this editor's content has been persisted. */
export type PendingEditFlusher = () => Promise<boolean> | boolean

interface Entry {
  flush: PendingEditFlusher
  ownerId: string | undefined
}

/** Flushers run in insertion order, so Map iteration order is load-bearing. */
const entries = new Map<symbol, Entry>()
const orphans = new Map<symbol, { promise: Promise<unknown>; ownerId: string | undefined }>()

/** Belt-and-braces bound: a flusher that keeps registering more cannot hang a click. */
const MAX_PASSES = 3

/**
 * Register an editor's flusher. Returns the unregister function, so the caller
 * can use it directly as a `useEffect` cleanup.
 *
 * `ownerId` (a clip/slot id) is reported back by `flushPendingEdits` for the
 * callers that verify their write actually landed.
 */
export function registerPendingEdit(flush: PendingEditFlusher, ownerId?: string): () => void {
  const key = Symbol('pending-edit')
  entries.set(key, { flush, ownerId })
  return () => {
    entries.delete(key)
  }
}

/**
 * Hand the registry a commit that outlived its component. An unmounting editor
 * still owes its last edit a write, and by the time it settles the flusher is
 * gone — without this, a generate click racing a clip switch would await
 * nothing and submit the stale prompt.
 */
export function trackOrphanCommit(promise: Promise<unknown>, ownerId?: string): void {
  const key = Symbol('orphan-commit')
  orphans.set(key, { promise, ownerId })
  void promise.catch(() => undefined).then(() => {
    orphans.delete(key)
  })
}

/**
 * Persist every pending editor edit, then wait for any commit still in flight.
 *
 * Sequential, not `Promise.all`: two editors in one panel each fire their own
 * `storyboardCommand`, and the store replaces the whole draft with each
 * response — concurrent writes would let an earlier response clobber a later
 * one.
 *
 * Never rejects. Flushers surface their own failures through their store's
 * error state (the existing convention), so callers check that after awaiting.
 *
 * @returns the owner ids that actually wrote something this flush.
 */
export async function flushPendingEdits(): Promise<{ committedOwnerIds: string[] }> {
  const committed = new Set<string>()

  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    let didWork = false

    for (const { flush, ownerId } of [...entries.values()]) {
      try {
        const wrote = await flush()
        if (wrote) {
          didWork = true
          if (ownerId) committed.add(ownerId)
        }
      } catch {
        // Reported by the owning store; a failed commit must not stop the other
        // editors from flushing, and must not throw out of a click. Deliberately
        // does NOT count as work — retrying a throwing flusher twice more would
        // just fire the same failing write three times.
      }
    }

    const pending = [...orphans.values()]
    if (pending.length > 0) {
      didWork = true
      for (const { promise, ownerId } of pending) {
        await promise.catch(() => undefined)
        if (ownerId) committed.add(ownerId)
      }
    }

    if (!didWork) break
  }

  return { committedOwnerIds: [...committed] }
}

/** Test seam only — the registry is module state and leaks across test cases. */
export function __resetPendingEdits(): void {
  entries.clear()
  orphans.clear()
}
