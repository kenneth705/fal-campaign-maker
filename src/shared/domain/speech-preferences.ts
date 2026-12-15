import { z } from 'zod'

export const speechPreferencesSchema = z.object({
  monologueFamilyId: z.string().uuid().nullable().default(null),
  monologueFallback: z.string().nullable().default(null),
  narrationFamilyId: z.string().uuid().nullable().default(null),
  narrator: z.string().nullable().default(null)
})
export type SpeechPreferences = z.infer<typeof speechPreferencesSchema>
