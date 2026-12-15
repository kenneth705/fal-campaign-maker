import { create } from 'zustand'
import type { ProjectCommand, ProjectSnapshot } from '@shared/domain/hierarchy'
import type { GenerationJob } from '@shared/domain/jobs'
import { ipc } from '../../lib/ipc'

// Structural undo/redo (spec §10.2): session-scoped, 100 entries, inverse-command
// stack. Each executed mutation stores its forward command(s) and precomputed
// inverse(s); undo applies the inverses and moves the pair to the redo stack.
// Multi-command pairs (e.g. storyboard apply) run through projectCommandBatch
// in one transaction and occupy a single undo entry. The inverse array must
// already be in execution order (producers reverse it themselves).

const MAX_UNDO = 100

export interface CommandPair {
  forward: ProjectCommand[]
  inverse: ProjectCommand[]
}

interface ProjectDomainState {
  projectId: string | null
  snapshot: ProjectSnapshot | null
  undoStack: CommandPair[]
  redoStack: CommandPair[]
  busy: boolean
  error: string | null
  load: (projectId: string, snapshot: ProjectSnapshot) => void
  clear: () => void
  execute: (pair: CommandPair) => Promise<void>
  /** Push an already-executed mutation (e.g. storyboard apply, which runs in
   *  main) onto the undo stack with its resulting snapshot, without re-running. */
  record: (pair: CommandPair, snapshot: ProjectSnapshot) => void
  /** A destructive external project change starts a new structural undo boundary. */
  adoptBoundary: (snapshot: ProjectSnapshot) => void
  undo: () => Promise<void>
  redo: () => Promise<void>
  refresh: () => Promise<void>
}

/** A landed clip video repoints clip_slots.active_* rows that only the project
 *  snapshot carries — the storyboard board renders video from that snapshot, so
 *  without a refresh the card keeps playing the previous take until reload. */
export function isClipVideoLanding(job: GenerationJob): boolean {
  return job.state === 'succeeded' && job.ownerType === 'clip' && job.mediaKind === 'video'
}

// Module-level once-guard (same shape as ensureGenerationInvalidation in
// data/resources.ts). Lives here, not on queueStore.subscribe: that channel has
// multiple subscribers and would refresh once per subscriber.
let landingUnsubscribe: (() => void) | null = null

function ensureLandingRefresh(): void {
  if (landingUnsubscribe || typeof window === 'undefined' || !window.falmm?.onGenerationEvent) {
    return
  }
  landingUnsubscribe = window.falmm.onGenerationEvent(({ projectId, job }) => {
    if (!isClipVideoLanding(job)) return
    if (projectId !== useProjectStore.getState().projectId) return
    void useProjectStore.getState().refresh()
  })
}

export const useProjectStore = create<ProjectDomainState>((set, get) => {
  let epoch = 0
  const run = async (commands: ProjectCommand[]): Promise<ProjectSnapshot | null> => {
    const { projectId } = get()
    const requestEpoch = epoch
    const [first] = commands
    if (!projectId || !first || get().busy) return null
    set({ busy: true, error: null })
    try {
      const { snapshot } =
        commands.length === 1
          ? await ipc.projectCommand({ projectId, command: first })
          : await ipc.projectCommandBatch({ projectId, commands })
      if (epoch !== requestEpoch || get().projectId !== projectId) return null
      set({ snapshot })
      return snapshot
    } catch (err) {
      if (epoch === requestEpoch) set({ error: (err as Error).message })
      return null
    } finally {
      if (epoch === requestEpoch) set({ busy: false })
    }
  }

  return {
    projectId: null,
    snapshot: null,
    undoStack: [],
    redoStack: [],
    busy: false,
    error: null,

    load: (projectId, snapshot) => {
      epoch += 1
      ensureLandingRefresh()
      set({ projectId, snapshot, undoStack: [], redoStack: [], error: null, busy: false })
    },

    clear: () => {
      epoch += 1
      set({
        projectId: null,
        snapshot: null,
        undoStack: [],
        redoStack: [],
        error: null,
        busy: false
      })
    },

    execute: async (pair) => {
      const applied = await run(pair.forward)
      if (applied) {
        set((s) => ({
          undoStack: [...s.undoStack.slice(-(MAX_UNDO - 1)), pair],
          redoStack: []
        }))
      }
    },

    record: (pair, snapshot) => {
      if (snapshot.project.id !== get().projectId) return
      set((s) => ({
        snapshot,
        undoStack: [...s.undoStack.slice(-(MAX_UNDO - 1)), pair],
        redoStack: []
      }))
    },

    adoptBoundary: (snapshot) => {
      if (snapshot.project.id !== get().projectId) return
      epoch += 1
      set({ snapshot, undoStack: [], redoStack: [], busy: false, error: null })
    },

    undo: async () => {
      const { undoStack } = get()
      const pair = undoStack.at(-1)
      if (!pair) return
      const applied = await run(pair.inverse)
      if (applied) {
        set((s) => ({
          undoStack: s.undoStack.slice(0, -1),
          redoStack: [...s.redoStack, pair]
        }))
      }
    },

    redo: async () => {
      const { redoStack } = get()
      const pair = redoStack.at(-1)
      if (!pair) return
      const applied = await run(pair.forward)
      if (applied) {
        set((s) => ({
          redoStack: s.redoStack.slice(0, -1),
          undoStack: [...s.undoStack.slice(-(MAX_UNDO - 1)), pair]
        }))
      }
    },

    refresh: async () => {
      const { projectId } = get()
      const requestEpoch = epoch
      if (!projectId) return
      try {
        const { snapshot } = await ipc.getProjectSnapshot({ projectId })
        if (epoch === requestEpoch && get().projectId === projectId) set({ snapshot })
      } catch (error) {
        if (epoch === requestEpoch)
          set({ error: error instanceof Error ? error.message : String(error) })
      }
    }
  }
})
