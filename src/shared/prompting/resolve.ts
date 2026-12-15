import type { MentionDocument, MentionNode } from '../domain/mention-document'
import type { ReferenceEntityType } from '../domain/entities'
import type { ReferenceBinding, ReferenceRole } from '../domain/references'

// Pure effective-prompt and effective-reference resolution (spec §6).
// No I/O: callers supply every layer document plus entity/view lookups, and
// snapshot the returned revision IDs into the job before submission so later
// library changes cannot alter an in-flight or historical generation.

export interface EntityLookup {
  id: string
  type: ReferenceEntityType
  name: string
  description: string
  defaultViewId: string | null
  views: Array<{
    id: string
    label: string
    activeRevisionId: string | null
    metadata?: { angle?: string; pose?: string; expression?: string; costume?: string; notes?: string }
  }>
}

export interface PromptLayerInput {
  ownerType: 'project' | 'act' | 'scene' | 'clip'
  ownerId: string
  label: string
  document: MentionDocument
}

export interface MentionResolution {
  entityType: ReferenceEntityType
  entityId: string
  entityName: string
  viewId: string | null
  viewLabel: string | null
  /** Snapshotted at resolution time (spec §6.1). Null when the view has no image yet. */
  revisionId: string | null
}

export interface ResolvedPrompt {
  /** Joined, labeled sections in fixed project→act→scene→clip order (spec §6.1). */
  effectivePrompt: string
  layers: Array<{ ownerType: string; ownerId: string; renderedText: string }>
  mentions: MentionResolution[]
  /** Mentions whose entity no longer exists — surfaced, never silently dropped (spec §12). */
  danglingMentions: MentionNode[]
}

/** Overrides a mention's rendered text (e.g. "Rob (@Image2)" when the view
 *  image is uploaded as a numbered reference). Return undefined to keep the
 *  default descriptive rendering. */
export type MentionLabeler = (m: MentionResolution) => string | undefined

function renderMention(
  node: MentionNode,
  entities: Map<string, EntityLookup>,
  labeler?: MentionLabeler
): { text: string; resolution: MentionResolution } | null {
  const entity = entities.get(node.entityId)
  if (!entity) return null
  const view =
    (node.viewId ? entity.views.find((v) => v.id === node.viewId) : undefined) ??
    (entity.defaultViewId ? entity.views.find((v) => v.id === entity.defaultViewId) : undefined) ??
    null

  const resolution: MentionResolution = {
    entityType: entity.type,
    entityId: entity.id,
    entityName: entity.name,
    viewId: view?.id ?? null,
    viewLabel: view?.label ?? null,
    revisionId: view?.activeRevisionId ?? null
  }
  const labeled = labeler?.(resolution)
  if (labeled !== undefined) return { text: labeled, resolution }

  // Readable text from name, description, view label, and metadata (spec §6.1).
  const details: string[] = []
  if (entity.description.trim()) details.push(entity.description.trim())
  if (view) {
    const meta = view.metadata ?? {}
    const metaBits = [meta.angle, meta.pose, meta.expression, meta.costume, meta.notes].filter(
      (v): v is string => Boolean(v && v.trim())
    )
    details.push(metaBits.length > 0 ? `${view.label} view: ${metaBits.join(', ')}` : `${view.label} view`)
  }
  const text = details.length > 0 ? `${entity.name} (${details.join('; ')})` : entity.name

  return { text, resolution }
}

export function renderDocument(
  document: MentionDocument,
  entities: Map<string, EntityLookup>,
  labeler?: MentionLabeler
): { text: string; mentions: MentionResolution[]; dangling: MentionNode[] } {
  const mentions: MentionResolution[] = []
  const dangling: MentionNode[] = []
  const parts: string[] = []
  for (const node of document.nodes) {
    if (node.type === 'text') {
      parts.push(node.text)
    } else {
      const rendered = renderMention(node, entities, labeler)
      if (rendered) {
        parts.push(rendered.text)
        mentions.push(rendered.resolution)
      } else {
        dangling.push(node)
        parts.push('[missing reference]')
      }
    }
  }
  return { text: parts.join('').trim(), mentions, dangling }
}

const LAYER_ORDER = ['project', 'act', 'scene', 'clip'] as const

