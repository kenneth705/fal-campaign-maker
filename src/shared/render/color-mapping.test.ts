import { describe, expect, it } from 'vitest'
import {
  COLOR_MAPPING,
  isNeutralColorCorrection,
  kelvinToNormalizedGains,
  resolveColorCorrectionValues
} from './color-mapping'

const NEUTRAL = {
  brightness: 0,
  contrast: 0,
  saturation: 0,
  temperature: 0,
  tint: 0,
  exposure: 0,
  highlights: 0,
  shadows: 0
}

describe('color-mapping', () => {
  it('keeps the documented control divisors (shared with the ffmpeg lowering)', () => {
    expect(COLOR_MAPPING).toEqual({
      brightnessDivisor: 200,
      contrastDivisor: 100,
      saturationDivisor: 100,
      exposureDivisor: 100,
      temperatureNeutralKelvin: 6500,
      temperatureKelvinPerPoint: 40,
      tintDivisor: 500,
      curveDivisor: 500
    })
  })

  it('detects the all-zero neutral', () => {
    expect(isNeutralColorCorrection(NEUTRAL)).toBe(true)
    expect(isNeutralColorCorrection({ ...NEUTRAL, tint: 1 })).toBe(false)
  })

  it('resolves a neutral correction to identity values', () => {
    const resolved = resolveColorCorrectionValues(NEUTRAL)
    expect(resolved.brightness).toBe(0)
    expect(resolved.contrast).toBe(1)
    expect(resolved.saturation).toBe(1)
    expect(resolved.gamma).toBe(1)
    expect(resolved.tint).toBe(0)
    expect(resolved.shadowPoint).toBeCloseTo(0.25, 9)
    expect(resolved.highlightPoint).toBeCloseTo(0.75, 9)
    expect(resolved.temperatureGain[0]).toBeCloseTo(1, 9)
    expect(resolved.temperatureGain[1]).toBeCloseTo(1, 9)
    expect(resolved.temperatureGain[2]).toBeCloseTo(1, 9)
  })

  it('applies the ffmpeg-lowering clamps at the extremes', () => {
    const maxed = resolveColorCorrectionValues({
      ...NEUTRAL,
      brightness: 100,
      contrast: 100,
      saturation: 100,
      exposure: 100,
      shadows: 100,
      highlights: -100
    })
    expect(maxed.brightness).toBe(0.5) // 100/200
    expect(maxed.contrast).toBe(2)
    expect(maxed.saturation).toBe(2)
    expect(maxed.gamma).toBe(2) // 2^(100/100)
    expect(maxed.shadowPoint).toBeCloseTo(0.45, 9) // 0.25 + 100/500
    expect(maxed.highlightPoint).toBeCloseTo(0.55, 9) // 0.75 - 100/500 (floor 0.51 unreachable from valid input)

    const floored = resolveColorCorrectionValues({ ...NEUTRAL, contrast: -100, exposure: -1000 })
    expect(floored.contrast).toBe(0)
    expect(floored.gamma).toBe(0.1) // clamp floor
  })

  it('temperature gains: warmer (lower Kelvin) boosts red, cooler boosts blue', () => {
    const warm = kelvinToNormalizedGains(4500)
    expect(warm[0]).toBeGreaterThan(warm[2])
    const cool = kelvinToNormalizedGains(8500)
    expect(cool[2]).toBeGreaterThan(cool[0])
  })
})
