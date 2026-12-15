import { z } from 'zod'
import { productionOperationSchema } from '../../domain/production-operations'

export const productionOperationChannels = {
  listProductionOperations: {
    input: z.object({ projectId: z.string().uuid() }),
    output: z.object({ operations: z.array(productionOperationSchema) })
  }
} as const
