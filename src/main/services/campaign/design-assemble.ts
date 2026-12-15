/**
 * Turn an expanded campaign-design-v1 (with pending plate / montage slots)
 * into the two master designs once media has landed (plan 2026-10-01 §4.3):
 *
 * - static: the settled ad; video-only layers and clips removed, plates filled.
 * - video: plates → H3 footage (or kept still), montage slots filled, the
 *   caption template expanded into timed cues, audio revision ids filled, and
 *   the timeline stretched when the VO runs longer than planned.
 *
 * `rebaseDesign` makes a family's variant the base (with the other families
 * as full overrides), so a document compiles correctly with or without an
 * explicit family. Pure: no Node imports.
 */
import {
  campaignDesignSchema,
  resolveVariant,
  type CampaignDesign,
  type DesignAudioInput,
  type DesignBox,
  type DesignFamily,
  type DesignLayer,
  type VariantLayerOverride
} from '@shared/campaign/design'
import type { DesignOpInput } from '@shared/campaign/design-ops'
import type { LlmDesign } from './design-prompt'

const FAMILIES: DesignFamily[] = ['square', 'tall', 'landscape']

export interface AssembleMedia {
  /** Plate image revision per family. */
  plate: Partial<Record<DesignFamily, string>>
  /** Moving plate (H3 footage or the client's hero clip) per family. */
  footage: Partial<Record<DesignFamily, string>>
  /** `${n}-${family}` → montage clip revision. */
  montage: Record<string, string>
}

const slotFamily = (slot: string | undefined): DesignFamily | null => {
  const m = /-(square|tall|landscape)$/.exec(slot ?? '')
  return m ? (m[1] as DesignFamily) : null
}

function platePick(media: AssembleMedia, family: DesignFamily | null): string | undefined {
  return (family && media.plate[family]) || media.plate.square || media.plate.tall || media.plate.landscape
}

function dropLayers(design: CampaignDesign, keep: (l: DesignLayer) => boolean): CampaignDesign {
  const layers = design.layers.filter(keep)
  const ids = new Set(layers.map((l) => l.id))
  const variants = Object.fromEntries(
    Object.entries(design.variants).map(([k, v]) => [k, v ? { ...v, layers: Object.fromEntries(Object.entries(v.layers).filter(([id]) => ids.has(id))) } : v])
  )
  return { ...design, layers, variants }
}

export function assembleStatic(design: CampaignDesign, only: Record<string, 'static' | 'video'>, media: AssembleMedia): CampaignDesign {
  let d = dropLayers(design, (l) => only[l.id] !== 'video' && l.kind !== 'video' && l.role !== 'caption')
  d = {
    ...d,
    layers: d.layers.flatMap((l) => {
      if (l.role !== 'plate' || !l.src?.pending) return [l]
      const rev = platePick(media, slotFamily(l.src.slot))
      return rev ? [{ ...l, src: { revisionId: rev, ...(l.src.slot ? { slot: l.src.slot } : {}) } }] : []
    })
  }
  d = dropLayers(d, (l) => !l.src?.pending)
  return campaignDesignSchema.parse({ ...d, audio: [], mediaSlots: filledSlots(d, media) })
}

export interface VideoAudio {
  vo?: { revisionId: string; durationSec: number }
  music?: { revisionId: string; durationSec: number }
  sfx?: { revisionId: string; durationSec: number }
}

export interface CaptionCue {
  start: number
  end: number
  text: string
}

