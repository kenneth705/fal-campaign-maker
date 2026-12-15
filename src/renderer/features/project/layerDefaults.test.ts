import { describe, expect, it, vi } from 'vitest'
import type { GenerationDefaults, ProjectSnapshot } from '@shared/domain/hierarchy'
import { defaultsForLayer, enqueueByKey, patchLayerDefaults } from './layerDefaults'

const { store } = vi.hoisted(() => ({
  store: {
    snapshot: null as ProjectSnapshot | null,
    execute: vi.fn(async (pair: unknown) => void pair)
  }
}))

vi.mock('./projectStore', () => ({
  useProjectStore: { getState: () => store }
}))

const PROJECT = '00000000-0000-4000-8000-0000000000a0'
const ACT = '00000000-0000-4000-8000-0000000000a1'
const SCENE = '00000000-0000-4000-8000-0000000000b1'
const SLOT = '00000000-0000-4000-8000-0000000000c1'

function snapshotWith(projectDefaults: GenerationDefaults): ProjectSnapshot {
  return {
    project: { id: PROJECT, defaultSettings: projectDefaults },
    acts: [{ id: ACT, defaultSettings: { durationSeconds: 8 } }],
    scenes: [{ id: SCENE, defaultSettings: { resolution: '720p' } }],
    clipSlots: [{ id: SLOT, defaultSettings: { aspectRatio: '9:16' } }]
  } as unknown as ProjectSnapshot
}

function defaultsOf(pair: unknown): GenerationDefaults {
  return (pair as { forward: Array<{ defaults: GenerationDefaults }> }).forward[0]!.defaults
}

describe('defaultsForLayer', () => {
  const snapshot = snapshotWith({ resolution: '1080p' })

  it('reads each layer out of the snapshot', () => {
    expect(defaultsForLayer(snapshot, 'project', PROJECT)).toEqual({ resolution: '1080p' })
    expect(defaultsForLayer(snapshot, 'act', ACT)).toEqual({ durationSeconds: 8 })
    expect(defaultsForLayer(snapshot, 'scene', SCENE)).toEqual({ resolution: '720p' })
    expect(defaultsForLayer(snapshot, 'slot', SLOT)).toEqual({ aspectRatio: '9:16' })
  })

  it('returns null when the layer (or the snapshot) is unknown', () => {
    expect(defaultsForLayer(null, 'project', PROJECT)).toBeNull()
    expect(defaultsForLayer(snapshot, 'act', SCENE)).toBeNull()
    expect(defaultsForLayer(snapshot, 'project', ACT)).toBeNull()
  })
})

describe('enqueueByKey', () => {
  it('runs same-key tasks one at a time, in order', async () => {
    const order: string[] = []
    const gate = (label: string, ms: number) => async () => {
      order.push(`start:${label}`)
      await new Promise((resolve) => setTimeout(resolve, ms))
      order.push(`end:${label}`)
    }
    const first = enqueueByKey('layer', gate('a', 20))
    const second = enqueueByKey('layer', gate('b', 0))
    await Promise.all([first, second])
    expect(order).toEqual(['start:a', 'end:a', 'start:b', 'end:b'])
  })

  it('keeps the chain alive after a rejected task', async () => {
    const failing = enqueueByKey('layer-2', async () => {
      throw new Error('nope')
    })
    await expect(failing).rejects.toThrow('nope')
    const ran = vi.fn(async () => {})
    await enqueueByKey('layer-2', ran)
    expect(ran).toHaveBeenCalledOnce()
  })

  it('does not serialize different keys against each other', async () => {
    let release = (): void => {}
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const slow = enqueueByKey('key-a', () => blocked)
    const other = vi.fn(async () => {})
    await enqueueByKey('key-b', other)
    expect(other).toHaveBeenCalledOnce()
    release()
    await slow
  })
})

describe('patchLayerDefaults', () => {
  it('merges every write onto the freshest snapshot, never a stale copy', async () => {
    // The bug: two selects changed inside one IPC round trip both merged onto
    // the render-time prop, so the second write put the first key's old value
    // back. Here the "IPC" only publishes its result after both calls started.
    store.snapshot = snapshotWith({})
    const written: GenerationDefaults[] = []
    store.execute.mockImplementation(async (pair: unknown) => {
      const defaults = defaultsOf(pair)
      await new Promise((resolve) => setTimeout(resolve, 5))
      written.push(defaults)
      store.snapshot = snapshotWith(defaults)
    })

    const stale = store.snapshot.project.defaultSettings
    const first = patchLayerDefaults('project', PROJECT, stale, { resolution: '1080p' })
    const second = patchLayerDefaults('project', PROJECT, stale, { aspectRatio: '16:9' })
    await Promise.all([first, second])

    expect(written).toEqual([
      { resolution: '1080p' },
      { resolution: '1080p', aspectRatio: '16:9' }
    ])
  })

  it("falls back to the caller's copy when the layer is not in the snapshot", async () => {
    store.snapshot = null
    const seen: GenerationDefaults[] = []
    store.execute.mockImplementation(async (pair: unknown) => {
      seen.push(defaultsOf(pair))
    })
    await patchLayerDefaults('act', ACT, { durationSeconds: 5 }, { resolution: '480p' })
    expect(seen).toEqual([{ durationSeconds: 5, resolution: '480p' }])
  })
})
