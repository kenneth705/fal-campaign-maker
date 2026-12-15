/**
 * Mechanical placement + timeline craft applied to every generated design
 * (design polish 2026-10-01). These are rules a production designer applies
 * the same way every time, so they run in code instead of costing the model
 * a repair round:
 *
 * - plates are always `cover` (never letterboxed); in TALL (the phone motion
 *   master) the plate and the montage that replaces it are full-bleed, and a
 *   tight scrim in the background colour sits behind the copy block only;
 * - phone-readable minimum type sizes per family, CTA pills wide enough for
 *   one line;
 * - platform UI safe zones (tall: top 13 %, bottom 20 %, right rail 10 %);
 * - glitch-dust nodes never sit on type;
 * - video: a readable first line by ~0.4 s, CTA + logo held at the end,
 *   transient lines give way before the next line lands in the same place,
 *   captions moved off the copy.
 *
 * Pure (no Node imports).
 */
import {
  campaignDesignSchema,
  designLayerSchema,
  resolveVariant,
  type CampaignDesign,
  type DesignBox,
  type DesignFamily,
  type DesignLayer,
  type VariantLayerOverride
} from '@shared/campaign/design'

const FRAME: Record<DesignFamily, { width: number; height: number }> = {
  square: { width: 1080, height: 1080 },
  tall: { width: 1080, height: 1920 },
  landscape: { width: 1920, height: 1080 }
}

/** Copy-safe region per family, % of frame (tall = TikTok / Reels / Stories UI). */
export const SAFE_ZONE: Record<DesignFamily, { top: number; bottom: number; left: number; right: number }> = {
  square: { top: 4, bottom: 96, left: 4, right: 96 },
  landscape: { top: 4, bottom: 96, left: 3, right: 97 },
  tall: { top: 13, bottom: 80, left: 6, right: 90 }
}

/** Minimum fontSize (% of the short side) per role, so copy reads on a phone. */
const MIN_FONT: Record<DesignFamily, Partial<Record<string, number>>> = {
  square: { headline: 6, subhead: 2.8, cta: 2.8, badge: 2.1, other: 2.1 },
  landscape: { headline: 6, subhead: 2.8, cta: 2.8, badge: 2.1, other: 2.1 },
  tall: { headline: 8.5, subhead: 3.6, cta: 3.5, badge: 3.0, other: 3.0, caption: 3.9 }
}

export function minFontFor(family: DesignFamily, role: string): number {
  return MIN_FONT[family][role] ?? (role === 'caption' ? 0 : (MIN_FONT[family]['other'] ?? 0))
}

/** Aspect ratios the image model can produce. */
export const PLATE_ASPECTS = ['21:9', '16:9', '3:2', '4:3', '5:4', '1:1', '4:5', '3:4', '2:3', '9:16'] as const

export function nearestAspect(ratio: number): string {
  let best: string = '1:1'
  let err = Infinity
  for (const a of PLATE_ASPECTS) {
    const [w, h] = a.split(':').map(Number) as [number, number]
    const e = Math.abs(Math.log(ratio / (w / h)))
    if (e < err) {
      err = e
      best = a
    }
  }
  return best
}

export type OnlyMap = Record<string, 'static' | 'video'>

const r1 = (n: number): number => Math.round(n * 10) / 10
const r2 = (n: number): number => Math.round(n * 100) / 100
const area = (b: DesignBox): number => Math.max(0, b.w) * Math.max(0, b.h)

function overlap(a: DesignBox, b: DesignBox): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  if (w <= 0 || h <= 0) return 0
  return (w * h) / Math.max(0.0001, Math.min(area(a), area(b)))
}

const isDust = (base: DesignLayer): boolean => base.kind === 'shape' && base.box.w <= 3 && base.box.h <= 3 && Math.abs(base.box.w - base.box.h) <= 0.6

/** Mutable working copy with per-family write helpers. */
class Work {
  d: CampaignDesign
  notes: string[] = []
  constructor(d: CampaignDesign) {
    this.d = JSON.parse(JSON.stringify(d)) as CampaignDesign
  }
  layer(id: string): DesignLayer {
    return this.d.layers.find((l) => l.id === id)!
  }
  resolved(family: DesignFamily): DesignLayer[] {
    return resolveVariant(campaignDesignSchema.parse(this.d), family).layers
  }
  /** Box / fontSize for one family (square edits the base, like autoFitText). */
  set(family: DesignFamily, id: string, o: { box?: DesignBox; fontSize?: number }): void {
    if (family === 'square') {
      const l = this.layer(id)
      if (o.box) l.box = { ...o.box }
      if (o.fontSize !== undefined) l.style = { ...l.style, fontSize: o.fontSize }
      return
    }
    const v = this.d.variants[family] ?? { width: FRAME[family].width, height: FRAME[family].height, layers: {} }
    const cur: VariantLayerOverride = v.layers[id] ?? {}
    v.layers[id] = { ...cur, ...(o.box ? { box: { ...o.box } } : {}), ...(o.fontSize !== undefined ? { fontSize: o.fontSize } : {}) }
    this.d.variants[family] = v
  }
  hide(family: DesignFamily, id: string): void {
    const l = this.layer(id)
    l.hiddenPlacements = [...new Set([...(l.hiddenPlacements ?? []), family])]
  }
}

export interface ComposeOptions {
  families: DesignFamily[]
  motionFamily: DesignFamily | null
}

