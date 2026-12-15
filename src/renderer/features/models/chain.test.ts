import { describe, expect, it } from 'vitest'
import type { GenerationDefaults, ProjectSnapshot } from '@shared/domain/hierarchy'
import { resolveEffectiveDefaults } from '@shared/domain/hierarchy'
import { patchDefaults } from '../project/commands'
import { buildDefaultsChain, inheritedAbove, resolveChainSource } from './chain'

// The chain that decides which model generates a clip. It used to be invisible —
// and a hidden act-level restamp overwrote it on every generate. These pin what
// the chip claims on screen: which level wins, and that editing one level never
// disturbs its siblings (layer.setDefaults REPLACES the whole defaults JSON).

const PROJECT = '00000000-0000-4000-8000-0000000000a0'
const ACT = '00000000-0000-4000-8000-0000000000a1'
const OTHER_ACT = '00000000-0000-4000-8000-0000000000a2'
const SCENE = '00000000-0000-4000-8000-0000000000b1'
const SLOT = '00000000-0000-4000-8000-0000000000c1'
const KLING = '00000000-0000-4000-8000-0000000000d1'
const SEEDANCE = '00000000-0000-4000-8000-0000000000d2'
const H3 = '00000000-0000-4000-8000-0000000000d3'

const snapshotWith = (levels: {
  project?: GenerationDefaults
  act?: GenerationDefaults
  scene?: GenerationDefaults
  slot?: GenerationDefaults
}): ProjectSnapshot =>
  ({
    project: {
      id: PROJECT,
      name: 'Rabbit',
      defaultSettings: levels.project ?? {}
    },
    acts: [
      { id: ACT, name: 'Act 2', defaultSettings: levels.act ?? {} },
      { id: OTHER_ACT, name: 'Act 3', defaultSettings: {} }
    ],
    scenes: [{ id: SCENE, actId: ACT, name: 'Rooftop', defaultSettings: levels.scene ?? {} }],
    clipSlots: [{ id: SLOT, sceneId: SCENE, name: 'Clip 1', defaultSettings: levels.slot ?? {} }]
  }) as unknown as ProjectSnapshot

describe('buildDefaultsChain', () => {
  it('walks project → act → scene → clip for a slot', () => {
    const chain = buildDefaultsChain(snapshotWith({}), { kind: 'slot', slotId: SLOT })
    expect(chain.map((l) => [l.label, l.ownerType, l.ownerId])).toEqual([
      ['project', 'project', PROJECT],
      ['act', 'act', ACT],
      ['scene', 'scene', SCENE],
      ['clip', 'slot', SLOT]
    ])
    expect(chain.map((l) => l.name)).toEqual(['Project', 'Act 2', 'Rooftop', 'Clip 1'])
  })

  it('stops at the act for an act target', () => {
    const chain = buildDefaultsChain(snapshotWith({}), { kind: 'act', actId: ACT })
    expect(chain.map((l) => l.label)).toEqual(['project', 'act'])
  })

  it('is empty when the target is gone — an undone apply leaves dangling ids', () => {
    expect(buildDefaultsChain(snapshotWith({}), { kind: 'slot', slotId: ACT })).toEqual([])
    expect(buildDefaultsChain(snapshotWith({}), { kind: 'act', actId: SLOT })).toEqual([])
  })
})

