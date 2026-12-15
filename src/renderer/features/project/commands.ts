import type {
  Act,
  ClipSlot,
  GenerationDefaults,
  ProjectCommand,
  ProjectSnapshot,
  Scene
} from '@shared/domain/hierarchy'
import type { ReferenceEntityType } from '@shared/domain/entities'
import type { MentionDocument } from '@shared/domain/mention-document'
import type { ReferenceBinding, ReferenceRole } from '@shared/domain/references'
import type { CommandPair } from './projectStore'

// Builders that pair each forward command with its inverse, captured against
// the current snapshot (delete inverses embed the full subtree for restore).
// CommandPair carries arrays so multi-command mutations (storyboard apply)
// share the same undo machinery; these single-command builders wrap via pair().

const uuid = () => crypto.randomUUID()

const pair = (forward: ProjectCommand, inverse: ProjectCommand): CommandPair => ({
  forward: [forward],
  inverse: [inverse]
})

export function createAct(name: string): CommandPair {
  const actId = uuid()
  return pair({ type: 'act.create', actId, name }, { type: 'act.delete', actId })
}

export function renameAct(act: Act, name: string): CommandPair {
  return pair(
    { type: 'act.rename', actId: act.id, name },
    { type: 'act.rename', actId: act.id, name: act.name }
  )
}

export function moveAct(act: Act, orderKey: string): CommandPair {
  return pair(
    { type: 'act.move', actId: act.id, orderKey },
    { type: 'act.move', actId: act.id, orderKey: act.orderKey }
  )
}

export function deleteAct(snapshot: ProjectSnapshot, act: Act): CommandPair {
  const scenes = snapshot.scenes.filter((s) => s.actId === act.id)
  return pair(
    { type: 'act.delete', actId: act.id },
    {
      type: 'act.restore',
      snapshot: {
        act,
        scenes: scenes.map((scene) => ({
          scene,
          slots: snapshot.clipSlots.filter((c) => c.sceneId === scene.id)
        }))
      }
    }
  )
}

export function createScene(actId: string, name: string): CommandPair {
  const sceneId = uuid()
  return pair({ type: 'scene.create', sceneId, actId, name }, { type: 'scene.delete', sceneId })
}

export function renameScene(scene: Scene, name: string): CommandPair {
  return pair(
    { type: 'scene.rename', sceneId: scene.id, name },
    { type: 'scene.rename', sceneId: scene.id, name: scene.name }
  )
}

export function moveScene(scene: Scene, actId: string, orderKey: string): CommandPair {
  return pair(
    { type: 'scene.move', sceneId: scene.id, actId, orderKey },
    { type: 'scene.move', sceneId: scene.id, actId: scene.actId, orderKey: scene.orderKey }
  )
}

export function deleteScene(snapshot: ProjectSnapshot, scene: Scene): CommandPair {
  return pair(
    { type: 'scene.delete', sceneId: scene.id },
    {
      type: 'scene.restore',
      snapshot: { scene, slots: snapshot.clipSlots.filter((c) => c.sceneId === scene.id) }
    }
  )
}

export function createSlot(sceneId: string, name: string): CommandPair {
  const slotId = uuid()
  return pair({ type: 'slot.create', slotId, sceneId, name }, { type: 'slot.delete', slotId })
}

export function renameSlot(slot: ClipSlot, name: string): CommandPair {
  return pair(
    { type: 'slot.rename', slotId: slot.id, name },
    { type: 'slot.rename', slotId: slot.id, name: slot.name }
  )
}

export function moveSlot(slot: ClipSlot, sceneId: string, orderKey: string): CommandPair {
  return pair(
    { type: 'slot.move', slotId: slot.id, sceneId, orderKey },
    { type: 'slot.move', slotId: slot.id, sceneId: slot.sceneId, orderKey: slot.orderKey }
  )
}

export function deleteSlot(slot: ClipSlot): CommandPair {
  return pair({ type: 'slot.delete', slotId: slot.id }, { type: 'slot.restore', snapshot: slot })
}

export function setPromptDocument(
  ownerType: 'project' | 'act' | 'scene' | 'slot',
  ownerId: string,
  document: MentionDocument,
  previousDocument: MentionDocument
): CommandPair {
  return pair(
    { type: 'layer.setPromptDocument', ownerType, ownerId, document },
    { type: 'layer.setPromptDocument', ownerType, ownerId, document: previousDocument }
  )
}

export function addReference(input: {
  ownerType: 'project' | 'act' | 'scene' | 'clip'
  ownerId: string
  role: ReferenceRole
  assetRevisionId: string
  sourceEntityType?: ReferenceEntityType | 'voice'
  sourceEntityId?: string
  sourceViewId?: string
}): CommandPair {
  const bindingId = uuid()
  return pair({ type: 'ref.add', bindingId, ...input }, { type: 'ref.remove', bindingId })
}