/**
 * Prompt text never overrides parent text: all nonempty layers are rendered
 * and joined in fixed project→act→scene→clip order with labeled sections so
 * provenance stays readable (spec §6.1). Stored documents are never mutated.
 */
export function resolveEffectivePrompt(
  layers: PromptLayerInput[],
  entities: Map<string, EntityLookup>,
  labeler?: MentionLabeler
): ResolvedPrompt {
  const ordered = [...layers].sort(
    (a, b) => LAYER_ORDER.indexOf(a.ownerType) - LAYER_ORDER.indexOf(b.ownerType)
  )
  const renderedLayers: ResolvedPrompt['layers'] = []
  const sections: string[] = []
  const mentions: MentionResolution[] = []
  const danglingMentions: MentionNode[] = []

  for (const layer of ordered) {
    const { text, mentions: layerMentions, dangling } = renderDocument(
      layer.document,
      entities,
      labeler
    )
    if (text === '') continue
    renderedLayers.push({ ownerType: layer.ownerType, ownerId: layer.ownerId, renderedText: text })
    sections.push(`[${layer.label}]\n${text}`)
    mentions.push(...layerMentions)
    danglingMentions.push(...dangling)
  }

  return {
    effectivePrompt: sections.join('\n\n'),
    layers: renderedLayers,
    mentions,
    danglingMentions
  }
}

// ---------------------------------------------------------------------------

export interface ReferenceCandidate {
  binding: ReferenceBinding
  /** Where it came from: explicit binding or a mention at that layer. */
  origin: 'binding' | 'mention'
  priority: number // lower = higher priority (clip=0 … project=3)
}

export interface ReferenceCapacity {
  /** Max reference images the endpoint accepts (excluding first/last frame slots). */
  maxReferences: number
  supportsFirstFrame: boolean
  supportsLastFrame: boolean
  /** Endpoint maps a referenceVideo control (video-to-video input). */
  supportsSourceVideo?: boolean
  /** Endpoint maps a sourceAudio control (song / audio input). */
  supportsSourceAudio?: boolean
  /** Roles the endpoint cannot take at all (grayed out, excluded — spec §6.2). */
  unsupportedRoles?: ReferenceRole[]
}

export interface ResolvedReferences {
  /** In submission order: first-frame, last-frame, source slots, then priority-ordered references. */
  submitted: ReferenceCandidate[]
  omitted: Array<ReferenceCandidate & { reason: string }>
  /** Candidates excluded because the endpoint does not support their role. */
  unsupported: ReferenceCandidate[]
  firstFrame: ReferenceCandidate | null
  lastFrame: ReferenceCandidate | null
  sourceVideo: ReferenceCandidate | null
  sourceAudio: ReferenceCandidate | null
}

const PRIORITY: Record<string, number> = { clip: 0, scene: 1, act: 2, project: 3 }

/** Stable synthetic id for a mention-derived reference candidate — lets UI
 *  exclusion sets address mentions the same way as explicit bindings. */
export function mentionCandidateId(entityId: string, viewId: string | null | undefined): string {
  return `mention-${entityId}-${viewId ?? 'default'}`
}

export function candidatesFromLayers(inputs: {
  bindingsByOwner: Array<{
    ownerType: 'project' | 'act' | 'scene' | 'clip'
    bindings: ReferenceBinding[]
  }>
  /** Mention-derived references participate at the level containing the mention (spec §6.2). */
  mentionRefs?: Array<{
    ownerType: 'project' | 'act' | 'scene' | 'clip'
    entityType: ReferenceEntityType
    entityId: string
    viewId: string | null
    revisionId: string
  }>
}): ReferenceCandidate[] {
  const out: ReferenceCandidate[] = []
  for (const { ownerType, bindings } of inputs.bindingsByOwner) {
    const sorted = [...bindings].sort((a, b) =>
      a.orderKey < b.orderKey ? -1 : a.orderKey > b.orderKey ? 1 : 0
    )
    for (const binding of sorted) {
      out.push({ binding, origin: 'binding', priority: PRIORITY[ownerType] ?? 3 })
    }
  }
  for (const m of inputs.mentionRefs ?? []) {
    out.push({
      binding: {
        id: mentionCandidateId(m.entityId, m.viewId),
        ownerType: m.ownerType,
        ownerId: m.entityId,
        role:
          m.entityType === 'character'
            ? 'character'
            : m.entityType === 'location'
              ? 'location'
              : 'general',
        assetRevisionId: m.revisionId,
        sourceEntityType: m.entityType,
        sourceEntityId: m.entityId,
        sourceViewId: m.viewId ?? undefined,
        orderKey: 'zz-mention'
      },
      origin: 'mention',
      priority: PRIORITY[m.ownerType] ?? 3
    })
  }
  return out
}

