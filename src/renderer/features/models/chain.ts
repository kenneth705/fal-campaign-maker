import type { GenerationDefaults, ProjectSnapshot } from '@shared/domain/hierarchy'

// Which model generates a clip is decided by a closest-wins chain
// (project → act → scene → clip, `resolveEffectiveDefaults`). These helpers make
// that chain addressable: build it for any entity, then ask which level wins.
// Pure, so the UI on top of it is a rendering job.

export type DefaultsKey = 'videoModelFamilyId' | 'imageModelFamilyId'

export type ChainTarget =
  | { kind: 'project' }
  | { kind: 'act'; actId: string }
  | { kind: 'slot'; slotId: string }

export interface ChainLevel {
  /** Owner type as `layer.setDefaults` names it — 'slot', not 'clip'. */
  ownerType: 'project' | 'act' | 'scene' | 'slot'
  ownerId: string
  /** The word in the popover's level column. */
  label: 'project' | 'act' | 'scene' | 'clip'
  /** What "from …" names: the level's own name, or 'Project' at the root. */
  name: string
  defaults: GenerationDefaults
}

/** The level a value comes from, and the value. `index` is null when nothing sets it. */
export interface ChainSource {
  familyId: string | null
  index: number | null
}

/**
 * Project → … → the target, containing only the levels the target actually has.
 * Empty when the target is gone (an undone apply leaves ids pointing at nothing).
 */
export function buildDefaultsChain(
  snapshot: ProjectSnapshot,
  target: ChainTarget
): ChainLevel[] {
  const root: ChainLevel = {
    ownerType: 'project',
    ownerId: snapshot.project.id,
    label: 'project',
    name: 'Project',
    defaults: snapshot.project.defaultSettings
  }
  if (target.kind === 'project') return [root]

  const slot = target.kind === 'slot' ? snapshot.clipSlots.find((s) => s.id === target.slotId) : undefined
  if (target.kind === 'slot' && !slot) return []
  const scene = slot ? snapshot.scenes.find((s) => s.id === slot.sceneId) : undefined
  const actId = target.kind === 'act' ? target.actId : scene?.actId
  const act = actId ? snapshot.acts.find((a) => a.id === actId) : undefined
  if (!act) return []

  const chain: ChainLevel[] = [
    root,
    {
      ownerType: 'act',
      ownerId: act.id,
      label: 'act',
      name: act.name,
      defaults: act.defaultSettings
    }
  ]
  if (scene) {
    chain.push({
      ownerType: 'scene',
      ownerId: scene.id,
      label: 'scene',
      name: scene.name,
      defaults: scene.defaultSettings
    })
  }
  if (slot) {
    chain.push({
      ownerType: 'slot',
      ownerId: slot.id,
      label: 'clip',
      name: slot.name,
      defaults: slot.defaultSettings
    })
  }
  return chain
}

/** Closest-wins over `levels`: the last one that sets `key` decides. */
export function resolveChainSource(levels: readonly ChainLevel[], key: DefaultsKey): ChainSource {
  let source: ChainSource = { familyId: null, index: null }
  levels.forEach((level, index) => {
    const value = level.defaults[key]
    if (value !== null && value !== undefined) source = { familyId: value, index }
  })
  return source
}

/** What a level would inherit if it set nothing — everything above it, resolved. */
export function inheritedAbove(
  levels: readonly ChainLevel[],
  index: number,
  key: DefaultsKey
): ChainSource {
  return resolveChainSource(levels.slice(0, index), key)
}
