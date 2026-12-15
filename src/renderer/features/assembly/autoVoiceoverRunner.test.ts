import { beforeEach, describe, expect, it, vi } from 'vitest'
import { narrationPlacementEvidence } from '@shared/editor/narration-placements'
import { audio, doc } from '@shared/editor/test-fixtures'

const mocks = vi.hoisted(() => ({
  ipc: {
    consumeOnboardingAutoVoiceover: vi.fn(),
    getProjectSnapshot: vi.fn(),
    getStoryboard: vi.fn(),
    draftActNarration: vi.fn(),
    getSpeechPreferences: vi.fn(),
    setSpeechPreferences: vi.fn()
  },
  getProjectPref: vi.fn(),
  toast: vi.fn(),
  monologueStart: vi.fn(),
  narrationStart: vi.fn(),
  placePending: vi.fn(),
  narrationRuns: {} as Record<string, { phase: string }>,
  waitForNarrationRun: vi.fn(),
  loadSpeechOptions: vi.fn(),
  listNarrationPlacements: vi.fn()
}))

vi.mock('./insertVoiceover', () => ({ listNarrationPlacements: mocks.listNarrationPlacements }))
vi.mock('../../lib/ipc', () => ({ ipc: mocks.ipc }))
vi.mock('../../lib/prefs', () => ({ getProjectPref: mocks.getProjectPref }))
vi.mock('../../ui/kit', () => ({ toast: mocks.toast }))
vi.mock('../storyboard/monologueStore', () => ({
  useMonologueStore: { getState: () => ({ start: mocks.monologueStart }) }
}))
vi.mock('../storyboard/narrationStore', () => ({
  narrationRunKey: (projectId: string, actId: string) => `${projectId}:${actId}`,
  useNarrationStore: {
    getState: () => ({
      start: mocks.narrationStart,
      placePending: mocks.placePending,
      runs: mocks.narrationRuns
    })
  },
  waitForNarrationRun: mocks.waitForNarrationRun
}))
vi.mock('../storyboard/useSpeechOptions', () => ({
  loadSpeechOptions: mocks.loadSpeechOptions
}))

import { runAutoVoiceoverAfterSync } from './autoVoiceoverRunner'

const PROJECT_ID = '00000000-0000-4000-8000-000000000001'
const ACT_1 = '00000000-0000-4000-8000-000000000011'
const ACT_2 = '00000000-0000-4000-8000-000000000012'
const ACT_3 = '00000000-0000-4000-8000-000000000013'
const CLIP_1 = '00000000-0000-4000-8000-000000000021'
const CLIP_2 = '00000000-0000-4000-8000-000000000022'
const FAMILY_ID = '00000000-0000-4000-8000-000000000031'
const VOICE_ID = '00000000-0000-4000-8000-000000000041'

