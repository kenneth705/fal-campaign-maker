import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import { VoiceCastingPlanCards, type VoiceCastingPlanEntry } from './VoiceCastingPlanCards'

vi.mock('../../lib/ipc', () => ({
  ipc: {
    applyVoiceCasting: vi.fn(async (input) =>
      input.choice === 'existing'
        ? { voiceId: input.voiceId, jobId: null }
        : { voiceId: 'voice-new', jobId: 'job-1' }
    )
  }
}))

import { ipc } from '../../lib/ipc'

afterEach(cleanup)
beforeEach(() => vi.clearAllMocks())

const PROJECT = '11111111-1111-4111-8111-111111111111'

const existingEntry: VoiceCastingPlanEntry = {
  characterId: 'char-1',
  characterName: 'Marta',
  choice: 'existing',
  voiceId: 'voice-1',
  voiceName: 'Weary Alto',
  rationale: 'A deep, weary alto fits the widowed innkeeper.'
}

const designEntry: VoiceCastingPlanEntry = {
  characterId: 'char-2',
  characterName: 'Rook',
  choice: 'design',
  designPrompt: 'Low gravelly male voice, middle-aged, tired detective energy',
  rationale: 'No project voice matches a gravelly detective.'
}

const designFamily = {
  id: 'fam-1',
  displayName: 'MiniMax Voice',
  enabled: true,
  endpoints: [{ capability: 'voice-design', status: 'active' }]
} as unknown as FamilyWithEndpoints

describe('VoiceCastingPlanCards', () => {
  it('applies an existing pick through the durable main transaction and reports it', async () => {
    const onApplied = vi.fn()
    render(
      <VoiceCastingPlanCards
        projectId={PROJECT}
        plan={[existingEntry]}
        skipped={[]}
        designFamilies={[]}
        onApplied={onApplied}
      />
    )
    expect(screen.getByText(existingEntry.rationale)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
    await waitFor(() => expect(onApplied).toHaveBeenCalledWith(existingEntry, 'voice-1'))
    expect(ipc.applyVoiceCasting).toHaveBeenCalledWith({
      projectId: PROJECT,
      voiceId: 'voice-1',
      characterId: 'char-1',
      choice: 'existing',
      rationale: existingEntry.rationale
    })
  })

  it('requests design and assignment as one durable operation', async () => {
    const onApplied = vi.fn()
    render(
      <VoiceCastingPlanCards
        projectId={PROJECT}
        plan={[designEntry]}
        skipped={[]}
        designFamilies={[designFamily]}
        onApplied={onApplied}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
    await waitFor(() => expect(onApplied).toHaveBeenCalledWith(designEntry, 'voice-new'))
    expect(ipc.applyVoiceCasting).toHaveBeenCalledWith({
      projectId: PROJECT,
      characterId: 'char-2',
      choice: 'design',
      familyId: 'fam-1',
      designPrompt: designEntry.designPrompt,
      rationale: designEntry.rationale
    })
  })

  it('disables design Accept and warns when no voice-design family is enabled', () => {
    render(
      <VoiceCastingPlanCards
        projectId={PROJECT}
        plan={[designEntry]}
        skipped={[]}
        designFamilies={[]}
        onApplied={vi.fn()}
      />
    )
    expect(screen.getByText(/needs a voice-design model/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Accept' }) as HTMLButtonElement).disabled).toBe(
      true
    )
  })

  it('hides overridden cards and renders skipped rows loud', () => {
    render(
      <VoiceCastingPlanCards
        projectId={PROJECT}
        plan={[existingEntry]}
        skipped={[{ characterName: 'Bartender', reason: 'already has a voice' }]}
        designFamilies={[]}
        hiddenIds={new Set(['char-1'])}
        onApplied={vi.fn()}
      />
    )
    expect(screen.queryByText(existingEntry.rationale)).toBeNull()
    expect(screen.getByText(/Bartender — already has a voice/)).toBeTruthy()
  })
})
