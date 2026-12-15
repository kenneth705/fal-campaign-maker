import { describe, expect, it, vi } from 'vitest'
import type { MentionDocument } from '@shared/domain/mention-document'
import { performanceContentHash, referenceTiming } from '@shared/domain/dialogue-performance'
import { DialoguePerformanceService } from './dialogue-performance'
import { probeMedia } from '../media/probe'

vi.mock('../media/probe', () => ({ probeMedia: vi.fn() }))
vi.mock('../media/ffmpeg', () => ({ runFfmpeg: vi.fn() }))

const REVISION_ID = '00000000-0000-4000-8000-000000000099'
const VOICE_REVISION_ID = '00000000-0000-4000-8000-000000000098'

function harness(dialogue: string | null = 'RABBIT: We should go.') {
  const characters = [{ id: 'rabbit', name: 'Rabbit' }]
  const clip = {
    id: 'clip',
    title: 'The departure',
    dialogue,
    videoPrompt: 'Rabbit waits.',
    videoPromptDocument: { version: 1, nodes: [] } as MentionDocument,
    entityTags: [{ entityType: 'character' as const, entityId: 'rabbit', name: 'Rabbit' }],
    appliedSlotId: 'slot'
  }
  const samples = [
    {
      characterId: 'rabbit',
      voiceId: 'voice',
      revisionId: VOICE_REVISION_ID,
      voiceName: 'Rabbit voice',
      durationSeconds: 3
    }
  ]
  const timing = referenceTiming(5, [
    { speaker: 'RABBIT', text: 'We should go.', durationSeconds: 2 }
  ])
  const state: { cached: { id: string; provenance: Record<string, unknown> } | null } = {
    cached: null
  }
  const getDraft = vi.fn(() => ({ acts: [{ scenes: [{ clips: [clip] }] }] }))
  const getSnapshot = vi.fn(() => ({
    project: { defaultSettings: {} },
    clipSlots: [{ id: 'slot', sceneId: 'scene', defaultSettings: {} }],
    scenes: [{ id: 'scene', actId: 'act', defaultSettings: {} }],
    acts: [{ id: 'act', defaultSettings: {} }]
  }))
  const listCharacterVoiceSamples = vi.fn(async () => samples)
  const listVoices = vi.fn(() => [
    {
      voice: { id: 'voice', activeRevisionId: 'voice-profile-revision' },
      revisions: [
        {
          id: 'voice-profile-revision',
          modelFamilyId: 'tts-family',
          source: 'preset',
          providerVoiceId: 'rabbit-preset'
        }
      ]
    }
  ])
  const findGeneratedRevisionByJobId = vi.fn(() => state.cached)
  const getRevisionFile = vi.fn(() => ({ absolutePath: '/unused/performance.wav' }))
  const ingestGenerated = vi.fn()
  const buildTtsRequest = vi.fn(async () => ({
    projectId: 'project',
    ownerType: 'free',
    mediaKind: 'audio',
    providerInput: { text: 'We should go.' }
  }))
  const submit = vi.fn(() => ({ id: 'tts-job' }))
  const getJob = vi.fn(() => ({ state: 'failed', errorMessage: 'provider rejected the line' }))
  const warn = vi.fn()
  const service = new DialoguePerformanceService({
    session: {
      getSnapshot,
      getOpenProjectContext: () => ({
        projectPath: '/unused/project',
        db: { prepare: () => ({ all: () => characters }) }
      })
    },
    storyboard: { getDraft },
    voices: { listCharacterVoiceSamples, list: listVoices },
    media: { findGeneratedRevisionByJobId, getRevisionFile, ingestGenerated },
    voiceover: { buildTtsRequest },
    catalog: {
      listFamilies: () => [
        {
          id: 'tts-family',
          name: 'Assigned TTS',
          key: 'assigned-tts',
          enabled: true,
          endpoints: [
            {
              endpointId: 'assigned/text-to-speech',
              capability: 'text-to-speech',
              status: 'active'
            }
          ]
        }
      ],
      getEndpointMapping: () => ({ controls: [{ control: 'text' }, { control: 'voicePreset' }] })
    },
    generation: { submit, get: getJob },
    logger: { warn }
  } as never)
  return {
    service,
    clip,
    characters,
    samples,
    timing,
    state,
    getDraft,
    getSnapshot,
    listCharacterVoiceSamples,
    listVoices,
    findGeneratedRevisionByJobId,
    getRevisionFile,
    ingestGenerated,
    buildTtsRequest,
    submit,
    getJob,
    warn
  }
}

