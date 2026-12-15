import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { FamilyWithEndpoints } from '@shared/catalog/types'
import type { ProjectSnapshot } from '@shared/domain/hierarchy'
import { EffectiveModelChip } from './EffectiveModelChip'

// vitest runs without globals, so RTL's auto-cleanup never registers itself
afterEach(cleanup)

const PROJECT = '00000000-0000-4000-8000-0000000000a0'
const ACT = '00000000-0000-4000-8000-0000000000a1'
const SCENE = '00000000-0000-4000-8000-0000000000b1'
const SLOT = '00000000-0000-4000-8000-0000000000c1'
const KLING = '00000000-0000-4000-8000-0000000000d1'
const SEEDANCE = '00000000-0000-4000-8000-0000000000d2'
const FLUX = '00000000-0000-4000-8000-0000000000d3'

const { store } = vi.hoisted(() => ({
  store: { snapshot: null as ProjectSnapshot | null, execute: vi.fn() }
}))

vi.mock('../project/projectStore', () => ({
  useProjectStore: (selector: (s: typeof store) => unknown) => selector(store)
}))

const FAMILIES = [
  { id: KLING, displayName: 'Kling 3', mediaType: 'video', enabled: true, favorite: false },
  { id: SEEDANCE, displayName: 'Seedance 2.5', mediaType: 'video', enabled: true, favorite: false },
  { id: FLUX, displayName: 'Flux', mediaType: 'image', enabled: true, favorite: false }
] as unknown as FamilyWithEndpoints[]

vi.mock('../../data', () => ({
  useModelFamilies: () => ({ data: FAMILIES, loading: false, error: null, refresh: async () => {} })
}))

const snapshot = {
  project: { id: PROJECT, name: 'Rabbit', defaultSettings: { videoModelFamilyId: SEEDANCE } },
  acts: [{ id: ACT, name: 'Act 2', defaultSettings: { videoModelFamilyId: KLING } }],
  scenes: [{ id: SCENE, actId: ACT, name: 'Rooftop', defaultSettings: {} }],
  clipSlots: [
    { id: SLOT, sceneId: SCENE, name: 'Clip 1', defaultSettings: { durationSeconds: 6 } }
  ]
} as unknown as ProjectSnapshot

beforeEach(() => {
  store.snapshot = snapshot
  store.execute.mockClear()
})

describe('EffectiveModelChip', () => {
  it('names the effective model and the level it comes from', () => {
    render(<EffectiveModelChip target={{ kind: 'slot', slotId: SLOT }} />)
    expect(screen.getByRole('button')).toHaveTextContent('Kling 3 · Act')
  })

  it('renders nothing when the target no longer exists', () => {
    const { container } = render(<EffectiveModelChip target={{ kind: 'slot', slotId: ACT }} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('opens the whole chain, closest level first, with the winner marked', () => {
    render(<EffectiveModelChip target={{ kind: 'slot', slotId: SLOT }} />)
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByRole('dialog')).toHaveTextContent('Effective: Kling 3 (from Act 2)')
    // Every level of the chain is editable, video and image alike.
    for (const label of ['clip', 'scene', 'act', 'project']) {
      expect(screen.getByLabelText(`${label} video model`)).toBeInTheDocument()
      expect(screen.getByLabelText(`${label} image model`)).toBeInTheDocument()
    }
    expect(screen.getByLabelText('act video model')).toHaveValue(KLING)
    expect(screen.getByLabelText('clip video model')).toHaveValue('')
  })

  it('offers each level the value it would inherit, named with its source', () => {
    render(<EffectiveModelChip target={{ kind: 'slot', slotId: SLOT }} />)
    fireEvent.click(screen.getByRole('button'))
    const clipOptions = screen.getByLabelText('clip video model').querySelectorAll('option')
    expect(clipOptions[0]).toHaveTextContent('Inherit — Kling 3 (from Act 2)')
    // Nothing above the project row to inherit from.
    const projectOptions = screen.getByLabelText('project video model').querySelectorAll('option')
    expect(projectOptions[0]).toHaveTextContent('None set')
    // Image families never appear in a video row.
    expect(screen.getByLabelText('act video model').querySelectorAll('option')).toHaveLength(3)
  })

  it('writes the picked level merged over its current defaults', () => {
    render(<EffectiveModelChip target={{ kind: 'slot', slotId: SLOT }} />)
    fireEvent.click(screen.getByRole('button'))
    fireEvent.change(screen.getByLabelText('clip video model'), { target: { value: SEEDANCE } })
    expect(store.execute).toHaveBeenCalledWith({
      forward: [
        {
          type: 'layer.setDefaults',
          ownerType: 'slot',
          ownerId: SLOT,
          // durationSeconds survives: setDefaults replaces the whole JSON.
          defaults: { durationSeconds: 6, videoModelFamilyId: SEEDANCE }
        }
      ],
      inverse: [
        {
          type: 'layer.setDefaults',
          ownerType: 'slot',
          ownerId: SLOT,
          defaults: { durationSeconds: 6 }
        }
      ]
    })
  })

  it('clears a level back to inherit', () => {
    render(<EffectiveModelChip target={{ kind: 'act', actId: ACT }} />)
    fireEvent.click(screen.getByRole('button'))
    fireEvent.click(screen.getByLabelText('Clear the act video model'))
    expect(store.execute.mock.calls[0]![0].forward[0].defaults).toEqual({
      videoModelFamilyId: null
    })
  })
})