/**
 * References are additive, collected clip→scene→act→project; duplicates keep
 * the highest-priority occurrence; clip-owned singleton slots are reserved
 * before general capacity. Singleton roles on any other owner are diagnosed
 * as omissions; nothing is ever silently reinterpreted or discarded (spec §6.2).
 */
export function resolveEffectiveReferences(
  candidates: ReferenceCandidate[],
  capacity: ReferenceCapacity
): ResolvedReferences {
  const unsupportedRoles = new Set(capacity.unsupportedRoles ?? [])
  const unsupported: ReferenceCandidate[] = []
  const usable: ReferenceCandidate[] = []

  for (const candidate of candidates) {
    const role = candidate.binding.role
    if (
      unsupportedRoles.has(role) ||
      (role === 'first-frame' && !capacity.supportsFirstFrame) ||
      (role === 'last-frame' && !capacity.supportsLastFrame) ||
      (role === 'source-video' && !capacity.supportsSourceVideo) ||
      (role === 'audio-sample' && !capacity.supportsSourceAudio)
    ) {
      unsupported.push(candidate)
    } else {
      usable.push(candidate)
    }
  }

  // Stable sort by priority (clip first), preserving user order within a level.
  const sorted = usable
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => a.candidate.priority - b.candidate.priority || a.index - b.index)
    .map((x) => x.candidate)

  // Dedupe identical revisions, keeping the highest-priority occurrence.
  const seen = new Set<string>()
  const deduped: ReferenceCandidate[] = []
  for (const candidate of sorted) {
    const key = `${candidate.binding.role}:${candidate.binding.assetRevisionId}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(candidate)
  }

  // Single-slot roles: clip-level only, at most one each (spec §6.2 — enforced
  // upstream at binding creation; defensively re-enforced here). They occupy
  // dedicated provider inputs, never image-reference capacity.
  const singleSlot = (role: ReferenceRole): ReferenceCandidate | null =>
    deduped.find((c) => c.binding.role === role && c.binding.ownerType === 'clip') ?? null
  const firstFrame = singleSlot('first-frame')
  const lastFrame = singleSlot('last-frame')
  const sourceVideo = singleSlot('source-video')
  const sourceAudio = singleSlot('audio-sample')

  const singleSlotRoles = new Set<ReferenceRole>([
    'first-frame',
    'last-frame',
    'source-video',
    'audio-sample'
  ])
  const general = deduped.filter((c) => !singleSlotRoles.has(c.binding.role))
  const submittedGeneral = general.slice(0, Math.max(0, capacity.maxReferences))
  const invalidSingletonOwners = deduped
    .filter((candidate) => {
      return (
        singleSlotRoles.has(candidate.binding.role) && candidate.binding.ownerType !== 'clip'
      )
    })
    .map((candidate) => ({
      ...candidate,
      reason: `${candidate.binding.role} is a clip-only singleton role and cannot be submitted from a ${candidate.binding.ownerType} owner`
    }))
  const omittedForCapacity = general
    .slice(Math.max(0, capacity.maxReferences))
    .map((candidate) => ({
      ...candidate,
      reason: `general reference capacity of ${Math.max(0, capacity.maxReferences)} exceeded`
    }))
  const omitted = [...invalidSingletonOwners, ...omittedForCapacity]

  return {
    submitted: [
      ...(firstFrame ? [firstFrame] : []),
      ...(lastFrame ? [lastFrame] : []),
      ...(sourceVideo ? [sourceVideo] : []),
      ...(sourceAudio ? [sourceAudio] : []),
      ...submittedGeneral
    ],
    omitted,
    unsupported,
    firstFrame,
    lastFrame,
    sourceVideo,
    sourceAudio
  }
}