describe('DialoguePerformanceService.prepareForClip', () => {
  it.each([null, '', '  \n  '])(
    'skips an empty dialogue column (%s) without spending, even if prose has speech',
    async (dialogue) => {
      const h = harness(dialogue)
      h.clip.videoPrompt = '<d>Do not synthesize prose-only speech.</d>'
      await expect(h.service.prepareForClip('project', 'clip')).resolves.toEqual({
        status: 'skipped',
        reason: 'clip has no dialogue'
      })
      expect(h.getSnapshot).not.toHaveBeenCalled()
      expect(h.listCharacterVoiceSamples).not.toHaveBeenCalled()
      expect(h.buildTtsRequest).not.toHaveBeenCalled()
    }
  )

  it('reports speakerless dialogue as a fallback without TTS', async () => {
    const h = harness('<d>[English] We should go.</d>')
    await expect(h.service.prepareForClip('project', 'clip')).resolves.toEqual({
      status: 'fallback',
      reason: 'dialogue lines lack speaker labels'
    })
    expect(h.warn).toHaveBeenCalledWith('Dialogue performance fallback', {
      projectId: 'project',
      clipId: 'clip',
      reason: 'dialogue lines lack speaker labels'
    })
    expect(h.buildTtsRequest).not.toHaveBeenCalled()
  })

  it('skips reserved-only dialogue and explains where it belongs', async () => {
    const h = harness('NARRATOR: The road was empty.\nV.O.: We had already left.')
    const result = await h.service.prepareForClip('project', 'clip')
    expect(result).toEqual({
      status: 'skipped',
      reason: 'no on-camera dialogue; Excluded 2 NARRATOR/V.O. line(s); these belong to Inner voice'
    })
    expect(h.listCharacterVoiceSamples).not.toHaveBeenCalled()
    expect(h.buildTtsRequest).not.toHaveBeenCalled()
  })

  it('names an uncast speaker and logs the fallback', async () => {
    const h = harness()
    h.samples.length = 0
    await expect(h.service.prepareForClip('project', 'clip')).resolves.toEqual({
      status: 'fallback',
      reason: 'Rabbit needs voice casting'
    })
    expect(h.warn).toHaveBeenCalledWith(
      'Dialogue performance fallback',
      expect.objectContaining({ reason: 'Rabbit needs voice casting' })
    )
    expect(h.buildTtsRequest).not.toHaveBeenCalled()
  })

  it('names an unmatched speaker instead of attaching another character voice', async () => {
    const h = harness('STRANGER: We should go.')
    await expect(h.service.prepareForClip('project', 'clip')).resolves.toEqual({
      status: 'fallback',
      reason: 'unmatched dialogue speaker STRANGER'
    })
    expect(h.buildTtsRequest).not.toHaveBeenCalled()
  })

  it('refuses ambiguous substring matches instead of guessing', async () => {
    const h = harness()
    h.characters.push({ id: 'rabbit-jr', name: 'Rabbit Junior' })
    h.clip.entityTags.push({
      entityType: 'character',
      entityId: 'rabbit-jr',
      name: 'Rabbit Junior'
    })
    await expect(h.service.prepareForClip('project', 'clip')).resolves.toEqual({
      status: 'fallback',
      reason: 'dialogue speaker RABBIT matches multiple characters; clarify the speaker label'
    })
    expect(h.buildTtsRequest).not.toHaveBeenCalled()
  })

  it('does not match an unmentioned character elsewhere in the project', async () => {
    const h = harness('FOX: Wait for me.')
    h.characters.push({ id: 'fox', name: 'Fox' })
    await expect(h.service.prepareForClip('project', 'clip')).resolves.toEqual({
      status: 'fallback',
      reason: 'unmatched dialogue speaker FOX'
    })
  })

  it('reuses a hash hit before TTS routing or submission and validates the existing file', async () => {
    const h = harness()
    h.state.cached = { id: REVISION_ID, provenance: { timing: h.timing } }
    await expect(h.service.prepareForClip('project', 'clip')).resolves.toEqual({
      status: 'ready',
      performance: { revisionId: REVISION_ID, ...h.timing }
    })
    const hash = performanceContentHash([
      { speaker: 'RABBIT', text: 'We should go.', voiceRevisionId: VOICE_REVISION_ID }
    ])
    expect(h.findGeneratedRevisionByJobId).toHaveBeenCalledWith(
      'project',
      `dialogue-performance-clip-${hash}`
    )
    expect(h.getRevisionFile).toHaveBeenCalledWith('project', REVISION_ID)
    expect(h.listVoices).not.toHaveBeenCalled()
    expect(h.buildTtsRequest).not.toHaveBeenCalled()
    expect(h.submit).not.toHaveBeenCalled()
    expect(h.ingestGenerated).not.toHaveBeenCalled()
  })

  it('excludes reserved lines from the content key and preserves current and saved notes on reuse', async () => {
    const h = harness('NARRATOR: The road was empty.\nRABBIT: We should go.')
    h.state.cached = {
      id: REVISION_ID,
      provenance: { timing: h.timing, notes: ['Rabbit: using a compatible speech model'] }
    }
    const result = await h.service.prepareForClip('project', 'clip')
    expect(result).toEqual({
      status: 'ready',
      performance: { revisionId: REVISION_ID, ...h.timing },
      reason:
        'Excluded 1 NARRATOR/V.O. line(s); these belong to Inner voice; Rabbit: using a compatible speech model'
    })
    const hash = performanceContentHash([
      { speaker: 'RABBIT', text: 'We should go.', voiceRevisionId: VOICE_REVISION_ID }
    ])
    expect(h.findGeneratedRevisionByJobId).toHaveBeenCalledWith(
      'project',
      `dialogue-performance-clip-${hash}`
    )
    expect(h.buildTtsRequest).not.toHaveBeenCalled()
  })

  it('appends reserved-line exclusions to fallback reasons', async () => {
    const h = harness('NARRATOR: The road was empty.\nRABBIT: We should go.')
    h.samples.length = 0
    await expect(h.service.prepareForClip('project', 'clip')).resolves.toEqual({
      status: 'fallback',
      reason:
        'Rabbit needs voice casting; Excluded 1 NARRATOR/V.O. line(s); these belong to Inner voice'
    })
  })

  it('propagates TTS construction errors so the caller can drop the clip loudly', async () => {
    const h = harness()
    h.buildTtsRequest.mockRejectedValue(new Error('voice sample upload failed'))
    await expect(h.service.prepareForClip('project', 'clip')).rejects.toThrow(
      'voice sample upload failed'
    )
    expect(h.submit).not.toHaveBeenCalled()
    expect(h.warn).not.toHaveBeenCalled()
  })

  it('propagates terminal TTS job errors and sends plain line text through the shared builder', async () => {
    const h = harness()
    await expect(h.service.prepareForClip('project', 'clip')).rejects.toThrow(
      'Dialogue TTS failed: provider rejected the line'
    )
    expect(h.buildTtsRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'project',
        text: 'We should go.',
        familyId: 'tts-family',
        presetVoice: 'rabbit-preset',
        normalizedSettings: {
          dialoguePerformanceClipId: 'clip',
          dialoguePerformanceLine: 0,
          voiceId: 'voice'
        }
      })
    )
    expect(h.ingestGenerated).not.toHaveBeenCalled()
  })

  it('rejects a changed sample before building or submitting the first line', async () => {
    const h = harness()
    h.listCharacterVoiceSamples
      .mockResolvedValueOnce(h.samples)
      .mockResolvedValue([{ ...h.samples[0]!, revisionId: 'replacement-preview' }])
    await expect(h.service.prepareForClip('project', 'clip')).rejects.toThrow(
      "RABBIT's assigned voice changed during dialogue preparation"
    )
    expect(h.buildTtsRequest).not.toHaveBeenCalled()
    expect(h.submit).not.toHaveBeenCalled()
    expect(h.ingestGenerated).not.toHaveBeenCalled()
  })

  it('rejects a sample changed while awaiting request construction before queue submission', async () => {
    const h = harness()
    h.buildTtsRequest.mockImplementation(async () => {
      await Promise.resolve()
      h.listCharacterVoiceSamples.mockResolvedValue([
        { ...h.samples[0]!, revisionId: 'replacement-preview' }
      ])
      return {
        projectId: 'project',
        ownerType: 'free',
        mediaKind: 'audio',
        providerInput: { text: 'We should go.' }
      }
    })
    await expect(h.service.prepareForClip('project', 'clip')).rejects.toThrow(
      "RABBIT's assigned voice changed during dialogue preparation"
    )
    expect(h.buildTtsRequest).toHaveBeenCalledTimes(1)
    expect(h.submit).not.toHaveBeenCalled()
    expect(h.ingestGenerated).not.toHaveBeenCalled()
  })

  it('rejects an active voice profile change even when the preview revision stays the same', async () => {
    const h = harness()
    const originalProfiles = h.listVoices()
    h.buildTtsRequest.mockImplementation(async () => {
      h.listVoices.mockReturnValue(
        originalProfiles.map((profile) => ({
          ...profile,
          voice: { ...profile.voice, activeRevisionId: 'replacement-profile' }
        }))
      )
      return {
        projectId: 'project',
        ownerType: 'free',
        mediaKind: 'audio',
        providerInput: { text: 'We should go.' }
      }
    })
    await expect(h.service.prepareForClip('project', 'clip')).rejects.toThrow(
      "RABBIT's assigned voice changed during dialogue preparation"
    )
    expect(h.submit).not.toHaveBeenCalled()
    expect(h.ingestGenerated).not.toHaveBeenCalled()
  })

  it('stops before the next line when casting changes after the first line finishes', async () => {
    const h = harness('RABBIT: We should go.\nRABBIT: Hurry up.')
    h.getJob.mockReturnValue({ state: 'succeeded', errorMessage: '' })
    h.findGeneratedRevisionByJobId
      .mockReturnValueOnce(null)
      .mockReturnValue({ id: REVISION_ID, provenance: {} })
    vi.mocked(probeMedia).mockImplementationOnce(async () => {
      h.listCharacterVoiceSamples.mockResolvedValue([
        { ...h.samples[0]!, revisionId: 'replacement-preview' }
      ])
      return { kind: 'audio', durationSeconds: 2 } as Awaited<ReturnType<typeof probeMedia>>
    })
    await expect(h.service.prepareForClip('project', 'clip')).rejects.toThrow(
      "RABBIT's assigned voice changed during dialogue preparation"
    )
    expect(h.buildTtsRequest).toHaveBeenCalledTimes(1)
    expect(h.submit).toHaveBeenCalledTimes(1)
    expect(h.ingestGenerated).not.toHaveBeenCalled()
  })

  it('shares an in-flight preparation for the same clip and clears it after failure', async () => {
    const h = harness()
    const first = h.service.prepareForClip('project', 'clip')
    const second = h.service.prepareForClip('project', 'clip')
    expect(first).toBe(second)
    await expect(first).rejects.toThrow('provider rejected the line')
    await expect(h.service.prepareForClip('project', 'clip')).rejects.toThrow(
      'provider rejected the line'
    )
    expect(h.buildTtsRequest).toHaveBeenCalledTimes(2)
  })

  it('does not regenerate a missing cached file silently', async () => {
    const h = harness()
    h.state.cached = { id: REVISION_ID, provenance: { timing: h.timing } }
    h.getRevisionFile.mockImplementation(() => {
      throw new Error('cached recording is missing')
    })
    await expect(h.service.prepareForClip('project', 'clip')).rejects.toThrow(
      'cached recording is missing'
    )
    expect(h.buildTtsRequest).not.toHaveBeenCalled()
  })
})
