import type { ReferenceEntityType } from '../domain/entities'
import type { MentionDocument } from '../domain/mention-document'
import { allowedRolesFor } from '../domain/references'
import { AppError } from '../ipc/envelope'
import { keyBetween } from '../util/order-key'
import type {
  ContentImportSummary,
  ContentPackageManifest,
  PackagedRevision
} from './manifest'

// Pure import planner: manifest + a read-only index of the target project →
// a fully-remapped insert plan. EVERY id in the plan is either freshly minted
// or belongs to a row that already exists in the target (adoption); no source
// id ever survives into created rows. The executor applies the plan verbatim
// in one transaction, so this module is where correctness lives — and where
// the unit tests aim.

export interface TargetRevisionMatch {
  assetId: string
  revisionId: string
}

export interface TargetEntityMatch {
  entityId: string
  /** Lowercased label → existing view id. */
  viewsByLabel: Map<string, string>
  lastViewOrderKey: string | null
}

export interface TargetVoiceMatch {
  voiceId: string
  /** Version number → existing revision id. */
  revisionsByVersion: Map<number, string>
  activeRevisionId: string | null
}

export interface TargetIndex {
  projectId: string
  /** `${checksum}:${byteSize}` → existing revision. */
  revisionsByChecksum: Map<string, TargetRevisionMatch>
  /** `${type}:${lowercased name}` → existing entity. */
  entitiesByKey: Map<string, TargetEntityMatch>
  /** lowercased name → existing voice. */
  voicesByKey: Map<string, TargetVoiceMatch>
  /** The single non-archived storyboard draft, if any. */
  draft: { id: string; status: string } | null
  lastActOrderKey: string | null
  lastStoryboardActOrderKey: string | null
}

export interface PlanDependencies {
  uuid: () => string
  now: () => string
}

export interface FileCopy {
  /** Archive path under the zip root (media/... or thumbnails/...). */
  sourceKey: string
  destinationRelativePath: string
  checksum: string
  byteSize: number | null
}

export interface AssetInsert {
  id: string
  kind: 'video' | 'image' | 'audio'
  displayName: string
  origin: 'imported' | 'generated' | 'recorded' | 'rendered'
  activeRevisionId: string | null
}

export interface RevisionInsert {
  id: string
  assetId: string
  version: number
  relativePath: string
  mimeType: string
  checksum: string
  byteSize: number
  width: number | null
  height: number | null
  durationSeconds: number | null
  fps: number | null
  hasAudio: boolean | null
  thumbnailRelativePath: string | null
  provenance: string | null
}

export interface EntityInsert {
  id: string
  type: ReferenceEntityType
  name: string
  description: string
  color: string | null
  defaultViewId: string | null
}

export interface ViewInsert {
  id: string
  entityId: string
  label: string
  metadata: string
  orderKey: string
  activeRevisionId: string | null
}

export interface VoiceInsert {
  id: string
  name: string
  description: string
  activeRevisionId: string | null
}

export interface VoiceRevisionInsert {
  id: string
  voiceId: string
  version: number
  source: string
  sourceAudioRevisionIds: string
  modelFamilyId: string | null
  providerVoiceId: string | null
  designPrompt: string | null
}

export interface HierarchyInsert {
  act: {
    id: string
    name: string
    orderKey: string
    promptDocument: string
    defaultSettings: string
  }
  scenes: Array<{
    id: string
    actId: string
    name: string
    orderKey: string
    promptDocument: string
    defaultSettings: string
  }>
  slots: Array<{
    id: string
    sceneId: string
    name: string
    orderKey: string
    promptDocument: string
    settingsOverride: string
    audioPreference: string
    replacementAudioAssetId: string | null
  }>
  takes: Array<{
    id: string
    clipSlotId: string
    assetRevisionId: string
    orderKey: string
  }>
  /** Applied after takes exist (FK cycle: slots ↔ takes). */
  slotActives: Array<{
    slotId: string
    activeAssetRevisionId: string | null
    activeVideoTakeId: string | null
  }>
  referenceBindings: Array<{
    id: string
    ownerType: 'act' | 'scene' | 'clip'
    ownerId: string
    role: string
    assetRevisionId: string
    sourceEntityType: string | null
    sourceEntityId: string | null
    sourceViewId: string | null
    orderKey: string
  }>
}

