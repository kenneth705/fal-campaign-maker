import '@testing-library/jest-dom/vitest'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import type { SceneCard } from '@shared/domain/scene-card'
import type { StoryboardScene } from '@shared/domain/storyboard'
import { CoverageChip } from './CoverageChip'
import { useCoverageStore } from './coverageStore'

afterEach(() => {
  cleanup()
  useCoverageStore.setState({ projectId: null, cards: {}, busy: {}, openSceneId: null })
})

const AT = '2026-08-26T12:00:00.000Z'
const SCENE_ID = '00000000-0000-4000-8000-000000000901'
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

const scene = { id: SCENE_ID, title: 'Bar Interrogation', clips: [] } as unknown as StoryboardScene

function seedCard(card: SceneCard | null) {
  // Pre-seeding the card means ensureCard's effect never fetches — no window.falmm needed.
  useCoverageStore.setState({ projectId: uuid(1), cards: { [SCENE_ID]: card } })
}

function baseCard(over: Partial<SceneCard>): SceneCard {
  return {
    id: uuid(900),
    sceneId: SCENE_ID,
    status: 'draft',
    floorPlan: '',
    lineOfAction: '',
    fixedNotes: '',
    stateAxisLabel: '',
    modelId: 'anthropic/claude-opus-5',
    llmRawOutput: null,
    error: null,
    setups: [],
    ledger: [],
    createdAt: AT,
    updatedAt: AT,
    ...over
  }
}

describe('CoverageChip', () => {
  it('offers Plan coverage when no card exists', () => {
    seedCard(null)
    render(<CoverageChip scene={scene} />)
    expect(screen.getByRole('button', { name: /plan coverage/i })).toBeInTheDocument()
  })

  it('shows a live planning state', () => {
    seedCard(baseCard({ status: 'generating' }))
    render(<CoverageChip scene={scene} />)
    expect(screen.getByText(/planning coverage/i)).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('shows Card draft for an unapproved card', () => {
    seedCard(baseCard({ status: 'draft' }))
    render(<CoverageChip scene={scene} />)
    expect(screen.getByRole('button', { name: /card draft/i })).toBeInTheDocument()
  })

  it('shows Coverage failed for a failed plan', () => {
    seedCard(baseCard({ status: 'failed', error: 'boom' }))
    render(<CoverageChip scene={scene} />)
    expect(screen.getByRole('button', { name: /coverage failed/i })).toBeInTheDocument()
  })

  it('shows Covered when every referenced setup is approved', () => {
    const setupId = uuid(10)
    const rev = uuid(500)
    seedCard(
      baseCard({
        status: 'approved',
        setups: [
          {
            id: setupId,
            cardId: uuid(900),
            code: 'S1',
            name: 'Master',
            kind: 'master',
            framing: 'wide',
            eyeline: '',
            cropRect: null,
            stillPrompt: 'p',
            stillStatus: 'approved',
            stillJobId: null,
            stillAssetRevisionId: rev,
            approvedRevisionId: rev,
            stale: false,
            error: null,
            orderKey: 'a',
            attempts: [],
            createdAt: AT,
            updatedAt: AT
          }
        ],
        ledger: []
      })
    )
    render(<CoverageChip scene={scene} />)
    expect(screen.getByRole('button', { name: /covered/i })).toBeInTheDocument()
  })
})
