import { beforeEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ flush: vi.fn(), toast: vi.fn() }))
vi.mock('../features/editor/store/documentCoordinator', () => ({ flushAllDocuments: mocks.flush }))
vi.mock('../ui/kit', () => ({ toast: mocks.toast }))
import { useAppStore } from './store'

describe('navigation save barrier', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    useAppStore.setState({ screen: 'editor', project: null })
  })
  it('waits for durable edits before unmounting the editor', async () => {
    let finish!: () => void
    mocks.flush.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const navigation = useAppStore.getState().navigate('storyboard')
    expect(useAppStore.getState().screen).toBe('editor')
    finish()
    expect(await navigation).toBe(true)
    expect(useAppStore.getState().screen).toBe('storyboard')
  })
  it('keeps the current editor and explains a failed save', async () => {
    mocks.flush.mockRejectedValue(new Error('disk full'))
    expect(await useAppStore.getState().navigate('project')).toBe(false)
    expect(useAppStore.getState().screen).toBe('editor')
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ detail: 'disk full' }))
  })
  it('ignores an older navigation that finishes after a newer choice', async () => {
    let finish!: () => void
    mocks.flush
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve
          })
      )
      .mockResolvedValueOnce(undefined)
    const first = useAppStore.getState().navigate('storyboard')
    await useAppStore.getState().navigate('settings')
    finish()
    expect(await first).toBe(false)
    expect(useAppStore.getState().screen).toBe('settings')
  })
})

describe('campaign screens', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.flush.mockResolvedValue(undefined)
    useAppStore.setState({ screen: 'campaigns', project: null, campaignProjectId: null })
  })
  it('starts on the campaigns home', () => {
    expect(useAppStore.getInitialState().screen).toBe('campaigns')
  })
  it('opens and closes a campaign', async () => {
    expect(await useAppStore.getState().openCampaign('p1')).toBe(true)
    expect(useAppStore.getState()).toMatchObject({ screen: 'campaign', campaignProjectId: 'p1' })
    expect(await useAppStore.getState().closeCampaign()).toBe(true)
    expect(useAppStore.getState()).toMatchObject({ screen: 'campaigns', campaignProjectId: null })
  })
  it('leaves the editor through the save barrier before opening a campaign', async () => {
    useAppStore.setState({ screen: 'editor' })
    mocks.flush.mockRejectedValueOnce(new Error('disk full'))
    expect(await useAppStore.getState().openCampaign('p1')).toBe(false)
    expect(useAppStore.getState().screen).toBe('editor')
  })
})
