import { describe, expect, it } from 'vitest'
import { conceptSchema } from '@shared/campaign/domain'
import { diffConceptFields, headsOf, historyOf, isSuperseded, lineageOf } from '@shared/campaign/concept-versions'

const v1 = conceptSchema.parse({ id: 'a', title: 'Original', hook: 'Hook', message: 'Message',
  compositionIdea: 'Frame', headline: 'First', createdAt: '2026-09-29T00:00:00Z' })
const v2 = conceptSchema.parse({ ...v1, id: 'b', lineageId: 'a', version: 2, revisionOf: 'a',
  headline: 'Second', beats: ['Go'], createdAt: '2026-09-29T01:00:00Z' })
const other = conceptSchema.parse({ ...v1, id: 'c' })

describe('concept version helpers', () => {
  it('finds lineage heads and walks history newest first', () => {
    expect(lineageOf(v1)).toBe('a')
    expect(lineageOf(v2)).toBe('a')
    expect(isSuperseded(v1, [v1, v2, other])).toBe(true)
    expect(headsOf([v1, v2, other]).map((c) => c.id)).toEqual(['b', 'c'])
    expect(historyOf(v2, [v1, v2, other]).map((c) => c.id)).toEqual(['b', 'a'])
  })

  it('diffs only content fields including whole arrays', () => {
    expect(diffConceptFields(v1, v2)).toEqual(['headline', 'beats'])
    expect(diffConceptFields(v1, { ...v1, status: 'rejected', version: 9 })).toEqual([])
  })
})
