// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'
import type { AppServices } from '../../src/main/services/bootstrap'
import type { SubmitGenerationRequest } from '../../src/shared/domain/jobs'
import { createEmptyDocument, type AudioClip } from '../../src/shared/editor/document'
import {
  placedProductionSpeech,
  runMissingMonologues,
  runMissingNarration,
  PRODUCTION_MONOLOGUE_FAMILY,
  PRODUCTION_NARRATION_FAMILY
} from '../../tools/production/voices'

const prepared = vi.hoisted(() => ({
  monologues: vi.fn(),
  narration: vi.fn(),
  session: vi.fn(),
  preview: vi.fn()
}))
vi.mock('../../src/main/services/voiceover', () => ({
  VoiceoverService: class {
    prepareMonologueJobs = prepared.monologues
    prepareJob = prepared.narration
    getNarrationSession = prepared.session
    previewNarrationDraft = prepared.preview
  },
  extractNarration: (raw: string) => /```narration\n([\s\S]*?)```/.exec(raw)?.[1]?.trim() ?? null
}))
let app: AppServices,
  audioJobs: Array<Record<string, unknown>>,
  operations: Array<Record<string, unknown>>,
  sessions: Map<string, string>,
  events: string[],
  hooks: { report: ReturnType<typeof vi.fn>; waitForJobs: ReturnType<typeof vi.fn> }
