import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SceneCard } from '@shared/domain/scene-card'

const ipc = vi.hoisted(() => ({ getSceneCard: vi.fn() }))
vi.mock('../../lib/ipc', () => ({ ipc }))

import { useCoverageStore } from './coverageStore'

describe('coverage store project switches', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useCoverageStore.getState().init('reset')
    useCoverageStore.setState({ projectId: null, cards: {}, busy: {}, judgements: {} })
  })

  it('drops a card response that resolves after another project is initialized', async () => {
    let resolve!: (value: { card: SceneCard | null }) => void
    ipc.getSceneCard.mockReturnValue(new Promise((done) => { resolve = done }))
    useCoverageStore.getState().init('project-a')
    const fetch = useCoverageStore.getState().fetchCard('scene-a')

    useCoverageStore.getState().init('project-b')
    resolve({ card: { id: 'old-card' } as SceneCard })
    await fetch

    expect(useCoverageStore.getState()).toMatchObject({ projectId: 'project-b', cards: {} })
  })
})