describe('resolveChainSource', () => {
  it('gives the closest level that sets the key, and names it', () => {
    const chain = buildDefaultsChain(
      snapshotWith({
        project: { videoModelFamilyId: SEEDANCE },
        act: { videoModelFamilyId: KLING }
      }),
      { kind: 'slot', slotId: SLOT }
    )
    const source = resolveChainSource(chain, 'videoModelFamilyId')
    expect(source.familyId).toBe(KLING)
    expect(chain[source.index!]!.name).toBe('Act 2')
  })

  it('lets a clip override everything above it', () => {
    const chain = buildDefaultsChain(
      snapshotWith({
        project: { videoModelFamilyId: SEEDANCE },
        act: { videoModelFamilyId: KLING },
        slot: { videoModelFamilyId: H3 }
      }),
      { kind: 'slot', slotId: SLOT }
    )
    expect(resolveChainSource(chain, 'videoModelFamilyId')).toEqual({ familyId: H3, index: 3 })
  })

  it('treats an explicit null as inherit, exactly like resolveEffectiveDefaults', () => {
    const levels = {
      project: { videoModelFamilyId: SEEDANCE },
      act: { videoModelFamilyId: null }
    }
    const chain = buildDefaultsChain(snapshotWith(levels), { kind: 'slot', slotId: SLOT })
    expect(resolveChainSource(chain, 'videoModelFamilyId')).toEqual({
      familyId: SEEDANCE,
      index: 0
    })
    expect(
      resolveEffectiveDefaults(chain.map((l) => l.defaults)).videoModelFamilyId
    ).toBe(SEEDANCE)
  })

  it('reports nothing set rather than guessing a default', () => {
    const chain = buildDefaultsChain(snapshotWith({}), { kind: 'slot', slotId: SLOT })
    expect(resolveChainSource(chain, 'videoModelFamilyId')).toEqual({
      familyId: null,
      index: null
    })
  })

  it('resolves image and video independently', () => {
    const chain = buildDefaultsChain(
      snapshotWith({
        project: { videoModelFamilyId: SEEDANCE, imageModelFamilyId: KLING },
        act: { videoModelFamilyId: H3 }
      }),
      { kind: 'act', actId: ACT }
    )
    expect(resolveChainSource(chain, 'imageModelFamilyId')).toEqual({ familyId: KLING, index: 0 })
    expect(resolveChainSource(chain, 'videoModelFamilyId')).toEqual({ familyId: H3, index: 1 })
  })
})

describe('inheritedAbove', () => {
  it('ignores the level itself and everything below it', () => {
    const chain = buildDefaultsChain(
      snapshotWith({
        project: { videoModelFamilyId: SEEDANCE },
        scene: { videoModelFamilyId: KLING },
        slot: { videoModelFamilyId: H3 }
      }),
      { kind: 'slot', slotId: SLOT }
    )
    // What the scene row's "Inherit — …" option must name.
    expect(inheritedAbove(chain, 2, 'videoModelFamilyId')).toEqual({
      familyId: SEEDANCE,
      index: 0
    })
    // Nothing above the project row.
    expect(inheritedAbove(chain, 0, 'videoModelFamilyId')).toEqual({
      familyId: null,
      index: null
    })
  })
})

describe('patchDefaults', () => {
  it('spreads the level’s current defaults, so siblings survive the write', () => {
    const current = { videoModelFamilyId: KLING, resolution: '768P', durationSeconds: 5 }
    const { forward, inverse } = patchDefaults('act', ACT, current, {
      videoModelFamilyId: SEEDANCE
    })
    expect(forward).toEqual([
      {
        type: 'layer.setDefaults',
        ownerType: 'act',
        ownerId: ACT,
        defaults: { videoModelFamilyId: SEEDANCE, resolution: '768P', durationSeconds: 5 }
      }
    ])
    expect(inverse).toEqual([
      {
        type: 'layer.setDefaults',
        ownerType: 'act',
        ownerId: ACT,
        defaults: current
      }
    ])
  })

  it('clears to inherit with null rather than dropping the key', () => {
    const [command] = patchDefaults(
      'slot',
      SLOT,
      { videoModelFamilyId: KLING, imageModelFamilyId: H3 },
      { videoModelFamilyId: null }
    ).forward
    expect(command).toEqual({
      type: 'layer.setDefaults',
      ownerType: 'slot',
      ownerId: SLOT,
      defaults: { videoModelFamilyId: null, imageModelFamilyId: H3 }
    })
  })
})
