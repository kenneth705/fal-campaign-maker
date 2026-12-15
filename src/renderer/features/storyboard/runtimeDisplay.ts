/** Runtime formatting + target-tolerance math for the film length budget. */

/** ±10% of target counts as on-budget — mirrors main's expand threshold. */
export const RUNTIME_TOLERANCE = 0.1

export function formatRuntime(totalSeconds: number): string {
  const s = Math.round(totalSeconds)
  if (s < 60) return `${s}s`
  const minutes = Math.floor(s / 60)
  const seconds = s % 60
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rem = minutes % 60
  return rem > 0 ? `${hours}h ${String(rem).padStart(2, '0')}m` : `${hours}h`
}

export type RuntimeTone = 'ok' | 'short' | 'long'

/** How the planned total sits against the target (no target = always 'ok'). */
export function runtimeTone(totalSeconds: number, targetSeconds: number | null): RuntimeTone {
  if (targetSeconds == null || targetSeconds <= 0) return 'ok'
  const delta = (totalSeconds - targetSeconds) / targetSeconds
  if (delta < -RUNTIME_TOLERANCE) return 'short'
  if (delta > RUNTIME_TOLERANCE) return 'long'
  return 'ok'
}