/** Before type fitting: full-bleed tall plates, cover fit, minimum type, CTA width. */
export function composeBeforeFit(design: CampaignDesign, _only: OnlyMap, opts: ComposeOptions): { design: CampaignDesign; notes: string[] } {
  const w = new Work(design)
  const families = [...new Set<DesignFamily>(['square', ...opts.families, ...(opts.motionFamily ? [opts.motionFamily] : [])])]
  for (const l of w.d.layers) if (l.role === 'plate' && l.fit !== 'cover') l.fit = 'cover'
  // Every placement keeps the headline, CTA and logo (a hidden one comes back
  // at its base position; type fitting / de-collision place it from there).
  for (const family of families) {
    for (const l of w.d.layers) {
      if (!['headline', 'cta', 'logo'].includes(l.role) || _only[l.id] === 'video') continue
      const hiddenHere = l.hiddenPlacements?.includes(family)
      const ov = family === 'square' ? undefined : w.d.variants[family]?.layers[l.id]
      if (!hiddenHere && ov?.visible !== false && (family !== 'square' || l.visible)) continue
      if (!w.d.layers.some((o) => o.role === l.role && o.id !== l.id && _only[o.id] !== 'video' && !o.hiddenPlacements?.includes(family) && (family === 'square' ? o.visible : w.d.variants[family]?.layers[o.id]?.visible !== false))) {
        if (hiddenHere) l.hiddenPlacements = l.hiddenPlacements!.filter((p) => p !== family)
        if (family === 'square') l.visible = true
        else if (ov) ov.visible = true
        w.notes.push(`${family}: ${l.id} shown again (every placement keeps headline, CTA and logo)`)
      }
    }
  }

  if (families.includes('tall')) {
    const tall = w.resolved('tall')
    const plate = tall.find((l) => l.role === 'plate' && l.src?.slot === 'plate-tall' && l.visible)
    if (plate) {
      const old = plate.box
      const full: DesignBox = { x: 0, y: 0, w: 100, h: 100 }
      const covers = old.x <= 0.5 && old.y <= 0.5 && old.x + old.w >= 99.5 && old.y + old.h >= 99.5
      // Montage that plays in the plate's place (or as a full-width band across
      // it) fills the frame too, under the copy: a band over a different plate
      // leaves the lower third dark/empty and reads as two unrelated pictures.
      for (const m of tall) {
        if (m.kind !== 'video' || !m.visible || !/^montage-\d+-tall$/.test(m.src?.slot ?? '')) continue
        const same = Math.abs(m.box.x - old.x) < 4 && Math.abs(m.box.y - old.y) < 4 && Math.abs(m.box.w - old.w) < 6 && Math.abs(m.box.h - old.h) < 6
        const band = m.box.w >= 80
        if (!same && !band && area(m.box) < 3000) continue
        const isFull = m.box.x <= 0.5 && m.box.y <= 0.5 && m.box.w >= 99.5 && m.box.h >= 99.5
        if (!isFull) {
          w.set('tall', m.id, { box: full })
          w.notes.push(`tall: ${m.id} full-bleed (was ${r1(m.box.x)},${r1(m.box.y)} ${r1(m.box.w)}×${r1(m.box.h)})`)
        }
        w.layer(m.id).z = Math.max(w.layer(m.id).z, plate.z)
      }
      if (!covers) {
        w.set('tall', plate.id, { box: full })
        w.notes.push(`tall: plate full-bleed (was ${r1(old.x)},${r1(old.y)} ${r1(old.w)}×${r1(old.h)})`)
        // Colour fields / edge fades that framed the old plate window would
        // cover the full-bleed picture again (the copy gets a scrim instead).
        const bg = hexRgb(w.d.background.color)
        const isField = (bgStyle: string | undefined): boolean => {
          if (!bgStyle) return false
          if (/^linear-gradient/i.test(bgStyle.trim())) return true
          const hex = hexRgb(bgStyle)
          const rgba = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(bgStyle.trim())
          const c = hex ?? (rgba ? [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])] : null)
          if (!c) return /^(black|white)$/i.test(bgStyle.trim()) && !!bg && ((bgStyle.trim().toLowerCase() === 'black') === (bg[0] + bg[1] + bg[2] < 384))
          return !!bg && Math.abs(c[0]! - bg[0]) + Math.abs(c[1]! - bg[1]) + Math.abs(c[2]! - bg[2]) < 40
        }
        for (const s of tall) {
          if (s.kind !== 'shape' || !s.visible || area(s.box) < 800) continue
          if (!isField(s.style.background)) continue
          w.hide('tall', s.id)
          w.notes.push(`tall: hid ${s.id} (colour field around the old plate window)`)
        }
        // Rules / seams drawn along the old plate edge now float over the picture.
        for (const s of tall) {
          if (s.kind !== 'shape' || !s.visible) continue
          const thinH = s.box.h <= 1.2 && s.box.w >= 40
          const thinV = s.box.w <= 1.2 && s.box.h >= 40
          const edgesY = [old.y, old.y + old.h]
          const edgesX = [old.x, old.x + old.w]
          if ((thinH && edgesY.some((e) => Math.abs(s.box.y - e) < 2)) || (thinV && edgesX.some((e) => Math.abs(s.box.x - e) < 2))) {
            w.hide('tall', s.id)
            w.notes.push(`tall: hid ${s.id} (edge of the old plate window)`)
          }
        }
      }
    }
  }

  // Tall side margins / right action rail (before fitting, so type re-wraps into the new width).
  if (families.includes('tall')) {
    const safe = SAFE_ZONE.tall
    for (const l of w.resolved('tall')) {
      if (!l.visible || l.kind !== 'text' || l.role === 'caption') continue
      let { x, w: bw } = l.box
      if (x < safe.left) x = safe.left
      if (x + bw > safe.right) bw = Math.max(10, safe.right - x)
      if (x !== l.box.x || bw !== l.box.w) w.set('tall', l.id, { box: { ...l.box, x: r2(x), w: r2(bw) } })
    }
  }

  // Minimum type + one-line CTA pills.
  const sq = new Map(w.resolved('square').map((l) => [l.id, l]))
  for (const family of families) {
    const safe = SAFE_ZONE[family]
    const F = FRAME[family]
    const short = Math.min(F.width, F.height)
    for (const l of w.resolved(family)) {
      if (l.kind !== 'text' || !l.visible) continue
      const fs = l.style.fontSize ?? 4
      let min = MIN_FONT[family][l.role] ?? MIN_FONT[family]['other'] ?? 0
      if (family === 'tall' && l.role === 'headline') min = Math.max(min, sq.get(l.id)?.style.fontSize ?? 0)
      let next = fs
      if (fs < min) {
        next = r2(min)
        w.set(family, l.id, { fontSize: next })
        w.notes.push(`${family}: ${l.id} font ${r1(fs)}→${r1(next)} (phone minimum)`)
      }
      if (l.role === 'cta' && !(l.text ?? '').includes('\n')) {
        const pad = Array.isArray(l.style.padding) ? (l.style.padding[1] ?? l.style.padding[0] ?? 0) : (l.style.padding ?? 0)
        const chars = (l.text ?? '').length
        const upper = l.style.textTransform === 'uppercase'
        const ls = l.style.letterSpacing ?? 0
        const px = chars * ((next / 100) * short) * ((upper ? 0.64 : 0.56) + ls) + 2 * (pad / 100) * short + 0.03 * F.width
        const need = (px / F.width) * 100
        const lineH = ((next / 100) * short * 1.25 + 2 * (pad / 100) * short) / F.height * 100
        if (l.box.w < need || l.box.h < lineH) {
          const bw = Math.min(need, safe.right - safe.left)
          const bh = Math.max(l.box.h, lineH)
          const nw = Math.max(l.box.w, bw)
          let x = l.style.textAlign === 'right' ? l.box.x + l.box.w - nw : l.box.x
          x = Math.max(safe.left, Math.min(x, safe.right - nw))
          const box = { x: r2(x), y: l.box.y, w: r2(nw), h: r2(bh) }
          w.set(family, l.id, { box })
          // A logo sharing the CTA's row moves beside (or under) the wider pill.
          const gap = { x: box.x - 3, y: box.y, w: box.w + 6, h: box.h }
          const logo = w.resolved(family).find((o) => o.role === 'logo' && o.visible && overlap(o.box, gap) > 0)
          if (logo) {
            const beside = box.x + box.w + 3
            const y = box.y + box.h / 2 - logo.box.h / 2
            if (beside + logo.box.w <= safe.right) w.set(family, logo.id, { box: { ...logo.box, x: r2(beside), y: r2(y) } })
            else w.set(family, logo.id, { box: { ...logo.box, x: r2(box.x), y: r2(box.y + box.h + 1.5) } })
          }
        }
      }
    }
  }
  return { design: campaignDesignSchema.parse(w.d), notes: w.notes }
}

