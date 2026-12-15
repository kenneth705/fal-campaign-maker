/**
 * Rapid-fire showcase montage for video documents.
 *
 * H3 Max can't generate sub-second clips, so the pipeline generates several
 * 5 s shots with continuous motion and this module cuts short slices from
 * different points of each, sequenced hard-cut style ("holy crap, so much it
 * can do"). Choreography adapts the HyperFrames motion doctrine (Apache-2.0,
 * see THIRD_PARTY_NOTICES): build → breathe → resolve, a distinct entrance per
 * kinetic beat (kinetic-beat-slam), hard cuts for energy, spring pop for the
 * mark, a CTA press, and a slow camera push on the hero footage.
 *
 * Pure and deterministic: same inputs → same document.
 */
import { compositionSchema, type CampaignComposition, type MediaRef, type TextStyle, type VisualLayer } from './composition'
import { presetTracks, type AnimationPreset } from './ops'
import { layoutUnit, safeRegion } from './resolve'
import { estimateTextWidth } from './text-metrics'

export interface MontageClip {
  media: MediaRef
  mediaDuration: number
  subject: string
}

export interface MontagePlan {
  clips: MontageClip[]
  beats: string[]
  /** Beat typography (usually the headline face). */
  beatStyle: Pick<TextStyle, 'fontFamily' | 'postscriptName' | 'fontWeight' | 'color'>
  /**
   * Supplied footage (the user's own clips): longer cuts that land on the
   * given cut points (e.g. voiceover cue starts) and slices spread across each
   * whole clip instead of the generated-shot 0.4–0.7 s rapid fire.
   */
  pacing?: { kind: 'supplied'; cutPoints?: number[] }
}

export interface CutOptions {
  /** Slice lengths to cycle (seconds). */
  pattern?: number[]
  /** Preferred cut times inside the window (segments are kept between min/max). */
  cutPoints?: number[]
  minLen?: number
  maxLen?: number
  /** Spread each clip's slices evenly across its whole length. */
  spread?: boolean
}

/** Supplied-footage rhythm: readable gameplay/b-roll beats, still varied. */
export const SUPPLIED_CUT_PATTERN = [1.6, 1.2, 1.9, 1.35, 1.7, 1.25]

/** Slice lengths cycle through this pattern (varied rhythm, 0.4–0.7 s). */
const CUT_PATTERN = [0.55, 0.42, 0.62, 0.45, 0.5, 0.68, 0.4, 0.58]
/** Each beat enters on a different axis — never one reused helper. */
const BEAT_ENTRANCES: Array<{ preset: AnimationPreset; easing: 'expoOut' | 'power3Out' | 'spring' | 'power4Out' }> = [
  { preset: 'slamIn', easing: 'expoOut' },
  { preset: 'flyInLeft', easing: 'power4Out' },
  { preset: 'popIn', easing: 'spring' },
  { preset: 'riseIn', easing: 'power3Out' }
]

const r3 = (n: number): number => Math.round(n * 1000) / 1000

export function montageWindow(duration: number): { start: number; end: number } {
  const start = r3(Math.min(3.2, duration * 0.22))
  const end = r3(duration - Math.max(4.5, duration * 0.32))
  return { start, end: Math.max(start + 1.5, end) }
}

/** The cut list: [start, end, clipIndex, mediaIn] — round-robin over clips, never the same moment twice. */
export function montageCuts(clips: MontageClip[], window: { start: number; end: number }, options: CutOptions = {}): Array<{ start: number; end: number; clip: number; mediaIn: number }> {
  const cuts: Array<{ start: number; end: number; clip: number; mediaIn: number }> = []
  if (!clips.length) return cuts
  const pattern = options.pattern ?? CUT_PATTERN
  // 1. Segment boundaries: cut points when given (kept between min/max), else the pattern.
  const bounds: number[] = [window.start]
  const points = (options.cutPoints ?? []).filter((p) => p > window.start && p < window.end).sort((a, b) => a - b)
  const minLen = options.minLen ?? 0.2
  const maxLen = options.maxLen ?? Infinity
  let n = 0
  while (bounds.at(-1)! < window.end - 0.2) {
    const t = bounds.at(-1)!
    const next = points.find((p) => p - t >= minLen)
    let len = next !== undefined && next - t <= maxLen ? next - t : pattern[n % pattern.length]!
    len = Math.min(len, window.end - t)
    // Never leave a sliver at the end: fold it into this cut.
    if (options.minLen !== undefined && window.end - (t + len) < Math.max(0.2, minLen * 0.6)) len = window.end - t
    bounds.push(t + len)
    n++
  }
  // 2. Clips round-robin; each reuse shows a different moment.
  const segments = bounds.slice(1).map((end, i) => ({ start: bounds[i]!, end }))
  const usesTotal = clips.map((_, c) => segments.filter((_, i) => i % clips.length === c).length)
  const uses = clips.map(() => 0)
  segments.forEach((seg, i) => {
    const clip = i % clips.length
    const c = clips[clip]!
    const len = seg.end - seg.start
    const usable = Math.max(0.1, c.mediaDuration - len - 0.3)
    const mediaIn = options.spread
      ? r3(Math.min(usable, 0.3 + (usable - 0.3) * ((uses[clip]! + 0.5) / Math.max(1, usesTotal[clip]!))))
      : // Walk through the clip on each reuse so every slice shows new motion.
        r3((0.35 + uses[clip]! * 1.7) % usable)
    uses[clip]!++
    cuts.push({ start: r3(seg.start), end: r3(seg.end), clip, mediaIn })
  })
  return cuts
}