export interface StoryboardInsert {
  /** Null when the target already has an applied draft to append to. */
  createDraft: { id: string; sourceStory: string; modelId: string } | null
  draftId: string
  act: { id: string; title: string; summary: string; orderKey: string; appliedActId: string | null }
  scenes: Array<{
    id: string
    actId: string
    title: string
    description: string
    orderKey: string
    appliedSceneId: string | null
  }>
  clips: Array<{
    id: string
    sceneId: string
    orderKey: string
    title: string
    videoPrompt: string
    imagePrompt: string
    videoPromptDocument: string
    imagePromptDocument: string
    imageRole: string
    dialogue: string | null
    monologue: string | null
    durationSeconds: number | null
    entityTags: string
    edited: boolean
    imageStatus: 'ready' | 'none'
    imageAssetRevisionId: string | null
    appliedSlotId: string | null
  }>
}

export interface DialogueInsert {
  scripts: Array<{ id: string; name: string }>
  lines: Array<{
    id: string
    scriptId: string
    orderKey: string
    characterId: string | null
    voiceRevisionId: string | null
    text: string
    direction: string | null
  }>
}

export interface ContentImportPlan {
  fileCopies: FileCopy[]
  assets: AssetInsert[]
  revisions: RevisionInsert[]
  /** asset id → active revision id, applied after revisions exist. */
  assetActives: Array<{ assetId: string; activeRevisionId: string }>
  entities: EntityInsert[]
  views: ViewInsert[]
  /** entity id → default view id, applied after views exist. */
  entityDefaults: Array<{ entityId: string; defaultViewId: string }>
  voices: VoiceInsert[]
  voiceRevisions: VoiceRevisionInsert[]
  voiceActives: Array<{ voiceId: string; activeRevisionId: string }>
  voiceAssignments: Array<{ voiceId: string; characterId: string }>
  hierarchy: HierarchyInsert | null
  storyboard: StoryboardInsert | null
  dialogue: DialogueInsert
  summary: ContentImportSummary
}

function mediaDirectory(kind: 'video' | 'image' | 'audio'): string {
  return kind === 'image' ? 'images' : kind
}

function extensionOf(fileKey: string): string {
  const dot = fileKey.lastIndexOf('.')
  return dot > 0 ? fileKey.slice(dot) : ''
}

function checksumKey(revision: Pick<PackagedRevision, 'checksum' | 'byteSize'>): string {
  return `${revision.checksum}:${revision.byteSize}`
}

function entityKey(type: string, name: string): string {
  return `${type}:${name.trim().toLowerCase()}`
}

/**
 * Marks imported provenance without discarding the source record — but NESTS
 * it. Top-level provenance fields are live lookups in the target (redub and
 * disassembly dedupe by json_extract('$.jobId'), media by jobId), so a source
 * project's ids at the top level could FALSE-MATCH target queries. Only the
 * portable endpoint identity stays top-level (whole-project package exports
 * read it for catalog snapshots).
 */
function importedProvenance(
  provenance: Record<string, unknown> | null,
  manifest: ContentPackageManifest
): string {
  const portable: Record<string, unknown> = {}
  for (const key of ['endpointId', 'endpointSchemaFingerprint']) {
    const value = provenance?.[key]
    if (typeof value === 'string') portable[key] = value
  }
  return JSON.stringify({
    ...portable,
    importedFrom: {
      projectId: manifest.source.projectId,
      projectName: manifest.source.projectName,
      packageKind: manifest.kind,
      ...(provenance ? { sourceProvenance: provenance } : {})
    }
  })
}