function hexRgb(color: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())
  if (!m) return null
  const h = m[1]!.length === 3 ? m[1]!.split('').map((c) => c + c).join('') : m[1]!
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
}

interface Window {
  appear: number
  gone: number
}

function windowOf(l: DesignLayer, D: number): Window {
  const m = l.motion
  if (!m) return { appear: 0, gone: D }
  const appear = Math.max(m.start, m.enter?.at ?? m.start)
  const gone = m.exit ? Math.min(m.end, m.exit.at + m.exit.dur) : m.end
  return { appear, gone }
}

/** After type fitting: tall safe zone + scrim, dust off type, timeline rules. */
export function composeAfterFit(design: CampaignDesign, only: OnlyMap, opts: ComposeOptions): { design: CampaignDesign; notes: string[] } {
  const w = new Work(design)
  const families = [...new Set<DesignFamily>(['square', ...opts.families, ...(opts.motionFamily ? [opts.motionFamily] : [])])]
  const copyOf = (ls: DesignLayer[]) => ls.filter((l) => l.visible && ((l.kind === 'text' && l.role !== 'caption') || l.role === 'logo'))

  if (families.includes('tall')) {
    const safe = SAFE_ZONE.tall
    let tall = w.resolved('tall')
    // 1. Static copy block into the safe zone (shapes travelling with it).
    const group = copyOf(tall).filter((l) => only[l.id] !== 'video')
    if (group.length) {
      // Display lines count by their ink, not their (often generous) box.
      const inkOf = (l: DesignLayer): DesignBox => {
        const fs = l.style.fontSize ?? 0
        if (l.kind !== 'text' || fs < 12 || (l.text ?? '').includes('\n')) return l.box
        const ink = Math.min(l.box.h, ((0.8 * fs) / 100) * FRAME.tall.width / FRAME.tall.height * 100)
        const va = l.style.verticalAlign ?? 'middle'
        const y = va === 'top' ? l.box.y : va === 'bottom' ? l.box.y + l.box.h - ink : l.box.y + (l.box.h - ink) / 2
        return { ...l.box, y, h: ink }
      }
      // Clusters separated by real gaps move independently (a top logo stays
      // put while the bottom CTA block lifts out of the caption UI).
      const items = group.map((l) => ({ l, ink: inkOf(l) })).sort((a, b) => a.ink.y - b.ink.y)
      const clusters: Array<typeof items> = []
      for (const it of items) {
        const c = clusters[clusters.length - 1]
        if (c && it.ink.y - Math.max(...c.map((x) => x.ink.y + x.ink.h)) <= 5) c.push(it)
        else clusters.push([it])
      }
      const cTop = (c: typeof items) => Math.min(...c.map((x) => x.ink.y))
      const cBot = (c: typeof items) => Math.max(...c.map((x) => x.ink.y + x.ink.h))
      const move = (cs: Array<typeof items>, dy: number) => {
        if (Math.abs(dy) <= 0.2) return
        for (const c of cs) {
          const span = { x: -1, y: cTop(c) - 2, w: 102, h: cBot(c) - cTop(c) + 4 }
          const members = new Set(c.map((x) => x.l.id))
          const movers = tall.filter((l) => l.visible && (members.has(l.id) || (l.kind === 'shape' && area(l.box) < 2500 && l.box.y >= span.y && l.box.y + l.box.h <= span.y + span.h)))
          for (const l of movers) w.set('tall', l.id, { box: { ...l.box, y: r2(l.box.y + dy) } })
        }
        w.notes.push(`tall: copy ${cs.length === clusters.length ? 'block' : 'group'} moved ${dy > 0 ? 'down' : 'up'} ${r1(Math.abs(dy))} % into the platform safe zone`)
      }
      const last = clusters.length - 1
      const over = cBot(clusters[last]!) - safe.bottom
      if (over > 0.2) {
        for (let lo = last; lo >= 0; lo--) {
          const limit = lo > 0 ? cBot(clusters[lo - 1]!) + 2 : 4
          const room = cTop(clusters[lo]!) - limit
          if (room >= over || lo === 0) {
            move(clusters.slice(lo), -Math.min(over, Math.max(0, room)))
            break
          }
        }
      } else if (cTop(clusters[0]!) < safe.top) {
        const below = clusters.length > 1 ? cTop(clusters[1]!) - 2 - cBot(clusters[0]!) : safe.bottom - cBot(clusters[0]!)
        move([clusters[0]!], Math.max(0, Math.min(safe.top - cTop(clusters[0]!), below)))
      }
      // Video-only lines clamp individually.
      for (const l of w.resolved('tall').filter((x) => x.visible && x.kind === 'text' && x.role !== 'caption' && only[x.id] === 'video')) {
        const y = Math.min(Math.max(l.box.y, safe.top), safe.bottom - l.box.h)
        if (Math.abs(y - l.box.y) > 0.2 && y >= 0) w.set('tall', l.id, { box: { ...l.box, y: r2(y) } })
      }
    }
    // 2. Scrim behind the copy block when the picture runs under it.
    tall = w.resolved('tall')
    const plate = tall.find((l) => l.role === 'plate' && l.visible && l.box.w >= 99 && l.box.h >= 99)
    // The scrim sits behind the MAIN copy cluster (the one holding the
    // headline), not behind a lone top logo + bottom CTA span.
    const allCopy = copyOf(tall).filter((l) => only[l.id] !== 'video').sort((a, b) => a.box.y - b.box.y)
    const clusters: DesignLayer[][] = []
    for (const l of allCopy) {
      const c = clusters[clusters.length - 1]
      if (c && l.box.y - Math.max(...c.map((x) => x.box.y + x.box.h)) <= 6) c.push(l)
      else clusters.push([l])
    }
    const area2 = (c: DesignLayer[]) => c.reduce((n, l) => n + area(l.box), 0)
    const copy = clusters.find((c) => c.some((l) => l.role === 'headline')) ?? clusters.sort((a, b) => area2(b) - area2(a))[0] ?? []
    if (plate && copy.length && !w.d.layers.some((l) => l.id === 'tall-scrim')) {
      const top = Math.min(...copy.map((l) => l.box.y))
      const bottom = Math.max(...copy.map((l) => l.box.y + l.box.h))
      // The designer already put a field / scrim behind this copy: keep theirs.
      const span = { x: Math.min(...copy.map((l) => l.box.x)), y: top, w: Math.max(...copy.map((l) => l.box.x + l.box.w)) - Math.min(...copy.map((l) => l.box.x)), h: bottom - top }
      const covered = (b: DesignBox) => {
        const iw = Math.min(b.x + b.w, span.x + span.w) - Math.max(b.x, span.x)
        const ih = Math.min(b.y + b.h, span.y + span.h) - Math.max(b.y, span.y)
        return iw > 0 && ih > 0 ? (iw * ih) / Math.max(0.01, area(span)) : 0
      }
      // A designer gradient drawn sideways for the square's copy column becomes
      // a hard-edged dark band across the full-bleed tall picture: hide it in
      // tall and use the app's feathered vertical scrim instead.
      const sideways = (bgStyle: string): boolean => /^linear-gradient\(\s*(?:-?(?:90|270)deg|to (?:left|right))/i.test(bgStyle.trim())
      for (const l of tall) {
        if (l.kind !== 'shape' || !l.visible || !l.style.background || l.box.w < 90 || covered(l.box) < 0.5) continue
        const bgStyle = String(l.style.background)
        if (sideways(bgStyle)) {
          w.hide('tall', l.id)
          l.visible = false
          w.notes.push(`tall: hid ${l.id} (sideways gradient band over the full-bleed picture)`)
          continue
        }
        // A near-opaque vertical fade turns the lower half of the phone frame
        // into a black slab over the footage/montage: cap it (type has shadows).
        if (/^linear-gradient/i.test(bgStyle.trim()) && /rgba\([^)]*,\s*(?:0?\.(?:7[6-9]|[89]\d*)|1(?:\.0+)?)\s*\)/i.test(bgStyle)) {
          const capped = bgStyle.replace(/rgba\(([^,]+),([^,]+),([^,]+),\s*([\d.]+)\s*\)/gi, (_m, r, g, b, a) => `rgba(${r.trim()},${g.trim()},${b.trim()},${Math.min(Number(a), 0.72)})`)
          w.layer(l.id).style = { ...w.layer(l.id).style, background: capped }
          w.notes.push(`tall: ${l.id} fade capped at 72 % so the picture reads through`)
        }
      }
      const panel = tall.some((l) => l.kind === 'shape' && l.visible && !!l.style.background && covered(l.box) >= 0.5)
      const rgb = hexRgb(w.d.background.color) ?? [0, 0, 0]
      const tall60 = bottom - top > 60
      // Light enough that montage / footage still reads through (light type also gets a soft shadow).
      const [a1, a2] = tall60 ? [0.4, 0.58] : [0.58, 0.74]
      const c = (a: number) => `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`
      if (!panel) {
        const lower = (top + bottom) / 2 >= 45
        const feather = 16
        const box = lower ? { x: 0, y: Math.max(0, top - feather), w: 100, h: 100 - Math.max(0, top - feather) } : { x: 0, y: 0, w: 100, h: Math.min(100, bottom + feather) }
        const edge = lower ? ((top - box.y) / box.h) * 100 : ((box.h - (bottom)) / box.h) * 100
        const stop = Math.max(5, Math.min(60, Math.round(Math.abs(edge))))
        const minZ = Math.min(...copy.map((l) => l.z))
        const background = `linear-gradient(${lower ? 180 : 0}deg, ${c(0)} 0%, ${c(a1)} ${stop}%, ${c(a2)} 100%)`
        const scrim = designLayerSchema.parse({
          id: 'tall-scrim',
          role: 'shape',
          kind: 'shape',
          z: minZ,
          box: { x: r2(box.x), y: r2(box.y), w: r2(box.w), h: r2(box.h) },
          style: { background },
          hiddenPlacements: ['square', 'landscape'],
          // In the video the scrim arrives with its copy (no dark band before there is anything to read).
          ...(() => {
            const appear = Math.min(...copy.map((l) => windowOf(l, w.d.duration).appear))
            return appear > 0.6 && appear < w.d.duration - 1 ? { motion: { start: 0, end: w.d.duration, enter: { preset: 'fade', at: r2(Math.max(0, appear - 0.3)), dur: 0.6, ease: 'out' } } } : {}
          })()
        })
        // Draw order: before the first copy layer at that z.
        const firstCopy = w.d.layers.findIndex((l) => l.z >= minZ && copy.some((c2) => c2.id === l.id))
        w.d.layers.splice(firstCopy < 0 ? w.d.layers.length : firstCopy, 0, scrim)
        // Montage / footage that would draw over the scrim go under it.
        for (const l of w.d.layers) if ((l.kind === 'video' || l.role === 'plate') && l.z >= minZ && !l.hiddenPlacements?.includes('tall')) l.z = minZ - 1
        w.notes.push(`tall: scrim behind the copy (${lower ? 'lower' : 'upper'} ${r1(box.h)} %)`)
      }
    }
  }

  // 2a. One type scale: each role keeps the square's size RATIO to the
  // headline in every family (±25 %), then copy clears rules / picture edges.
  consistentTypeScale(w, only, families)
  clearCopyFromEdges(w, only, families)

  // 2b. Light type sitting directly on picture (no pill, no panel, no shadow)
  // gets a restrained shadow — the last step of the legibility ladder; it is
  // invisible on calm areas and saves a line over busy detail or montage.
  {
    const pictures = (ls: DesignLayer[]) => ls.filter((l) => l.visible && (l.role === 'plate' || l.kind === 'video' || l.role === 'footage'))
    const panels = (ls: DesignLayer[]) => ls.filter((l) => l.visible && l.kind === 'shape' && !!l.style.background && area(l.box) > 40)
    const light = (c: string | undefined): boolean => {
      const rgb: [number, number, number] | null = c ? hexRgb(c) : [255, 255, 255]
      const named = c?.trim().toLowerCase() === 'white'
      return named || (!!rgb && 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2] > 150)
    }
    for (const l of w.d.layers) {
      if (l.kind !== 'text' || l.role === 'caption' || l.style.background || l.style.textShadow || !light(l.style.color)) continue
      const onPicture = families.some((f) => {
        const ls = w.resolved(f)
        const rl = ls.find((x) => x.id === l.id)
        if (!rl?.visible) return false
        const pics = pictures(ls).filter((p) => overlap(p.box, rl.box) > 0.5)
        if (!pics.length) return false
        const above = panels(ls).filter((p) => p.z >= Math.max(...pics.map((q) => q.z)) && overlap(p.box, rl.box) > 0.8)
        return !above.length
      })
      if (!onPicture) continue
      l.style = { ...l.style, textShadow: (l.style.fontSize ?? 4) >= 8 ? '0 0.3cqmin 2.4cqmin rgba(0,0,0,0.45)' : '0 0.2cqmin 1.2cqmin rgba(0,0,0,0.7)' }
      w.notes.push(`${l.id}: soft shadow (light type on picture)`)
    }
  }

  // 2c. The logo never sits on copy: beside the CTA, else under it, else above the copy.
  for (const family of families) {
    const ls = w.resolved(family)
    const logo = ls.find((l) => l.role === 'logo' && l.visible && only[l.id] !== 'video')
    if (!logo) continue
    const texts = ls.filter((l) => l.visible && l.kind === 'text' && l.role !== 'caption' && only[l.id] !== 'video')
    const clash = (b: DesignBox) => texts.some((t) => overlap(b, t.box) > 0.05)
    if (!clash(logo.box)) continue
    const safe = SAFE_ZONE[family]
    const cta = texts.find((t) => t.role === 'cta') ?? texts[texts.length - 1]!
    const lb = logo.box
    const tries: DesignBox[] = [
      { ...lb, x: cta.box.x + cta.box.w + 3, y: cta.box.y + cta.box.h / 2 - lb.h / 2 },
      { ...lb, x: cta.box.x, y: cta.box.y + cta.box.h + 2 },
      { ...lb, x: safe.right - lb.w, y: cta.box.y + cta.box.h / 2 - lb.h / 2 },
      { ...lb, y: Math.min(...texts.map((t) => t.box.y)) - lb.h - 2 }
    ]
    const ok = tries.find((b) => b.x >= safe.left - 0.5 && b.x + b.w <= safe.right + 0.5 && b.y >= safe.top - 0.5 && b.y + b.h <= safe.bottom + 0.5 && !clash(b))
    if (ok) {
      w.set(family, logo.id, { box: { x: r2(ok.x), y: r2(ok.y), w: lb.w, h: lb.h } })
      w.notes.push(`${family}: logo moved off the copy`)
    }
  }

  // 3. Glitch-dust nodes never sit on type.
  for (const family of families) {
    const ls = w.resolved(family)
    const text = copyOf(ls)
    for (const l of ls) {
      const base = w.layer(l.id)
      if (!l.visible || !isDust(base)) continue
      const pad = { x: l.box.x - 0.8, y: l.box.y - 0.8, w: l.box.w + 1.6, h: l.box.h + 1.6 }
      if (text.some((t) => overlap(pad, t.box) > 0)) w.hide(family, l.id)
    }
  }

  // 4. Video timeline rules (geometry of the motion family).
  if (opts.motionFamily) timelineRules(w, only, opts.motionFamily)
  return { design: campaignDesignSchema.parse(w.d), notes: w.notes }
}

