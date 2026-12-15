import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { OnboardingProposal, OnboardingSession } from '@shared/domain/onboarding'

const ipc = vi.hoisted(() => ({
  getOnboarding: vi.fn(),
  onboardingCommand: vi.fn(),
  proposeOnboardingEntities: vi.fn(),
  listMissingCharacterSheets: vi.fn()
}))

vi.mock('../../lib/ipc', () => ({ ipc }))

import { useOnboardingStore } from './onboardingStore'
import { SheetStage } from './SheetStage'

const PROJECT_ID = '00000000-0000-4000-8000-000000000001'
const SESSION_ID = '00000000-0000-4000-8000-000000000002'
const NOW = '2026-09-01T12:00:00.000Z'

function proposal(overrides?: Partial<OnboardingProposal>): OnboardingProposal {
  return {
    key: 'locket',
    name: 'The brass locket',
    description: 'Tarnished, rabbit-sized, warm to the touch.',
    status: 'proposed',
    speaks: false,
    voiceProfile: null,
    coverageLabels: [],
    entityId: null,
    sheetBuild: null,
    sheet: { viewId: null, imageStatus: 'none', approvedRevisionId: null, attempts: [] },
    coverageViews: [],
    ...overrides
  }
}

function session(props: OnboardingProposal[]): OnboardingSession {
  return {
    id: SESSION_ID,
    projectId: PROJECT_ID,
    status: 'active',
    stage: 'props',
    story: 'A rabbit guards a locket.',
    modelId: 'anthropic/claude-opus-5',
    transcript: [],
    state: {
      autoVoiceover: null,
      filmBible: null,
      bibleAppliedAt: null,
      characters: [],
      locations: [],
      props
    },
    planningSessionId: null,
    createdAt: NOW,
    updatedAt: NOW
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  ipc.listMissingCharacterSheets.mockResolvedValue({ candidates: [], skipped: [] })
  window.localStorage?.clear()
  useOnboardingStore.setState({
    projectId: PROJECT_ID,
    session: session([]),
    loaded: true,
    error: null
  })
})

afterEach(() => {
  cleanup()
  useOnboardingStore.getState().clear()
})

describe('SheetStage (props)', () => {
  it('renders the props copy with an empty state and no voice affordances', () => {
    render(<SheetStage projectId={PROJECT_ID} kind="props" />)
    expect(screen.getByRole('heading', { name: 'Props' })).toBeInTheDocument()
    expect(screen.getByText('No objects yet.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Propose objects from story/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /New object/ })).toBeInTheDocument()
    // Props advance to the Script stage — the rail order's last hop.
    expect(screen.getByRole('button', { name: /Continue to Script/ })).toBeInTheDocument()
    expect(screen.queryByText('speaks')).not.toBeInTheDocument()
  })

  it('collects a required description and submits a valid manual proposal', async () => {
    ipc.onboardingCommand.mockResolvedValue({ session: session([proposal()]) })
    render(<SheetStage projectId={PROJECT_ID} kind="props" />)
    fireEvent.click(screen.getByRole('button', { name: /New object/ }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: 'Locket' } })
    expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled()
    fireEvent.change(screen.getByRole('textbox', { name: 'Visual description' }), {
      target: { value: 'An oval brass locket.' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() =>
      expect(ipc.onboardingCommand).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        sessionId: SESSION_ID,
        command: {
          type: 'proposal.add',
          kind: 'props',
          name: 'Locket',
          description: 'An oval brass locket.'
        }
      })
    )
  })

  it('renders a prop proposal card without character-only controls', () => {
    useOnboardingStore.setState({ session: session([proposal()]) })
    render(<SheetStage projectId={PROJECT_ID} kind="props" />)
    expect(screen.getByRole('textbox', { name: 'Object name' })).toHaveValue('The brass locket')
    // Character-only affordances stay off prop cards.
    expect(screen.queryByText('speaks')).not.toBeInTheDocument()
    expect(screen.queryByTitle(/Timeline color/)).not.toBeInTheDocument()
  })

  it('locations now continue to Props, not Script', () => {
    useOnboardingStore.setState({
      session: { ...session([]), stage: 'locations' }
    })
    render(<SheetStage projectId={PROJECT_ID} kind="locations" />)
    expect(screen.getByRole('button', { name: /Continue to Props/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Continue to Script/ })).not.toBeInTheDocument()
  })
})

describe('SheetStage (characters)', () => {
  it('shows the missing-sheet count and names skipped characters in the confirmation', async () => {
    const buildCharacterSheet = vi.fn().mockResolvedValue(true)
    ipc.listMissingCharacterSheets.mockResolvedValue({
      candidates: [{ entityId: '00000000-0000-4000-8000-000000000010', name: 'Mara' }],
      skipped: [
        {
          entityId: '00000000-0000-4000-8000-000000000011',
          name: 'Ivo',
          reasons: ['no-description', 'no-portrait']
        }
      ]
    })
    useOnboardingStore.setState({
      buildCharacterSheet,
      session: {
        ...session([]),
        stage: 'characters',
        state: { ...session([]).state, characters: [] }
      }
    })

    render(<SheetStage projectId={PROJECT_ID} kind="characters" />)
    const button = await screen.findByRole('button', { name: 'Build missing sheets (1)' })
    fireEvent.click(button)

    expect(screen.getByText('Mara')).toBeInTheDocument()
    expect(screen.getByText(/Ivo — no description, no approved portrait/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Build 1' }))
    await waitFor(() =>
      expect(buildCharacterSheet).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000010', {
        sheetType: 'production'
      })
    )
    await waitFor(() =>
      expect(ipc.listMissingCharacterSheets).toHaveBeenCalledWith({ projectId: PROJECT_ID })
    )
  })
})
