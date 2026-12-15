import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { OnboardingSession } from '@shared/domain/onboarding'

const ipc = vi.hoisted(() => ({
  listModelFamilies: vi.fn(),
  onboardingCommand: vi.fn(),
  finishOnboardingInterview: vi.fn(),
  applyOnboardingFilmBible: vi.fn(),
  getOnboarding: vi.fn()
}))

vi.mock('../../lib/ipc', () => ({ ipc }))

import { useProjectStore } from '../project/projectStore'
import { useOnboardingStore } from './onboardingStore'
import { FilmBiblePanel } from './FilmBiblePanel'

const PROJECT_ID = '00000000-0000-4000-8000-000000000001'
const SESSION_ID = '00000000-0000-4000-8000-000000000002'
const NOW = '2026-08-26T12:00:00.000Z'

function session(overrides?: Partial<OnboardingSession>): OnboardingSession {
  return {
    id: SESSION_ID,
    projectId: PROJECT_ID,
    status: 'active',
    stage: 'interview',
    story: 'A rabbit wakes in a bar.',
    modelId: 'anthropic/claude-opus-5',
    transcript: [
      { role: 'assistant', text: 'Tell me more.', at: NOW, stage: 'interview' },
      { role: 'user', text: 'Neo-noir.', at: NOW, stage: 'interview' }
    ],
    state: {
      autoVoiceover: null,
      filmBible: {
        genre: 'neo-noir',
        audience: 'adults',
        tone: 'melancholy',
        visualStyle: 'hand-painted rabbit-punk',
        themes: ['isolation', 'memory'],
        styleKeywords: ['orange accents'],
        aspectRatio: '16:9',
        targetDurationSeconds: 90,
        suggestedVideoModel: null,
        suggestedImageModel: null,
        videoFamilyId: null,
        imageFamilyId: null,
        significantObjects: [],
        notes: ''
      },
      bibleAppliedAt: null,
      characters: [],
      locations: [],
      props: []
    },
    planningSessionId: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  window.localStorage?.clear()
  ipc.listModelFamilies.mockResolvedValue({ families: [] })
  useOnboardingStore.setState({
    projectId: PROJECT_ID,
    session: session(),
    loaded: true,
    editedBibleKeys: [],
    error: null
  })
  useProjectStore.setState({
    snapshot: {
      project: { id: PROJECT_ID, defaultSettings: {} }
    } as never
  })
})

afterEach(() => {
  cleanup()
  useOnboardingStore.getState().clear()
})

describe('FilmBiblePanel', () => {
  it('renders bible fields with their landed values', () => {
    render(<FilmBiblePanel projectId={PROJECT_ID} />)
    expect(screen.getByText('neo-noir')).toBeInTheDocument()
    expect(screen.getByText('hand-painted rabbit-punk')).toBeInTheDocument()
    expect(screen.getByText('isolation')).toBeInTheDocument()
  })

  it('commits a click-to-edit field on blur via bible.update and marks it yours', async () => {
    ipc.onboardingCommand.mockResolvedValue({
      session: session({
        state: { ...session().state, filmBible: { ...session().state.filmBible!, genre: 'western' } }
      })
    })
    render(<FilmBiblePanel projectId={PROJECT_ID} />)

    fireEvent.click(screen.getByRole('button', { name: 'Edit Genre' }))
    const input = screen.getByRole('textbox', { name: 'Edit Genre' })
    fireEvent.change(input, { target: { value: 'western' } })
    fireEvent.blur(input)

    await waitFor(() =>
      expect(ipc.onboardingCommand).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        sessionId: SESSION_ID,
        command: { type: 'bible.update', patch: { genre: 'western' } }
      })
    )
    expect(useOnboardingStore.getState().editedBibleKeys).toContain('genre')
    await screen.findByText('yours')
  })

  it('does not send a command when the value is unchanged', () => {
    render(<FilmBiblePanel projectId={PROJECT_ID} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit Tone' }))
    fireEvent.blur(screen.getByRole('textbox', { name: 'Edit Tone' }))
    expect(ipc.onboardingCommand).not.toHaveBeenCalled()
  })

  it('lists significant objects with owner and description', () => {
    const base = session()
    useOnboardingStore.setState({
      session: session({
        state: {
          ...base.state,
          filmBible: {
            ...base.state.filmBible!,
            significantObjects: [
              { name: 'The brass locket', description: 'Tarnished, rabbit-sized.', ownerName: 'Mara' },
              { name: 'The ledger', description: 'Water-stained pages.' }
            ]
          }
        }
      })
    })
    render(<FilmBiblePanel projectId={PROJECT_ID} />)
    expect(screen.getByText('Significant objects')).toBeInTheDocument()
    expect(screen.getByText('The brass locket')).toBeInTheDocument()
    expect(screen.getByText('· Mara’s')).toBeInTheDocument()
    expect(screen.getByText('Water-stained pages.')).toBeInTheDocument()
  })

  it('omits the significant-objects section when the bible has none', () => {
    render(<FilmBiblePanel projectId={PROJECT_ID} />)
    expect(screen.queryByText('Significant objects')).not.toBeInTheDocument()
  })

  it('dismissing a theme chip patches the themes list', async () => {
    ipc.onboardingCommand.mockResolvedValue({ session: session() })
    render(<FilmBiblePanel projectId={PROJECT_ID} />)

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss theme: isolation' }))
    await waitFor(() =>
      expect(ipc.onboardingCommand).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        sessionId: SESSION_ID,
        command: { type: 'bible.update', patch: { themes: ['memory'] } }
      })
    )
  })

  it('offers the wrap-up action while no bible exists, and Continue once it does', () => {
    useOnboardingStore.setState({
      session: session({ state: { ...session().state, filmBible: null } })
    })
    render(<FilmBiblePanel projectId={PROJECT_ID} />)
    expect(screen.getByRole('button', { name: /draft my film bible/i })).toBeInTheDocument()

    cleanup()
    useOnboardingStore.setState({ session: session() })
    render(<FilmBiblePanel projectId={PROJECT_ID} />)
    expect(screen.getByRole('button', { name: /Continue to Cast/ })).toBeInTheDocument()
  })
})
