import { z } from 'zod'

export const operationStatusSchema = z.enum([
  'queued',
  'running',
  'ready',
  'completed',
  'failed',
  'cancelled',
  'interrupted'
])
export const productionOperationSchema = z.object({
  id: z.string().uuid(),
  projectId: z.string().uuid(),
  kind: z.string(),
  targetId: z.string(),
  status: operationStatusSchema,
  input: z.record(z.string(), z.unknown()),
  result: z.record(z.string(), z.unknown()),
  jobIds: z.array(z.string()),
  error: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string()
})
export type ProductionOperation = z.infer<typeof productionOperationSchema>