export function assembleVideo(
  design: CampaignDesign,
  only: Record<string, 'static' | 'video'>,
  media: AssembleMedia,
  opts: {
    plateMotion: 'h3' | 'still' | 'none'
    audioPlan: LlmDesign['audio']
    audio: VideoAudio
    /** Caption cues RELATIVE to the VO start (seconds into the VO). */
    cues: CaptionCue[]
    /** Tail after the VO ends (s). */
    tail?: number
  }
): CampaignDesign {
  let d = dropLayers(design, (l) => only[l.id] !== 'static')
  // Fit the timeline to the VO first, then place media/captions in it.
  const plan = (role: 'vo' | 'music' | 'sfx') => opts.audioPlan.find((a) => a.role === role)
  const voStart = plan('vo')?.start ?? 0.4
  if (opts.audio.vo) d = fitDuration(d, voStart, opts.audio.vo.durationSec, opts.tail ?? 1)
  const scale = d.duration / design.duration
  const voAt = Math.round(voStart * scale * 100) / 100

  const layers: DesignLayer[] = []
  for (const l of d.layers) {
    if (l.role === 'plate' && l.src?.pending) {
      const fam = slotFamily(l.src.slot)
      const moving = opts.plateMotion === 'h3' || opts.plateMotion === 'still' ? (fam && media.footage[fam]) || undefined : undefined
      if (moving && opts.plateMotion === 'h3') {
        layers.push({ ...l, kind: 'video', role: 'footage', src: { revisionId: moving, ...(l.src.slot ? { slot: l.src.slot } : {}) } })
        continue
      }
      const rev = platePick(media, fam)
      if (rev) layers.push({ ...l, src: { revisionId: rev, ...(l.src.slot ? { slot: l.src.slot } : {}) } })
      continue
    }
    if (l.kind === 'video' && l.src?.pending) {
      const m = /^montage-(\d+)-(square|tall|landscape)$/.exec(l.src.slot ?? '')
      if (!m) continue
      const rev = media.montage[`${m[1]}-${m[2]}`] ?? FAMILIES.map((f) => media.montage[`${m[1]}-${f}`]).find(Boolean)
      if (rev) layers.push({ ...l, src: { revisionId: rev, slot: l.src.slot! } })
      continue
    }
    if (l.role === 'caption' && l.kind === 'text') {
      opts.cues.forEach((cue, i) => {
        const start = Math.max(0, voAt + cue.start)
        const end = Math.min(d.duration, voAt + cue.end)
        if (end - start < 0.05) return
        layers.push({
          ...l,
          id: `${l.id}-${i + 1}`.slice(0, 48),
          text: cue.text,
          motion: { start, end, enter: { preset: 'fade', at: start, dur: Math.min(0.12, (end - start) / 2), ease: 'out' } }
        })
      })
      continue
    }
    layers.push(l)
  }
  // Caption cue layers inherit the template's variant overrides.
  const template = d.layers.find((l) => l.role === 'caption')
  const variants = Object.fromEntries(
    Object.entries(d.variants).map(([k, v]) => {
      if (!v) return [k, v]
      const next: Record<string, VariantLayerOverride> = { ...v.layers }
      const o = template ? v.layers[template.id] : undefined
      if (template) delete next[template.id]
      if (o && template) for (const l of layers) if (l.id.startsWith(`${template.id}-`) && l.role === 'caption') next[l.id] = o
      return [k, { ...v, layers: next }]
    })
  )
  d = { ...d, layers, variants }
  d = dropLayers(d, (l) => !l.src?.pending)

  const audio: DesignAudioInput[] = []
  const add = (role: 'vo' | 'music' | 'sfx', defaults: { start: number; volume: number; fadeIn: number; fadeOut: number }) => {
    const track = opts.audio[role]
    if (!track) return
    const p = plan(role)
    const start = Math.round((p?.start ?? defaults.start) * scale * 100) / 100
    audio.push({ id: role, role, revisionId: track.revisionId, start: Math.min(start, Math.max(0, d.duration - 0.5)), volume: p?.volume ?? defaults.volume, fadeIn: p?.fadeIn ?? defaults.fadeIn, fadeOut: p?.fadeOut ?? defaults.fadeOut })
  }
  add('vo', { start: 0.4, volume: 1, fadeIn: 0, fadeOut: 0.2 })
  add('music', { start: 0, volume: opts.audio.vo ? 0.3 : 0.7, fadeIn: 0.4, fadeOut: 1.2 })
  add('sfx', { start: 0.15, volume: 0.6, fadeIn: 0, fadeOut: 0.2 })
  return campaignDesignSchema.parse({ ...d, audio, mediaSlots: filledSlots(d, media) })
}

function filledSlots(d: CampaignDesign, media: AssembleMedia): Record<string, string | null> {
  const out: Record<string, string | null> = {}
  for (const id of Object.keys(d.mediaSlots)) {
    const fam = slotFamily(id)
    out[id] = (fam && media.plate[fam]) || null
  }
  return out
}

/**
 * Stretch the timeline so the VO (starting at `voStart` of the ORIGINAL
 * timeline, scaled with it) ends `tail` s before the end. Times scale;
 * entrance/exit durations don't. Never shortens.
 */
export function fitDuration(design: CampaignDesign, voStart: number, voDuration: number, tail = 1): CampaignDesign {
  const D = design.duration
  const frac = Math.min(0.5, voStart / D)
  const needed = (voDuration + tail) / (1 - frac)
  if (needed <= D + 0.05) return design
  return retimeDesign(design, needed)
}