function timelineRules(w: Work, only: OnlyMap, family: DesignFamily): void {
  const D = w.d.duration
  // The editor's timing bar is the layer's on-screen window: a layer the model
  // keeps "on" from 0 s but only animates in at 11 s shows a full-length bar
  // that cannot be dragged. Start the window where the entrance begins (the
  // layer is in its pre-entrance, invisible state before that anyway).
  for (const l of w.d.layers) {
    const m = l.motion
    if (!m?.enter || m.enter.at <= m.start + 0.05 || m.enter.at >= m.end - 0.1) continue
    l.motion = { ...m, start: r2(m.enter.at) }
  }
  const inVideo = (l: DesignLayer) => only[l.id] !== 'static' && l.visible
  const setMotion = (id: string, m: NonNullable<DesignLayer['motion']>) => {
    const end = Math.min(D, Math.max(m.end, m.start + 0.1))
    w.layer(id).motion = { ...m, start: r2(Math.max(0, m.start)), end: r2(end) }
  }
  // a. A readable line by ~0.4 s.
  const texts = () => w.resolved(family).filter((l) => inVideo(l) && l.kind === 'text' && l.role !== 'caption')
  const firstAt = Math.min(...texts().map((l) => windowOf(l, D).appear))
  if (Number.isFinite(firstAt) && firstAt > 0.8) {
    const first = texts().sort((a, b) => windowOf(a, D).appear - windowOf(b, D).appear)[0]!
    const m = w.layer(first.id).motion!
    setMotion(first.id, { ...m, start: Math.min(m.start, 0.3), ...(m.enter ? { enter: { ...m.enter, at: 0.3, dur: Math.min(m.enter.dur, 0.5) } } : {}) })
    w.notes.push(`video: ${first.id} now lands at 0.3 s (was ${r1(firstAt)} s)`)
  }
  // b. CTA + logo held still for the final 2 s.
  for (const role of ['cta', 'logo']) {
    const ls = w.d.layers.filter((l) => l.role === role && only[l.id] !== 'static')
    if (!ls.length) continue
    const held = ls.some((l) => !l.motion || ((l.motion.enter?.at ?? l.motion.start) + (l.motion.enter?.dur ?? 0) <= D - 1.8 && l.motion.end >= D - 0.3 && (!l.motion.exit || l.motion.exit.at >= D - 0.3)))
    if (held) continue
    for (const l of ls) {
      const m = l.motion!
      const dur = Math.min(m.enter?.dur ?? 0.4, 0.6)
      const at = Math.max(0, Math.min(m.enter?.at ?? m.start, D - 2 - dur))
      const rest = { ...m }
      delete rest.exit
      setMotion(l.id, { ...rest, start: Math.min(m.start, at), end: D, ...(m.enter ? { enter: { ...m.enter, at: r2(at), dur } } : {}) })
    }
    w.notes.push(`video: ${role} held for the final 2 s`)
  }
  // c. A transient line gives way before the next line lands on it.
  for (let pass = 0; pass < 2; pass++) {
    const ls = texts()
    for (let i = 0; i < ls.length; i++) {
      for (let j = 0; j < ls.length; j++) {
        if (i === j) continue
        const a = ls[i]!
        const b = ls[j]!
        if (overlap(a.box, b.box) <= 0.12) continue
        const wa = windowOf(w.layer(a.id), D)
        const wb = windowOf(w.layer(b.id), D)
        if (!(wa.appear < wb.appear) || Math.min(wa.gone, wb.gone) - wb.appear <= 0.15) continue
        const ma = w.layer(a.id).motion
        if (only[a.id] === 'video' && ma) {
          // a leaves as b arrives.
          const at = r2(Math.max(wa.appear + 0.4, wb.appear - 0.3))
          setMotion(a.id, { ...ma, end: r2(at + 0.3), exit: { preset: ma.exit?.preset ?? 'fade', at, dur: 0.28, ease: ma.exit?.ease ?? 'in' } })
          w.notes.push(`video: ${a.id} gives way to ${b.id} at ${r1(at)} s`)
        } else if (only[b.id] !== 'video') {
          // a settled line is on screen and b (settled) lands on it: impossible to read both; b waits.
          continue
        }
      }
    }
  }
  // d. Captions off the copy while they play.
  const cap = w.resolved(family).find((l) => l.role === 'caption' && l.kind === 'text' && l.visible)
  if (cap) {
    const safe = SAFE_ZONE[family]
    const busy = w.resolved(family).filter((l) => inVideo(l) && l.id !== cap.id && ((l.kind === 'text' && l.role !== 'caption') || l.role === 'logo'))
    // Cues follow the real VO, which can run past the template window: treat captions as live to the end.
    const capWin = { appear: windowOf(cap, D).appear, gone: D }
    const live = busy.filter((l) => {
      const wl = windowOf(l, D)
      return Math.min(wl.gone, capWin.gone) - Math.max(wl.appear, capWin.appear) > 0.3
    })
    // A caption touching a copy line reads as part of it: keep a gap when there is room.
    const hits = (b: DesignBox, gap = 0) => live.some((l) => overlap({ x: b.x, y: b.y - gap, w: b.w, h: b.h + 2 * gap }, l.box) > 0)
    const outside = cap.box.y < safe.top || cap.box.y + cap.box.h > safe.bottom
    if (hits(cap.box, 1.5) || outside) {
      // Cues are at most two short lines: a generous template box shrinks to that.
      const fs = cap.style.fontSize ?? 4
      const twoLines = 2 * (cap.style.lineHeight ?? 1.2) * fs * (Math.min(FRAME[family].width, FRAME[family].height) / FRAME[family].height) + 1
      const h = r2(Math.min(cap.box.h, Math.max(twoLines, 3)))
      const x = Math.max(safe.left, Math.min(cap.box.x, safe.right - cap.box.w))
      let found: number | null = null
      for (const gap of [1.5, 0]) {
        for (let y = safe.bottom - h; y >= safe.top; y -= 0.5) {
          if (!hits({ x, y, w: cap.box.w, h }, gap)) {
            found = y
            break
          }
        }
        if (found !== null) break
      }
      if (found !== null) {
        w.set(family, cap.id, { box: { x: r2(x), y: r2(found), w: cap.box.w, h } })
        w.notes.push(`video: captions moved to y ${r1(found)} % (off the copy)`)
      } else if (hits(cap.box)) {
        // No free line anywhere in the safe area: captions printed over the
        // headline are worse than none (the on-screen copy carries the message).
        w.hide(family, cap.id)
        w.notes.push(`video: captions hidden in ${family} (no free line off the copy)`)
      }
    }
  }
}

