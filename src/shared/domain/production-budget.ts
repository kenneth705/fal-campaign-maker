import { z } from 'zod'

/** A reviewed billing contract, never an inferred rate from an endpoint name.
 * `match` fences model/resolution/quality variants whose billing can differ.
 * A rate floor is useful for router models with separate input/output rates:
 * use the largest verified rate for every conservatively counted token.
 */
export const budgetPricingRuleSchema = z.object({
  endpointId: z.string().min(1),
  unit: z.string().min(1),
  match: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  calculation: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('fixed'),
      units: z.number().positive(),
      countField: z.string().optional()
    }),
    z.object({
      kind: z.literal('quantity'),
      field: z.string().min(1),
      multiplier: z.number().positive().default(1)
    }),
    z.object({
      kind: z.literal('characters'),
      field: z.string().min(1),
      perUnit: z.number().positive().default(1)
    }),
    z.object({
      kind: z.literal('tokens'),
      inputFields: z.array(z.string()).min(1),
      maxOutputField: z.string().min(1),
      perUnit: z.number().positive().default(1),
      extraInputTokens: z.number().nonnegative().default(0)
    }),
    z.object({
      kind: z.literal('megapixels'),
      widthField: z.string().min(1),
      heightField: z.string().min(1),
      countField: z.string().optional()
    })
  ]),
  minimumUnitPriceUsd: z.number().nonnegative().default(0),
  minimumRequestUsd: z.number().nonnegative().default(0),
  safetyMultiplier: z.number().min(1).default(1),
  evidence: z.string().min(1)
})
export type BudgetPricingRule = z.infer<typeof budgetPricingRuleSchema>
export const productionBudgetConfigSchema = z.object({
  campaignId: z.string().min(1),
  projectIds: z.array(z.string().min(1)).min(1),
  capUsd: z.number().positive().max(250).default(250),
  validationAllocationUsd: z.number().nonnegative().default(25),
  phase: z.enum(['validation', 'production']).default('validation'),
  enabled: z.boolean(),
  pricingRules: z.array(budgetPricingRuleSchema).default([])
})
export type ProductionBudgetConfig = z.input<typeof productionBudgetConfigSchema>

export const productionBudgetSnapshotSchema = z.object({
  campaignId: z.string(),
  projectIds: z.array(z.string()),
  capUsd: z.number(),
  validationAllocationUsd: z.number(),
  phase: z.enum(['validation', 'production']),
  enabled: z.boolean(),
  committedUsd: z.number(),
  remainingUsd: z.number(),
  validationCommittedUsd: z.number(),
  productionCommittedUsd: z.number(),
  phaseRemainingUsd: z.number(),
  uncertainCount: z.number().int().nonnegative(),
  pricingRules: z.array(budgetPricingRuleSchema),
  reservations: z.array(
    z.object({
      id: z.string(),
      projectId: z.string(),
      endpointId: z.string(),
      requestId: z.string().nullable(),
      phase: z.enum(['validation', 'production']),
      reservedUsd: z.number(),
      actualUsd: z.number().nullable(),
      status: z.enum(['reserved', 'submitted', 'uncertain', 'reconciled', 'rejected']),
      estimateBasis: z.string(),
      billingEvidence: z.string().nullable(),
      createdAt: z.string()
    })
  )
})
export type ProductionBudgetSnapshot = z.infer<typeof productionBudgetSnapshotSchema>
