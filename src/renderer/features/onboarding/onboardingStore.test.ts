import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { OnboardingSession } from '@shared/domain/onboarding'

const ipc = vi.hoisted(() => ({ getOnboarding: vi.fn() }))
vi.mock('../../lib/ipc', () => ({ ipc }))

import { useOnboardingStore } from './onboardingStore'

const session = (projectId: string): OnboardingSession => ({
  id: `${projectId}-session`, projectId, status: 'active', stage: 'interview', story: '',
  modelId: 'model', transcript: [], state: {
    filmBible: null, bibleAppliedAt: null, styleAnchorRevisionId: null,
    characters: [], locations: [], props: [], autoVoiceover: null
  }, planningSessionId: null, createdAt: '2026-08-27T00:00:00.000Z',
  updatedAt: '2026-08-27T00:00:00.000Z'
} as OnboardingSession)

describe('onboarding store project switches', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useOnboardingStore.getState().clear()
  })

  it('clears the prior project session as soon as another project begins loading', async () => {
    let resolve!: (value: { session: OnboardingSession }) => void
    ipc.getOnboarding.mockReturnValue(new Promise((done) => { resolve = done }))
    useOnboardingStore.setState({ projectId: 'project-a', session: session('project-a') })

    const loading = useOnboardingStore.getState().load('project-b')
    expect(useOnboardingStore.getState().session).toBeNull()
    resolve({ session: session('project-b') })
    await loading
  })

  it('drops a response that resolves after the store switched projects', async () => {
    let resolveA!: (value: { session: OnboardingSession }) => void
    ipc.getOnboarding
      .mockReturnValueOnce(new Promise((done) => { resolveA = done }))
      .mockResolvedValueOnce({ session: session('project-b') })

    const loadA = useOnboardingStore.getState().load('project-a')
    await useOnboardingStore.getState().load('project-b')
    resolveA({ session: session('project-a') })
    await loadA

    expect(useOnboardingStore.getState()).toMatchObject({
      projectId: 'project-b',
      session: expect.objectContaining({ projectId: 'project-b' })
    })
  })
})