/**
 * Plate geometry for a family: the aspect of the plate layer's box (what the
 * picture really fills) and the copy zones mapped into that picture's own
 * coordinates. Without this a 16:9 plate brief written for a narrow column
 * came back as a sideways composition.
 */
export function plateGeometry(design: CampaignDesign, family: DesignFamily, zones: DesignBox[]): { aspect: string; zones: DesignBox[]; box: DesignBox | null } {
  const F = FRAME[family]
  const plate = resolveVariant(design, family).layers.find((l) => l.role === 'plate' && l.visible && l.src?.slot === `plate-${family}`)
  if (!plate) return { aspect: nearestAspect(F.width / F.height), zones, box: null }
  const b = plate.box
  const aspect = nearestAspect(((b.w / 100) * F.width) / ((b.h / 100) * F.height))
  const mapped = zones
    .map((z) => {
      const x0 = Math.max(0, ((z.x - b.x) / b.w) * 100)
      const y0 = Math.max(0, ((z.y - b.y) / b.h) * 100)
      const x1 = Math.min(100, ((z.x + z.w - b.x) / b.w) * 100)
      const y1 = Math.min(100, ((z.y + z.h - b.y) / b.h) * 100)
      return x1 - x0 > 1 && y1 - y0 > 1 ? { x: r1(x0), y: r1(y0), w: r1(x1 - x0), h: r1(y1 - y0) } : null
    })
    .filter((z): z is DesignBox => z !== null)
  return { aspect, zones: mapped, box: b }
}