export function planContentImport(
  manifest: ContentPackageManifest,
  target: TargetIndex,
  deps: PlanDependencies
): ContentImportPlan {
  manifest.act?.referenceBindings.forEach((binding, index) => {
    if (allowedRolesFor(binding.ownerType).includes(binding.role)) return
    throw new AppError(
      'INVALID_INPUT',
      `Content package reference binding ${index + 1} for ${binding.ownerType} "${binding.ownerId}" cannot use role "${binding.role}"`
    )
  })

  const warnings: string[] = [...manifest.notes]
  const uuid = deps.uuid

  // ---- media assets: adopt by checksum, else create -----------------------
  const assetMap = new Map<string, string>()
  const revisionMap = new Map<string, string>()
  const assets: AssetInsert[] = []
  const revisions: RevisionInsert[] = []
  const assetActives: ContentImportPlan['assetActives'] = []
  const fileCopies: FileCopy[] = []
  let mediaAssetsMatched = 0

  for (const asset of manifest.assets) {
    const matches = asset.revisions.map((revision) =>
      target.revisionsByChecksum.get(checksumKey(revision))
    )
    const oneTargetAsset =
      matches.length > 0 &&
      matches.every((match) => match !== undefined) &&
      matches.every((match) => match?.assetId === matches[0]?.assetId)
    if (oneTargetAsset) {
      // Whole asset already present (content-addressed) in ONE target asset:
      // remap, copy nothing. Matches scattered across different target assets
      // fall through to a fresh asset — asset-level references (e.g.
      // replacementAudioAssetId) must never point at a Frankenstein lineage.
      mediaAssetsMatched += 1
      assetMap.set(asset.id, (matches[0] as TargetRevisionMatch).assetId)
      asset.revisions.forEach((revision, index) => {
        revisionMap.set(revision.id, (matches[index] as TargetRevisionMatch).revisionId)
      })
      continue
    }
    const newAssetId = uuid()
    assetMap.set(asset.id, newAssetId)
    const ordered = [...asset.revisions].sort((a, b) => a.version - b.version)
    let activeRevisionId: string | null = null
    ordered.forEach((revision, index) => {
      const newRevisionId = uuid()
      revisionMap.set(revision.id, newRevisionId)
      const version = index + 1
      const relativePath = `media/${mediaDirectory(asset.kind)}/${newAssetId}-v${version}${extensionOf(revision.fileKey)}`
      const thumbnailRelativePath = revision.thumbnailKey ? `thumbnails/${newRevisionId}.png` : null
      revisions.push({
        id: newRevisionId,
        assetId: newAssetId,
        version,
        relativePath,
        mimeType: revision.mimeType,
        checksum: revision.checksum,
        byteSize: revision.byteSize,
        width: revision.width,
        height: revision.height,
        durationSeconds: revision.durationSeconds,
        fps: revision.fps,
        hasAudio: revision.hasAudio,
        thumbnailRelativePath,
        provenance: importedProvenance(revision.provenance, manifest)
      })
      fileCopies.push({
        sourceKey: `media/${revision.fileKey}`,
        destinationRelativePath: relativePath,
        checksum: revision.checksum,
        byteSize: revision.byteSize
      })
      if (revision.thumbnailKey && thumbnailRelativePath) {
        fileCopies.push({
          sourceKey: `thumbnails/${revision.thumbnailKey}`,
          destinationRelativePath: thumbnailRelativePath,
          checksum: '',
          byteSize: null
        })
      }
      if (revision.id === asset.activeRevisionId) activeRevisionId = newRevisionId
    })
    const fallbackActive = revisions.at(-1)?.id as string
    assets.push({
      id: newAssetId,
      kind: asset.kind,
      displayName: asset.displayName,
      origin: asset.origin,
      activeRevisionId: null
    })
    assetActives.push({ assetId: newAssetId, activeRevisionId: activeRevisionId ?? fallbackActive })
  }

  const remapRevision = (id: string | null, context: string): string | null => {
    if (id === null) return null
    const mapped = revisionMap.get(id)
    if (!mapped) warnings.push(`${context}: media revision missing from the package`)
    return mapped ?? null
  }

  // ---- entities: adopt by name+type, else create ---------------------------
  const entityMap = new Map<string, string>()
  const viewMap = new Map<string, string>()
  const entities: EntityInsert[] = []
  const views: ViewInsert[] = []
  const entityDefaults: ContentImportPlan['entityDefaults'] = []
  let entitiesMatched = 0

  for (const entity of manifest.entities) {
    const existing = target.entitiesByKey.get(entityKey(entity.type, entity.name))
    if (existing) {
      entitiesMatched += 1
      entityMap.set(entity.id, existing.entityId)
      let lastKey = existing.lastViewOrderKey
      for (const view of entity.views) {
        const adopted = existing.viewsByLabel.get(view.label.trim().toLowerCase())
        if (adopted) {
          viewMap.set(view.id, adopted)
          continue
        }
        // DELIBERATE (review-considered): unfamiliar views are ADDED to the
        // adopted entity — bindings' sourceViewId and mention view-pins need
        // them to exist. This never modifies existing rows (the entity's
        // image, default view, and existing views are untouched); the added
        // view is ordinary library state the user can delete.
        const newViewId = uuid()
        viewMap.set(view.id, newViewId)
        lastKey = keyBetween(lastKey, null)
        views.push({
          id: newViewId,
          entityId: existing.entityId,
          label: view.label,
          metadata: JSON.stringify(view.metadata),
          orderKey: lastKey,
          activeRevisionId: remapRevision(
            view.activeRevisionId,
            `View "${view.label}" of ${entity.name}`
          )
        })
      }
      continue
    }
    const newEntityId = uuid()
    entityMap.set(entity.id, newEntityId)
    entities.push({
      id: newEntityId,
      type: entity.type,
      name: entity.name,
      description: entity.description,
      color: entity.color,
      defaultViewId: null
    })
    for (const view of entity.views) {
      const newViewId = uuid()
      viewMap.set(view.id, newViewId)
      views.push({
        id: newViewId,
        entityId: newEntityId,
        label: view.label,
        metadata: JSON.stringify(view.metadata),
        orderKey: view.orderKey,
        activeRevisionId: remapRevision(
          view.activeRevisionId,
          `View "${view.label}" of ${entity.name}`
        )
      })
    }
    const defaultViewId = entity.defaultViewId ? viewMap.get(entity.defaultViewId) : undefined
    const firstViewId = entity.views[0] ? viewMap.get(entity.views[0].id) : undefined
    const resolvedDefault = defaultViewId ?? firstViewId
    if (resolvedDefault) entityDefaults.push({ entityId: newEntityId, defaultViewId: resolvedDefault })
  }

  const remapMentions = (document: MentionDocument, context: string): string => {
    const nodes = document.nodes.map((node) => {
      if (node.type !== 'mention') return node
      const mapped = entityMap.get(node.entityId)
      if (!mapped) {
        warnings.push(`${context}: a mentioned entity is missing from the package`)
        return { type: 'text' as const, text: '@missing' }
      }
      // A view-pinned mention keeps its pin only when the view remapped; an
      // unmapped pin falls back to the entity's default view.
      const viewId = node.viewId ? viewMap.get(node.viewId) : undefined
      const rest = { type: node.type, entityType: node.entityType }
      return viewId ? { ...rest, entityId: mapped, viewId } : { ...rest, entityId: mapped }
    })
    return JSON.stringify({ ...document, nodes })
  }

  // ---- voices: adopt by name, else create ----------------------------------
  const voiceMap = new Map<string, string>()
  const voiceRevisionMap = new Map<string, string>()
  const voices: VoiceInsert[] = []
  const voiceRevisions: VoiceRevisionInsert[] = []
  const voiceActives: ContentImportPlan['voiceActives'] = []
  const voiceAssignments: ContentImportPlan['voiceAssignments'] = []
  let voicesMatched = 0

  for (const voice of manifest.voices) {
    const existing = target.voicesByKey.get(voice.name.trim().toLowerCase())
    if (existing) {
      voicesMatched += 1
      voiceMap.set(voice.id, existing.voiceId)
      for (const revision of voice.revisions) {
        const byVersion = existing.revisionsByVersion.get(revision.version)
        const adopted = byVersion ?? existing.activeRevisionId
        if (adopted) {
          if (!byVersion) {
            warnings.push(
              `Voice "${voice.name}": revision v${revision.version} has no match — using the active revision`
            )
          }
          voiceRevisionMap.set(revision.id, adopted)
        }
      }
      continue
    }
    const newVoiceId = uuid()
    voiceMap.set(voice.id, newVoiceId)
    voices.push({ id: newVoiceId, name: voice.name, description: voice.description, activeRevisionId: null })
    let active: string | null = null
    for (const revision of [...voice.revisions].sort((a, b) => a.version - b.version)) {
      const newRevisionId = uuid()
      voiceRevisionMap.set(revision.id, newRevisionId)
      const sourceIds = revision.sourceAudioRevisionIds
        .map((id) => remapRevision(id, `Voice "${voice.name}" sample`))
        .filter((id): id is string => id !== null)
      voiceRevisions.push({
        id: newRevisionId,
        voiceId: newVoiceId,
        version: revision.version,
        source: revision.source,
        sourceAudioRevisionIds: JSON.stringify(sourceIds),
        modelFamilyId: revision.modelFamilyId,
        providerVoiceId: revision.providerVoiceId,
        designPrompt: revision.designPrompt
      })
      if (revision.id === voice.activeRevisionId) active = newRevisionId
    }
    const fallback = voiceRevisions.filter((r) => r.voiceId === newVoiceId).at(-1)?.id
    if (active ?? fallback) {
      voiceActives.push({ voiceId: newVoiceId, activeRevisionId: (active ?? fallback) as string })
    }
  }
  for (const voice of manifest.voices) {
    const voiceId = voiceMap.get(voice.id)
    if (!voiceId) continue
    for (const characterId of voice.assignedCharacterIds) {
      const mapped = entityMap.get(characterId)
      if (mapped) voiceAssignments.push({ voiceId, characterId: mapped })
    }
  }

  // ---- the act -------------------------------------------------------------
  let hierarchy: HierarchyInsert | null = null
  let storyboard: StoryboardInsert | null = null
  let actTitle: string | null = null
  let sceneCount = 0
  let clipCount = 0
  let takeCount = 0

  if (manifest.act) {
    if (target.draft && target.draft.status !== 'applied') {
      throw new AppError(
        'CONFLICT',
        'This project has a storyboard draft in progress — accept or discard it before importing an act'
      )
    }
    const act = manifest.act
    actTitle = act.storyboard.title

    const sceneMap = new Map<string, string>()
    const slotMap = new Map<string, string>()
    const takeMap = new Map<string, string>()

    if (act.applied) {
      const newActId = uuid()
      const slots: HierarchyInsert['slots'] = []
      const takes: HierarchyInsert['takes'] = []
      const slotActives: HierarchyInsert['slotActives'] = []
      const scenes: HierarchyInsert['scenes'] = act.applied.scenes.map((scene) => {
        const newSceneId = uuid()
        sceneMap.set(scene.id, newSceneId)
        for (const slot of scene.slots) {
          const newSlotId = uuid()
          slotMap.set(slot.id, newSlotId)
          const replacementAudioAssetId = slot.replacementAudioAssetId
            ? (assetMap.get(slot.replacementAudioAssetId) ?? null)
            : null
          if (slot.replacementAudioAssetId && !replacementAudioAssetId) {
            warnings.push(`Clip "${slot.name}": replacement audio missing from the package`)
          }
          slots.push({
            id: newSlotId,
            sceneId: newSceneId,
            name: slot.name,
            orderKey: slot.orderKey,
            promptDocument: remapMentions(slot.promptDocument, `Clip "${slot.name}"`),
            settingsOverride: JSON.stringify(slot.defaultSettings),
            audioPreference: slot.audioPreference,
            replacementAudioAssetId
          })
          for (const take of slot.takes) {
            const assetRevisionId = remapRevision(take.assetRevisionId, `Take of "${slot.name}"`)
            if (!assetRevisionId) continue
            const newTakeId = uuid()
            takeMap.set(take.id, newTakeId)
            takes.push({
              id: newTakeId,
              clipSlotId: newSlotId,
              assetRevisionId,
              orderKey: take.orderKey
            })
          }
          slotActives.push({
            slotId: newSlotId,
            activeAssetRevisionId: remapRevision(
              slot.activeAssetRevisionId,
              `Clip "${slot.name}" active media`
            ),
            activeVideoTakeId: slot.activeVideoTakeId
              ? (takeMap.get(slot.activeVideoTakeId) ?? null)
              : null
          })
        }
        return {
          id: newSceneId,
          actId: newActId,
          name: scene.name,
          orderKey: scene.orderKey,
          promptDocument: remapMentions(scene.promptDocument, `Scene "${scene.name}"`),
          defaultSettings: JSON.stringify(scene.defaultSettings)
        }
      })

      const referenceBindings: HierarchyInsert['referenceBindings'] = []
      for (const binding of act.referenceBindings) {
        const ownerId =
          binding.ownerType === 'act'
            ? newActId
            : binding.ownerType === 'scene'
              ? sceneMap.get(binding.ownerId)
              : slotMap.get(binding.ownerId)
        const assetRevisionId = remapRevision(binding.assetRevisionId, 'Reference image')
        if (!ownerId || !assetRevisionId) {
          if (!ownerId) warnings.push('A reference binding pointed outside the exported act')
          continue
        }
        referenceBindings.push({
          id: uuid(),
          ownerType: binding.ownerType,
          ownerId,
          role: binding.role,
          assetRevisionId,
          sourceEntityType: binding.sourceEntityType,
          sourceEntityId: binding.sourceEntityId
            ? (entityMap.get(binding.sourceEntityId) ?? null)
            : null,
          sourceViewId: binding.sourceViewId ? (viewMap.get(binding.sourceViewId) ?? null) : null,
          orderKey: binding.orderKey
        })
      }

      hierarchy = {
        act: {
          id: newActId,
          name: act.applied.act.name,
          orderKey: keyBetween(target.lastActOrderKey, null),
          promptDocument: remapMentions(act.applied.act.promptDocument, `Act "${act.applied.act.name}"`),
          defaultSettings: JSON.stringify(act.applied.act.defaultSettings)
        },
        scenes,
        slots,
        takes,
        slotActives,
        referenceBindings
      }
      takeCount = takes.length
    }

    // Storyboard rows join the applied draft (or a synthetic one on a fresh
    // project) so the always-live board shows the act immediately.
    const draftId = target.draft?.id ?? uuid()
    const storyboardActId = uuid()
    const storyboardScenes: StoryboardInsert['scenes'] = []
    const storyboardClips: StoryboardInsert['clips'] = []
    for (const scene of act.storyboard.scenes) {
      const storyboardSceneId = uuid()
      sceneCount += 1
      storyboardScenes.push({
        id: storyboardSceneId,
        actId: storyboardActId,
        title: scene.title,
        description: scene.description,
        orderKey: scene.orderKey,
        appliedSceneId: scene.appliedSceneId ? (sceneMap.get(scene.appliedSceneId) ?? null) : null
      })
      for (const clip of scene.clips) {
        clipCount += 1
        const imageAssetRevisionId = clip.imageAssetRevisionId
          ? (revisionMap.get(clip.imageAssetRevisionId) ?? null)
          : null
        storyboardClips.push({
          id: uuid(),
          sceneId: storyboardSceneId,
          orderKey: clip.orderKey,
          title: clip.title,
          videoPrompt: clip.videoPrompt,
          imagePrompt: clip.imagePrompt,
          videoPromptDocument: remapMentions(clip.videoPromptDocument, `Clip "${clip.title}"`),
          imagePromptDocument: remapMentions(clip.imagePromptDocument, `Clip "${clip.title}"`),
          imageRole: clip.imageRole,
          dialogue: clip.dialogue,
          monologue: clip.monologue,
          durationSeconds: clip.durationSeconds,
          entityTags: JSON.stringify(
            clip.entityTags.map((tag) => ({
              ...tag,
              entityId: tag.entityId ? (entityMap.get(tag.entityId) ?? null) : null
            }))
          ),
          edited: clip.edited,
          imageStatus: imageAssetRevisionId ? 'ready' : 'none',
          imageAssetRevisionId,
          appliedSlotId: clip.appliedSlotId ? (slotMap.get(clip.appliedSlotId) ?? null) : null
        })
      }
    }
    storyboard = {
      createDraft: target.draft
        ? null
        : {
            id: draftId,
            sourceStory: `Imported from "${manifest.source.projectName}"`,
            modelId: 'import'
          },
      draftId,
      act: {
        id: storyboardActId,
        title: act.storyboard.title,
        summary: act.storyboard.summary,
        orderKey: keyBetween(target.lastStoryboardActOrderKey, null),
        appliedActId: hierarchy?.act.id ?? null
      },
      scenes: storyboardScenes,
      clips: storyboardClips
    }
  }

  // ---- dialogue scripts (library packages) ---------------------------------
  const dialogue: DialogueInsert = { scripts: [], lines: [] }
  for (const script of manifest.dialogueScripts) {
    const newScriptId = uuid()
    dialogue.scripts.push({ id: newScriptId, name: script.name })
    for (const line of script.lines) {
      const voiceRevisionId = line.voiceRevisionId
        ? (voiceRevisionMap.get(line.voiceRevisionId) ?? null)
        : null
      if (line.voiceRevisionId && !voiceRevisionId) {
        warnings.push(`Dialogue line skipped — its voice is missing from the package`)
        continue
      }
      dialogue.lines.push({
        id: uuid(),
        scriptId: newScriptId,
        orderKey: line.orderKey,
        characterId: line.characterId ? (entityMap.get(line.characterId) ?? null) : null,
        voiceRevisionId,
        text: line.text,
        direction: line.direction
      })
    }
  }

  return {
    fileCopies,
    assets,
    revisions,
    assetActives,
    entities,
    views,
    entityDefaults,
    voices,
    voiceRevisions,
    voiceActives,
    voiceAssignments,
    hierarchy,
    storyboard,
    dialogue,
    summary: {
      kind: manifest.kind,
      sourceProjectName: manifest.source.projectName,
      actTitle,
      scenes: sceneCount,
      clips: clipCount,
      takes: takeCount,
      entitiesCreated: entities.length,
      entitiesMatched,
      voicesCreated: voices.length,
      voicesMatched,
      mediaAssetsCreated: assets.length,
      mediaAssetsMatched,
      dialogueScripts: dialogue.scripts.length,
      warnings
    }
  }
}
