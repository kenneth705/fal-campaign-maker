import { z } from 'zod'
import { speechPreferencesSchema } from '../../domain/speech-preferences'
import { generationJobStateSchema, submitGenerationRequestSchema } from '../../domain/jobs'
import {
  MAX_VOICE_SAMPLE_TEXT_CHARS,
  voiceRevisionSchema,
  voiceWithRevisionsSchema
} from '../../domain/voices'

export const voiceChannels = {
  applyVoiceCasting: {
    input: z.object({
      projectId: z.string().uuid(),
      characterId: z.string().uuid(),
      choice: z.enum(['existing', 'design']),
      voiceId: z.string().uuid().optional(),
      voiceName: z.string().optional(),
      designPrompt: z.string().optional(),
      familyId: z.string().uuid().optional(),
      sampleText: z.string().max(MAX_VOICE_SAMPLE_TEXT_CHARS).optional(),
      rationale: z.string().min(1)
    }),
    output: z.object({ voiceId: z.string().uuid(), jobId: z.string().nullable() })
  },
  prepareVoicePresetJob: {
    input: z.object({
      projectId: z.string().uuid(),
      voiceId: z.string().uuid(),
      familyId: z.string().uuid(),
      presetVoice: z.string().min(1),
      sampleText: z.string().max(MAX_VOICE_SAMPLE_TEXT_CHARS).optional()
    }),
    output: z.object({ request: submitGenerationRequestSchema })
  },
  getSpeechPreferences: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ preferences: speechPreferencesSchema })
  },
  setSpeechPreferences: {
    input: z.object({ projectId: z.string().uuid(), patch: speechPreferencesSchema.partial() }),
    output: z.object({ preferences: speechPreferencesSchema })
  },
  getNarrationSession: {
    input: z.object({ projectId: z.string().uuid(), actId: z.string().uuid() }),
    output: z.object({
      session: z
        .object({
          transcript: z.array(
            z.object({ role: z.enum(['user', 'assistant']), content: z.string() })
          ),
          narration: z.string()
        })
        .nullable()
    })
  },
  saveNarrationSession: {
    input: z.object({
      projectId: z.string().uuid(),
      actId: z.string().uuid(),
      transcript: z
        .array(
          z.object({
            role: z.enum(['user', 'assistant']),
            content: z.string().max(20_000)
          })
        )
        .max(200),
      narration: z.string().max(20_000)
    }),
    output: z.object({})
  },
  // Voice Library (recording bytes cross as bounded base64; no renderer paths)
  /** One turn of the act-voiceover conversation. Stateless: the renderer holds
   *  the transcript. `narration` is the spoken text parsed from the reply. */
  voiceoverChat: {
    input: z.object({
      projectId: z.string().uuid(),
      actId: z.string().uuid(),
      messages: z
        .array(z.object({ role: z.enum(['user', 'assistant']), content: z.string() }))
        .min(1)
    }),
    output: z.object({ reply: z.string(), narration: z.string().nullable() })
  },
  /** A complete first narration pass, persisted as this act's session. */
  draftActNarration: {
    input: z.object({ projectId: z.string().uuid(), actId: z.string().uuid() }),
    output: z.object({ narration: z.string(), reply: z.string() })
  },
  /** Exactly one of voiceId (Voice Library, needs a sample-capable endpoint) or
   *  presetVoice (the model's own stock voice). */
  prepareVoiceoverJob: {
    input: z.object({
      projectId: z.string().uuid(),
      actId: z.string().uuid(),
      text: z.string().min(1),
      familyId: z.string().uuid(),
      voiceId: z.string().uuid().optional(),
      presetVoice: z.string().min(1).optional()
    }),
    output: z.object({ request: submitGenerationRequestSchema })
  },
  prepareMonologueJobs: {
    input: z
      .object({
        projectId: z.string().uuid(),
        actId: z.string().uuid().optional(),
        clipIds: z.array(z.string().uuid()).min(1).max(500).optional(),
        familyId: z.string().uuid(),
        fallbackVoiceId: z.string().uuid().optional(),
        fallbackPresetVoice: z.string().min(1).optional()
      })
      .refine(({ actId, clipIds }) => (actId === undefined) !== (clipIds === undefined), {
        message: 'Choose exactly one of actId or clipIds'
      })
      .refine(
        ({ fallbackVoiceId, fallbackPresetVoice }) => !(fallbackVoiceId && fallbackPresetVoice),
        { message: 'Choose at most one fallback voice' }
      ),
    output: z.object({
      jobs: z.array(
        z.object({
          clipId: z.string().uuid(),
          slotId: z.string().uuid(),
          jobId: z.string()
        })
      ),
      resolutions: z.array(
        z.object({
          clipId: z.string().uuid(),
          slotId: z.string().uuid(),
          speaker: z.string().nullable(),
          voiceId: z.string().uuid().nullable(),
          usedFallback: z.boolean()
        })
      ),
      skipped: z.array(z.object({ clipId: z.string().uuid(), reason: z.string().min(1) }))
    })
  },
  listNarrationJobs: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({
      jobs: z.array(
        z.object({
          jobId: z.string(),
          state: generationJobStateSchema,
          resultAssetId: z.string().uuid().nullable(),
          actId: z.string().uuid()
        })
      )
    })
  },
  listMonologueJobs: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({
      jobs: z.array(
        z.object({
          jobId: z.string(),
          state: generationJobStateSchema,
          monologueClipId: z.string().uuid(),
          monologueSlotId: z.string().uuid(),
          monologueActId: z.string().uuid(),
          resultAssetId: z.string().uuid().nullable()
        })
      )
    })
  },
  listVoices: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ voices: z.array(voiceWithRevisionsSchema) })
  },
  proposeVoiceCasting: {
    input: z.object({
      projectId: z.string().uuid(),
      characterIds: z.array(z.string().uuid()).max(500).optional()
    }),
    output: z.object({
      plan: z.array(
        z.object({
          characterId: z.string().uuid(),
          characterName: z.string(),
          choice: z.enum(['existing', 'design']),
          voiceId: z.string().uuid().optional(),
          voiceName: z.string().optional(),
          designPrompt: z.string().optional(),
          rationale: z.string()
        })
      ),
      skipped: z.array(z.object({ characterName: z.string(), reason: z.string() }))
    })
  },
  createVoice: {
    input: z.object({
      projectId: z.string().uuid(),
      name: z.string(),
      description: z.string().optional()
    }),
    output: z.object({ voice: voiceWithRevisionsSchema })
  },
  renameVoice: {
    input: z.object({ projectId: z.string().uuid(), voiceId: z.string().uuid(), name: z.string() }),
    output: z.object({})
  },
  setVoiceDescription: {
    input: z.object({
      projectId: z.string().uuid(),
      voiceId: z.string().uuid(),
      description: z.string()
    }),
    output: z.object({})
  },
  deleteVoice: {
    input: z.object({ projectId: z.string().uuid(), voiceId: z.string().uuid() }),
    output: z.object({})
  },
  assignVoiceCharacter: {
    input: z.object({
      projectId: z.string().uuid(),
      voiceId: z.string().uuid(),
      characterId: z.string().uuid()
    }),
    output: z.object({})
  },
  unassignVoiceCharacter: {
    input: z.object({
      projectId: z.string().uuid(),
      voiceId: z.string().uuid(),
      characterId: z.string().uuid()
    }),
    output: z.object({})
  },
  importVoiceAudioDialog: {
    input: z.object({ projectId: z.string().uuid(), voiceId: z.string().uuid() }),
    output: z.object({ imported: z.boolean() })
  },
  importVoiceAudioPath: {
    input: z.object({
      projectId: z.string().uuid(),
      voiceId: z.string().uuid(),
      path: z.string()
    }),
    output: z.object({})
  },
  createVoiceRevisionFromMedia: {
    input: z
      .object({
        projectId: z.string().uuid(),
        voiceId: z.string().uuid(),
        revisionId: z.string().uuid(),
        spanStart: z.number().nonnegative().optional(),
        spanEnd: z.number().positive().optional()
      })
      .refine(({ spanStart, spanEnd }) => (spanStart === undefined) === (spanEnd === undefined), {
        message: 'Audio span requires both spanStart and spanEnd'
      })
      .refine(
        ({ spanStart, spanEnd }) =>
          spanStart === undefined || spanEnd === undefined || spanStart < spanEnd,
        { message: 'Audio span must satisfy 0 <= spanStart < spanEnd' }
      ),
    output: z.object({ revision: voiceRevisionSchema })
  },
  saveRecordedVoiceAudio: {
    input: z.object({
      projectId: z.string().uuid(),
      voiceId: z.string().uuid(),
      base64: z.string().max(50_000_000),
      mimeType: z.string().min(1).max(200)
    }),
    output: z.object({})
  },
  setActiveVoiceRevision: {
    input: z.object({
      projectId: z.string().uuid(),
      voiceId: z.string().uuid(),
      revisionId: z.string().uuid()
    }),
    output: z.object({})
  },
  prepareVoiceCloneJob: {
    input: z.object({
      projectId: z.string().uuid(),
      voiceId: z.string().uuid(),
      familyId: z.string().uuid(),
      sourceAudioRevisionId: z.string().uuid(),
      /** Line the preview says; defaults to "This is a voice sample of <name>." */
      sampleText: z.string().max(MAX_VOICE_SAMPLE_TEXT_CHARS).optional()
    }),
    output: z.object({ request: submitGenerationRequestSchema })
  },
  prepareVoiceDesignJob: {
    input: z.object({
      projectId: z.string().uuid(),
      voiceId: z.string().uuid(),
      familyId: z.string().uuid(),
      designPrompt: z.string(),
      sampleText: z.string().max(MAX_VOICE_SAMPLE_TEXT_CHARS).optional()
    }),
    output: z.object({ request: submitGenerationRequestSchema })
  },
  /** Characters with an audible voice sample — attached as reference audio
   *  when a clip prompt @mentions them and the video model takes it. */
  listCharacterVoiceSamples: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({
      samples: z.array(
        z.object({
          characterId: z.string().uuid(),
          voiceId: z.string().uuid(),
          voiceName: z.string(),
          revisionId: z.string().uuid(),
          durationSeconds: z.number().nullable()
        })
      )
    })
  },
  getCharacterVoiceSample: {
    input: z.object({ projectId: z.string().uuid(), characterId: z.string().uuid() }),
    output: z.object({
      sample: z
        .object({
          voiceId: z.string().uuid(),
          revisionId: z.string().uuid(),
          audioRevisionId: z.string().uuid()
        })
        .nullable()
    })
  }
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
