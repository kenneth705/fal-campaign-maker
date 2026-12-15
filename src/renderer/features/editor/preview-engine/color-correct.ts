/**
 * Color-correction lowering (RF-EDIT W10): a clip's stored -100..100 controls
 * → one compositor effect pass with shader-ready uniforms. The semantics live
 * in @shared/render/color-mapping (shared with the legacy ffmpeg lowering);
 * the packing contract mirrors rust pack_color_correct / color_correct.wgsl.
 */
import type { ColorCorrection } from '@shared/editor/document'
import {
  isNeutralColorCorrection,
  resolveColorCorrectionValues
} from '@shared/render/color-mapping'
import type { EffectPassDescriptor } from './types'

/** null when there is nothing to do (no correction, or all-neutral values). */
export function colorCorrectPass(
  color: ColorCorrection | null | undefined
): EffectPassDescriptor | null {
  if (!color || isNeutralColorCorrection(color)) return null
  const resolved = resolveColorCorrectionValues(color)
  return {
    shader: 'color-correct',
    uniforms: {
      u_brightness: resolved.brightness,
      u_contrast: resolved.contrast,
      u_saturation: resolved.saturation,
      u_gamma: resolved.gamma,
      u_temperature_gain: resolved.temperatureGain,
      u_tint: resolved.tint,
      u_shadow_point: resolved.shadowPoint,
      u_highlight_point: resolved.highlightPoint
    }
  }
}
