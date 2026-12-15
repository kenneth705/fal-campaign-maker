import { z } from 'zod'
import type { ProductionOperation } from '@shared/domain/production-operations'
import type { VoiceWithRevisions } from '@shared/domain/voices'

const savedPlanSchema = z.object({
  plan: z.array(
    z.object({
      characterId: z.string(),
      characterName: z.string(),
      choice: z.enum(['existing', 'design']),
      voiceId: z.string().optional(),
      voiceName: z.string().optional(),
      designPrompt: z.string().optional(),
      rationale: z.string()
    })
  ),
  skipped: z.array(z.object({ characterName: z.string(), reason: z.string() }))
})

/** Saved rationales apply only while the recorded voice remains assigned. */
export function recoverVoiceCasting(
  operations: ProductionOperation[],
  voices: VoiceWithRevisions[]
) {
  const assigned = new Map(
    voices.flatMap(({ voice }) => voice.assignedCharacterIds.map((id) => [id, voice.id] as const))
  )
  const rationale: Record<string, string> = {}
  for (const operation of operations) {
    if (
      operation.kind !== 'voice-casting-apply' ||
      operation.status !== 'ready' ||
      operation.targetId in rationale ||
      assigned.get(operation.targetId) !== operation.result['voiceId']
    )
      continue
    const value = operation.result['rationale']
    if (typeof value === 'string') rationale[operation.targetId] = value
  }
  const proposal = operations.find(
    (operation) => operation.kind === 'voice-casting' && operation.status === 'ready'
  )
  const parsed = savedPlanSchema.safeParse(proposal?.result)
  const plan = parsed.success
    ? { ...parsed.data, plan: parsed.data.plan.filter((entry) => !assigned.has(entry.characterId)) }
    : null
  return { plan, rationale }
}
