/**
 * Color-correction control semantics (RF-EDIT W10) — the ONE definition of
 * what the editor's -100..100 sliders mean, shared by the compositor's wgsl
 * pass (preview + export) and the legacy ffmpeg filter graph.
 *
 * CSS filters and FFmpeg do not share transfer functions. These constants are
 * the intentional render mapping: brightness / 200; contrast and saturation =
 * 1 + value / 100; exposure gamma = 2^(value / 100); temperature = 6500K +
 * value*40K; tint midpoint green/magenta balance = value / 500;
 * shadows/highlights move the 25%/75% curve points by value / 500.
 */

export const COLOR_MAPPING = {
  brightnessDivisor: 200,
  contrastDivisor: 100,
  saturationDivisor: 100,
  exposureDivisor: 100,
  temperatureNeutralKelvin: 6500,
  temperatureKelvinPerPoint: 40,
  tintDivisor: 500,
  curveDivisor: 500
} as const

/** The 8 raw -100..100 control values (structural match for both the editor
 *  document's colorCorrectionSchema and the manifest's renderColorCorrectionSchema). */
export interface ColorCorrectionControls {
  brightness: number
  contrast: number
  saturation: number
  temperature: number
  tint: number
  exposure: number
  highlights: number
  shadows: number
}

/** Shader-ready values: clamped, Kelvin converted to normalized RGB gains. */
export interface ResolvedColorCorrection {
  brightness: number
  contrast: number
  saturation: number
  gamma: number
  /** RGB gains normalized so the neutral 6500K = [1, 1, 1]. */
  temperatureGain: [number, number, number]
  tint: number
  shadowPoint: number
  highlightPoint: number
}

export function isNeutralColorCorrection(color: ColorCorrectionControls): boolean {
  return Object.values(color).every((value) => Math.abs(value) < 1e-9)
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value))
}

/** Same clamps as the ffmpeg lowering (filter-graph colorCorrectionFilters). */
export function resolveColorCorrectionValues(
  color: ColorCorrectionControls
): ResolvedColorCorrection {
  const kelvin = clamp(
    COLOR_MAPPING.temperatureNeutralKelvin +
      color.temperature * COLOR_MAPPING.temperatureKelvinPerPoint,
    1000,
    40000
  )
  return {
    brightness: clamp(color.brightness / COLOR_MAPPING.brightnessDivisor, -1, 1),
    contrast: clamp(1 + color.contrast / COLOR_MAPPING.contrastDivisor, 0, 2),
    saturation: clamp(1 + color.saturation / COLOR_MAPPING.saturationDivisor, 0, 3),
    gamma: clamp(2 ** (color.exposure / COLOR_MAPPING.exposureDivisor), 0.1, 10),
    temperatureGain: kelvinToNormalizedGains(kelvin),
    tint: clamp(color.tint / COLOR_MAPPING.tintDivisor, -1, 1),
    shadowPoint: clamp(0.25 + color.shadows / COLOR_MAPPING.curveDivisor, 0.01, 0.49),
    highlightPoint: clamp(0.75 + color.highlights / COLOR_MAPPING.curveDivisor, 0.51, 0.99)
  }
}

/** Blackbody Kelvin → sRGB (Tanner Helland approximation), 0..255 channels. */
function kelvinToRgb(kelvin: number): [number, number, number] {
  const t = clamp(kelvin, 1000, 40000) / 100
  const red = t <= 66 ? 255 : 329.698727446 * (t - 60) ** -0.1332047592
  const green =
    t <= 66
      ? 99.4708025861 * Math.log(t) - 161.1195681661
      : 288.1221695283 * (t - 60) ** -0.0755148492
  const blue = t >= 66 ? 255 : t <= 19 ? 0 : 138.5177312231 * Math.log(t - 10) - 305.0447927307
  return [clamp(red, 0, 255), clamp(green, 0, 255), clamp(blue, 0, 255)]
}

/** Per-channel gains relative to the neutral 6500K point, so a neutral
 *  temperature yields exactly [1, 1, 1] (no-op). */
export function kelvinToNormalizedGains(kelvin: number): [number, number, number] {
  const neutral = kelvinToRgb(COLOR_MAPPING.temperatureNeutralKelvin)
  const target = kelvinToRgb(kelvin)
  return [target[0] / neutral[0], target[1] / neutral[1], target[2] / neutral[2]]
}
