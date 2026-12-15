/**
 * Pure message handling for HtmlPlayer: folds HyperFrames runtime
 * (`hf-preview`) and Campaign Maker bridge (`cm-bridge`) messages into player
 * state, and builds the parent → frame control messages. See the protocol
 * notes at the top of `@shared/campaign/design-compile.ts`.
 */
import type { BridgeLayerRect } from '@shared/campaign/hf-bridge'

export interface HtmlPlayerState {
  /** Runtime listener installed. */
  ready: boolean
  /** Timeline known (duration + fps). */
  loaded: boolean
  frame: number
  fps: number
  durationSeconds: number
  isPlaying: boolean
  muted: boolean
  autoplayBlocked: boolean
  failedFonts: string[]
  layers: BridgeLayerRect[] | null
  /** Last runtime diagnostic (shown only in dev tooling). */
  diagnostic: string | null
}

export function initialPlayerState(fps: number, durationSeconds: number): HtmlPlayerState {
  return {
    ready: false,
    loaded: false,
    frame: 0,
    fps,
    durationSeconds,
    isPlaying: false,
    muted: false,
    autoplayBlocked: false,
    failedFonts: [],
    layers: null,
    diagnostic: null
  }
}

function fpsOf(data: Record<string, unknown>, fallback: number): number {
  const fps = data['fps'] as { numerator?: unknown; denominator?: unknown } | undefined
  const n = Number(fps?.numerator)
  const d = Number(fps?.denominator)
  return Number.isFinite(n) && Number.isFinite(d) && n > 0 && d > 0 ? n / d : fallback
}

/** Returns the same object when the message is irrelevant (cheap React bail-out). */
export function reducePlayerMessage(state: HtmlPlayerState, raw: unknown): HtmlPlayerState {
  if (!raw || typeof raw !== 'object') return state
  const data = raw as Record<string, unknown>
  if (data['source'] === 'cm-bridge') {
    if (data['type'] === 'fonts' && Array.isArray(data['failed'])) {
      const failed = (data['failed'] as unknown[]).filter((f): f is string => typeof f === 'string')
      return { ...state, failedFonts: [...new Set(failed)] }
    }
    if (data['type'] === 'layout' && Array.isArray(data['layers'])) {
      return { ...state, layers: data['layers'] as BridgeLayerRect[] }
    }
    return state
  }
  if (data['source'] !== 'hf-preview') return state
  switch (data['type']) {
    case 'ready':
      return state.ready ? state : { ...state, ready: true }
    case 'timeline': {
      const duration = Number(data['durationSeconds'])
      return {
        ...state,
        loaded: true,
        fps: fpsOf(data, state.fps),
        durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : state.durationSeconds
      }
    }
    case 'state': {
      const frame = Number(data['frame'])
      const next = {
        frame: Number.isFinite(frame) && frame >= 0 ? frame : state.frame,
        isPlaying: data['isPlaying'] === true,
        muted: data['muted'] === true
      }
      if (next.frame === state.frame && next.isPlaying === state.isPlaying && next.muted === state.muted) return state
      return { ...state, ...next, fps: fpsOf(data, state.fps) }
    }
    case 'media-autoplay-blocked':
      return { ...state, autoplayBlocked: true }
    case 'diagnostic':
      return { ...state, diagnostic: String(data['code'] ?? 'diagnostic') }
    default:
      return state
  }
}

export function currentSeconds(state: HtmlPlayerState): number {
  return state.fps > 0 ? state.frame / state.fps : 0
}

export type ControlMessage =
  | { source: 'hf-parent'; type: 'control'; action: 'play' | 'pause' }
  | { source: 'hf-parent'; type: 'control'; action: 'seek'; timeSeconds: number }
  | { source: 'hf-parent'; type: 'control'; action: 'set-muted'; muted: boolean }

export const control = {
  play: (): ControlMessage => ({ source: 'hf-parent', type: 'control', action: 'play' }),
  pause: (): ControlMessage => ({ source: 'hf-parent', type: 'control', action: 'pause' }),
  seek: (timeSeconds: number): ControlMessage => ({
    source: 'hf-parent',
    type: 'control',
    action: 'seek',
    timeSeconds: Math.max(0, timeSeconds)
  }),
  muted: (muted: boolean): ControlMessage => ({ source: 'hf-parent', type: 'control', action: 'set-muted', muted })
}