/**
 * Decide from an ffmpeg `cropdetect` result whether a generated plate has
 * painted letterbox / pillarbox bars (near-black bands the image model adds
 * for "cinematic" briefs). Returns the normalized crop that removes them, or
 * null. Dark scenes trim a little at one edge — that is not a bar.
 */
export function letterboxCrop(width: number, height: number, crop: { w: number; h: number; x: number; y: number } | null): { x: number; y: number; width: number; height: number } | null {
  if (!crop || width <= 0 || height <= 0) return null
  const top = crop.y / height
  const bottom = (height - crop.y - crop.h) / height
  const left = crop.x / width
  const right = (width - crop.x - crop.w) / width
  // Painted bars come in matched pairs. A one-sided dark field is usually the
  // calm copy zone the design asked for (live 2026-10-01: a night plate's dark
  // left third was cropped off, leaving a 1.2:1 picture in a 16:9 frame).
  const pair = (a: number, b: number): boolean => a >= 0.04 && b >= 0.04 && Math.min(a, b) / Math.max(a, b) >= 0.5
  const vertical = pair(top, bottom)
  const horizontal = pair(left, right)
  if (!vertical && !horizontal) return null
  const y = vertical ? top + 0.004 : 0
  const h = vertical ? Math.max(0.05, 1 - top - bottom - 0.008) : 1
  const x = horizontal ? left + 0.004 : 0
  const w = horizontal ? Math.max(0.05, 1 - left - right - 0.008) : 1
  if (w < 0.4 || h < 0.4) return null // mostly black: not a letterbox, leave it to review
  return { x: Math.round(x * 1000) / 1000, y: Math.round(y * 1000) / 1000, width: Math.round(w * 1000) / 1000, height: Math.round(h * 1000) / 1000 }
}

export function parseCropdetect(stderr: string): { w: number; h: number; x: number; y: number } | null {
  const all = [...stderr.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)]
  const m = all[all.length - 1]
  return m ? { w: Number(m[1]), h: Number(m[2]), x: Number(m[3]), y: Number(m[4]) } : null
}

/**
 * The subject region the plate must use: the designer's subjectZone minus the
 * copy zones (largest remaining rectangle), so the generated picture can
 * never put its subject under the headline even when type fitting moved the
 * copy after the brief was written. Null when nothing usable remains.
 */
export function subjectRegion(subject: DesignBox, copy: DesignBox[]): DesignBox | null {
  let s: DesignBox = { ...subject }
  for (const c of copy) {
    if (overlap(s, c) <= 0) continue
    const cand: DesignBox[] = [
      { x: s.x, y: s.y, w: s.w, h: c.y - s.y }, // above
      { x: s.x, y: c.y + c.h, w: s.w, h: s.y + s.h - (c.y + c.h) }, // below
      { x: s.x, y: s.y, w: c.x - s.x, h: s.h }, // left
      { x: c.x + c.w, y: s.y, w: s.x + s.w - (c.x + c.w), h: s.h } // right
    ].filter((b) => b.w > 0 && b.h > 0)
    const best = cand.sort((a, b) => area(b) - area(a))[0]
    if (!best || area(best) < 600) return null
    s = best
  }
  return { x: r1(s.x), y: r1(s.y), w: r1(s.w), h: r1(s.h) }
}

/** Rhythm gap between copy and a rule / picture edge: % of the frame's short side. */
const EDGE_GAP = 2.2

