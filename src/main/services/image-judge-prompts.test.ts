import { describe, expect, it } from 'vitest'
import { judgeRubricKindSchema } from '@shared/domain/image-judgement'
import { judgeSystemPrompt, judgeUserPrompt } from './image-judge-prompts'

describe('judgeSystemPrompt', () => {
  it('carries the field-proven calibration lines', () => {
    const prompt = judgeSystemPrompt()
    expect(prompt).toContain('STRICT JSON')
    expect(prompt).toContain('CONCRETE observation about THIS image')
    expect(prompt).toContain('TO THE REFERENCE IMAGES, not an absolute ideal')
    expect(prompt).toContain('only to the panel/region the brief scopes them to')
    expect(prompt).toContain('score >= 7')
  })

  it('appends prior critiques with the do-not-invent clause only when present', () => {
    expect(judgeSystemPrompt()).not.toContain('Earlier attempts failed for')
    const withPriors = judgeSystemPrompt(['the jukebox is missing', 'palette too warm'])
    expect(withPriors).toContain(
      'Earlier attempts failed for: the jukebox is missing; palette too warm'
    )
    expect(withPriors).toContain('do not invent new global objections')
  })
})

describe('judgeUserPrompt', () => {
  it('states candidate-first image ordering and labels reference roles', () => {
    const prompt = judgeUserPrompt('setup-still', {
      brief: 'S2 CU of The Net at the bar.',
      referenceRoles: [
        { revisionId: 'rev-master', role: 'location-master' },
        { revisionId: 'rev-net', role: 'character-sheet' }
      ]
    })
    expect(prompt).toContain('Image 1 is the CANDIDATE under review')
    expect(prompt).toContain('Images 2..N are APPROVED references')
    expect(prompt).toContain('Image 2: location-master')
    expect(prompt).toContain('Image 3: character-sheet')
    expect(prompt).toContain('S2 CU of The Net at the bar.')
  })

  it('handles zero references without an empty reference list', () => {
    const prompt = judgeUserPrompt('location-master', { brief: 'b', referenceRoles: [] })
    expect(prompt).toContain('no approved reference images')
  })

  it('makes the mirror-flip failure explicit in the turnaround rubric', () => {
    const prompt = judgeUserPrompt('character-turnaround', { brief: 'b', referenceRoles: [] })
    expect(prompt).toContain('MIRROR FLIP')
    expect(prompt).toContain('presence is not the measurement')
    expect(prompt).toContain('WHICH SIDE')
    expect(prompt).toContain('mirrored to the wrong side')
    expect(prompt).toContain('back-view panel')
    expect(prompt).toContain('re-invented')
  })

  it('has distinct review axes for every rubric kind', () => {
    const bodies = judgeRubricKindSchema.options.map((kind) =>
      judgeUserPrompt(kind, { brief: 'b', referenceRoles: [] })
    )
    expect(bodies[0]).toContain('character description')
    expect(bodies[1]).toContain('approved portrait identity')
    expect(bodies[2]).toContain('story function')
    expect(bodies[3]).toContain('SAME physical location')
    expect(bodies[4]).toContain('recognizably THAT named character')
    expect(new Set(bodies).size).toBe(7)
  })

  it('preserves the exact existing setup-still prompt without candidate frames', () => {
    expect(
      judgeUserPrompt('setup-still', {
        brief: 'b',
        referenceRoles: [{ revisionId: 'master', role: 'location-master' }]
      })
    ).toBe(`## Brief
b

## Image ordering
Image 1 is the CANDIDATE under review; Images 2..N are APPROVED references.
- Image 2: location-master (revision master)

## setup-still review axes
- The location must be recognizably the master's location, supported by feature-level visual evidence rather than vibes.
- Each character present must be recognizably THAT named character from their character sheet: face, wardrobe, and signature props.
- Framing and blocking must match the setup brief: shot size, character arrangement, and geometry.
- Maintain style continuity.
- The number of characters in frame must exactly match what the brief specifies.`)
  })

  it('labels time-ordered video frames and shifts approved reference indices', () => {
    const prompt = judgeUserPrompt('clip-video', {
      brief: 'b',
      candidateFrameLabels: ['0.5 seconds', '2.5 seconds', '4.5 seconds'],
      referenceRoles: [
        { revisionId: 'master', role: 'approved scene master still' },
        { revisionId: 'portrait', role: 'character portrait' }
      ]
    })
    expect(prompt).toContain('Images 1..3 are frames sampled from the CANDIDATE VIDEO')
    expect(prompt).toContain('Image 1 = 0.5 seconds, Image 2 = 2.5 seconds, Image 3 = 4.5 seconds')
    expect(prompt).toContain('Images 4..N are APPROVED references')
    expect(prompt).toContain('- Image 4: approved scene master still (revision master)')
    expect(prompt).toContain('- Image 5: character portrait (revision portrait)')
    expect(prompt).toContain('SAME POSITION AND ORIENTATION')
    expect(prompt).toContain('ACROSS the candidate frames')
    expect(prompt).toContain('never claim unseen motion or audio')
  })

  it('reports absent approved references for video reviews', () => {
    expect(
      judgeUserPrompt('clip-video', {
        brief: 'b',
        candidateFrameLabels: ['0.5 seconds'],
        referenceRoles: []
      })
    ).toContain('There are no approved reference images for this review.')
  })
})
