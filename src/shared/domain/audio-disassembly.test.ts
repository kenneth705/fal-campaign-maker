import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import fixture from '../../../tests/fixtures/scribe-turned-off.json'
import { spokenLines } from './dialogue-text'
import {
  buildSegments,
  matchSegmentsToScript,
  scribeWordSchema,
  type SegmentDraft,
  type ScribeWord
} from './audio-disassembly'

const word = (
  text: string,
  start: number,
  end: number,
  speaker_id: string | null = 'speaker_0',
  type = 'word'
): ScribeWord => ({ text, start, end, speaker_id, type })

const segment = (text: string, speakerKey = 'speaker_0'): SegmentDraft => ({
  startSeconds: 0,
  endSeconds: 1,
  speakerKey,
  text
})

const ROB = '00000000-0000-4000-8000-000000000001'
const MOD = '00000000-0000-4000-8000-000000000002'
const characters = [
  { id: ROB, name: 'Rob' },
  { id: MOD, name: 'Mod Artist' }
]

describe('buildSegments', () => {
  it('splits on speaker changes and gaps over 0.6 seconds', () => {
    const result = buildSegments([
      word('Hello', 0.2, 0.5),
      word('there', 0.55, 0.8, 'speaker_1'),
      word('Again', 1.5, 1.9, 'speaker_1')
    ])
    expect(result.map(({ speakerKey, text }) => [speakerKey, text])).toEqual([
      ['speaker_0', 'Hello'],
      ['speaker_1', 'there'],
      ['speaker_1', 'Again']
    ])
  })

  it('filters spacing, audio events, and whitespace-only words', () => {
    expect(
      buildSegments([
        word('Keep', 0, 0.3),
        word(' ', 0.3, 0.4, 'speaker_0', 'spacing'),
        word('[door]', 0.4, 0.6, 'speaker_0', 'audio_event'),
        word('   ', 0.6, 0.7),
        word('this', 0.7, 1)
      ])[0]?.text
    ).toBe('Keep this')
  })

  it('merges a tiny same-speaker fragment but keeps an isolated different-speaker run', () => {
    expect(
      buildSegments([word('Long', 0, 0.4), word('a', 1.1, 1.15), word('line', 1.2, 1.6)])[1]?.text
    ).toBe('a line')
    expect(
      buildSegments([
        word('Left', 0, 0.4, 'speaker_0'),
        word('I', 0.45, 0.5, 'speaker_1'),
        word('Right', 0.55, 0.9, 'speaker_2')
      ])
    ).toHaveLength(3)
  })

  it('applies padding, prevents overlap, and defaults null speakers', () => {
    const result = buildSegments([
      word('First', 0.05, 0.4, null),
      word('Second', 0.5, 0.9, 'speaker_1')
    ])
    expect(result[0]).toMatchObject({ startSeconds: 0, speakerKey: 'speaker_unknown' })
    expect(result[0]!.endSeconds).toBe(result[1]!.startSeconds)
    expect(result[1]!.endSeconds).toBeCloseTo(1.02)
  })
})

describe('matchSegmentsToScript', () => {
  it('matches exact text and repeated phrases monotonically', () => {
    const lines = spokenLines('ROB: Wait here.\nMOD ARTIST: Wait here.', '')
    expect(
      matchSegmentsToScript(
        [segment('Wait here.'), segment('Wait here.', 'speaker_1')],
        lines,
        characters
      )
    ).toEqual([ROB, MOD])
  })

  it('uses a speaker majority for unmatched segments and returns null on ties', () => {
    expect(
      matchSegmentsToScript(
        [segment('Known words'), segment('unmatched aside'), segment('Known again')],
        spokenLines('ROB: Known words\nROB: Known again', ''),
        characters
      )
    ).toEqual([ROB, ROB, ROB])
    expect(
      matchSegmentsToScript(
        [segment('First words'), segment('Second words')],
        spokenLines('ROB: First words\nMOD ARTIST: Second words', ''),
        characters
      )
    ).toEqual([null, null])
  })

  it('returns null when the script has speech but no speaker labels', () => {
    expect(
      matchSegmentsToScript(
        [segment('First words'), segment('Second words')],
        spokenLines(null, '<d>First words</d> and <d>Second words</d>'),
        characters
      )
    ).toEqual([null, null])
  })

  it('segments and character-tags the captured Scribe response', () => {
    const words = z.array(scribeWordSchema).parse(fixture.words)
    const segments = buildSegments(words)
    expect(segments.length).toBeGreaterThanOrEqual(2)
    expect(new Set(segments.map(({ speakerKey }) => speakerKey))).toEqual(
      new Set(['speaker_0', 'speaker_1'])
    )
    const matches = matchSegmentsToScript(
      segments,
      spokenLines(
        "ROB: I keep getting job alerts. Solo jobs. I turned those off months ago.\nMOD ARTIST: Then your settings didn't take.\nROB: They took. I already declined this one.",
        ''
      ),
      characters
    )
    for (const [index, value] of matches.entries()) {
      expect(value).toBe(segments[index]!.speakerKey === 'speaker_0' ? ROB : MOD)
    }
  })
})
