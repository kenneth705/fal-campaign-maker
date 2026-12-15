import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClipQcResult } from '@shared/domain/clip-qc'
import type { ProductionOperation } from '@shared/domain/production-operations'
import { audio, doc, video } from '@shared/editor/test-fixtures'
import { ipc } from '../../lib/ipc'
import {
  loadProductionReadiness,
  productionReadiness,
  type ReadinessData
} from './productionReadiness'

afterEach(() => vi.restoreAllMocks())

const character = {
  entity: { id: 'char', name: 'Mara', defaultViewId: 'portrait' },
  views: [
    { id: 'portrait', label: 'Portrait', activeRevisionId: 'portrait-rev' },
    { id: 'sheet', label: 'Character sheet', activeRevisionId: 'sheet-rev' }
  ]
}
const clip = {
  id: 'clip',
  title: 'Shot',
  appliedSlotId: 'slot',
  entityTags: [{ entityType: 'character', entityId: 'char', name: 'Mara' }],
  monologue: 'Mara: I remember.',
  dialogue: null,
  imageAssetRevisionId: 'still',
  confirmedImageRevisionId: 'still'
}
function fixture(overrides: Partial<ReadinessData> = {}): ReadinessData {
  return {
    snapshot: {
      acts: [{ id: 'act' }],
      clipSlots: [
        {
          id: 'slot',
          activeAssetRevisionId: 'current-video',
          activeVideoTakeId: 'take',
          confirmedVideoTakeId: 'take'
        }
      ]
    },
    draft: { acts: [{ scenes: [{ id: 'scene', clips: [clip] }] }] },
    onboarding: null,
    characters: [character],
    voiceSamples: [],
    speechPreferences: {
      narrationFamilyId: null,
      narrator: null,
      monologueFamilyId: null,
      monologueFallback: null
    },
    judgements: [],
    clipQcResults: [],
    operations: [],
    cards: [],
    film: null,
    narrationJobs: [],
    monologueJobs: [],
    ...overrides
  } as ReadinessData
}
function operation(
  kind: string,
  result: Record<string, unknown>,
  input: Record<string, unknown> = {}
): ProductionOperation {
  return {
    id: kind,
    projectId: 'project',
    kind,
    targetId: 'char',
    status: 'completed',
    input,
    result,
    jobIds: [],
    error: null,
    createdAt: '2026-09-03T10:00:00Z',
    updatedAt: '2026-09-03T10:00:00Z'
  }
}
const row = (data: ReadinessData, id: string) =>
  productionReadiness(data).find((item) => item.id === id)!
const build = operation('character-sheet', {
  revisionId: 'sheet-rev',
  judgementScore: 9,
  judgeOutcome: 'judged-pass'
})
const approve = operation(
  'character-sheet-review',
  { revisionId: 'sheet-rev', approved: true },
  { verdict: 'approve' }
)

function qcResult(overrides: Partial<ClipQcResult> = {}): ClipQcResult {
  return {
    id: 'qc',
    lineageId: 'lineage',
    targetKind: 'take',
    clipSlotId: 'slot',
    takeId: 'take',
    storyboardClipId: null,
    setupId: null,
    candidateRevisionId: 'current-video',
    frameRevisionIds: [],
    attempt: 0,
    status: 'failed',
    judgementId: null,
    critique: null,
    regenJobId: null,
    errorMessage: null,
    createdAt: '2026-09-04T10:00:00Z',
    updatedAt: '2026-09-04T10:00:00Z',
    ...overrides
  }
}

