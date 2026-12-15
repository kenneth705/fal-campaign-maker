import { describe, expect, it } from 'vitest'
import { deriveVerdict } from '@shared/domain/image-judgement'
import { judgementContextVersion, parseVerdict } from './image-judge'

const VALID = '{"pass": true, "score": 8, "issues": [], "fix_instructions": ""}'

describe('judgementContextVersion', () => {
  const input = {
    candidateRevisionId: 'first',
    brief: 'b',
    referenceRevisionIds: ['reference'],
    rubricKind: 'clip-video' as const
  }

  it('retains the pre-frame context hash for single-image reviews', () => {
    expect(judgementContextVersion(input)).toBe(
      'v2:5e0ea1f1d8a80ce3dc346b4b02023144aba99ea33750636c4c5af3af21520d83'
    )
  })

  it('invalidates video verdicts when any frame, label, or ordering changes', () => {
    const frames = [
      { revisionId: 'first', label: '0.5 seconds' },
      { revisionId: 'second', label: '2.5 seconds' }
    ]
    const variants = [
      frames,
      [frames[0]!, { ...frames[1]!, revisionId: 'third' }],
      [frames[0]!, { ...frames[1]!, label: '3.5 seconds' }],
      [...frames].reverse()
    ]
    const versions = variants.map((candidateFrames) =>
      judgementContextVersion({ ...input, candidateFrames })
    )
    expect(new Set(versions).size).toBe(variants.length)
    expect(versions).not.toContain(judgementContextVersion(input))
  })
})

describe('parseVerdict', () => {
  it('parses bare strict JSON', () => {
    const parsed = parseVerdict(VALID)
    expect(parsed).toMatchObject({ success: true, data: { score: 8, pass: true } })
  })

  it('strips markdown fences', () => {
    expect(parseVerdict('```json\n' + VALID + '\n```').success).toBe(true)
    expect(parseVerdict('```\n' + VALID + '\n```').success).toBe(true)
  })

  it('extracts the first balanced object from surrounding prose', () => {
    const wrapped = `Here is my review: ${VALID} — hope that helps!`
    const parsed = parseVerdict(wrapped)
    expect(parsed.success).toBe(true)
  })

  it('survives braces inside string values', () => {
    const tricky =
      '{"pass": false, "score": 4, "issues": ["the sign reads {unreadable}"], "fix_instructions": "fix \\"the {sign}\\""}'
    const parsed = parseVerdict(tricky)
    expect(parsed).toMatchObject({ success: true, data: { score: 4 } })
  })

  it('fails loudly on no JSON, malformed JSON, and schema mismatch', () => {
    expect(parseVerdict('I refuse to answer in JSON.')).toMatchObject({ success: false })
    expect(parseVerdict('{"pass": true, "score":')).toMatchObject({ success: false })
    const mismatch = parseVerdict('{"pass": "yes", "score": 11, "issues": "none"}')
    expect(mismatch.success).toBe(false)
    if (!mismatch.success) expect(mismatch.error).toContain('schema mismatch')
  })
})

describe('deriveVerdict', () => {
  it('passes at the threshold and fails just below it', () => {
    expect(deriveVerdict(7)).toBe('pass')
    expect(deriveVerdict(6.9)).toBe('fail')
    expect(deriveVerdict(10)).toBe('pass')
    expect(deriveVerdict(0)).toBe('fail')
  })
})
