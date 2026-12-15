import type { AudioItem } from '@shared/campaign/composition'

export function gainToVolume(gainDb: number): number {
  return Math.max(0, Math.min(1, Math.pow(10, gainDb / 20)))
}

/** Fade multiplier for composition time `t` inside an item's window. */
export function fadeFactor(
  item: Pick<AudioItem, 'start' | 'duration' | 'fadeIn' | 'fadeOut'>,
  t: number
): number {
  const local = t - item.start
  let f = 1
  if (item.fadeIn > 0) f = Math.min(f, local / item.fadeIn)
  if (item.fadeOut > 0) f = Math.min(f, (item.duration - local) / item.fadeOut)
  return Math.max(0, Math.min(1, f))
}

const DRIFT_SEC = 0.3

/** Keeps one HTMLAudioElement per unmuted stem in step with the preview clock. */
export class AudioSync {
  private readonly tracks: Array<{ item: AudioItem; el: HTMLAudioElement }>

  constructor(projectId: string, items: readonly AudioItem[]) {
    this.tracks = items
      .filter((item) => !item.muted)
      .map((item) => {
        const el = new Audio(`falmm-media://media/${projectId}/${item.media.revisionId}`)
        el.preload = 'auto'
        return { item, el }
      })
  }

  sync(t: number, playing: boolean): void {
    for (const { item, el } of this.tracks) {
      const inside = t >= item.start && t < item.start + item.duration
      if (!playing || !inside) {
        if (!el.paused) el.pause()
        continue
      }
      const target = item.mediaIn + (t - item.start)
      el.volume = gainToVolume(item.gainDb) * fadeFactor(item, t)
      if (el.paused) {
        el.currentTime = target
        void el.play().catch(() => undefined)
      } else if (Math.abs(el.currentTime - target) > DRIFT_SEC) {
        el.currentTime = target
      }
    }
  }

  dispose(): void {
    for (const { el } of this.tracks) {
      el.pause()
      el.removeAttribute('src')
      el.load()
    }
    this.tracks.length = 0
  }
}
