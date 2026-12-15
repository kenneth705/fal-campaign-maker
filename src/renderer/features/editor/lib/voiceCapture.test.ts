import { describe, expect, it } from 'vitest'
import {
  CLONE_SAMPLE_WARN_SECONDS,
  isShortForCloning,
  pickCaptureSpan
} from './voiceCapture'

function segment(id: string, startSeconds: number, endSeconds: number, text = `line ${id}`) {
  return { id, text, startSeconds, endSeconds }
}

describe('pickCaptureSpan', () => {
  it('picks the longest single segment, not the first', () => {
    const span = pickCaptureSpan([
      segment('a', 0, 2),
      segment('b', 5, 17),
      segment('c', 20, 24)
    ])
    expect(span).toMatchObject({ segmentId: 'b', startSeconds: 5, endSeconds: 17 })
    expect(span?.durationSeconds).toBeCloseTo(12)
  })

  it('never stitches segments together — the span is exactly one segment', () => {
    const span = pickCaptureSpan([segment('a', 0, 4), segment('b', 6, 9)])
    expect(span?.segmentId).toBe('a')
    expect(span?.durationSeconds).toBeCloseTo(4)
  })

  it('returns null for no segments', () => {
    expect(pickCaptureSpan([])).toBeNull()
  })

  it('skips zero- and negative-length segments instead of capturing silence', () => {
    expect(pickCaptureSpan([segment('a', 3, 3), segment('b', 5, 4)])).toBeNull()
    expect(pickCaptureSpan([segment('a', 3, 3), segment('b', 1, 2)])?.segmentId).toBe('b')
  })

  it('carries the segment text so the dialog can quote what will be sampled', () => {
    expect(pickCaptureSpan([segment('a', 0, 1, 'We are not going back.')])?.text).toBe(
      'We are not going back.'
    )
  })
})

describe('isShortForCloning', () => {
  it('warns strictly under the MiniMax minimum and not at it', () => {
    expect(isShortForCloning(CLONE_SAMPLE_WARN_SECONDS - 0.01)).toBe(true)
    expect(isShortForCloning(CLONE_SAMPLE_WARN_SECONDS)).toBe(false)
    expect(isShortForCloning(CLONE_SAMPLE_WARN_SECONDS + 5)).toBe(false)
  })
})
