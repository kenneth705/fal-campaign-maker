import type { ControlSummary } from '../domain/jobs'
import { AppError } from '../ipc/envelope'

export function minDurationFromControls(
  controls: ReadonlyArray<Pick<ControlSummary, 'control' | 'enumValues' | 'minimum'>>
): number {
  const duration = controls.find(({ control }) => control === 'durationSeconds')
  if (!duration) {
    throw new AppError(
      'INVALID_INPUT',
      'Endpoint has no durationSeconds control; cannot determine the minimum duration'
    )
  }
  const candidates = duration.enumValues?.map(Number).filter(Number.isFinite) ?? []
  if (candidates.length > 0) return Math.min(...candidates)
  if (duration.minimum !== undefined) return duration.minimum
  throw new AppError('INVALID_INPUT', 'Endpoint cannot determine the minimum duration')
}