/** Estimated ink box of a text layer (conservative), inside its box by verticalAlign. Pills/panels use the whole box. */
export function inkBox(l: DesignLayer, family: DesignFamily): DesignBox {
  if (l.kind !== 'text' || l.style.background || l.role === 'cta') return l.box
  const F = FRAME[family]
  const short = Math.min(F.width, F.height)
  const fs = l.style.fontSize ?? 4
  const fontPx = (fs / 100) * short
  const upper = l.style.textTransform === 'uppercase'
  const perLine = Math.max(1, Math.floor(((l.box.w / 100) * F.width) / (fontPx * ((upper ? 0.62 : 0.53) + (l.style.letterSpacing ?? 0)))))
  let lines = 0
  for (const para of (l.text ?? '').split('\n')) {
    let cur = 0
    let n = 1
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (cur === 0) cur = word.length
      else if (cur + 1 + word.length <= perLine) cur += 1 + word.length
      else {
        n++
        cur = word.length
      }
    }
    lines += n
  }
  const lh = l.style.lineHeight ?? 1.2
  const h = Math.min(l.box.h, ((lines * Math.max(lh, 1) * fontPx * 1.08) / F.height) * 100)
  const va = l.style.verticalAlign ?? 'middle'
  const y = va === 'top' ? l.box.y : va === 'bottom' ? l.box.y + l.box.h - h : l.box.y + (l.box.h - h) / 2
  return { ...l.box, y, h }
}

interface EdgeLine {
  /** Layer that owns the line (a rule, or the picture whose edge it is). */
  id: string
  kind: 'rule' | 'top' | 'bottom' | 'left' | 'right'
  axis: 'h' | 'v'
  /** Position on the cross axis (% of frame). */
  at: number
  from: number
  to: number
}

/**
 * A rule line or picture edge that runs through (or within EDGE_GAP of) a
 * text line's ink is resolved deterministically, per family:
 * 1. the line moves to the middle of the gap between the copy on either side
 *    when that gap fits 2 × EDGE_GAP (rules move; a picture edge moves by
 *    resizing the picture, which is cover-fit so nothing distorts);
 * 2. otherwise the copy on the far side of the line moves away (whole stack,
 *    if it stays in the safe zone and hits nothing new) and the line is
 *    re-centred in the new gap;
 * 3. a rule that still can't clear is hidden in that family (never crossed type).
 */