/** Scale every time on the timeline to a new duration (entrance/exit durations kept). */
export function retimeDesign(design: CampaignDesign, duration: number): CampaignDesign {
  const D = design.duration
  const next = Math.round(Math.min(600, Math.max(0.5, duration)) * 10) / 10
  if (Math.abs(next - D) < 0.01) return design
  const k = next / D
  const t = (v: number) => Math.min(next, Math.round(v * k * 1000) / 1000)
  const layers = design.layers.map((l) => {
    if (!l.motion) return l
    const m = l.motion
    const start = t(m.start)
    const end = m.end >= D - 0.01 ? next : Math.max(t(m.end), start + 0.05)
    return {
      ...l,
      motion: {
        ...m,
        start,
        end,
        ...(m.enter ? { enter: { ...m.enter, at: t(m.enter.at) } } : {}),
        ...(m.exit ? { exit: { ...m.exit, at: t(m.exit.at) } } : {}),
        ...(m.keyframes ? { keyframes: m.keyframes.map((f) => ({ ...f, t: f.t >= D - 0.01 ? next : t(f.t) })) } : {})
      }
    }
  })
  return campaignDesignSchema.parse({ ...design, duration: next, layers, audio: design.audio.map((a) => ({ ...a, start: t(a.start) })) })
}

/** Make `family` the base layout; every family (incl. the old base) becomes a full override. */
export function rebaseDesign(design: CampaignDesign, family: DesignFamily): CampaignDesign {
  const resolved = Object.fromEntries(FAMILIES.map((f) => [f, resolveVariant(design, f)])) as Record<DesignFamily, CampaignDesign>
  const base = resolved[family]
  // Base = the family's resolved layers (hidden-placement rules applied), so a
  // compile without an explicit family still shows exactly this family.
  const layers = base.layers
  const variants: CampaignDesign['variants'] = {}
  for (const f of FAMILIES) {
    if (!design.variants[f] && f !== family && f !== 'square') continue
    const r = resolved[f]
    variants[f] = {
      width: r.base.width,
      height: r.base.height,
      layers: Object.fromEntries(
        r.layers.map((l) => {
          const o: VariantLayerOverride = { box: l.box, rotation: l.rotation, visible: l.visible }
          if (l.style.fontSize !== undefined) o.fontSize = l.style.fontSize
          return [l.id, o]
        })
      )
    }
  }
  return campaignDesignSchema.parse({ ...design, base: base.base, layers, variants })
}

/**
 * Design ops that re-time a video design's caption layers to a NEW voiceover
 * (after a chat VO regeneration): cues are relative to the VO start. Existing
 * caption layers are retyped/retimed in order, surplus ones removed and extra
 * cues added as copies of the first caption (with its per-family boxes).
 */
export function captionRetimeOps(design: CampaignDesign, cues: CaptionCue[], voStart: number): DesignOpInput[] {
  const caps = design.layers.filter((l) => l.role === 'caption' && l.kind === 'text').sort((a, b) => (a.motion?.start ?? 0) - (b.motion?.start ?? 0))
  const template = caps[0]
  if (!template || !cues.length) return []
  const r2 = (n: number): number => Math.round(n * 100) / 100
  const timed = cues
    .map((c) => ({ start: r2(Math.max(0, voStart + c.start)), end: r2(Math.min(design.duration, voStart + c.end)), text: c.text }))
    .filter((c) => c.end - c.start >= 0.05)
  if (!timed.length) return []
  const ops: DesignOpInput[] = []
  const ids = new Set([...design.layers.map((l) => l.id), ...design.audio.map((a) => a.id)])
  const stem = template.id.replace(/-\d+$/, '').slice(0, 40)
  timed.forEach((cue, i) => {
    const enter = { preset: 'fade' as const, at: cue.start, dur: r2(Math.min(0.12, (cue.end - cue.start) / 2)), ease: 'out' as const }
    const existing = caps[i]
    if (existing) {
      if (existing.text !== cue.text) ops.push({ op: 'setText', layerId: existing.id, text: cue.text })
      ops.push({ op: 'setTiming', layerId: existing.id, start: cue.start, end: cue.end })
      ops.push({ op: 'setEnterExit', layerId: existing.id, enter })
      return
    }
    let id = `${stem}-${i + 1}`
    for (let n = i + 2; ids.has(id); n++) id = `${stem}-${n}`
    ids.add(id)
    ops.push({ op: 'addLayer', layer: { ...template, id, text: cue.text, motion: { start: cue.start, end: cue.end, enter } } })
    for (const f of FAMILIES) {
      const box = design.variants[f]?.layers[template.id]?.box
      if (box) ops.push({ op: 'setBox', layerId: id, family: f, box })
    }
  })
  for (const l of caps.slice(timed.length)) ops.push({ op: 'removeLayer', layerId: l.id })
  return ops
}

/**
 * Extreme wide banners (leaderboard 728×90, billboard 970×250 …): the
 * landscape layout shrunk to 90 px tall prints 5 px type. A banner gets its
 * own one-row layout instead — logo · headline (one or two lines) · CTA ·
 * picture on the right — and drops support copy, labels, captions and dust.
 * Input is a design already rebased to its family at the banner's pixel size.
 */
