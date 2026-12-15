import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { waitFor } from '@testing-library/react'
import type { ClipQcEvent, ClipQcPreferences, ClipQcResult } from '@shared/domain/clip-qc'
import type { ImageJudgement } from '@shared/domain/image-judgement'

const mocks = vi.hoisted(() => ({
  ipc: { listClipQcResults: vi.fn(), getClipQcPreferences: vi.fn(), setClipQcPreferences: vi.fn() },
  toast: vi.fn()
}))
vi.mock('../../lib/ipc', () => ({ ipc: mocks.ipc }))
vi.mock('../../ui/kit', () => ({ toast: mocks.toast }))
vi.mock('../project/projectStore', () => ({
  useProjectStore: { getState: () => ({ snapshot: null }) }
}))
vi.mock('./coverageStore', () => ({
  useCoverageStore: { getState: () => ({ projectId: null, cards: {} }) }
}))
vi.mock('./storyboardStore', () => ({
  useStoryboardStore: {
    getState: () => ({
      projectId: 'project',
      draft: {
        acts: [
          { scenes: [{ clips: [{ id: 'clip', appliedSlotId: 'slot', title: 'The arrival' }] }] }
        ]
      }
    })
  }
}))

import {
  clipQcForSlot,
  clipQcForSetup,
  clipQcForStoryboardClip,
  clipQcForTake,
  clipQcLineageKey,
  clipQcPresentation,
  EMPTY_CLIP_QC_RESULTS,
  isClipQcAttention,
  latestClipQcResults,
  useClipQcStore
} from './clipQcStore'

