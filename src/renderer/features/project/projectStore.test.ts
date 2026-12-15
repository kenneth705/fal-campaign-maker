import { describe, expect, it } from 'vitest'
import type { GenerationJob } from '@shared/domain/jobs'
import { isClipVideoLanding } from './projectStore'

function job(overrides: Partial<GenerationJob>): GenerationJob {
  return {
    id: 'job-1',
    projectId: 'project-1',
    ownerType: 'clip',
    ownerId: 'slot-1',
    state: 'succeeded',
    mediaKind: 'video',
    ...overrides
  } as GenerationJob
}

describe('isClipVideoLanding', () => {
  it('accepts a succeeded clip video job', () => {
    expect(isClipVideoLanding(job({}))).toBe(true)
  })

  it('rejects non-terminal states (the queue emits every transition)', () => {
    expect(isClipVideoLanding(job({ state: 'ingesting-result' }))).toBe(false)
    expect(isClipVideoLanding(job({ state: 'running' }))).toBe(false)
    expect(isClipVideoLanding(job({ state: 'failed' }))).toBe(false)
    expect(isClipVideoLanding(job({ state: 'cancelled' }))).toBe(false)
  })

  it('rejects image and audio jobs', () => {
    expect(isClipVideoLanding(job({ mediaKind: 'image' }))).toBe(false)
    expect(isClipVideoLanding(job({ mediaKind: 'audio' }))).toBe(false)
  })

  it('rejects other owner types (storyboard images have their own channel)', () => {
    expect(isClipVideoLanding(job({ ownerType: 'storyboard-clip' }))).toBe(false)
    expect(isClipVideoLanding(job({ ownerType: 'entity-view' }))).toBe(false)
    expect(isClipVideoLanding(job({ ownerType: 'voice' }))).toBe(false)
  })
})
