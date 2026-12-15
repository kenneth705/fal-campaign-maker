import type { ReferenceLabelStyle } from './reference-labels'
import type { ReferenceCandidate } from '../prompting/resolve'

/**
 * One sentence per array reference image that no @mention labeled inline —
 * explicit bindings upload AND consume a #ImageN index, so without these lines
 * the model receives numbered images it was never told about. Also carries each
 * mentioned entity's locked description once beside its inline Name (#ImageN) token.
 */
export function referenceAppendixLines(options: {
  candidates: ReferenceCandidate[]
  imageIndexByRevision: ReadonlyMap<string, number>
  labelStyle: ReferenceLabelStyle
  entityNameById: ReadonlyMap<string, string>
  entityDescriptionById: ReadonlyMap<string, string>
  mentionedRevisionIds: ReadonlySet<string>
}): string[] {
  const linesByIndex = new Map<number, string>()
  const describedEntityIds = new Set<string>()

  for (const candidate of options.candidates) {
    const { binding } = candidate
    const index = options.imageIndexByRevision.get(binding.assetRevisionId)
    if (index === undefined || linesByIndex.has(index)) continue

    const mentioned = options.mentionedRevisionIds.has(binding.assetRevisionId)
    if (binding.role === 'style') {
      if (!mentioned) linesByIndex.set(index, `${options.labelStyle.token(index)} is a style reference.`)
      continue
    }

    const token = options.labelStyle.token(index)
    const entityId = binding.sourceEntityId
    const entityName = entityId ? options.entityNameById.get(entityId) : undefined
    const description = entityId ? options.entityDescriptionById.get(entityId)?.trim() : undefined
    const canDescribe = Boolean(
      entityId && entityName && description && !describedEntityIds.has(entityId)
    )

    if (mentioned) {
      if (!canDescribe || !entityId || !entityName || !description) continue
      linesByIndex.set(index, `${token} shows ${entityName}: ${withTerminalPeriod(description)}`)
      describedEntityIds.add(entityId)
      continue
    }

    if (entityName) {
      if (canDescribe && entityId && description) {
        linesByIndex.set(index, `${token} shows ${entityName}: ${withTerminalPeriod(description)}`)
        describedEntityIds.add(entityId)
      } else {
        linesByIndex.set(index, `${token} shows ${entityName}.`)
      }
    } else {
      linesByIndex.set(index, `${token} is a visual reference.`)
    }
  }

  return [...linesByIndex.entries()].sort(([left], [right]) => left - right).map(([, line]) => line)
}

function withTerminalPeriod(description: string): string {
  const trimmed = description.trim()
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}