export function bannerLayout(design: CampaignDesign, family: DesignFamily, frame: { width: number; height: number }): CampaignDesign {
  const W = frame.width
  const H = frame.height
  if (W / H < 3) return design
  const r2 = (n: number): number => Math.round(n * 100) / 100
  const shown = design.layers.filter((l) => l.visible && !(l.hiddenPlacements ?? []).includes(family))
  const plate = shown.find((l) => (l.role === 'plate' || l.role === 'footage') && (l.kind === 'image' || l.kind === 'video'))
  const logo = shown.find((l) => l.role === 'logo')
  const headline = shown.find((l) => l.role === 'headline' && l.kind === 'text' && (l.text ?? '').trim())
  const cta = shown.find((l) => l.role === 'cta' && l.kind === 'text')
  if (!headline) return design
  const keep = new Set([plate?.id, logo?.id, headline.id, cta?.id].filter(Boolean) as string[])
  const src = FRAME_PX[family]
  const pad = 0.04 * W
  // Picture: a 16:9-ish window on the right, full height.
  const plateW = plate ? Math.min(0.4 * W, Math.max(0.2 * W, 1.78 * H)) : 0
  let x = pad
  const boxes = new Map<string, DesignBox>()
  const styles = new Map<string, DesignLayer['style']>()
  if (logo) {
    const aspect = (logo.box.w * src.width) / Math.max(0.01, logo.box.h * src.height)
    const lh = 0.42 * H
    const lw = Math.min(0.16 * W, aspect * lh)
    boxes.set(logo.id, { x: (x / W) * 100, y: ((H - lw / aspect) / 2 / H) * 100, w: (lw / W) * 100, h: (lw / aspect / H) * 100 })
    x += lw + pad
  }
  let right = W - plateW - pad
  if (cta) {
    const text = (cta.text ?? '').trim() || 'Learn more'
    const fontPx = Math.min(0.2 * H, 18)
    const cw = text.length * fontPx * 0.58 + 2.4 * fontPx
    const ch = Math.min(0.56 * H, fontPx * 2.4)
    boxes.set(cta.id, { x: ((right - cw) / W) * 100, y: ((H - ch) / 2 / H) * 100, w: (cw / W) * 100, h: (ch / H) * 100 })
    styles.set(cta.id, { ...cta.style, fontSize: r2((fontPx / Math.min(W, H)) * 100), textAlign: 'center', verticalAlign: 'middle', padding: 0 })
    right -= cw + pad
  }
  const avail = Math.max(0.1 * W, right - x)
  const text = (headline.text ?? '').replace(/\s*\n\s*/g, ' ').trim()
  const one = Math.min(0.44 * H, avail / Math.max(1, text.length * 0.52))
  let fontPx = one
  let lines = 1
  if (one < 0.3 * H) {
    // Two balanced lines read better than one tiny line.
    const half = Math.ceil(text.length / 2) + 2
    const two = Math.min(0.32 * H, avail / Math.max(1, half * 0.52))
    if (two > one) {
      fontPx = two
      lines = 2
    }
  }
  const hh = Math.min(0.9 * H, lines * fontPx * 1.08 + 0.06 * H)
  boxes.set(headline.id, { x: (x / W) * 100, y: ((H - hh) / 2 / H) * 100, w: (avail / W) * 100, h: (hh / H) * 100 })
  styles.set(headline.id, { ...headline.style, fontSize: r2((fontPx / Math.min(W, H)) * 100), lineHeight: 1.04, verticalAlign: 'middle', textAlign: 'left' })
  if (plate) boxes.set(plate.id, { x: ((W - plateW) / W) * 100, y: 0, w: (plateW / W) * 100, h: 100 })
  const layers = design.layers.map((l) => {
    if (!keep.has(l.id)) return l.visible ? { ...l, visible: false } : l
    const b = boxes.get(l.id)
    const st = styles.get(l.id)
    return {
      ...l,
      ...(b ? { box: { x: r2(b.x), y: r2(b.y), w: r2(b.w), h: r2(b.h) } } : {}),
      ...(st ? { style: st } : {}),
      ...(l.id === headline.id ? { text } : {})
    }
  })
  return campaignDesignSchema.parse({ ...design, layers, variants: { ...design.variants, [family]: { width: W, height: H, layers: {} } } })
}

const FRAME_PX: Record<DesignFamily, { width: number; height: number }> = {
  square: { width: 1080, height: 1080 },
  tall: { width: 1080, height: 1920 },
  landscape: { width: 1920, height: 1080 }
}