function speechRequest(actId: string, text: string): SubmitGenerationRequest {
  return {
    projectId: 'project',
    ownerType: 'free',
    ownerId: null,
    mediaKind: 'audio',
    familyId: PRODUCTION_NARRATION_FAMILY,
    endpointId: 'fal-ai/elevenlabs/tts/eleven-v3',
    capability: 'text-to-speech',
    providerInput: { text, voice: 'Rachel' },
    uploads: [],
    provenance: {
      promptLayers: [],
      effectivePrompt: text,
      referenceRevisionIds: [],
      normalizedSettings: { voiceoverActId: actId, presetVoice: 'Rachel' }
    },
    attachToSlot: false
  }
}
beforeEach(() => {
  vi.clearAllMocks()
  audioJobs = []
  operations = []
  sessions = new Map()
  events = []
  prepared.monologues.mockImplementation(async ({ clipIds }: { clipIds: string[] }) => ({
    requests: clipIds.map((clipId) => ({
      clipId,
      slotId: clipId,
      request: {
        ...speechRequest(clipId, 'Inner line'),
        familyId: PRODUCTION_MONOLOGUE_FAMILY,
        endpointId: 'resemble-ai/chatterboxhd/text-to-speech',
        uploads: [{ revisionId: 'assigned-sample', path: 'audio_url' }],
        provenance: {
          ...speechRequest(clipId, 'Inner line').provenance,
          normalizedSettings: { monologueSlotId: clipId }
        }
      }
    })),
    resolutions: [],
    skipped: []
  }))
  prepared.narration.mockImplementation(async ({ actId, text }: { actId: string; text: string }) =>
    speechRequest(actId, text)
  )
  prepared.session.mockImplementation((_project: string, actId: string) =>
    sessions.has(actId) ? { narration: sessions.get(actId), transcript: [] } : null
  )
  prepared.preview.mockImplementation((_project: string, actId: string) => ({
    endpointId: 'openrouter/router',
    providerInput: { prompt: actId, max_tokens: 4000 }
  }))
  const voiceover = {
    getSpeechPreferences: () => ({
      monologueFamilyId: null,
      monologueFallback: null,
      narrationFamilyId: null,
      narrator: null
    }),
    setSpeechPreferences: vi.fn(),
    getNarrationSession: prepared.session,
    previewNarrationDraft: prepared.preview,
    saveNarrationSession: vi.fn(
      (_project: string, actId: string, _transcript: unknown, text: string) =>
        sessions.set(actId, text)
    ),
    draftNarration: vi.fn(async (_project: string, actId: string) => {
      events.push(`draft:${actId}`)
      sessions.set(actId, `Narration ${actId}`)
      return { narration: `Narration ${actId}` }
    }),
    prepareJob: prepared.narration
  }
  app = {
    voiceover,
    projectSession: {
      listEditorDocuments: () => [],
      getSnapshot: () => ({
        acts: [
          { id: 'act1', name: 'Act1' },
          { id: 'act2', name: 'Act2' }
        ]
      }),
      getOpenProjectContext: () => ({
        db: {
          prepare: (sql: string) => ({
            all: () =>
              sql.includes('FROM generation_jobs')
                ? audioJobs
                : [
                    { id: 'clip1', slotId: 'clip1' },
                    { id: 'clip2', slotId: 'clip2' }
                  ]
          })
        }
      })
    },
    catalog: { listFamilies: () => [] },
    operations: { list: () => operations },
    budget: { context: () => ({}) },
    generation: {
      submitBatch: vi.fn((requests: SubmitGenerationRequest[]) =>
        requests.map((request) => {
          const target = String(
            request.provenance.normalizedSettings.voiceoverActId ??
              request.provenance.normalizedSettings.monologueSlotId
          )
          events.push(`submit:${target}`)
          audioJobs.push({
            id: target,
            state: 'queued',
            provenance_json: JSON.stringify(request.provenance)
          })
          return { id: target }
        })
      )
    }
  } as unknown as AppServices
  hooks = {
    report: vi.fn(),
    waitForJobs: vi.fn(async (ids: string[]) => {
      events.push(`wait:${ids.join(',')}`)
      for (const job of audioJobs) if (ids.includes(String(job.id))) job.state = 'succeeded'
    })
  }
})
it('dry runs never persist preferences, draft narration, or submit speech', async () => {
  await runMissingMonologues(app, 'project', { execute: false, limit: 2 }, hooks)
  await runMissingNarration(app, 'project', { execute: false, limit: 2 }, hooks)
  expect(app.voiceover.setSpeechPreferences).not.toHaveBeenCalled()
  expect(app.voiceover.draftNarration).not.toHaveBeenCalled()
  expect(app.generation.submitBatch).not.toHaveBeenCalled()
})
it('preserves existing or ambiguous monologues and uses assigned samples without fallback', async () => {
  audioJobs.push({
    id: 'old',
    state: 'failed',
    provenance_json: JSON.stringify({ normalizedSettings: { monologueSlotId: 'clip1' } })
  })
  const result = await runMissingMonologues(app, 'project', { execute: true, limit: 2 }, hooks)
  expect(result.jobIds).toEqual(['clip2'])
  expect(prepared.monologues).toHaveBeenCalledWith({
    projectId: 'project',
    clipIds: ['clip2'],
    familyId: PRODUCTION_MONOLOGUE_FAMILY
  })
  expect(app.voiceover.setSpeechPreferences).toHaveBeenCalledWith('project', {
    monologueFamilyId: PRODUCTION_MONOLOGUE_FAMILY,
    monologueFallback: null
  })
})
it('drafts and synthesizes sequentially, then reruns reuse the completed jobs', async () => {
  const result = await runMissingNarration(app, 'project', { execute: true, limit: 2 }, hooks)
  expect(result.completed).toHaveLength(2)
  expect(events).toEqual([
    'draft:act1',
    'submit:act1',
    'wait:act1',
    'draft:act2',
    'submit:act2',
    'wait:act2'
  ])
  await runMissingNarration(app, 'project', { execute: true, limit: 2 }, hooks)
  expect(app.voiceover.draftNarration).toHaveBeenCalledTimes(2)
  expect(app.generation.submitBatch).toHaveBeenCalledTimes(2)
})
it('reuses saved narration and recoverable writer output without buying another draft', async () => {
  sessions.set('act1', 'Existing edited text')
  operations.push({
    kind: 'voiceover-draft',
    targetId: 'act2',
    result: { narration: 'Recovered words', rawOutput: '```narration\nRecovered words\n```' }
  })
  await runMissingNarration(app, 'project', { execute: true, limit: 2 }, hooks)
  expect(app.voiceover.draftNarration).not.toHaveBeenCalled()
  expect(events).toEqual(['submit:act1', 'wait:act1', 'submit:act2', 'wait:act2'])
  expect(sessions.get('act2')).toBe('Recovered words')
})
it('does not resubmit a writer with ambiguous prior results', async () => {
  operations.push({
    kind: 'voiceover-draft',
    targetId: 'act1',
    status: 'interrupted',
    jobIds: ['remote-id'],
    result: {}
  })
  await expect(
    runMissingNarration(app, 'project', { execute: true, limit: 1 }, hooks)
  ).rejects.toThrow('ambiguous')
  expect(app.voiceover.draftNarration).not.toHaveBeenCalled()
  expect(app.generation.submitBatch).not.toHaveBeenCalled()
})
it('recognizes keyed and manual VO as existing narration', () => {
  const document = createEmptyDocument('11111111-1111-4111-8111-111111111111')
  document.timeline.tracks.push({
    id: 'vo',
    name: 'VO',
    type: 'audio',
    assemblyManaged: false,
    muted: false,
    locked: false
  })
  document.timeline.markers.push(
    { id: 'm1', kind: 'act', refId: 'act1', time: 0, label: 'Act1' },
    { id: 'm2', kind: 'act', refId: 'act2', time: 20, label: 'Act2' }
  )
  document.timeline.clips.push(
    {
      id: 'manual',
      kind: 'audio',
      trackId: 'vo',
      timelineStart: 2,
      sourceIn: 0,
      sourceOut: 5,
      speed: 1,
      voKey: null
    } as AudioClip,
    {
      id: 'keyed',
      kind: 'audio',
      trackId: 'vo',
      timelineStart: 23,
      sourceIn: 0,
      sourceOut: 5,
      speed: 1,
      voKey: 'act2'
    } as AudioClip
  )
  expect([...placedProductionSpeech(document).narrationActs]).toEqual(['act1', 'act2'])
  document.timeline.clips.splice(1)
  ;(document.timeline.clips[0] as AudioClip).sourceOut = 25
  expect([...placedProductionSpeech(document).narrationActs]).toEqual(['act1', 'act2'])
})
