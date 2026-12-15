import { describe, expect, it } from 'vitest'
import { control, currentSeconds, initialPlayerState, reducePlayerMessage } from './html-player-state'

const fps = { numerator: 30, denominator: 1 }

describe('reducePlayerMessage', () => {
  it('tracks ready, timeline, state and autoplay messages from the runtime', () => {
    let s = initialPlayerState(30, 8)
    s = reducePlayerMessage(s, { source: 'hf-preview', type: 'ready', fps })
    expect(s.ready).toBe(true)
    s = reducePlayerMessage(s, { source: 'hf-preview', type: 'timeline', durationSeconds: 7.5, fps: { numerator: 24000, denominator: 1001 } })
    expect(s.loaded).toBe(true)
    expect(s.durationSeconds).toBe(7.5)
    expect(s.fps).toBeCloseTo(23.976, 3)
    s = reducePlayerMessage(s, { source: 'hf-preview', type: 'state', frame: 60, isPlaying: true, muted: false, fps })
    expect(s.isPlaying).toBe(true)
    expect(currentSeconds(s)).toBe(2)
    s = reducePlayerMessage(s, { source: 'hf-preview', type: 'media-autoplay-blocked' })
    expect(s.autoplayBlocked).toBe(true)
  })

  it('ignores foreign and unchanged messages without a new object', () => {
    const s = reducePlayerMessage(initialPlayerState(30, 8), { source: 'hf-preview', type: 'state', frame: 3, isPlaying: false, muted: false })
    expect(reducePlayerMessage(s, { source: 'hf-preview', type: 'state', frame: 3, isPlaying: false, muted: false })).toBe(s)
    expect(reducePlayerMessage(s, { source: 'other', type: 'state', frame: 9 })).toBe(s)
    expect(reducePlayerMessage(s, 'hello')).toBe(s)
    expect(reducePlayerMessage(s, null)).toBe(s)
    expect(reducePlayerMessage(s, { source: 'hf-preview', type: 'timeline', durationSeconds: -1 }).durationSeconds).toBe(8)
  })

  it('reads bridge font failures and layout', () => {
    let s = initialPlayerState(30, 8)
    s = reducePlayerMessage(s, { source: 'cm-bridge', type: 'fonts', loaded: ['Focal'], failed: ['HAL Timezone', 'HAL Timezone', 3] })
    expect(s.failedFonts).toEqual(['HAL Timezone'])
    s = reducePlayerMessage(s, { source: 'cm-bridge', type: 'layout', width: 1080, height: 1080, layers: [{ id: 'cta', role: 'cta', kind: 'text', x: 1, y: 2, w: 3, h: 4 }] })
    expect(s.layers?.[0]?.id).toBe('cta')
  })

  it('builds runtime control messages', () => {
    expect(control.play()).toEqual({ source: 'hf-parent', type: 'control', action: 'play' })
    expect(control.seek(-2)).toEqual({ source: 'hf-parent', type: 'control', action: 'seek', timeSeconds: 0 })
    expect(control.muted(true)).toEqual({ source: 'hf-parent', type: 'control', action: 'set-muted', muted: true })
  })
})
