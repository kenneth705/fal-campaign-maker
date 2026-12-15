import { describe, expect, it } from 'vitest'
import { extractNarration, monologueRoute } from '@main/services/voiceover'

// The whole conversation-to-audio handoff rests on this parse: the model
// replies conversationally and marks the spoken words with a ```narration
// fence. Anything it says AROUND the fence must never reach the TTS endpoint.

describe('extractNarration', () => {
  it('pulls only the fenced narration out of a conversational reply', () => {
    const reply = [
      "Here's a pass that stays in Rob's head without narrating the picture:",
      '',
      '```narration',
      'The message came at 3 a.m., the way bad news always does.',
      'I told myself I was only going to look.',
      '```',
      '',
      'Want it colder, or more rueful?'
    ].join('\n')

    expect(extractNarration(reply)).toBe(
      'The message came at 3 a.m., the way bad news always does.\nI told myself I was only going to look.'
    )
  })

  it('takes the LAST block when the model revises within one reply', () => {
    const reply = [
      'You had:',
      '```narration',
      'First attempt.',
      '```',
      'Tightened:',
      '```narration',
      'Second attempt.',
      '```'
    ].join('\n')
    expect(extractNarration(reply)).toBe('Second attempt.')
  })

  it('returns null when the model is only asking questions', () => {
    expect(extractNarration('Whose point of view should this be in — Rob or John?')).toBeNull()
  })

  it('ignores fences that are not tagged narration', () => {
    const reply = ['Example of the format:', '```', 'not narration', '```'].join('\n')
    expect(extractNarration(reply)).toBeNull()
  })

  it('treats an empty narration block as nothing to speak', () => {
    expect(extractNarration('```narration\n   \n```')).toBeNull()
  })
})

describe('monologueRoute', () => {
  it('routes a title-case multiword production speaker without speaking the label', () => {
    const latoya = { name: 'Latoya Comfort', entityType: 'character' as const, entityId: 'latoya' }
    expect(
      monologueRoute('Latoya Comfort: Keep every leaf.\nThen look again.', [], [latoya])
    ).toEqual({
      text: 'Keep every leaf.\nThen look again.',
      speaker: 'Latoya Comfort',
      characterId: 'latoya'
    })
  })
  const rob = {
    name: 'Rob',
    entityType: 'character' as const,
    entityId: '00000000-0000-4000-8000-000000000001'
  }
  const mara = {
    name: 'Mara',
    entityType: 'character' as const,
    entityId: '00000000-0000-4000-8000-000000000002'
  }

  it('resolves a labeled mentioned character and strips the routing prefix', () => {
    expect(
      monologueRoute('ROB (V.O.): I knew the room was wrong.\nThen the lights died.', [mara, rob])
    ).toEqual({
      text: 'I knew the room was wrong.\nThen the lights died.',
      speaker: 'Rob',
      characterId: rob.entityId
    })
  })

  it('resolves a labeled character from the cast when the clip does not mention them', () => {
    expect(monologueRoute('MARA: I watched from across town.', [rob], [mara])).toEqual({
      text: 'I watched from across town.',
      speaker: 'Mara',
      characterId: mara.entityId
    })
  })

  it('preserves an unmatched label for fallback routing', () => {
    expect(monologueRoute('NARRATOR: Nobody noticed.', [rob])).toEqual({
      text: 'Nobody noticed.',
      speaker: 'NARRATOR',
      characterId: null
    })
  })

  it('attributes an unlabeled monologue when exactly one character is mentioned', () => {
    expect(monologueRoute('I should have left.', [rob])).toEqual({
      text: 'I should have left.',
      speaker: 'Rob',
      characterId: rob.entityId
    })
  })

  it('leaves an unlabeled multi-character monologue unresolved', () => {
    expect(monologueRoute('One of us was lying.', [rob, mara], [rob])).toEqual({
      text: 'One of us was lying.',
      speaker: null,
      characterId: null
    })
  })
})
