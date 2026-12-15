import { useCallback, useEffect, useSyncExternalStore } from 'react'

// One fetch per key shared by every mounted subscriber, replacing the
// useEffect + cancelled-flag + useState triple that was copy-pasted across the
// renderer. Deliberately tiny: a Map of entries, each with its own listener set
// and an immutable state object so useSyncExternalStore sees a stable snapshot.

export interface ResourceState<T> {
  data: T | null
  loading: boolean
  error: Error | null
}

export interface ResourceHandle<T> extends ResourceState<T> {
  /** Refetch and push the result to every subscriber of this key. */
  refresh: () => Promise<void>
}

export interface SharedResource<T> {
  useResource: (key: string | null) => ResourceHandle<T>
  refresh: (key: string) => Promise<void>
  /** Drops the cached value: refetches if anyone is mounted, else forgets it. */
  invalidate: (key: string) => void
  invalidateWhere: (predicate: (key: string) => boolean) => void
  invalidateAll: () => void
  peek: (key: string) => ResourceState<T> | undefined
}

interface Entry<T> {
  state: ResourceState<T>
  listeners: Set<() => void>
  started: boolean
  /** Bumped on every load; a resolved fetch from an older generation is dropped. */
  generation: number
}

// Shared frozen snapshots: identity-stable, which useSyncExternalStore requires.
const PENDING: ResourceState<never> = Object.freeze({ data: null, loading: true, error: null })
const DISABLED: ResourceState<never> = Object.freeze({ data: null, loading: false, error: null })

export function createSharedResource<T>(fetcher: (key: string) => Promise<T>): SharedResource<T> {
  const entries = new Map<string, Entry<T>>()

  function entryFor(key: string): Entry<T> {
    let entry = entries.get(key)
    if (!entry) {
      entry = {
        state: PENDING as ResourceState<T>,
        listeners: new Set(),
        started: false,
        generation: 0
      }
      entries.set(key, entry)
    }
    return entry
  }

  function publish(entry: Entry<T>, state: ResourceState<T>): void {
    entry.state = state
    for (const listener of [...entry.listeners]) listener()
  }

  async function load(key: string): Promise<void> {
    const entry = entryFor(key)
    const generation = ++entry.generation
    entry.started = true
    publish(entry, { data: entry.state.data, loading: true, error: null })
    try {
      const data = await fetcher(key)
      if (entry.generation !== generation) return
      publish(entry, { data, loading: false, error: null })
    } catch (err) {
      if (entry.generation !== generation) return
      publish(entry, {
        data: entry.state.data,
        loading: false,
        error: err instanceof Error ? err : new Error(String(err))
      })
    }
  }

  function invalidate(key: string): void {
    const entry = entries.get(key)
    if (!entry) return
    entry.generation += 1
    entry.started = false
    if (entry.listeners.size > 0) void load(key)
    else entries.delete(key)
  }

  function useResource(key: string | null): ResourceHandle<T> {
    const subscribe = useCallback(
      (onStoreChange: () => void) => {
        if (key === null) return () => {}
        const entry = entryFor(key)
        entry.listeners.add(onStoreChange)
        return () => {
          entry.listeners.delete(onStoreChange)
        }
      },
      [key]
    )

    const getSnapshot = useCallback(
      () => (key === null ? (DISABLED as ResourceState<T>) : (entries.get(key)?.state ?? PENDING)),
      [key]
    )

    const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

    useEffect(() => {
      if (key === null) return
      const entry = entryFor(key)
      if (!entry.started) void load(key)
    }, [key])

    const refresh = useCallback(() => (key === null ? Promise.resolve() : load(key)), [key])

    return { data: state.data, loading: state.loading, error: state.error, refresh }
  }

  return {
    useResource,
    refresh: load,
    invalidate,
    invalidateWhere: (predicate) => {
      for (const key of [...entries.keys()]) if (predicate(key)) invalidate(key)
    },
    invalidateAll: () => {
      for (const key of [...entries.keys()]) invalidate(key)
    },
    peek: (key) => entries.get(key)?.state
  }
}
