import { create } from 'zustand'
import type { GenerationJob } from '@shared/domain/jobs'
import { IpcError } from '@shared/ipc/envelope'
import { ipc } from '../../lib/ipc'

// Live job state fed by generationEvent fan-out; powers the TopBar badge,
// Gen Space cards, and batch summaries.

const ACTIVE_STATES = new Set([
  'draft',
  'uploading-inputs',
  'submitting',
  'queued',
  'running',
  'downloading-result',
  'ingesting-result',
  'cancelling'
])

export interface ActiveKindCounts {
  image: number
  video: number
  audio: number
}

interface QueueState {
  jobs: Record<string, GenerationJob>
  /** The project this map describes; events for any other one are ignored. */
  projectId: string | null
  subscribe: () => () => void
  loadForProject: (projectId: string) => Promise<void>
  activeCount: () => number
  activeCountsByKind: () => ActiveKindCounts
  jobForOwner: (ownerId: string) => GenerationJob | undefined
}

export const useQueueStore = create<QueueState>((set, get) => ({
  jobs: {},
  projectId: null,

  subscribe: () =>
    window.falmm.onGenerationEvent(({ projectId, job }) => {
      // A project switch can still deliver the outgoing session's events; every
      // reader treats this map as "the open project", so they must not merge.
      if (get().projectId !== null && projectId !== get().projectId) return
      set((s) => ({ jobs: { ...s.jobs, [job.id]: job } }))
    }),

  loadForProject: async (projectId) => {
    // Claim the id before the await so the event filter is live during the load.
    set({ projectId })
    try {
      const { jobs } = await ipc.listGenerationJobs({ projectId })
      if (get().projectId !== projectId) return // another project claimed the store mid-load
      set({ jobs: Object.fromEntries(jobs.map((j) => [j.id, j])) })
    } catch (err) {
      // Callers fire-and-forget this; a load racing a project-session close
      // (getOpenProjectContext throws CONFLICT) must not become an unhandled
      // rejection. The next open reloads the map anyway.
      if (!(err instanceof IpcError && err.code === 'CONFLICT')) {
        console.warn('[queue] job load failed:', err)
      }
    }
  },

  activeCount: () => Object.values(get().jobs).filter((j) => ACTIVE_STATES.has(j.state)).length,

  activeCountsByKind: () => {
    const counts: ActiveKindCounts = { image: 0, video: 0, audio: 0 }
    for (const job of Object.values(get().jobs)) {
      if (ACTIVE_STATES.has(job.state)) counts[job.mediaKind] += 1
    }
    return counts
  },

  jobForOwner: (ownerId) => {
    const candidates = Object.values(get().jobs)
      .filter((j) => j.ownerId === ownerId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return candidates[0]
  }
}))

export function isJobActive(job: GenerationJob | undefined): boolean {
  return Boolean(job && ACTIVE_STATES.has(job.state))
}
