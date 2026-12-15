import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GenerationEvent, GenerationJob } from '@shared/domain/jobs'
import { useQueueStore } from './queueStore'

function job(id: string, overrides: Partial<GenerationJob>): GenerationJob {
  return {
    id,
    projectId: 'project-1',
    ownerType: 'clip',
    ownerId: 'slot-1',
    state: 'queued',
    mediaKind: 'video',
    createdAt: '2026-08-23T00:00:00.000Z',
    ...overrides
  } as GenerationJob
}

describe('activeCountsByKind', () => {
  beforeEach(() => {
    useQueueStore.setState({ jobs: {}, projectId: null })
  })

  it('groups active jobs by media kind', () => {
    useQueueStore.setState({
      jobs: {
        a: job('a', { mediaKind: 'image', state: 'running' }),
        b: job('b', { mediaKind: 'image', state: 'queued' }),
        c: job('c', { mediaKind: 'video', state: 'downloading-result' }),
        d: job('d', { mediaKind: 'audio', state: 'draft' })
      }
    })
    expect(useQueueStore.getState().activeCountsByKind()).toEqual({ image: 2, video: 1, audio: 1 })
  })

  it('excludes terminal states', () => {
    useQueueStore.setState({
      jobs: {
        a: job('a', { mediaKind: 'video', state: 'succeeded' }),
        b: job('b', { mediaKind: 'image', state: 'failed' }),
        c: job('c', { mediaKind: 'audio', state: 'cancelled' })
      }
    })
    expect(useQueueStore.getState().activeCountsByKind()).toEqual({ image: 0, video: 0, audio: 0 })
  })
})

describe('event subscription', () => {
  let emit: (event: GenerationEvent) => void = () => {}

  beforeEach(() => {
    useQueueStore.setState({ jobs: {}, projectId: null })
    // jsdom: globalThis IS window, so this is window.falmm.
    vi.stubGlobal('falmm', {
      onGenerationEvent: (handler: (event: GenerationEvent) => void) => {
        emit = handler
        return () => {
          emit = () => {}
        }
      }
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('merges events for the loaded project', () => {
    useQueueStore.setState({ projectId: 'project-1' })
    const unsubscribe = useQueueStore.getState().subscribe()
    emit({ projectId: 'project-1', job: job('a', { state: 'running' }) })
    expect(useQueueStore.getState().jobs.a?.state).toBe('running')
    unsubscribe()
  })

  it('ignores another project’s events (a session switch can still deliver them)', () => {
    useQueueStore.setState({ projectId: 'project-1' })
    const unsubscribe = useQueueStore.getState().subscribe()
    emit({ projectId: 'project-2', job: job('b', { projectId: 'project-2' }) })
    expect(useQueueStore.getState().jobs).toEqual({})
    unsubscribe()
  })

  it('merges everything until a project is loaded', () => {
    const unsubscribe = useQueueStore.getState().subscribe()
    emit({ projectId: 'project-9', job: job('c', { projectId: 'project-9' }) })
    expect(useQueueStore.getState().jobs.c).toBeDefined()
    unsubscribe()
  })
})
