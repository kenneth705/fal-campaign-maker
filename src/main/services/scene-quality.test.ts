import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { JudgeImageInput } from './image-judge'
import { SceneQualityService } from './scene-quality'
import { sceneQualityChannels } from '@shared/ipc/schema/scene-quality'

vi.mock('../media/ffmpeg', () => ({ runFfmpeg: vi.fn(async () => {}) }))
vi.mock('../media/probe', () => ({ probeMedia: vi.fn(async () => ({ durationSeconds: 10 })) }))

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'scene-quality-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})
function fixture() {
  const snapshot = {
    clipSlots: [
      { id: 'slot-a', activeAssetRevisionId: 'movie-a' },
      { id: 'slot-b', activeAssetRevisionId: 'movie-b' }
    ]
  }
  const updates: Array<Record<string, unknown>> = []
  const clips = ['a', 'b'].map((id) => ({
    id,
    title: id,
    appliedSlotId: `slot-${id}`,
    videoPrompt: 'Cross the room',
    entityTags: [{ entityId: 'character' }]
  }))
  let frame = 0
  const media = {
    getRevisionFile: vi.fn((_projectId: string, revisionId: string) => ({
      absolutePath: join(root, revisionId)
    })),
    ingestGenerated: vi.fn(async () => ({ revision: { id: `frame-${++frame}` } }))
  }
  const judge = vi.fn(async (projectId: string, input: JudgeImageInput) => ({
    candidateRevisionId: input.candidateRevisionId,
    projectId,
    status: 'judged'
  }))
  const start = vi.fn(() => ({ id: 'operation' }))
  const service = new SceneQualityService({
    session: { getSnapshot: () => snapshot, getOpenProjectContext: () => ({ projectPath: root }) },
    storyboard: {
      getDraft: () => ({
        acts: [{ scenes: [{ id: 'scene', title: 'Room', description: '', clips }] }]
      })
    },
    entities: {
      list: (_projectId: string, kind: string) =>
        kind === 'character'
          ? [
              {
                entity: { id: 'character' },
                views: [{ label: 'Portrait', activeRevisionId: 'portrait' }]
              }
            ]
          : []
    },
    media,
    imageJudge: { judgeImage: judge },
    operations: {
      start,
      update: (_projectId: string, _id: string, patch: Record<string, unknown>) =>
        updates.push(structuredClone(patch))
    }
  } as never)
  return { service, snapshot, media, judge, updates, start }
}

describe('scene quality sweep', () => {
  it('freezes source revisions and keeps previous-shot references consistent for all samples', async () => {
    const { service, snapshot, media, judge, updates, start } = fixture()
    judge.mockImplementation(async (projectId: string, input: JudgeImageInput) => {
      snapshot.clipSlots[1]!.activeAssetRevisionId = 'changed-mid-sweep'
      return { candidateRevisionId: input.candidateRevisionId, projectId, status: 'judged' }
    })
    const result = await service.sweep('project', ['scene', 'scene'])
    expect(start).toHaveBeenCalledWith('project', expect.objectContaining({ targetId: 'scene' }))
    expect(result.evidence.map(({ sourceRevisionId }) => sourceRevisionId)).toEqual([
      'movie-a',
      'movie-a',
      'movie-a',
      'movie-b',
      'movie-b',
      'movie-b'
    ])
    expect(result.evidence.map(({ sampleSeconds }) => sampleSeconds)).toEqual([1, 5, 9, 1, 5, 9])
    for (const [, input] of judge.mock.calls.slice(0, 3)) {
      expect(input.referenceRevisionIds).toEqual(['portrait'])
      expect(input.referenceRoles).toEqual({})
    }
    for (const [, input] of judge.mock.calls.slice(3)) {
      expect(input.referenceRevisionIds).toEqual(['portrait', 'frame-3'])
      expect(input.referenceRoles).toEqual({ 'frame-3': 'previous-shot continuity reference' })
    }
    expect(media.ingestGenerated).toHaveBeenNthCalledWith(
      4,
      'project',
      expect.any(String),
      expect.any(String),
      expect.objectContaining({
        kind: 'scene-quality-frame',
        sourceRevisionId: 'movie-b',
        sampleSeconds: 1,
        operationId: 'operation'
      })
    )
    expect(updates.at(-1)).toMatchObject({ status: 'completed', result: { advisory: true } })
    expect((updates.at(-1)?.result as { evidence: unknown[] }).evidence).toHaveLength(6)
  })

  it('does not report a successful operation when the judge returns persisted error evidence', async () => {
    const { service, judge, updates } = fixture()
    judge.mockResolvedValue({ candidateRevisionId: 'frame', projectId: 'project', status: 'error' })
    const result = await service.sweep('project', ['scene'])
    expect(result.evidence).toHaveLength(6)
    expect(updates.at(-1)).toMatchObject({
      status: 'failed',
      error: '6 sampled review(s) failed; completed evidence was preserved.'
    })
  })

  it('retains completed evidence when a later review fails and rejects empty selections', async () => {
    const { service, judge, updates } = fixture()
    judge
      .mockResolvedValueOnce({
        candidateRevisionId: 'frame-1',
        projectId: 'project',
        status: 'judged'
      })
      .mockRejectedValueOnce(new Error('budget declined'))
    await expect(service.sweep('project', ['scene'])).rejects.toThrow('budget declined')
    expect(updates.at(-1)).toMatchObject({
      status: 'failed',
      error: 'budget declined',
      result: { evidence: [{ sourceRevisionId: 'movie-a', sampleSeconds: 1 }] }
    })
    await expect(service.sweep('project', [])).rejects.toThrow('Select at least one')
    expect(
      sceneQualityChannels.reviewSceneQuality.input.safeParse({ projectId: 'bad', sceneIds: [] })
        .success
    ).toBe(false)
  })
})
