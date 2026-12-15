import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { CampaignState } from '@shared/ipc/schema/campaign'
import { emptyBrief } from '@shared/campaign/domain'
import { deliverable } from './lib/fixtures.test-helpers'

const mocks = vi.hoisted(() => ({ campaignOpen: vi.fn(), campaignState: vi.fn(), campaignRemoveAssets: vi.fn(), toast: vi.fn() }))
vi.mock('../../lib/ipc', () => ({
  ipc: { campaignOpen: mocks.campaignOpen, campaignState: mocks.campaignState, campaignRemoveAssets: mocks.campaignRemoveAssets }
}))
vi.mock('../../ui/kit', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  toast: mocks.toast
}))

import { useCampaignStore } from './campaignStore'
import { ScopeBar } from './chat/ScopeBar'
import { selectionScope } from './lib/scope-chips'

afterEach(cleanup)

function campaignState(
  ids: string[],
  stage: CampaignState['campaign']['stage'] = 'deliverables'
): CampaignState {
  return {
    projectId: 'p1',
    campaign: {
      id: 'c1',
      name: 'H3',
      stage,
      brand: 'fal',
      product: null,
      brief: emptyBrief(),
      briefRevision: 1,
      placementCatalogVersion: null
    },
    messages: [],
    concepts: [],
    deliverables: ids.map((id, i) =>
      deliverable({ id, label: `Tile ${id}`, kind: i === 2 ? 'video' : 'static' })
    ),
    approvals: [],
    changeSets: [],
    jobs: [],
    assets: [],
    sources: [],
    fonts: [],
    busy: null,
    issues: []
  }
}

describe('campaign store selection → scope', () => {
  beforeEach(async () => {
    vi.resetAllMocks()
    useCampaignStore.getState().close()
    mocks.campaignOpen.mockResolvedValue(campaignState(['a', 'b', 'c', 'd']))
    await useCampaignStore.getState().open('p1')
  })

  it('opens on the campaign stage', () => {
    expect(useCampaignStore.getState().activeStage).toBe('deliverables')
    expect(useCampaignStore.getState().state?.deliverables).toHaveLength(4)
  })

  it('removes campaign assets through IPC and replaces the state', async () => {
    const next = campaignState(['a'])
    mocks.campaignRemoveAssets.mockResolvedValue(next)
    expect(await useCampaignStore.getState().removeAssets([{ kind: 'asset', id: 'asset-1' }])).toBe(true)
    expect(mocks.campaignRemoveAssets).toHaveBeenCalledWith({ projectId: 'p1', items: [{ kind: 'asset', id: 'asset-1' }] })
    expect(useCampaignStore.getState().state).toEqual(next)
  })

  it('replace, toggle and range selection drive the chip label', () => {
    const { select } = useCampaignStore.getState()
    const order = ['a', 'b', 'c', 'd']
    const label = () =>
      selectionScope(
        useCampaignStore.getState().selection,
        useCampaignStore.getState().state!.deliverables
      ).label

    select('a')
    expect(label()).toBe('Tile a')
    select('c', 'range', order)
    expect(useCampaignStore.getState().selection).toEqual(['a', 'b', 'c'])
    expect(label()).toBe('3 selected')
    select('b', 'toggle')
    expect(useCampaignStore.getState().selection).toEqual(['a', 'c'])
    expect(label()).toBe('2 selected')
    select('d')
    expect(useCampaignStore.getState().selection).toEqual(['d'])
    expect(useCampaignStore.getState().focusedId).toBe('d')
  })

  it('drops selected ids that disappear after a refresh, keeping the array stable otherwise', async () => {
    useCampaignStore.getState().setSelection(['a', 'b'])
    const before = useCampaignStore.getState().selection
    mocks.campaignState.mockResolvedValueOnce(campaignState(['a', 'b', 'c', 'd']))
    await useCampaignStore.getState().refresh()
    expect(useCampaignStore.getState().selection).toBe(before)
    mocks.campaignState.mockResolvedValueOnce(campaignState(['a', 'c']))
    await useCampaignStore.getState().refresh()
    expect(useCampaignStore.getState().selection).toEqual(['a'])
  })

  it('ScopeBar shows the chip and clears the selection', () => {
    render(<ScopeBar />)
    expect(screen.getByText(/No tiles selected/)).toBeInTheDocument()
    act(() => useCampaignStore.getState().setSelection(['a', 'b', 'c']))
    expect(screen.getByText('3 selected')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    expect(useCampaignStore.getState().selection).toEqual([])
    expect(screen.getByText(/No tiles selected/)).toBeInTheDocument()
  })
})