function clearCopyFromEdges(w: Work, only: OnlyMap, families: DesignFamily[]): void {
  for (const family of families) {
    const F = FRAME[family]
    const short = Math.min(F.width, F.height)
    const gapH = (EDGE_GAP * short) / F.height
    const gapV = (EDGE_GAP * short) / F.width
    const safe = SAFE_ZONE[family]
    for (let pass = 0; pass < 6; pass++) {
      const ls = w.resolved(family)
      const copy = ls.filter((l) => l.visible && ((l.kind === 'text' && l.role !== 'caption') || l.role === 'logo') && only[l.id] !== 'video')
      const inks = copy.map((l) => ({ l, ink: inkBox(l, family) }))
      const lines: EdgeLine[] = []
      for (const l of ls) {
        if (!l.visible || only[l.id] === 'video' && l.kind === 'text') continue
        const b = l.box
        if (l.kind === 'shape' && !isDust(w.layer(l.id))) {
          if (b.h <= 1.2 && b.w >= 12) lines.push({ id: l.id, kind: 'rule', axis: 'h', at: b.y + b.h / 2, from: b.x, to: b.x + b.w })
          else if (b.w <= 1.2 && b.h >= 12) lines.push({ id: l.id, kind: 'rule', axis: 'v', at: b.x + b.w / 2, from: b.y, to: b.y + b.h })
        }
        if ((l.role === 'plate' || l.kind === 'video') && area(b) >= 600) {
          if (b.y > 1) lines.push({ id: l.id, kind: 'top', axis: 'h', at: b.y, from: b.x, to: b.x + b.w })
          if (b.y + b.h < 99) lines.push({ id: l.id, kind: 'bottom', axis: 'h', at: b.y + b.h, from: b.x, to: b.x + b.w })
          if (b.x > 1) lines.push({ id: l.id, kind: 'left', axis: 'v', at: b.x, from: b.y, to: b.y + b.h })
          if (b.x + b.w < 99) lines.push({ id: l.id, kind: 'right', axis: 'v', at: b.x + b.w, from: b.y, to: b.y + b.h })
        }
      }
      // A rule drawn along a picture edge is a seam: it travels with that edge.
      const seams = new Map<EdgeLine, EdgeLine[]>()
      for (const e of lines.filter((x) => x.kind !== 'rule')) {
        const on = lines.filter((r) => r.kind === 'rule' && r.axis === e.axis && Math.abs(r.at - e.at) <= 1.2 && Math.min(r.to, e.to) - Math.max(r.from, e.from) > 5)
        if (on.length) seams.set(e, on)
      }
      const seamRules = new Set([...seams.values()].flat())
      let changed = false
      for (const line of lines.filter((x) => !seamRules.has(x))) {
        const h = line.axis === 'h'
        const g = h ? gapH : gapV
        const lo = (b: DesignBox) => (h ? b.y : b.x)
        const hi = (b: DesignBox) => (h ? b.y + b.h : b.x + b.w)
        const span = (b: DesignBox) => (h ? Math.min(b.x + b.w, line.to) - Math.max(b.x, line.from) : Math.min(b.y + b.h, line.to) - Math.max(b.y, line.from))
        const near = inks.filter((t) => span(t.ink) > 0.5)
        const EPS = 0.15
        const hits = near.filter((t) => lo(t.ink) - g < line.at - EPS && hi(t.ink) + g > line.at + EPS)
        if (!hits.length) continue
        const before = near.filter((t) => (lo(t.ink) + hi(t.ink)) / 2 < line.at)
        const after = near.filter((t) => (lo(t.ink) + hi(t.ink)) / 2 >= line.at)
        const end = Math.max(-Infinity, ...before.map((t) => hi(t.ink)))
        const start = Math.min(Infinity, ...after.map((t) => lo(t.ink)))
        const moveLine = (to: number): boolean => {
          const l = ls.find((x) => x.id === line.id)!
          const b = l.box
          let nb: DesignBox
          if (line.kind === 'rule') nb = h ? { ...b, y: to - b.h / 2 } : { ...b, x: to - b.w / 2 }
          else if (line.kind === 'top') nb = { ...b, y: to, h: b.y + b.h - to }
          else if (line.kind === 'bottom') nb = { ...b, h: to - b.y }
          else if (line.kind === 'left') nb = { ...b, x: to, w: b.x + b.w - to }
          else nb = { ...b, w: to - b.x }
          if (nb.w < 5 || nb.h < 5 || nb.x < -0.5 || nb.y < -0.5 || nb.x + nb.w > 100.5 || nb.y + nb.h > 100.5) return false
          // A picture never shrinks by more than a fifth for clearance.
          if (line.kind !== 'rule' && area(nb) < area(b) * 0.8) return false
          w.set(family, line.id, { box: { x: r2(nb.x), y: r2(nb.y), w: r2(nb.w), h: r2(nb.h) } })
          for (const seam of seams.get(line) ?? []) {
            const sb = ls.find((x) => x.id === seam.id)!.box
            const d = to - line.at
            w.set(family, seam.id, { box: h ? { ...sb, y: r2(sb.y + d) } : { ...sb, x: r2(sb.x + d) } })
          }
          w.notes.push(`${family}: ${line.kind === 'rule' ? `rule ${line.id}` : `${line.id} ${line.kind} edge`} moved ${r1(Math.abs(to - line.at))} % to clear the copy`)
          return true
        }
        // 1. The gap already fits: centre the line in it.
        const lowB = Number.isFinite(end) ? end : line.kind === 'rule' ? -Infinity : start - 2 * g - 0.01
        const highB = Number.isFinite(start) ? start : line.kind === 'rule' ? Infinity : end + 2 * g + 0.01
        if (Number.isFinite(lowB) && Number.isFinite(highB) && highB - lowB >= 2 * g) {
          const mid = Number.isFinite(end) && Number.isFinite(start) ? (end + start) / 2 : Number.isFinite(end) ? end + g : start - g
          if (moveLine(mid)) {
            changed = true
            break
          }
        }
        // 1b. Picture edge: copy that starts on the field side stays on the
        // field — the picture edge (and its seam) moves past it.
        if (line.kind !== 'rule') {
          const inward = line.kind === 'top' || line.kind === 'left' ? 1 : -1
          const fieldSide = hits.filter((t) => (inward === 1 ? lo(t.ink) < line.at : hi(t.ink) > line.at))
          if (fieldSide.length === hits.length) {
            const to = inward === 1 ? Math.max(...hits.map((t) => hi(t.ink))) + g : Math.min(...hits.map((t) => lo(t.ink))) - g
            const blocked = near.some((t) => !hits.includes(t) && (inward === 1 ? lo(t.ink) < to + g && hi(t.ink) > line.at : hi(t.ink) > to - g && lo(t.ink) < line.at))
            if (!blocked && moveLine(to)) {
              changed = true
              break
            }
          }
        }
        // 2. Push the copy after (else before) the line away by the deficit.
        const tryShift = (group: typeof inks, dir: 1 | -1): boolean => {
          if (!group.length) return false
          const need = dir === 1 ? line.at + g - Math.min(...group.map((t) => lo(t.ink))) : Math.max(...group.map((t) => hi(t.ink))) - (line.at - g)
          if (need <= EPS) return false
          const d = dir * need
          const ids = new Set(group.map((t) => t.l.id))
          const moved = group.map((t) => ({ t, b: h ? { ...t.l.box, y: t.l.box.y + d } : { ...t.l.box, x: t.l.box.x + d } }))
          const lim = h ? [safe.top, safe.bottom] : [safe.left, safe.right]
          if (moved.some(({ b }) => lo(b) < lim[0]! - 0.5 || hi(b) > lim[1]! + 0.5)) return false
          const others = ls.filter((o) => o.visible && !ids.has(o.id) && (o.kind === 'text' || o.role === 'logo') && o.role !== 'caption' && only[o.id] !== 'video')
          if (moved.some(({ b }) => others.some((o) => overlap(b, o.box) > 0.02))) return false
          for (const { t, b } of moved) w.set(family, t.l.id, { box: { x: r2(b.x), y: r2(b.y), w: t.l.box.w, h: t.l.box.h } })
          w.notes.push(`${family}: copy ${[...ids].join(', ')} moved ${r1(need)} % off ${line.kind === 'rule' ? `rule ${line.id}` : `the ${line.id} edge`}`)
          return true
        }
        const crossingAfter = after.filter((t) => lo(t.ink) - g < line.at)
        const crossingBefore = before.filter((t) => hi(t.ink) + g > line.at)
        // The moving stack: the crossing lines plus whatever they would run into (cascade).
        const cascade = (start: typeof inks, pool: typeof inks, dir: 1 | -1): typeof inks => {
          if (!start.length) return []
          const need = dir === 1 ? line.at + g - Math.min(...start.map((t) => lo(t.ink))) : Math.max(...start.map((t) => hi(t.ink))) - (line.at - g)
          const group = [...start]
          const rest = pool.filter((t) => !group.includes(t)).sort((a, b) => (dir === 1 ? lo(a.ink) - lo(b.ink) : hi(b.ink) - hi(a.ink)))
          for (const t of rest) {
            const edge = dir === 1 ? Math.max(...group.map((x) => hi(x.ink))) + need + g : Math.min(...group.map((x) => lo(x.ink))) - need - g
            if (dir === 1 ? lo(t.ink) < edge : hi(t.ink) > edge) group.push(t)
          }
          return group
        }
        const stackAfter = cascade(crossingAfter, after, 1)
        const stackBefore = cascade(crossingBefore, before, -1)
        if (tryShift(stackAfter, 1) || tryShift(stackBefore, -1)) {
          changed = true
          break
        }
        // 3. A rule that can't clear is dropped in this family.
        if (line.kind === 'rule') {
          w.hide(family, line.id)
          w.notes.push(`${family}: hid rule ${line.id} (no room to clear the copy)`)
          changed = true
          break
        }
      }
      if (!changed) break
    }
  }
}

/**
 * Supporting type (subhead, CTA, badges, other copy) keeps the square's size
 * ratio to the headline in every family, within ±25 %: shrinking always
 * fits; growing only when the estimated wrap still fits the box. Phone
 * minimums win.
 */
function consistentTypeScale(w: Work, only: OnlyMap, families: DesignFamily[]): void {
  const sq = w.resolved('square')
  const head = (ls: DesignLayer[]) => ls.find((l) => l.visible && l.kind === 'text' && l.role === 'headline' && only[l.id] !== 'video')
  const h0 = head(sq)?.style.fontSize
  if (!h0) return
  for (const family of families) {
    if (family === 'square') continue
    const ls = w.resolved(family)
    const hf = head(ls)?.style.fontSize
    if (!hf) continue
    for (const l of ls) {
      if (!l.visible || l.kind !== 'text' || l.role === 'headline' || l.role === 'caption' || only[l.id] === 'video') continue
      const base = sq.find((x) => x.id === l.id)
      const fs = l.style.fontSize
      if (!base?.style.fontSize || !fs) continue
      const want = (base.style.fontSize / h0) * hf
      const lo = want * 0.75
      const hi = want * 1.25
      let next = fs < lo ? lo : fs > hi ? hi : fs
      next = Math.max(next, minFontFor(family, l.role))
      if (Math.abs(next - fs) < 0.05) continue
      if (next > fs && inkBox({ ...l, style: { ...l.style, fontSize: next } }, family).h >= l.box.h - 0.01) continue
      w.set(family, l.id, { fontSize: r2(next) })
      w.notes.push(`${family}: ${l.id} font ${r1(fs)}→${r1(next)} (type scale matches the square)`)
    }
  }
}
