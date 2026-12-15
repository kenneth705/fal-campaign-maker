import { z } from 'zod'
import {
  visualIdentityInputSchema,
  visualIdentityEvidenceSchema,
  visualIdentityModelInfoSchema
} from '../../domain/visual-identity'

export const visualIdentityChannels = {
  compareVisualIdentity: {
    input: visualIdentityInputSchema.extend({ projectId: z.string().uuid() }),
    output: visualIdentityEvidenceSchema
  },
  listVisualIdentityReviews: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ reviews: z.array(visualIdentityEvidenceSchema) })
  },
  getVisualIdentityModelInfo: {
    input: z.object({}),
    output: visualIdentityModelInfoSchema
  }
} as const
