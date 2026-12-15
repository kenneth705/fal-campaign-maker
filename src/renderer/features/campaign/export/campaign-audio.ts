/**
 * Campaign audio: offline mixdown + separate stems (spec §8 — VO, music and
 * SFX stay separately editable and export separately). Gains/fades follow the
 * composition's audio items exactly; nothing is time-stretched or truncated.
 */
import type { AudioItem, AudioRole, CampaignComposition } from '@shared/campaign/composition'

export const SAMPLE_RATE = 48000

async function decode(url: string, cache: Map<string, AudioBuffer>): Promise<AudioBuffer> {
  const hit = cache.get(url)
  if (hit) return hit
  const response = await fetch(url)
  if (!response.ok) throw new Error(`audio fetch ${response.status} for ${url}`)
  const bytes = await response.arrayBuffer()
  const ctx = new OfflineAudioContext(2, SAMPLE_RATE, SAMPLE_RATE)
  const buffer = await ctx.decodeAudioData(bytes)
  cache.set(url, buffer)
  return buffer
}

const dbToGain = (db: number): number => Math.pow(10, db / 20)

export function fadeEnvelope(start: number, end: number, fadeIn: number, fadeOut: number, peak: number): Array<{ t: number; value: number; ramp: boolean }> {
  const length = Math.max(0, end - start)
  let fi = Math.max(0, fadeIn)
  let fo = Math.max(0, fadeOut)
  if (fi + fo > length && fi + fo > 0) {
    const k = length / (fi + fo)
    fi *= k
    fo *= k
  }
  const out: Array<{ t: number; value: number; ramp: boolean }> = [{ t: start, value: fi > 0 ? 0 : peak, ramp: false }]
  if (fi > 0) out.push({ t: start + fi, value: peak, ramp: true })
  if (fo > 0) {
    out.push({ t: end - fo, value: peak, ramp: false })
    out.push({ t: end, value: 0, ramp: true })
  }
  return out
}

async function render(
  items: AudioItem[],
  duration: number,
  urlFor: (revisionId: string) => string,
  cache: Map<string, AudioBuffer>
): Promise<AudioBuffer | null> {
  if (items.length === 0) return null
  const length = Math.max(1, Math.ceil(duration * SAMPLE_RATE))
  const ctx = new OfflineAudioContext(2, length, SAMPLE_RATE)
  for (const item of items) {
    const buffer = await decode(urlFor(item.media.revisionId), cache)
    const source = ctx.createBufferSource()
    source.buffer = buffer
    const gain = ctx.createGain()
    const peak = dbToGain(item.gainDb)
    const start = item.start
    const end = Math.min(duration, item.start + item.duration)
    // One chronological envelope, clipped to the item: fades that would
    // overlap are shortened proportionally instead of fighting each other.
    for (const e of fadeEnvelope(start, end, item.fadeIn, item.fadeOut, peak)) {
      if (e.ramp) gain.gain.linearRampToValueAtTime(e.value, e.t)
      else gain.gain.setValueAtTime(e.value, e.t)
    }
    source.connect(gain).connect(ctx.destination)
    source.start(start, item.mediaIn, Math.max(0, end - start))
  }
  return ctx.startRendering()
}

export interface CampaignAudioRender {
  mix: AudioBuffer | null
  stems: Partial<Record<AudioRole, AudioBuffer>>
}

export async function renderCampaignAudio(
  doc: CampaignComposition,
  urlFor: (revisionId: string) => string
): Promise<CampaignAudioRender> {
  const cache = new Map<string, AudioBuffer>()
  const audible = doc.audio.filter((a) => !a.muted)
  const mix = await render(audible, doc.output.duration, urlFor, cache)
  const stems: CampaignAudioRender['stems'] = {}
  for (const role of ['vo', 'music', 'sfx'] as const) {
    const items = doc.audio.filter((a) => a.role === role)
    const stem = await render(items, doc.output.duration, urlFor, cache)
    if (stem) stems[role] = stem
  }
  return { mix, stems }
}

/** 16-bit PCM WAV. */
export function encodeWav(buffer: AudioBuffer): Uint8Array<ArrayBuffer> {
  const channels = buffer.numberOfChannels
  const frames = buffer.length
  const bytes = new ArrayBuffer(44 + frames * channels * 2)
  const v = new DataView(bytes)
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i))
  }
  str(0, 'RIFF')
  v.setUint32(4, 36 + frames * channels * 2, true)
  str(8, 'WAVE')
  str(12, 'fmt ')
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, channels, true)
  v.setUint32(24, buffer.sampleRate, true)
  v.setUint32(28, buffer.sampleRate * channels * 2, true)
  v.setUint16(32, channels * 2, true)
  v.setUint16(34, 16, true)
  str(36, 'data')
  v.setUint32(40, frames * channels * 2, true)
  const data = Array.from({ length: channels }, (_, c) => buffer.getChannelData(c))
  let o = 44
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels; c++) {
      const sample = Math.max(-1, Math.min(1, data[c]![i]!))
      v.setInt16(o, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true)
      o += 2
    }
  }
  return new Uint8Array(bytes)
}

export function srtFromCaptions(doc: CampaignComposition): string | null {
  if (!doc.captions?.segments.length) return null
  const ts = (t: number) => {
    const ms = Math.round(t * 1000)
    const h = Math.floor(ms / 3_600_000)
    const m = Math.floor((ms % 3_600_000) / 60_000)
    const s = Math.floor((ms % 60_000) / 1000)
    const r = ms % 1000
    const p = (n: number, w = 2) => String(n).padStart(w, '0')
    return `${p(h)}:${p(m)}:${p(s)},${p(r, 3)}`
  }
  return (
    doc.captions.segments
      .map((seg, i) => `${i + 1}\n${ts(seg.start)} --> ${ts(Math.min(seg.end, doc.output.duration))}\n${seg.text}`)
      .join('\n\n') + '\n'
  )
}
