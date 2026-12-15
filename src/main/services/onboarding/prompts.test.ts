import { describe, expect, it } from 'vitest'
import { buildProposalPrompts } from './prompts'

const input = {
  projectStyleText: '',
  defaults: {},
  entities: [],
  story: 'Mara, an exhausted older pilot, says: Keep the engine alive.',
  transcript: [],
  availableVideoModels: [],
  availableImageModels: [],
  existingNames: [],
  filmBible: null
}

describe('buildProposalPrompts', () => {
  it('requests structured voice-profile extraction for character proposals', () => {
    const { systemPrompt } = buildProposalPrompts('characters', input)

    expect(systemPrompt).toContain(
      '"voiceProfile":{"gender":"male|female|nonbinary|unknown","ageRange":"child|teen|young-adult|middle-aged|elderly|unknown"'
    )
    expect(systemPrompt).toContain('2–4 voice-quality words')
    expect(systemPrompt).toContain('Use "unknown" rather than guessing gender or age')
    expect(systemPrompt).toContain('voiceProfile applies to CHARACTER proposals only')
  })

  it('never includes voiceProfile in the location proposal shape', () => {
    const { systemPrompt } = buildProposalPrompts('locations', input)

    expect(systemPrompt).toContain('"coverageLabels":["string"]')
    expect(systemPrompt).not.toContain('voiceProfile')
  })

  it('gives prop proposals concrete production rules and film-bible seeds', () => {
    const { systemPrompt, userPrompt } = buildProposalPrompts('props', {
      ...input,
      filmBible: {
        genre: '',
        audience: '',
        tone: '',
        visualStyle: '',
        themes: [],
        styleKeywords: [],
        aspectRatio: null,
        targetDurationSeconds: null,
        suggestedVideoModel: null,
        suggestedImageModel: null,
        videoFamilyId: null,
        imageFamilyId: null,
        significantObjects: [
          { name: 'Brass Key', description: 'A worn palm-sized key.', ownerName: 'Mara' }
        ],
        notes: ''
      }
    })

    expect(systemPrompt).toContain('material, exact scale, wear or age, current ownership')
    expect(systemPrompt).toContain('readable at a distance')
    expect(systemPrompt).toContain('Detail — hero object')
    expect(userPrompt).toContain('Significant objects already identified')
    expect(userPrompt).toContain('Brass Key')
  })
})