export function removeReference(binding: ReferenceBinding): CommandPair {
  return pair(
    { type: 'ref.remove', bindingId: binding.id },
    { type: 'ref.restore', snapshot: binding }
  )
}

export function moveReference(binding: ReferenceBinding, orderKey: string): CommandPair {
  return pair(
    { type: 'ref.move', bindingId: binding.id, orderKey },
    { type: 'ref.move', bindingId: binding.id, orderKey: binding.orderKey }
  )
}

export function createDialogueScript(name: string): CommandPair {
  const scriptId = uuid()
  return pair(
    { type: 'dialogue.createScript', scriptId, name },
    { type: 'dialogue.deleteScript', scriptId }
  )
}

export function deleteDialogueScript(snapshot: ProjectSnapshot, scriptId: string): CommandPair {
  const script = snapshot.dialogueScripts.find((s) => s.script.id === scriptId)
  if (!script) throw new Error('Unknown dialogue script')
  return pair(
    { type: 'dialogue.deleteScript', scriptId },
    { type: 'dialogue.restoreScript', snapshot: script }
  )
}

export function addDialogueLine(
  scriptId: string,
  input: { characterId?: string; text: string; direction?: string }
): CommandPair {
  const lineId = uuid()
  return pair(
    { type: 'dialogue.addLine', lineId, scriptId, ...input },
    { type: 'dialogue.removeLine', lineId }
  )
}

export function updateDialogueLine(
  snapshot: ProjectSnapshot,
  lineId: string,
  patch: { characterId?: string | null; text?: string; direction?: string | null }
): CommandPair {
  const line = snapshot.dialogueScripts
    .flatMap((s) => s.lines)
    .find((l) => l.id === lineId)
  if (!line) throw new Error('Unknown dialogue line')
  return pair(
    { type: 'dialogue.updateLine', lineId, patch },
    {
      type: 'dialogue.updateLine',
      lineId,
      patch: { characterId: line.characterId, text: line.text, direction: line.direction }
    }
  )
}

export function removeDialogueLine(snapshot: ProjectSnapshot, lineId: string): CommandPair {
  const line = snapshot.dialogueScripts.flatMap((s) => s.lines).find((l) => l.id === lineId)
  if (!line) throw new Error('Unknown dialogue line')
  return pair(
    { type: 'dialogue.removeLine', lineId },
    { type: 'dialogue.restoreLine', snapshot: line }
  )
}

export function setDefaults(
  ownerType: 'project' | 'act' | 'scene' | 'slot',
  ownerId: string,
  defaults: Record<string, unknown>,
  previousDefaults: Record<string, unknown>
): CommandPair {
  return pair(
    { type: 'layer.setDefaults', ownerType, ownerId, defaults } as never,
    { type: 'layer.setDefaults', ownerType, ownerId, defaults: previousDefaults } as never
  )
}

/**
 * Change ONE default on a layer without disturbing its siblings.
 *
 * `layer.setDefaults` replaces the whole defaults JSON, so every partial edit has
 * to spread the layer's current values — writing just the changed key silently
 * wipes the rest. Every defaults editor goes through here.
 */
export function patchDefaults(
  ownerType: 'project' | 'act' | 'scene' | 'slot',
  ownerId: string,
  current: GenerationDefaults,
  patch: Partial<GenerationDefaults>
): CommandPair {
  return setDefaults(ownerType, ownerId, { ...current, ...patch }, current)
}

export function setSlotActiveRevision(
  slotId: string,
  revisionId: string,
  previousRevisionId: string | null
): CommandPair {
  return pair(
    { type: 'slot.setActiveRevision', slotId, revisionId } as never,
    previousRevisionId
      ? ({ type: 'slot.setActiveRevision', slotId, revisionId: previousRevisionId } as never)
      : // No previous revision: restoring means clearing, which the engine
        // does not support — undoing a first attach re-selects the same one.
        ({ type: 'slot.setActiveRevision', slotId, revisionId } as never)
  )
}

export function setPromptText(
  ownerType: 'project' | 'act' | 'scene' | 'slot',
  ownerId: string,
  text: string,
  previousText: string
): CommandPair {
  return pair(
    { type: 'layer.setPromptText', ownerType, ownerId, text },
    { type: 'layer.setPromptText', ownerType, ownerId, text: previousText }
  )
}

/** Order helper: key for inserting an item just after `index` among sorted siblings. */
export function orderKeyAfterIndex<T extends { orderKey: string }>(
  siblings: T[],
  index: number,
  keyBetween: (a: string | null, b: string | null) => string
): string {
  const before = siblings[index]?.orderKey ?? null
  const after = siblings[index + 1]?.orderKey ?? null
  return keyBetween(before, after)
}
