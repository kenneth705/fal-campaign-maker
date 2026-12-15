/**
 * Deterministic design guards applied after the design model answers:
 * - fal glitch dust only where the brand allows it (stray tiny squares out);
 * - "no on-screen text until the end card" (client direction) on video masters.
 * Pure: no IO, renderer-safe.
 */
import type { CampaignDesign, DesignLayer } from './design'

/** A fal glitch-dust node: a tiny square shape, or a layer named as dust / node / pixel. */
export function isDustLayer(l: DesignLayer): boolean {
  if (/(^|[-_])dust/i.test(l.id)) return true
  if (l.kind !== 'shape') return false
  if (/dust|node|pixel/i.test(l.id)) return true
  return l.box.w <= 3 && l.box.h <= 3 && Math.abs(l.box.w - l.box.h) <= 0.6
}

function withoutLayers(design: CampaignDesign, drop: (l: DesignLayer) => boolean): CampaignDesign {
  const gone = new Set(design.layers.filter(drop).map((l) => l.id))
  if (!gone.size) return design
  const variants = Object.fromEntries(
    Object.entries(design.variants).map(([k, v]) => [k, v ? { ...v, layers: Object.fromEntries(Object.entries(v.layers).filter(([id]) => !gone.has(id))) } : v])
  ) as CampaignDesign['variants']
  return { ...design, layers: design.layers.filter((l) => !gone.has(l.id)), variants }
}

/** Removes every dust-like layer (non-fal brands without an explicit ask). */
export function stripDust(design: CampaignDesign): CampaignDesign {
  return withoutLayers(design, isDustLayer)
}

/** The persisted art-direction line for the "end card text only" direction. */
export const END_CARD_TEXT_ONLY_DIRECTION = 'No on-screen text in the video until the end card; the end card shows only the logo and the CTA line (no captions or other text).'

/**
 * True when the client asked for no text on screen except the end card / CTA
 * ("no text on screen until the cta", "no text other than the logo and the CTA").
 */
export function wantsEndCardTextOnly(text: string): boolean {
  if (text.includes(END_CARD_TEXT_ONLY_DIRECTION)) return true
  const t = text.replace(/\s+/g, ' ')
  const noText = /\b(?:no|without|zero|lose all|remove all)\s+(?:on[- ]?screen\s+)?(?:text|type|copy|words|captions|titles|supers)\b/i
  const exceptEnd = /\b(?:until|except|other than|but|apart from|besides|before|only (?:on|in|at))\b[^.!?\n]{0,60}\b(?:cta|call to action|end ?card|end ?frame|end ?slate|logo|tagline|the end)\b/i
  for (const sentence of t.split(/[.!?\n]+/)) {
    const m = noText.exec(sentence)
    if (m && exceptEnd.test(sentence.slice(m.index))) return true
  }
  return /\b(?:only|just) (?:text|type|copy|words)\b[^.!?\n]{0,40}\b(?:end ?card|cta|end ?frame)\b/i.test(t)
}

/**
 * Video masters under the end-card-only direction: caption layers are
 * removed, and every text layer that appears before the end card is removed
 * (the end card starts at the CTA's entry; a CTA that spans the whole spot is
 * moved to the end card). Logos / pictures are untouched.
 */
export function stripPreEndCardText(design: CampaignDesign): { design: CampaignDesign; removed: string[] } {
  const startOf = (l: DesignLayer) => l.motion?.start ?? 0
  const ctas = design.layers.filter((l) => l.kind === 'text' && l.role === 'cta')
  const late = (l: DesignLayer) => startOf(l) >= design.duration * 0.4
  let endStart = ctas.filter(late).map(startOf).sort((a, b) => a - b)[0]
  if (endStart === undefined) {
    const logo = design.layers.filter((l) => l.role === 'logo' && late(l)).map(startOf).sort((a, b) => a - b)[0]
    endStart = logo ?? Math.max(0, design.duration - 3)
  }
  const cut = endStart
  const removed = design.layers.filter((l) => l.kind === 'text' && (l.role === 'caption' || (l.role !== 'cta' && startOf(l) < cut - 0.05))).map((l) => l.id)
  let next = withoutLayers(design, (l) => removed.includes(l.id))
  next = {
    ...next,
    layers: next.layers.map((l) =>
      l.kind === 'text' && l.role === 'cta' && startOf(l) < cut - 0.05
        ? { ...l, motion: { start: cut, end: Math.max(cut + 0.5, l.motion?.end ?? design.duration) } }
        : l
    )
  }
  return { design: next, removed }
}
