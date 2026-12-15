/**
 * Edit scope → exact deliverable targets (spec §3.5).
 *
 * Chat never edits "whatever seems right": every change set carries a scope
 * that resolves here, deterministically, to deliverable IDs — or to an
 * ambiguity the UI asks about once.
 */
import { z } from 'zod'
import { mediaKindSchema, ratioClassSchema, type Deliverable } from './deliverables'

export const targetScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('selection'), deliverableIds: z.array(z.string()).min(1) }),
  z.object({
    kind: z.literal('filter'),
    mediaKind: mediaKindSchema.optional(),
    platforms: z.array(z.string()).optional(),
    placements: z.array(z.string()).optional(),
    ratioClasses: z.array(ratioClassSchema).optional(),
    creativeVersions: z.array(z.string()).optional(),
    /** 'one' when the user named a single asset ("the Facebook one"). */
    expect: z.enum(['one', 'any']).default('any')
  }),
  z.object({ kind: z.literal('campaign') })
])
export type TargetScope = z.infer<typeof targetScopeSchema>

export type ScopeResolution =
  | { status: 'ok'; ids: string[]; label: string }
  | { status: 'ambiguous'; candidates: Deliverable[]; question: string }
  | { status: 'empty'; message: string }

const norm = (s: string): string => s.trim().toLowerCase()

function platformMatches(d: Deliverable, wanted: string[]): boolean {
  const p = norm(d.platform)
  return wanted.some((w) => {
    const x = norm(w)
    // "facebook" / "meta" both name Meta's Facebook placements.
    return p === x || p.includes(x) || (x === 'meta' && (p === 'facebook' || p === 'instagram'))
  })
}

function placementMatches(d: Deliverable, wanted: string[]): boolean {
  const p = norm(d.placement)
  return wanted.some((w) => p.includes(norm(w)))
}

export function filterDeliverables(scope: TargetScope, all: Deliverable[]): Deliverable[] {
  switch (scope.kind) {
    case 'campaign':
      return all
    case 'selection': {
      const wanted = new Set(scope.deliverableIds)
      return all.filter((d) => wanted.has(d.id))
    }
    case 'filter':
      return all.filter(
        (d) =>
          (!scope.mediaKind || d.kind === scope.mediaKind) &&
          (!scope.platforms?.length || platformMatches(d, scope.platforms)) &&
          (!scope.placements?.length || placementMatches(d, scope.placements)) &&
          (!scope.ratioClasses?.length || scope.ratioClasses.includes(d.ratioClass)) &&
          (!scope.creativeVersions?.length || scope.creativeVersions.includes(d.creativeVersion))
      )
  }
}

export function scopeLabel(scope: TargetScope, count: number): string {
  switch (scope.kind) {
    case 'campaign':
      return `Whole campaign (${count})`
    case 'selection':
      return `${count} selected`
    case 'filter': {
      const parts: string[] = []
      if (scope.platforms?.length) parts.push(scope.platforms.join(' / '))
      if (scope.placements?.length) parts.push(scope.placements.join(' / '))
      if (scope.ratioClasses?.length) parts.push(scope.ratioClasses.join(' / '))
      if (scope.creativeVersions?.length) parts.push(`version ${scope.creativeVersions.join('/')}`)
      const kind = scope.mediaKind === 'static' ? 'statics' : scope.mediaKind === 'video' ? 'videos' : ''
      const head = parts.length ? parts.join(' ') + (kind ? ` ${kind}` : '') : `All ${kind || 'deliverables'}`
      return `${head} (${count})`
    }
  }
}

export function resolveScope(scope: TargetScope, all: Deliverable[]): ScopeResolution {
  const matches = filterDeliverables(scope, all)
  if (scope.kind === 'selection' && matches.length !== scope.deliverableIds.length) {
    return { status: 'empty', message: 'Some selected deliverables no longer exist.' }
  }
  if (matches.length === 0) {
    return { status: 'empty', message: 'No deliverables match that description.' }
  }
  if (scope.kind === 'filter' && scope.expect === 'one' && matches.length > 1) {
    return {
      status: 'ambiguous',
      candidates: matches,
      question: `${matches.length} deliverables match — which one did you mean? ${matches
        .map((d) => d.label)
        .join(', ')}`
    }
  }
  return {
    status: 'ok',
    ids: matches.map((d) => d.id),
    label: scopeLabel(scope, matches.length)
  }
}
