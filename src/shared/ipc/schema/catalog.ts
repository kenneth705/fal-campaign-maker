import { z } from 'zod'
import { capabilitySchema } from '../../catalog/seed-list'
import { familyWithEndpointsSchema, schemaDiffSchema } from '../../catalog/types'
import { MAX_PROMPT_GUIDE_CHARS } from '../../catalog/prompt-guides'
import { MAX_SCREENWRITING_GUIDANCE_CHARS } from '../../domain/storyboard'

export const catalogChannels = {
  // Universal model catalog
  listModelFamilies: {
    input: z.object({}),
    output: z.object({ families: z.array(familyWithEndpointsSchema) })
  },
  setFamilyEnabled: {
    input: z.object({ familyId: z.string().uuid(), enabled: z.boolean() }),
    output: z.object({})
  },
  setFamilyFavorite: {
    input: z.object({ familyId: z.string().uuid(), favorite: z.boolean() }),
    output: z.object({})
  },
  setFamilyConcurrency: {
    input: z.object({
      familyId: z.string().uuid(),
      concurrency: z.number().int().min(1).max(8).nullable()
    }),
    output: z.object({})
  },
  // Per-family prompting guide OVERRIDE: null resets to the shipped default,
  // '' deliberately clears it. Effective value comes back via listModelFamilies.
  setFamilyPromptGuide: {
    input: z.object({
      familyId: z.string().uuid(),
      guide: z.string().max(MAX_PROMPT_GUIDE_CHARS).nullable()
    }),
    output: z.object({})
  },
  // Bring-your-own-LoRA: catalog endpoints that can carry a `loras` input.
  listLoraTargets: {
    input: z.object({}),
    output: z.object({
      targets: z.array(
        z.object({
          endpointId: z.string(),
          capability: capabilitySchema,
          status: z.enum(['active', 'deprecated', 'unavailable', 'invalid-mapping']),
          baseFamilyKey: z.string(),
          baseFamilyName: z.string()
        })
      )
    })
  },
  // Mints an enabled model family whose generation delegates to the target
  // endpoint with the user's LoRA weights riding along.
  addCustomLora: {
    input: z.object({
      name: z.string().min(1).max(80),
      weightsUrl: z.string().url().max(2000),
      scale: z.number().positive().max(4).optional(),
      triggerPhrase: z.string().max(200).nullable().optional(),
      endpointId: z.string().min(1)
    }),
    output: z.object({ familyId: z.string().uuid() })
  },
  removeCustomLora: {
    input: z.object({ familyId: z.string().uuid() }),
    output: z.object({})
  },
  // Global screenwriting guidance for storyboard breakdowns (settings-backed;
  // absent key = shipped default; set null to reset).
  getScreenwritingGuidance: {
    input: z.object({}),
    output: z.object({ guidance: z.string(), isCustom: z.boolean() })
  },
  setScreenwritingGuidance: {
    input: z.object({
      guidance: z.string().max(MAX_SCREENWRITING_GUIDANCE_CHARS).nullable()
    }),
    output: z.object({})
  },
  getEndpointSchema: {
    input: z.object({ endpointId: z.string().min(1) }),
    output: z.object({ schemaJson: z.string() })
  },
  refreshEndpoint: {
    input: z.object({ endpointId: z.string().min(1) }),
    output: z.object({ diff: schemaDiffSchema })
  },
  saveEndpointMapping: {
    input: z.object({ endpointId: z.string().min(1), manualOverridesJson: z.string() }),
    output: z.object({})
  },
} as const satisfies Record<string, { input: z.ZodType; output: z.ZodType }>