describe('runAutoVoiceoverAfterSync', () => {
  it('recovers saved audio needing speech-overlap review without regenerating or claiming placement', async () => {
    mocks.ipc.consumeOnboardingAutoVoiceover.mockResolvedValue({
      narration: true,
      monologue: false
    })
    mocks.ipc.getProjectSnapshot.mockResolvedValue({
      snapshot: { acts: [{ id: ACT_1, name: 'One', orderKey: 'a' }] }
    })
    mocks.ipc.getStoryboard.mockResolvedValue({ draft: null })
    mocks.loadSpeechOptions.mockResolvedValue({ voices: [], options: [] })
    mocks.placePending.mockImplementation(async () => {
      mocks.narrationRuns[`${PROJECT_ID}:${ACT_1}`] = { phase: 'pending' }
      return 0
    })
    await runAutoVoiceoverAfterSync(PROJECT_ID)
    expect(mocks.narrationStart).not.toHaveBeenCalled()
    expect(mocks.ipc.draftActNarration).not.toHaveBeenCalled()
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Narration needs placement review',
        detail: expect.stringContaining('1 saved recordings remain pending')
      })
    )
    expect(mocks.ipc.consumeOnboardingAutoVoiceover).toHaveBeenLastCalledWith({
      projectId: PROJECT_ID,
      acknowledge: { monologue: false, narration: true }
    })
  })
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.listNarrationPlacements.mockResolvedValue(new Set())
    mocks.placePending.mockResolvedValue(0)
    mocks.narrationRuns = {}
    mocks.ipc.getSpeechPreferences.mockResolvedValue({
      preferences: {
        monologueFamilyId: FAMILY_ID,
        monologueFallback: null,
        narrationFamilyId: null,
        narrator: null
      }
    })
    mocks.ipc.setSpeechPreferences.mockResolvedValue({})
    mocks.getProjectPref.mockImplementation((name: string) =>
      name === 'monologueFamily' ? FAMILY_ID : ''
    )
  })

  it('returns silently when there is no intent to consume', async () => {
    mocks.ipc.consumeOnboardingAutoVoiceover.mockResolvedValue({
      narration: false,
      monologue: false
    })

    await runAutoVoiceoverAfterSync(PROJECT_ID)

    expect(mocks.ipc.getProjectSnapshot).not.toHaveBeenCalled()
    expect(mocks.monologueStart).not.toHaveBeenCalled()
    expect(mocks.narrationStart).not.toHaveBeenCalled()
    expect(mocks.toast).not.toHaveBeenCalled()
  })

  it('runs both store paths, reports skips, and continues after an act draft fails', async () => {
    mocks.ipc.consumeOnboardingAutoVoiceover.mockResolvedValue({
      narration: true,
      monologue: true
    })
    mocks.ipc.getProjectSnapshot.mockResolvedValue({
      snapshot: {
        acts: [
          { id: ACT_3, name: 'Act Three', orderKey: 'c' },
          { id: ACT_1, name: 'Act One', orderKey: 'a' },
          { id: ACT_2, name: 'Act Two', orderKey: 'b' }
        ]
      }
    })
    mocks.ipc.getStoryboard.mockResolvedValue({
      draft: {
        acts: [
          {
            scenes: [
              {
                clips: [
                  { id: CLIP_1, monologue: 'MARA: Keep flying.' },
                  { id: CLIP_2, monologue: 'MARA: The signal is gone.' }
                ]
              }
            ]
          }
        ]
      }
    })
    mocks.monologueStart.mockResolvedValue({
      submitted: 0,
      skipped: [
        { clipId: CLIP_1, reason: 'No resolvable voice for MARA' },
        { clipId: CLIP_2, reason: 'Clip is not applied to a slot' }
      ]
    })
    mocks.loadSpeechOptions.mockResolvedValue({
      voices: [
        {
          voice: { id: VOICE_ID, name: 'Narrator', activeRevisionId: 'r' },
          revisions: [{ id: 'r', previewAssetId: 'sample', sourceAudioRevisionIds: [] }]
        }
      ],
      options: [{ family: { id: FAMILY_ID }, sample: true, presets: [] }]
    })
    mocks.ipc.draftActNarration.mockImplementation(({ actId }: { actId: string }) =>
      actId === ACT_2
        ? Promise.reject(new Error('draft exploded'))
        : Promise.resolve({ narration: `Narration for ${actId}` })
    )
    mocks.narrationStart.mockResolvedValue(undefined)
    mocks.waitForNarrationRun.mockImplementation((_projectId: string, actId: string) =>
      Promise.resolve(actId === ACT_3 ? 'failed' : 'placed')
    )

    await runAutoVoiceoverAfterSync(PROJECT_ID)

    expect(mocks.monologueStart).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      clipIds: [CLIP_1, CLIP_2],
      familyId: FAMILY_ID
    })
    expect(mocks.ipc.draftActNarration.mock.calls.map(([input]) => input.actId)).toEqual([
      ACT_1,
      ACT_2,
      ACT_3
    ])
    expect(mocks.narrationStart).toHaveBeenCalledTimes(2)
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '2 inner-voice clips skipped',
        detail: expect.stringContaining('No resolvable voice for MARA')
      })
    )
    expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Act Two: automatic narration failed' })
    )
    expect(mocks.toast).toHaveBeenCalledWith({
      title: 'Automatic narration finished',
      detail: '1 placed · 2 failed',
      tone: 'warning'
    })
  })
  it('preserves manual unkeyed act narration during an automatic partial retry', async () => {
    mocks.ipc.consumeOnboardingAutoVoiceover.mockResolvedValue({
      narration: true,
      monologue: false
    })
    mocks.ipc.getProjectSnapshot.mockResolvedValue({
      snapshot: {
        acts: [
          { id: ACT_1, name: 'One', orderKey: 'a' },
          { id: ACT_2, name: 'Two', orderKey: 'b' }
        ]
      }
    })
    mocks.ipc.getStoryboard.mockResolvedValue({ draft: null })
    mocks.listNarrationPlacements.mockResolvedValue(
      narrationPlacementEvidence(
        doc({
          tracks: [
            {
              id: 'vo',
              type: 'audio',
              name: 'VO',
              assemblyManaged: false,
              muted: false,
              locked: false
            }
          ],
          markers: [
            { id: 'one', kind: 'act', refId: ACT_1, name: 'One', time: 0 },
            { id: 'two', kind: 'act', refId: ACT_2, name: 'Two', time: 10 }
          ],
          clips: [audio({ id: 'manual', trackId: 'vo', timelineStart: 2 })]
        })
      ).occupiedActIds
    )
    mocks.loadSpeechOptions.mockResolvedValue({
      voices: [],
      options: [{ family: { id: FAMILY_ID }, sample: false, presets: ['Rachel'] }]
    })
    mocks.ipc.getSpeechPreferences.mockResolvedValue({
      preferences: {
        monologueFamilyId: FAMILY_ID,
        narrationFamilyId: FAMILY_ID,
        narrator: 'preset:Rachel'
      }
    })
    mocks.ipc.draftActNarration.mockResolvedValue({ narration: 'Only remaining act' })
    mocks.narrationStart.mockResolvedValue(undefined)
    mocks.waitForNarrationRun.mockResolvedValue('placed')
    await runAutoVoiceoverAfterSync(PROJECT_ID)
    expect(mocks.ipc.draftActNarration).toHaveBeenCalledTimes(1)
    expect(mocks.ipc.draftActNarration).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      actId: ACT_2
    })
    expect(mocks.narrationStart).toHaveBeenCalledWith(
      expect.objectContaining({ preserveExisting: true, avoidSpeechOverlap: true })
    )
  })
})
