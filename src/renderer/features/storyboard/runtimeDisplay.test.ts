import { describe, expect, it } from 'vitest'
import { formatRuntime, runtimeTone } from './runtimeDisplay'

describe('formatRuntime', () => {
  it('formats sub-minute as seconds', () => {
    expect(formatRuntime(42)).toBe('42s')
    expect(formatRuntime(0)).toBe('0s')
  })

  it('formats minutes with a seconds remainder', () => {
    expect(formatRuntime(872)).toBe('14m 32s')
    expect(formatRuntime(840)).toBe('14m')
  })

  it('rounds fractional seconds', () => {
    expect(formatRuntime(59.6)).toBe('1m')
  })

  it('formats hours with zero-padded minutes', () => {
    expect(formatRuntime(3720)).toBe('1h 02m')
    expect(formatRuntime(3600)).toBe('1h')
  })
})

describe('runtimeTone', () => {
  it('is ok without a target', () => {
    expect(runtimeTone(100, null)).toBe('ok')
  })

  it('is ok within ±10% of the target', () => {
    expect(runtimeTone(1620, 1620)).toBe('ok')
    expect(runtimeTone(1459, 1620)).toBe('ok') // -9.9%
    expect(runtimeTone(1781, 1620)).toBe('ok') // +9.9%
  })

  it('flags short and long beyond 10%', () => {
    expect(runtimeTone(872, 1620)).toBe('short')
    expect(runtimeTone(1457, 1620)).toBe('short') // -10.06%
    expect(runtimeTone(1783, 1620)).toBe('long') // +10.06%
  })
})
