import { describe, expect, it } from 'vitest'
import {
  llmEntityProposalsSchema,
  llmFilmBibleSchema,
  onboardingCommandSchema,
  onboardingProposalSchema,
  onboardingStateSchema,
  voiceProfileSchema
} from './onboarding'

const preB1Proposal = {
  key: 'proposal-1',
  name: 'Mara',
  description: 'A weathered pilot in a rust flight jacket.',
  status: 'proposed' as const,
  speaks: true,
  coverageLabels: [],
  entityId: null,
  sheet: {
    viewId: null,
    imageStatus: 'none' as const,
    approvedRevisionId: null,
    attempts: []
  },
  coverageViews: []
}

describe('onboarding voice profiles', () => {
  it('defaults props for old state JSON and roundtrips significant objects', () => {
    const oldState = onboardingStateSchema.parse({ characters: [], locations: [] })
    expect(oldState.props).toEqual([])
    expect(oldState.autoVoiceover).toBeNull()
    const parsed = llmFilmBibleSchema.parse({
      significantObjects: [
        { name: 'Brass Key', description: 'A worn palm-sized brass key.', ownerName: 'Mara' }
      ]
    })
    expect(llmFilmBibleSchema.parse(JSON.parse(JSON.stringify(parsed))).significantObjects).toEqual(
      parsed.significantObjects
    )
  })

  it('parses legacy proposal JSON without a sheetBuild key', () => {
    expect(onboardingProposalSchema.parse(preB1Proposal).sheetBuild).toBeNull()
  })

  it('parses pre-B1 proposal JSON without a voiceProfile key', () => {
    const oldStateJson = JSON.stringify({ characters: [preB1Proposal], locations: [] })
    expect(onboardingStateSchema.parse(JSON.parse(oldStateJson)).characters[0]).toMatchObject({
      name: 'Mara',
      voiceProfile: null
    })
  })

  it('roundtrips proposals with and without voiceProfile', () => {
    const withProfile = onboardingProposalSchema.parse({
      ...preB1Proposal,
      voiceProfile: {
        gender: 'female',
        ageRange: 'elderly',
        quality: 'gravelly, weary, low'
      }
    })
    expect(onboardingProposalSchema.parse(JSON.parse(JSON.stringify(withProfile)))).toEqual(
      withProfile
    )

    const withoutProfile = onboardingProposalSchema.parse(preB1Proposal)
    expect(onboardingProposalSchema.parse(JSON.parse(JSON.stringify(withoutProfile)))).toEqual(
      withoutProfile
    )
  })

  it("accepts 'unknown' enum values and nullable proposal updates", () => {
    const unknownProfile = {
      gender: 'unknown' as const,
      ageRange: 'unknown' as const,
      quality: 'soft, measured'
    }
    expect(voiceProfileSchema.parse(unknownProfile)).toEqual(unknownProfile)
    const command = onboardingCommandSchema.parse({
      type: 'proposal.update',
      kind: 'characters',
      key: 'proposal-1',
      patch: { voiceProfile: null }
    })
    expect(command.type).toBe('proposal.update')
    if (command.type !== 'proposal.update') throw new Error('Expected proposal.update')
    expect(command.patch.voiceProfile).toBeNull()
  })

  it('accepts an omitted LLM voiceProfile and rejects bad enum values', () => {
    expect(
      llmEntityProposalsSchema.parse({
        proposals: [{ name: 'Mara', description: 'A weathered pilot.' }]
      }).proposals[0]?.voiceProfile
    ).toBeUndefined()

    expect(() =>
      llmEntityProposalsSchema.parse({
        proposals: [
          {
            name: 'Mara',
            description: 'A weathered pilot.',
            voiceProfile: { gender: 'woman', ageRange: 'elderly', quality: 'low' }
          }
        ]
      })
    ).toThrow()
  })
})