describe('production readiness evidence', () => {
  it('loads authoritative QC results for the requested project', async () => {
    const data = fixture({ draft: null })
    const results = [qcResult()]
    vi.spyOn(ipc, 'getProjectSnapshot').mockResolvedValue({ snapshot: data.snapshot })
    vi.spyOn(ipc, 'getStoryboard').mockResolvedValue({ draft: null })
    vi.spyOn(ipc, 'getOnboarding').mockResolvedValue({ session: null })
    vi.spyOn(ipc, 'listEntities').mockResolvedValue({ entities: [] })
    vi.spyOn(ipc, 'listCharacterVoiceSamples').mockResolvedValue({ samples: [] })
    vi.spyOn(ipc, 'listProductionOperations').mockResolvedValue({ operations: [] })
    vi.spyOn(ipc, 'listNarrationJobs').mockResolvedValue({ jobs: [] })
    vi.spyOn(ipc, 'listMonologueJobs').mockResolvedValue({ jobs: [] })
    vi.spyOn(ipc, 'listEditorDocuments').mockResolvedValue({ documents: [] })
    vi.spyOn(ipc, 'getSpeechPreferences').mockResolvedValue({
      preferences: data.speechPreferences
    })
    vi.spyOn(ipc, 'listImageJudgements').mockResolvedValue({ judgements: [] })
    const listQc = vi.spyOn(ipc, 'listClipQcResults').mockResolvedValue({ results })

    const loaded = await loadProductionReadiness('project')

    expect(listQc).toHaveBeenCalledExactlyOnceWith({ projectId: 'project' })
    expect(loaded.clipQcResults).toEqual(results)
  })

  it('does not count superseded QC failures or regenerating rows after a passed retry', () => {
    const status = row(
      fixture({
        clipQcResults: [
          qcResult({ status: 'regenerating', updatedAt: '2026-09-04T12:00:00Z' }),
          qcResult({ id: 'retry', takeId: 'new-take', attempt: 1, status: 'passed' }),
          qcResult({ id: 'other-failed', lineageId: 'other' }),
          qcResult({ id: 'other-passed', lineageId: 'other', attempt: 1, status: 'passed' })
        ]
      }),
      'clip-qc'
    )
    expect(status.count).toBe('0/2 QC chains need attention')
    expect(status.blockers).toEqual([])
  })

  it('uses newest updatedAt for the same attempt without changing the evidence array', () => {
    const clipQcResults = [
      qcResult({ id: 'newest', status: 'passed', updatedAt: '2026-09-04T11:00:00Z' }),
      qcResult()
    ]
    const before = structuredClone(clipQcResults)
    expect(row(fixture({ clipQcResults }), 'clip-qc').blockers).toEqual([])
    expect(clipQcResults).toEqual(before)
  })

  it('counts all attention states separately per target while leaving active and passed chains calm', () => {
    const statuses = [
      'failed',
      'exhausted',
      'regen-blocked',
      'judge-error',
      'needs-approval',
      'passed',
      'judging',
      'regenerating'
    ] as const
    const clipQcResults = statuses.map((status, index) =>
      qcResult({ id: `result-${index}`, lineageId: `lineage-${index}`, status })
    )
    // One lineage may judge distinct video, clip-still, and setup targets.
    clipQcResults.push(
      qcResult({
        id: 'still',
        lineageId: 'lineage-0',
        targetKind: 'clip-still',
        takeId: null,
        storyboardClipId: 'clip'
      }),
      qcResult({
        id: 'setup',
        lineageId: 'lineage-0',
        targetKind: 'setup-still',
        clipSlotId: null,
        takeId: null,
        setupId: 'setup',
        status: 'needs-approval'
      })
    )
    const status = row(fixture({ clipQcResults }), 'clip-qc')
    expect(status.count).toBe('7/10 QC chains need attention')
    expect(status.blockers).toEqual([
      '7 clip QC chains have unresolved failures or await review'
    ])
    expect(row(fixture(), 'clip-qc').count).toBe('0/0 QC chains need attention')
  })

  it('flags actual narration/inner voice/dialogue overlap without claiming the intended mix is wrong', () => {
    const film = doc({
      clips: [
        video({ id: 'picture', slotId: 'slot' }),
        audio({ id: 'inner', trackId: 'inner', slotId: 'slot' }),
        audio({ id: 'narration', trackId: 'vo', voKey: 'act' })
      ]
    })
    film.timeline.tracks.push(
      {
        id: 'inner',
        type: 'audio',
        name: 'Monologue',
        assemblyManaged: false,
        muted: false,
        locked: false
      },
      { id: 'vo', type: 'audio', name: 'VO', assemblyManaged: false, muted: false, locked: false }
    )
    const data = fixture({
      film,
      draft: {
        acts: [{ scenes: [{ id: 'scene', clips: [{ ...clip, dialogue: 'Mara: Wait.' }] }] }]
      } as never
    })
    expect(row(data, 'narration').blockers).toContain(
      '1 placed narration clips overlap audible inner voice or dialogue-bearing shots; review the mix and timing'
    )
    expect(row(data, 'monologue').blockers).toContain(
      '1 placed inner-voice clips overlap dialogue-bearing shots; review the mix and timing'
    )
  })
  it('requires both judgement and explicit human approval for the current sheet and never assumes portrait approval', () => {
    expect(row(fixture(), 'portraits').count).toBe('0/1 approved · 1 images available')
    expect(row(fixture({ operations: [build] }), 'sheets').count).toContain(
      '0/1 judged and human approved'
    )
    expect(row(fixture({ operations: [approve] }), 'sheets').blockers).toContain(
      '1 unjudged sheets'
    )
    expect(row(fixture({ operations: [build, approve] }), 'sheets').count).toContain(
      '1/1 judged and human approved'
    )
    const changed = {
      ...character,
      views: character.views.map((view) =>
        view.id === 'sheet' ? { ...view, activeRevisionId: 'new-revision' } : view
      )
    }
    expect(
      row(fixture({ characters: [changed] as never, operations: [build, approve] }), 'sheets')
        .blockers
    ).toContain('1 unjudged sheets')
  })

  it('surfaces a pending description-first design and interrupted work despite an older approved sheet', () => {
    const pending = operation(
      'character-sheet',
      { revisionId: 'new-design', judgementScore: 8, judgeOutcome: 'judged-pass' },
      { mode: 'description' }
    )
    pending.updatedAt = '2026-09-03T11:00:00Z'
    pending.status = 'interrupted'
    const status = row(fixture({ operations: [pending, build, approve] }), 'sheets')
    expect(status.count).toContain('0/1 judged and human approved')
    expect(status.blockers).toContain('1 failed or interrupted builds')
    expect(status.next).toContain('before rebuilding')
  })

  it('does not count stale coverage or an assigned voice with no playable sample as ready', () => {
    const data = fixture({
      cards: [
        { sceneId: 'scene', setups: [{ approvedRevisionId: 'master', stale: true }] }
      ] as never
    })
    expect(row(data, 'coverage').count).toContain('0/1 setup stills approved and current')
    expect(row(data, 'coverage').blockers).toContain('1 setup stills are stale')
    expect(row(data, 'casting').count).toContain('0/1 speaking characters')
    data.voiceSamples = [
      {
        characterId: 'char',
        voiceId: 'voice',
        voiceName: 'Mara',
        revisionId: 'audio',
        durationSeconds: 3
      }
    ]
    expect(row(data, 'casting').count).toContain('1/1 speaking characters')
  })

  it('recovers completed narration and inner voice as Place pending instead of claiming they are placed', () => {
    const data = fixture({
      narrationJobs: [
        { actId: 'act', jobId: 'narration', state: 'succeeded', resultAssetId: 'narration-asset' }
      ],
      monologueJobs: [
        {
          monologueClipId: 'clip',
          monologueSlotId: 'slot',
          monologueActId: 'story-act',
          jobId: 'inner',
          state: 'succeeded',
          resultAssetId: 'inner-asset'
        }
      ]
    })
    expect(row(data, 'narration').blockers).toContain(
      '1 completed narration jobs can be placed without regeneration'
    )
    expect(row(data, 'monologue').count).toContain('0/1 scripted inner-voice clips placed')
    data.film = doc({
      tracks: [
        {
          id: 'vo',
          type: 'audio',
          name: 'VO',
          muted: false,
          locked: false,
          assemblyManaged: false
        },
        {
          id: 'inner',
          type: 'audio',
          name: 'Monologue',
          muted: false,
          locked: false,
          assemblyManaged: false
        }
      ],
      clips: [
        audio({ id: 'narr', trackId: 'vo', voKey: 'act' }),
        audio({ id: 'mono', trackId: 'inner', slotId: 'slot' })
      ]
    })
    expect(row(data, 'narration').count).toContain('1/1 acts have saved Film narration')
    expect(row(data, 'monologue').count).toContain('1/1 scripted inner-voice clips placed')
    expect(row(data, 'narration').blockers).not.toContain(
      '1 completed narration jobs can be placed without regeneration'
    )
  })

  it('does not resurrect an older successful voice job after a newer failed attempt', () => {
    const data = fixture({
      narrationJobs: [
        { actId: 'act', jobId: 'new', state: 'failed', resultAssetId: null },
        { actId: 'act', jobId: 'old', state: 'succeeded', resultAssetId: 'old-audio' }
      ]
    })
    expect(row(data, 'narration').blockers).toContain('1 narration jobs failed or were cancelled')
    expect(row(data, 'narration').blockers.join(' ')).not.toContain('completed narration')
  })

  it('reports manual VO as preserved review evidence instead of offering duplicate pending narration', () => {
    const film = doc({
      tracks: [
        { id: 'vo', type: 'audio', name: 'VO', assemblyManaged: false, muted: false, locked: false }
      ],
      markers: [{ id: 'act-marker', kind: 'act', refId: 'act', name: 'Act', time: 0 }],
      clips: [audio({ id: 'manual', trackId: 'vo', timelineStart: 2 })]
    })
    const status = row(
      fixture({
        film,
        narrationJobs: [
          { actId: 'act', jobId: 'narration', state: 'succeeded', resultAssetId: 'asset' }
        ]
      }),
      'narration'
    )
    expect(status.count).toContain('1 contain manual VO to review')
    expect(status.blockers.join(' ')).toContain('preserved from automatic/pending placement')
    expect(status.blockers.join(' ')).not.toContain('completed narration jobs can be placed')
    expect(status.next).toContain('review existing manual VO')
  })

  it('detects a different saved Film take for the same slot', () => {
    const old = video({
      id: 'picture',
      slotId: 'slot',
      source: { revisionId: 'older-video' }
    })
    const data = fixture({ film: doc({ clips: [old] }) })
    expect(row(data, 'visuals').blockers).toContain(
      '1 current video takes are absent or different in saved Film'
    )
    old.source.revisionId = 'current-video'
    expect(row(data, 'visuals').blockers).not.toContain(
      '1 current video takes are absent or different in saved Film'
    )
  })

  it('reports inner-voice timing for review when picture anchors move without moving saved audio', () => {
    const film = doc({
      clips: [
        video({ id: 'picture', slotId: 'slot', timelineStart: 12 }),
        audio({ id: 'mono', trackId: 'inner', slotId: 'slot', timelineStart: 10 })
      ]
    })
    film.timeline.tracks.push({
      id: 'inner',
      type: 'audio',
      name: 'Monologue',
      muted: false,
      locked: false,
      assemblyManaged: false
    })
    const before = structuredClone(film)
    const status = row(fixture({ film }), 'monologue')
    expect(status.count).toContain('1/1 scripted inner-voice clips placed')
    expect(status.blockers).toContain(
      '1 placed inner-voice slots start away from their current picture anchor; review timing (manual offsets may be intentional)'
    )
    expect(status.next).toContain('Existing audio positions are preserved')
    expect(film).toEqual(before)
  })

  it('uses half a frame tolerance and ignores split continuations and unprovenanced audio', () => {
    const film = doc({
      clips: [
        video({ id: 'picture', slotId: 'slot', timelineStart: 10 }),
        video({ id: 'picture-continuation', slotId: 'slot', timelineStart: 12 }),
        audio({ id: 'mono-continuation', trackId: 'inner', slotId: 'slot', timelineStart: 12 }),
        audio({ id: 'mono', trackId: 'inner', slotId: 'slot', timelineStart: 10 + 0.49 / 24 }),
        audio({ id: 'unkeyed-manual', trackId: 'inner', timelineStart: 30 })
      ]
    })
    film.settings.fps = 24
    film.timeline.tracks.push({
      id: 'inner',
      type: 'audio',
      name: 'Monologue',
      muted: false,
      locked: false,
      assemblyManaged: false
    })
    const data = fixture({ film })
    expect(row(data, 'monologue').blockers.join(' ')).not.toContain('review timing')
    film.timeline.clips.find((clip) => clip.id === 'mono')!.timelineStart = 10 + 0.51 / 24
    expect(row(data, 'monologue').blockers.join(' ')).toContain(
      '1 placed inner-voice slots start away'
    )
    // Higher frame rates use a correspondingly smaller tolerance.
    film.timeline.clips.find((clip) => clip.id === 'mono')!.timelineStart = 10 + 0.49 / 24
    film.settings.fps = 60
    expect(row(data, 'monologue').blockers.join(' ')).toContain('review timing')
    film.timeline.clips = film.timeline.clips.filter((clip) => clip.kind !== 'video')
    expect(row(data, 'monologue').blockers).toContain(
      '1 placed inner-voice slots have no current picture anchor; review timing'
    )
  })
})
