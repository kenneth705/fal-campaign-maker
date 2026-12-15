import { z } from 'zod'

/** Longest sample line the providers accept (Minimax preview_text caps at 500). */
export const MAX_VOICE_SAMPLE_TEXT_CHARS = 500

/**
 * The line a generated voice sample says. Short on purpose: reference audio for
 * video models has to be 2-15 seconds, and this reads as roughly three.
 */
export function defaultVoiceSampleText(name: string): string {
  const trimmed = name.trim()
  return trimmed ? `This is a voice sample of ${trimmed}.` : 'This is a voice sample.'
}

export const voiceRevisionSchema = z.object({
  id: z.string().uuid(),
  voiceId: z.string().uuid(),
  version: z.number().int().positive(),
  source: z.enum(['imported', 'recorded', 'designed', 'cloned', 'preset']),
  sourceAudioRevisionIds: z.array(z.string().uuid()),
  modelFamilyId: z.string().uuid().nullable(),
  providerVoiceId: z.string().nullable(),
  designPrompt: z.string().nullable(),
  previewAssetId: z.string().uuid().nullable(),
  createdAt: z.string()
})

export const voiceProfileSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  name: z.string(),
  description: z.string(),
  assignedCharacterIds: z.array(z.string().uuid()),
  activeRevisionId: z.string().uuid().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
})

export const voiceWithRevisionsSchema = z.object({
  voice: voiceProfileSchema,
  revisions: z.array(voiceRevisionSchema)
})

const llmVoiceCastingEntrySchema = z
  .object({
    characterName: z.string().min(1),
    choice: z.enum(['existing', 'design']),
    voiceName: z.string().optional(),
    designPrompt: z.string().optional(),
    rationale: z.string().min(1)
  })
  .superRefine((casting, context) => {
    if (casting.choice === 'existing' && !casting.voiceName?.trim()) {
      context.addIssue({
        code: 'custom',
        path: ['voiceName'],
        message: "choice 'existing' requires a non-empty voiceName"
      })
    }
    if (casting.choice === 'design' && !casting.designPrompt?.trim()) {
      context.addIssue({
        code: 'custom',
        path: ['designPrompt'],
        message: "choice 'design' requires a non-empty designPrompt"
      })
    }
  })

export const llmVoiceCastingSchema = z.object({
  castings: z.array(llmVoiceCastingEntrySchema)
})

export type VoiceRevision = z.infer<typeof voiceRevisionSchema>
export type VoiceProfile = z.infer<typeof voiceProfileSchema>
export type VoiceWithRevisions = z.infer<typeof voiceWithRevisionsSchema>
export type LlmVoiceCasting = z.infer<typeof llmVoiceCastingSchema>
