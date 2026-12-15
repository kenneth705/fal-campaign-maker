import { describe, expect, it } from 'vitest'
import { isAllowedExternalUrl } from './external-links'

describe('isAllowedExternalUrl', () => {
  it('allows exact allowlisted origins and their paths', () => {
    expect(isAllowedExternalUrl('https://fal.ai')).toBe(true)
    expect(isAllowedExternalUrl('https://fal.ai/models')).toBe(true)
    expect(isAllowedExternalUrl('https://github.com/kenneth705/fal-movie-maker')).toBe(true)
  })

  it('rejects lookalike hosts that only share a prefix', () => {
    expect(isAllowedExternalUrl('https://fal.ai.evil.com')).toBe(false)
    expect(isAllowedExternalUrl('https://github.community')).toBe(false)
  })

  it('rejects other schemes and hosts', () => {
    expect(isAllowedExternalUrl('http://fal.ai')).toBe(false)
    expect(isAllowedExternalUrl('file:///etc/passwd')).toBe(false)
    expect(isAllowedExternalUrl('https://example.com')).toBe(false)
  })
})
