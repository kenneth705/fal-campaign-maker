import { describe, expect, it } from 'vitest'
import { unsupportedClaims } from './claims'

const brief = (claims: Array<{ claim: string; evidence?: string | null }>, requiredCopy: string[] = []) => ({ claims: claims.map((c) => ({ claim: c.claim, evidence: c.evidence ?? null })), requiredCopy })

describe('unsupportedClaims', () => {
  it('flags a superlative the brief did not approve', () => {
    expect(unsupportedClaims('Meet H3 Max, our fastest, highest-quality video model.', brief([{ claim: 'Cinematic 1080p with synchronised sound' }]))).toEqual(['fastest', 'highest-quality'])
  })
  it('allows claims in the approved list and required copy', () => {
    expect(unsupportedClaims('Faster than real time. The best take.', brief([{ claim: 'Faster than real time generation' }], ['The best take']))).toEqual([])
  })
  it('treats claims marked unconfirmed as not approved', () => {
    expect(unsupportedClaims('Our fastest model yet.', brief([{ claim: 'Fastest video model (unconfirmed)' }]))).toEqual(['fastest'])
  })
  it('flags numbers and multipliers, leaves plain copy alone', () => {
    expect(unsupportedClaims('10x cheaper renders', brief([]))).toEqual(['10x'])
    expect(unsupportedClaims('One line. One finished take.', brief([]))).toEqual([])
  })
})
