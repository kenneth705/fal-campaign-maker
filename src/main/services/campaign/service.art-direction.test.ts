import { describe, expect, it } from 'vitest'
import { mergeArtDirection } from './service'
import { conceptUserPrompt, editUserPrompt, interviewSystemPrompt, qcSystemPrompt, qcUserPrompt } from './prompts'
import { emptyBrief } from '@shared/campaign/domain'

describe('art direction', () => {
  it('accumulates: extraction can append but never drops the user words', () => {
    const first = 'Use our gameplay footage, not generated video. Keep the pixel-art style.'
    expect(mergeArtDirection('', first)).toBe(first)
    expect(mergeArtDirection(first, `${first} Show #PopperLeft bottom-left.`)).toBe(`${first} Show #PopperLeft bottom-left.`)
    // A rewrite that loses the original keeps the original and appends only the new instruction.
    expect(mergeArtDirection(first, 'Pixel art style with gameplay. Use #Logo_july.')).toBe(`${first}\nPixel art style with gameplay. Use #Logo_july.`)
    expect(mergeArtDirection(first, '')).toBe(first)
  })

  it('reaches the interview, concepts, edits and the advisory QC rubric', () => {
    expect(interviewSystemPrompt()).toContain('ART DIRECTION')
    const brief = { ...emptyBrief(), artDirection: 'Show #PopperLeft bottom-left over our footage.' }
    const concept = conceptUserPrompt(brief, 2, '', ['character: #PopperLeft — PopperLeft (image 1024×1024), import'], ["#PopperLeft = asset 'PopperLeft' (character, image 1024×1024)"])
    expect(concept).toContain('Art direction (binding')
    expect(concept).toContain("#PopperLeft = asset 'PopperLeft'")
    expect(editUserPrompt({ request: 'put #PopperLeft bottom left', selection: [], deliverables: [], layerRoles: [], recent: '', artDirection: brief.artDirection, mentions: ["#PopperLeft = asset 'PopperLeft' (character, image 1024×1024)"] })).toContain('Campaign art direction')
    expect(qcSystemPrompt()).toMatch(/art direction \(ADVISORY/)
    expect(qcUserPrompt({ label: 'x', round: 0, layers: '', artDirection: brief.artDirection })).toContain('advisory check 6 only')
  })
})
