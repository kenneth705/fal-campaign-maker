import type { Concept } from './domain'

export const conceptContentFields = [
  'headline', 'subhead', 'cta', 'hook', 'message', 'title', 'compositionIdea',
  'voScript', 'voDirection', 'musicDirection', 'sfxDirection', 'beats',
  'montage', 'palette', 'mediaPlan', 'overlays'
] as const

export type ConceptContentField = typeof conceptContentFields[number]

export function lineageOf(concept: Concept): string {
  return concept.lineageId ?? concept.id
}

export function isSuperseded(concept: Concept, all: Concept[]): boolean {
  return all.some((other) => other.revisionOf === concept.id)
}

export function headsOf(all: Concept[]): Concept[] {
  return all.filter((concept) => !isSuperseded(concept, all))
}

export function historyOf(head: Concept, all: Concept[]): Concept[] {
  const byId = new Map(all.map((concept) => [concept.id, concept]))
  const history: Concept[] = []
  const seen = new Set<string>()
  let current: Concept | undefined = head
  while (current && !seen.has(current.id)) {
    history.push(current)
    seen.add(current.id)
    current = current.revisionOf ? byId.get(current.revisionOf) : undefined
  }
  return history
}

export function diffConceptFields(a: Concept, b: Concept): ConceptContentField[] {
  return conceptContentFields.filter((field) => JSON.stringify(a[field]) !== JSON.stringify(b[field]))
}
