import { z } from 'zod'
import {
  productionBudgetConfigSchema,
  productionBudgetSnapshotSchema
} from '../../domain/production-budget'

export const productionBudgetChannels = {
  getProductionBudget: {
    input: z.object({ campaignId: z.string().optional() }),
    output: z.object({ budget: productionBudgetSnapshotSchema.nullable() })
  },
  configureProductionBudget: {
    input: productionBudgetConfigSchema,
    output: z.object({ budget: productionBudgetSnapshotSchema })
  },
  reconcileProductionBudget: {
    input: z.object({ campaignId: z.string().optional() }),
    output: z.object({ budget: productionBudgetSnapshotSchema.nullable() })
  }
} as const
