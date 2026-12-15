import { describe, expect, it } from 'vitest'
import { fadeEnvelope } from './campaign-audio'

describe('fadeEnvelope', () => {
  it('is chronological and never overwrites the initial silence', () => {
    const env = fadeEnvelope(0, 1, 0.3, 1.2, 1)
    expect(env[0]).toEqual({ t: 0, value: 0, ramp: false })
    for (let i = 1; i < env.length; i++) expect(env[i]!.t).toBeGreaterThanOrEqual(env[i - 1]!.t)
    expect(env.at(-1)).toMatchObject({ t: 1, value: 0 })
  })
  it('holds peak without fades', () => {
    expect(fadeEnvelope(2, 5, 0, 0, 0.5)).toEqual([{ t: 2, value: 0.5, ramp: false }])
  })
})
