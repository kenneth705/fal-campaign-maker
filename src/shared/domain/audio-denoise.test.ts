import { describe, expect, it } from 'vitest'
import { checkDenoiseDuration, DENOISE_DRIFT_TOLERANCE_SECONDS } from './audio-denoise'

describe('checkDenoiseDuration', () => {
  it('accepts output within 150ms of the source span', () => {
    expect(checkDenoiseDuration(2, 2.149)).toMatchObject({
      ok: true,
      toleranceSeconds: DENOISE_DRIFT_TOLERANCE_SECONDS
    })
    expect(checkDenoiseDuration(2, 1.85).ok).toBe(true)
  })

  it('rejects larger drift and missing durations', () => {
    expect(checkDenoiseDuration(2, 2.151).ok).toBe(false)
    expect(checkDenoiseDuration(2, undefined).ok).toBe(false)
  })
})