export function applyMontage(input: CampaignComposition, plan: MontagePlan): CampaignComposition {
  if (input.output.kind !== 'video' || plan.clips.length === 0) return input
  const doc: CampaignComposition = structuredClone(input)
  const D = doc.output.duration
  const win = montageWindow(D)
  const footageIndex = doc.layers.findIndex((l) => l.role === 'footage')
  const footage = doc.layers[footageIndex]
  const fullBleed = footage?.placement ?? {
    anchor: [0.5, 0.5] as [number, number],
    offset: [0, 0] as [number, number],
    pivot: [0.5, 0.5] as [number, number],
    size: { basis: 'frame' as const, w: 1, h: 1 },
    relativeTo: 'frame' as const
  }

  // 1. Montage slices, stacked right above the hero footage.
  const cutOptions: CutOptions = plan.pacing?.kind === 'supplied'
    ? { pattern: SUPPLIED_CUT_PATTERN, cutPoints: plan.pacing.cutPoints, minLen: 0.9, maxLen: 2.4, spread: true }
    : {}
  const slices: VisualLayer[] = montageCuts(plan.clips, win, cutOptions).map((cut, n) => ({
    id: `montage-cut-${n + 1}`,
    name: `Montage ${n + 1} · ${plan.clips[cut.clip]!.subject}`,
    role: 'footage',
    slot: `montage-${cut.clip}`,
    group: 'Montage',
    visible: true,
    locked: false,
    pinned: false,
    placement: structuredClone(fullBleed),
    transform: { scale: 1, rotation: 0, opacity: 1 },
    tracks: [],
    timing: { start: cut.start, end: cut.end },
    kind: 'video',
    media: plan.clips[cut.clip]!.media,
    fit: 'cover',
    focal: [0.5, 0.5],
    mediaIn: cut.mediaIn,
    mediaDuration: plan.clips[cut.clip]!.mediaDuration,
    useOwnAudio: false
  }))
  doc.layers.splice(footageIndex + 1, 0, ...slices)

  // 2. Kinetic beats over the montage: one per equal slot, distinct entrances, hard-cut exits.
  const beats = plan.beats.slice(0, 4)
  const headline = doc.layers.find((l) => l.kind === 'text' && l.role === 'headline')
  const baseSize = headline && headline.kind === 'text' ? headline.style.fontSize : 0.1
  const slot = (win.end - win.start) / Math.max(1, beats.length)
  // One shared beat size, capped so the widest beat fits its 0.92-wide box
  // with room for the entrance overshoot (seen live: 1.7× the headline size
  // pushed "Faster." past the frame edge on 9:16).
  const tracking = -20
  const safe = safeRegion(doc)
  const boxU = (0.92 * safe.w) / layoutUnit(safe)
  const font = { family: plan.beatStyle.fontFamily, weight: plan.beatStyle.fontWeight ?? 500 }
  const widestEm = Math.max(0.01, ...beats.map((word) => estimateTextWidth(word, font, 1, tracking)))
  const beatSize = r3(Math.min(baseSize * 1.7, (boxU * 0.86) / widestEm))
  // Keep beats clear of the burned-in caption band (placed before the montage
  // existed; seen live on Stories 1440×2560: captions sat on top of "Faster.").
  const cap = doc.captions?.placement
  const capBottom = cap && cap.relativeTo === 'safe' && cap.pivot[1] === 1 ? cap.anchor[1] : 0
  const beatHalf = (beatSize * layoutUnit(safe) * 0.98) / safe.h / 2
  const beatY = r3(Math.min(0.8, Math.max(0.36, capBottom + beatHalf + 0.04)))
  beats.forEach((word, i) => {
    const start = r3(win.start + slot * i + 0.08)
    const end = r3(win.start + slot * (i + 1))
    const layer: VisualLayer = {
      id: `beat-${i + 1}`,
      name: `Beat ${i + 1}`,
      role: 'body',
      slot: 'beat',
      group: 'Kinetic beats',
      visible: true,
      locked: false,
      pinned: false,
      // Upper-middle: clear of the caption band and the logo.
      placement: { anchor: [0.5, beatY], offset: [0, 0], pivot: [0.5, 0.5], size: { basis: 'region', w: 0.92 }, relativeTo: 'safe' },
      transform: { scale: 1, rotation: 0, opacity: 1 },
      tracks: [],
      timing: { start, end },
      kind: 'text',
      text: word,
      style: {
        fontFamily: plan.beatStyle.fontFamily,
        postscriptName: plan.beatStyle.postscriptName,
        fontWeight: plan.beatStyle.fontWeight,
        italic: false,
        fontSize: beatSize,
        lineHeight: 0.98,
        tracking,
        align: 'center',
        color: plan.beatStyle.color,
        uppercase: false,
        stroke: { color: '#0A0612', width: 0.004 },
        shadow: { color: '#000000', opacity: 0.7, angle: 120, distance: 0.005, size: 0.02 }
      }
    }
    const entrance = BEAT_ENTRANCES[i % BEAT_ENTRANCES.length]!
    layer.tracks = presetTracks(doc, layer, entrance.preset, start, Math.min(0.45, slot * 0.4), entrance.easing)
    doc.layers.push(layer)
  })

  // 3. Build / resolve: intro title, then the lockup returns after the montage.
  const outroStart = win.end
  const retime = (id: string, timing: { start: number; end: number }, preset: AnimationPreset, at: number, dur: number, easing: Parameters<typeof presetTracks>[5]) => {
    const layer = doc.layers.find((l) => l.id === id)
    if (!layer) return
    layer.timing = { start: r3(timing.start), end: r3(timing.end) }
    layer.tracks = [...layer.tracks.filter((t) => !t.source?.startsWith('preset:')), ...presetTracks(doc, layer, preset, r3(at), dur, easing)]
  }
  const intro = doc.layers.find((l) => l.id === 'headline')
  if (intro) {
    const outro: VisualLayer = { ...structuredClone(intro), id: 'headline-outro', name: 'Headline (end card)' }
    doc.layers.splice(doc.layers.indexOf(intro) + 1, 0, outro)
    retime('headline', { start: 0, end: win.start }, 'slamIn', 0.25, 0.5, 'expoOut')
    retime('headline-outro', { start: outroStart, end: D }, 'riseIn', outroStart + 0.15, 0.55, 'power3Out')
  }
  // The headline's accent rule leaves and returns with it (it floated alone over the beats).
  const rule = doc.layers.find((l) => l.id === 'rule')
  if (rule && intro) {
    const ruleOutro: VisualLayer = { ...structuredClone(rule), id: 'rule-outro', name: 'Rule (end card)' }
    doc.layers.splice(doc.layers.indexOf(rule) + 1, 0, ruleOutro)
    rule.timing = { start: 0, end: r3(win.start) }
    ruleOutro.timing = { start: r3(outroStart), end: D }
  }
  retime('subhead', { start: outroStart, end: D }, 'fadeIn', outroStart + 0.45, 0.5, 'power2Out')
  retime('triangle', { start: outroStart, end: D }, 'popIn', outroStart, 0.9, 'spring')
  const ctaAt = Math.min(D - 1.2, outroStart + 0.8)
  const cta = doc.layers.find((l) => l.id === 'cta')
  if (cta) {
    cta.timing = { start: r3(outroStart), end: D }
    // One scale track: spring pop in, hold, then the press-and-release payoff.
    const popAt = r3(outroStart + 0.6)
    const pressAt = r3(Math.max(popAt + 0.9, ctaAt + 0.8))
    cta.tracks = [
      {
        property: 'scale',
        source: 'montage:cta',
        keys: [
          { t: popAt, value: 0.2, easing: 'spring' },
          { t: r3(popAt + 0.5), value: 1, easing: 'linear' },
          { t: pressAt, value: 1, easing: 'power2In' },
          { t: r3(pressAt + 0.16), value: 0.9, easing: 'spring' },
          { t: r3(pressAt + 0.45), value: 1, easing: 'linear' }
        ]
      },
      { property: 'opacity', source: 'montage:cta', keys: [{ t: popAt, value: 0, easing: 'power2Out' }, { t: r3(popAt + 0.3), value: 1, easing: 'linear' }] }
    ]
  }
  // Slow camera push on the hero footage across the whole spot.
  if (footage) {
    footage.tracks = [...footage.tracks.filter((t) => !t.source?.startsWith('preset:')), ...presetTracks(doc, footage, 'pushIn', 0, D, 'sineInOut')]
  }
  return compositionSchema.parse(doc)
}
