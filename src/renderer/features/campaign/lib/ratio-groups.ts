import { ratioLabel } from '@shared/campaign/deliverables'

export interface SizedItem {
  key: string
  label: string
  width: number
  height: number
}

export interface RatioGroup<T extends SizedItem> {
  ratio: string
  heading: string
  items: T[]
}

/**
 * Groups outputs that share an aspect ratio. They share layout intent, but
 * each item stays its own deliverable (spec §3.4, A06).
 */
export function groupByRatio<T extends SizedItem>(items: readonly T[]): RatioGroup<T>[] {
  const groups = new Map<string, T[]>()
  for (const item of items) {
    const ratio = ratioLabel(item.width, item.height)
    const list = groups.get(ratio) ?? []
    list.push(item)
    groups.set(ratio, list)
  }
  return [...groups.entries()]
    .map(([ratio, list]) => ({ ratio, heading: ratioHeading(ratio, list.length), items: list }))
    .sort((a, b) => b.items.length - a.items.length || a.ratio.localeCompare(b.ratio))
}

export function ratioHeading(ratio: string, count: number): string {
  if (count <= 1) return ratio
  const others = count - 1
  return `${ratio} — shares layout with ${others} other${others === 1 ? '' : 's'}`
}

/** Brief variant count → creative version letters (1 → A, 2 → A, B …). */
export function versionsForCount(count: number | null): string[] {
  const n = Math.max(1, Math.min(6, count ?? 1))
  return Array.from({ length: n }, (_, i) => String.fromCharCode(65 + i))
}

/** "A, B" → ['A','B']; blanks and duplicates are dropped; empty → ['A']. */
export function parseVersions(text: string): string[] {
  const out: string[] = []
  for (const part of text.split(/[\s,]+/)) {
    const v = part.trim().toUpperCase()
    if (v && !out.includes(v)) out.push(v)
  }
  return out.length ? out : ['A']
}