const row = (over: Partial<ClipQcResult> = {}): ClipQcResult => ({
  id: 'result',
  lineageId: 'lineage',
  targetKind: 'take',
  clipSlotId: 'slot',
  takeId: 'take',
  storyboardClipId: null,
  setupId: null,
  candidateRevisionId: 'revision',
  frameRevisionIds: [],
  attempt: 0,
  status: 'judging',
  judgementId: null,
  critique: null,
  regenJobId: null,
  errorMessage: null,
  createdAt: '2026-09-04T10:00:00Z',
  updatedAt: '2026-09-04T10:00:00Z',
  ...over
})
const event = (over: Partial<ClipQcEvent> = {}): ClipQcEvent => ({
  projectId: 'project',
  lineageId: 'lineage',
  targetKind: 'take',
  clipSlotId: 'slot',
  takeId: 'take',
  attempt: 0,
  maxAttempts: 3,
  phase: 'judging',
  ...over
})
const preferences: ClipQcPreferences = {
  autoJudgeVideos: true,
  autoJudgeStills: true,
  autoRegen: true,
  maxRegens: 2
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
let receive: (value: ClipQcEvent) => void
let off: ReturnType<typeof vi.fn>
let onEvent: ReturnType<typeof vi.fn>
let cleanups: (() => void)[] = []
function subscribe() {
  const cleanup = useClipQcStore.getState().subscribe()
  cleanups.push(cleanup)
  return cleanup
}
beforeEach(() => {
  vi.clearAllMocks()
  mocks.ipc.listClipQcResults.mockReset().mockResolvedValue({ results: [] })
  mocks.ipc.getClipQcPreferences.mockReset().mockResolvedValue({ preferences })
  mocks.ipc.setClipQcPreferences.mockReset().mockResolvedValue({ preferences })
  useClipQcStore.setState({
    projectId: null,
    resultsByProject: {},
    prefsByProject: {},
    eventsByProject: {},
    error: null
  })
  useClipQcStore.getState().init('project')
  off = vi.fn()
  onEvent = vi.fn((handler) => {
    receive = handler
    return off
  })
  vi.stubGlobal('falmm', { onClipQcEvent: onEvent })
})
afterEach(() => {
  cleanups.forEach((cleanup) => cleanup())
  cleanups = []
  vi.unstubAllGlobals()
})

describe('latest Clip QC selection', () => {
  it('collapses retries before matching takes so an old regenerating row cannot survive', () => {
    const older = row({ status: 'regenerating' })
    const passed = row({ id: 'new', takeId: 'new-take', attempt: 1, status: 'passed' })
    const results = [older, passed]
    expect(latestClipQcResults(results)).toEqual([passed])
    expect(clipQcForSlot(results, 'slot')).toEqual([passed])
    expect(clipQcForTake(results, 'take')).toBe(EMPTY_CLIP_QC_RESULTS)
    expect(clipQcForTake(results, 'new-take')).toEqual([passed])
    expect(results).toEqual([older, passed])
  })
  it('breaks attempt ties by updatedAt and keeps distinct targets and lineages', () => {
    const passed = row({ status: 'passed', updatedAt: '2026-09-04T11:00:00Z' })
    const still = row({ targetKind: 'clip-still', storyboardClipId: 'clip' })
    const other = row({ lineageId: 'other' })
    expect(latestClipQcResults([passed, row(), still, other])).toEqual([passed, still, other])
    expect(clipQcForStoryboardClip([passed, still], 'clip')).toEqual([still])
  })
  it('matches setup-only retries after their originating clip IDs are absent', () => {
    const old = row({ targetKind: 'setup-still', setupId: 'setup', status: 'regenerating' })
    const latest = row({
      targetKind: 'setup-still',
      setupId: 'setup',
      clipSlotId: null,
      takeId: null,
      attempt: 1,
      status: 'needs-approval'
    })
    expect(clipQcForSetup([old, latest], 'setup')).toEqual([latest])
  })
  it('prioritizes attempt over update time', () => {
    const newer = row({ attempt: 1, status: 'passed' })
    expect(latestClipQcResults([newer, row({ updatedAt: '2026-09-04T12:00:00Z' })])).toEqual([
      newer
    ])
  })
  it('returns module-level empty fallbacks and stable populated selector snapshots', () => {
    const results = [row()]
    for (const select of [clipQcForSlot, clipQcForTake, clipQcForStoryboardClip, clipQcForSetup]) {
      expect(select(results, 'absent')).toBe(EMPTY_CLIP_QC_RESULTS)
      expect(select([], 'absent')).toBe(select([], 'absent'))
      expect(select(results, null)).toBe(EMPTY_CLIP_QC_RESULTS)
    }
    expect(clipQcForSlot(results, 'slot')).toBe(clipQcForSlot(results, 'slot'))
    expect(clipQcForTake(results, 'take')).toBe(clipQcForTake(results, 'take'))
  })
})

describe('QC chip presentation (components have no existing chip test harness)', () => {
  it.each([
    ['judging', 'QC…', 'text-neutral-300', true, false],
    ['regenerating', 'QC 1/3', 'text-amber-400', false, true],
    ['passed', 'QC ✓', 'text-emerald-400', false, false],
    ['failed', 'QC failed', 'text-red-400', false, false],
    ['exhausted', 'QC exhausted', 'text-red-400', false, false],
    ['regen-blocked', 'QC blocked', 'text-red-400', false, false],
    ['judge-error', 'QC error', 'text-red-400', false, false],
    ['needs-approval', 'review', 'text-amber-400', false, false]
  ] as const)('maps %s to the intended chip', (status, label, tone, pulse, spinning) => {
    expect(clipQcPresentation(row({ status }))).toMatchObject({ label, tone, pulse, spinning })
    expect(isClipQcAttention(status)).toBe(!['judging', 'regenerating', 'passed'].includes(status))
  })
  it('uses event attempt limits and persisted preference fallback', () => {
    const result = row({ status: 'regenerating', attempt: 1 })
    expect(clipQcPresentation(result, event({ attempt: 1, maxAttempts: 2 })).label).toBe('QC 2/2')
    expect(clipQcPresentation(result, undefined, { ...preferences, maxRegens: 1 }).label).toBe(
      'QC 2/2'
    )
  })
  it('shows matching judgement score/critique/issues but never another attempt’s judgement', () => {
    const judgement = {
      id: 'judge',
      score: 8,
      critique: 'Good continuity',
      issues: ['Minor framing']
    } as ImageJudgement
    const result = row({ status: 'passed', judgementId: 'judge' })
    expect(clipQcPresentation(result, event({ judgement }))).toMatchObject({
      label: 'QC 8',
      title: 'Good continuity\nMinor framing'
    })
    expect(clipQcPresentation({ ...result, attempt: 1 }, event({ judgement })).label).toBe('QC ✓')
    expect(clipQcPresentation(row({ errorMessage: 'Judge unavailable' })).title).toBe(
      'Judge unavailable'
    )
    expect(clipQcPresentation(row({ critique: 'Fix the eyeline' })).title).toBe('Fix the eyeline')
  })
})

describe('QC store events and preferences', () => {
  it('refetches authoritative results on events for the open project', async () => {
    const passed = row({ status: 'passed' })
    mocks.ipc.listClipQcResults.mockResolvedValue({ results: [passed] })
    subscribe()
    receive(event({ phase: 'passed' }))
    await waitFor(() =>
      expect(useClipQcStore.getState().resultsByProject.project).toEqual([passed])
    )
    expect(mocks.ipc.listClipQcResults).toHaveBeenCalledWith({ projectId: 'project' })
    expect(mocks.toast).not.toHaveBeenCalled()
    receive(event({ projectId: 'other' }))
    expect(mocks.ipc.listClipQcResults).toHaveBeenCalledTimes(1)
  })
  it('shares one subscription across board and editor, cleaning up only the last consumer', () => {
    const board = subscribe()
    const panel = subscribe()
    expect(onEvent).toHaveBeenCalledTimes(1)
    panel()
    expect(off).not.toHaveBeenCalled()
    board()
    expect(off).toHaveBeenCalledTimes(1)
    expect(useClipQcStore.getState().projectId).toBeNull()
  })
  it.each(['exhausted', 'regen-blocked', 'judge-error', 'needs-approval'] as const)(
    'toasts %s once with the clip title',
    async (phase) => {
      mocks.ipc.listClipQcResults.mockResolvedValue({ results: [row({ status: phase })] })
      subscribe()
      receive(event({ phase }))
      await waitFor(() => expect(mocks.toast).toHaveBeenCalledTimes(1))
      receive(event({ phase }))
      await waitFor(() => expect(mocks.ipc.listClipQcResults).toHaveBeenCalledTimes(2))
      expect(mocks.toast).toHaveBeenCalledTimes(1)
      expect(mocks.toast).toHaveBeenCalledWith(
        expect.objectContaining({
          title: expect.stringContaining('The arrival'),
          tone: phase === 'needs-approval' ? 'warning' : 'error'
        })
      )
    }
  )
  it('does not replay cached terminal toasts when reopening the board', async () => {
    mocks.ipc.listClipQcResults.mockResolvedValue({ results: [row({ status: 'exhausted' })] })
    const close = subscribe()
    receive(event({ phase: 'exhausted' }))
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledTimes(1))
    close()
    useClipQcStore.getState().init('project')
    subscribe()
    await useClipQcStore.getState().fetchResults()
    expect(mocks.toast).toHaveBeenCalledTimes(1)
  })
  it('does not toast a superseded terminal event', async () => {
    mocks.ipc.listClipQcResults.mockResolvedValue({
      results: [row({ status: 'exhausted' }), row({ attempt: 1, status: 'passed' })]
    })
    subscribe()
    receive(event({ phase: 'exhausted' }))
    await waitFor(() => expect(useClipQcStore.getState().resultsByProject.project).toHaveLength(2))
    expect(mocks.toast).not.toHaveBeenCalled()
  })
  it('retains a judgement when the final duplicate event omits it', async () => {
    subscribe()
    const judgement = { id: 'judge', score: 8 } as ImageJudgement
    receive(event({ phase: 'passed', judgement }))
    receive(event({ phase: 'passed' }))
    expect(
      useClipQcStore.getState().eventsByProject.project?.[clipQcLineageKey(event())]?.judgement
    ).toEqual(judgement)
  })
  it('reconciles concurrent terminal events even if a newer read supersedes the first', async () => {
    const first = deferred<{ results: ClipQcResult[] }>()
    const second = deferred<{ results: ClipQcResult[] }>()
    mocks.ipc.listClipQcResults
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    subscribe()
    receive(event({ phase: 'exhausted' }))
    receive(event({ lineageId: 'second', phase: 'judge-error' }))
    first.resolve({ results: [row({ status: 'exhausted' })] })
    second.resolve({
      results: [row({ status: 'exhausted' }), row({ lineageId: 'second', status: 'judge-error' })]
    })
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledTimes(2))
  })
  it('drops stale result responses, including an A → B → A project switch', async () => {
    const pending = deferred<{ results: ClipQcResult[] }>()
    mocks.ipc.listClipQcResults.mockReturnValue(pending.promise)
    const fetch = useClipQcStore.getState().fetchResults()
    useClipQcStore.getState().init('other')
    useClipQcStore.getState().init('project')
    pending.resolve({ results: [row()] })
    await fetch
    expect(useClipQcStore.getState().resultsByProject).toEqual({})
  })
  it('does not overwrite a newer snapshot with an earlier overlapping read', async () => {
    const pending = deferred<{ results: ClipQcResult[] }>()
    mocks.ipc.listClipQcResults
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ results: [row({ status: 'passed' })] })
    const earlier = useClipQcStore.getState().fetchResults()
    await useClipQcStore.getState().fetchResults()
    pending.resolve({ results: [row({ status: 'regenerating' })] })
    await earlier
    expect(useClipQcStore.getState().resultsByProject.project?.[0]?.status).toBe('passed')
  })
  it('keeps fetch failures explicit without erasing the last known results', async () => {
    useClipQcStore.setState({ resultsByProject: { project: [row()] } })
    mocks.ipc.listClipQcResults.mockRejectedValue(new Error('Project closed'))
    await useClipQcStore.getState().fetchResults()
    expect(useClipQcStore.getState().error).toBe('Project closed')
    expect(useClipQcStore.getState().resultsByProject.project).toEqual([row()])
  })
  it('fetches and saves preference patches through IPC', async () => {
    await useClipQcStore.getState().fetchPreferences()
    expect(mocks.ipc.getClipQcPreferences).toHaveBeenCalledWith({ projectId: 'project' })
    expect(useClipQcStore.getState().prefsByProject.project).toEqual(preferences)
    mocks.ipc.setClipQcPreferences.mockResolvedValue({
      preferences: { ...preferences, autoRegen: false }
    })
    await useClipQcStore.getState().setPreferences({ autoRegen: false })
    expect(mocks.ipc.setClipQcPreferences).toHaveBeenCalledWith({
      projectId: 'project',
      preferences: { autoRegen: false }
    })
    expect(useClipQcStore.getState().prefsByProject.project?.autoRegen).toBe(false)
  })
  it('drops preferences loaded before a newer save and after a project switch', async () => {
    const pending = deferred<{ preferences: ClipQcPreferences }>()
    mocks.ipc.getClipQcPreferences.mockReturnValue(pending.promise)
    const fetch = useClipQcStore.getState().fetchPreferences()
    mocks.ipc.setClipQcPreferences.mockResolvedValue({
      preferences: { ...preferences, maxRegens: 0 }
    })
    await useClipQcStore.getState().setPreferences({ maxRegens: 0 })
    pending.resolve({ preferences })
    await fetch
    expect(useClipQcStore.getState().prefsByProject.project?.maxRegens).toBe(0)
    const switched = deferred<{ preferences: ClipQcPreferences }>()
    mocks.ipc.setClipQcPreferences.mockReturnValue(switched.promise)
    const save = useClipQcStore.getState().setPreferences({ maxRegens: 1 })
    useClipQcStore.getState().init('other')
    switched.resolve({ preferences: { ...preferences, maxRegens: 1 } })
    await save
    expect(useClipQcStore.getState().prefsByProject.project?.maxRegens).toBe(0)
  })
})
