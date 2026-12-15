import { clipQcChannels } from '@shared/ipc/schema/clip-qc'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  appendClipQcCritique,
  ClipQcService,
  clipQcCritique,
  clipQcLineage,
  composeClipQcBrief
} from '@main/services/clip-qc'
import type { MentionDocument } from '@shared/domain/mention-document'
import type { ClipQcResult } from '@shared/domain/clip-qc'
import type { SubmitGenerationRequest } from '@shared/domain/jobs'
import * as requestBuilder from '@shared/generation/request-builder'
import { StoryboardLlm } from '@main/services/storyboard/llm'

const lineageId = '00000000-0000-4000-8000-000000000001'

describe('clip QC request helpers', () => {
  it('derives an initial lineage and restores the stamped attempt', () => {
    expect(clipQcLineage({}, lineageId)).toEqual({ lineageId, attempt: 0 })
    expect(clipQcLineage({ normalizedSettings: {} }, lineageId)).toEqual({ lineageId, attempt: 0 })
    expect(
      clipQcLineage({ normalizedSettings: { clipQc: { lineageId, attempt: 2 } } }, 'unused')
    ).toEqual({ lineageId, attempt: 2 })
  })

  it('rejects malformed lineage metadata rather than restarting the regeneration budget', () => {
    expect(() =>
      clipQcLineage({ normalizedSettings: { clipQc: { lineageId, attempt: -1 } } }, lineageId)
    ).toThrow()
    expect(() =>
      clipQcLineage({ normalizedSettings: { clipQc: { attempt: 1 } } }, lineageId)
    ).toThrow()
  })

  it('composes visible scene continuity evidence from the ledger and structured floor plan', () => {
    const brief = composeClipQcBrief({
      title: 'Mara looks up',
      prompt: 'Mara turns toward the monitor.',
      ledger: {
        deltaPrompt: 'Her hand stays on the desk.',
        blocking: { Mara: 'north chair' }
      } as never,
      card: {
        floorPlan: 'Desk faces the door.',
        lineOfAction: 'Camera remains south.',
        fixedNotes: 'Two monitors, both powered on.',
        floorPlanLayout: {
          version: 1,
          items: [
            {
              id: lineageId,
              kind: 'camera',
              label: 'Master',
              x: 0.2,
              y: 0.8,
              x2: 0.2,
              y2: 0.8,
              angle: 90
            }
          ]
        }
      } as never
    })
    for (const evidence of [
      'Mara looks up',
      'Mara turns toward the monitor.',
      'Her hand stays on the desk.',
      'north chair',
      'Desk faces the door.',
      'Camera remains south.',
      'Two monitors, both powered on.',
      'camera "Master" at (0.20,0.80) facing 90 degrees'
    ]) {
      expect(brief).toContain(evidence)
    }
  })

  it('makes missing scene-master evidence explicit in the judge brief', () => {
    const brief = composeClipQcBrief({ title: 'Unplanned shot', prompt: 'Walk toward camera.' })
    expect(brief).toContain('No scene master exists')
    expect(brief).toContain('prompt adherence and character/prop continuity only')
  })

  it('appends the critique to a deep clone without changing source text or mention nodes', () => {
    const source: MentionDocument = {
      version: 1,
      nodes: [
        { type: 'text', text: 'Hold the frame. ' },
        { type: 'mention', entityType: 'character', entityId: lineageId }
      ]
    }
    const original = structuredClone(source)
    const critique = clipQcCritique(
      {
        issues: ['The desk rotates.', 'The coat changes color.'],
        critique: 'Keep the desk facing the window and the coat blue.'
      } as never,
      true
    )
    const retry = appendClipQcCritique(source, critique)
    expect(source).toEqual(original)
    expect(retry).not.toBe(source)
    expect(retry.nodes[1]).not.toBe(source.nodes[1])
    expect(retry.nodes.slice(0, 2)).toEqual(source.nodes)
    expect(retry.nodes[2]).toEqual({
      type: 'text',
      text: '\n\nA PREVIOUS TAKE FAILED QC REVIEW. You must fix:\n- The desk rotates.\n- The coat changes color.\nKeep the desk facing the window and the coat blue.'
    })
  })
})

it('keeps absent preference patch fields absent across IPC validation', () => {
  expect(
    clipQcChannels.setClipQcPreferences.input.parse({
      projectId: '00000000-0000-4000-8000-000000000001',
      preferences: { autoRegen: false }
    }).preferences
  ).toEqual({ autoRegen: false })
})

const characterId = '00000000-0000-4000-8000-000000000002'
const sideViewId = '00000000-0000-4000-8000-000000000003'
const originalDocument: MentionDocument = {
  version: 1,
  nodes: [
    { type: 'mention', entityType: 'character', entityId: characterId, viewId: sideViewId },
    { type: 'text', text: ' stands beside the door, wearing a red coat.' }
  ]
}
const rewrittenText = '@Rob stands beside the open door, wearing a red coat, with both hands visible.'
const initialCritique = 'A PREVIOUS TAKE FAILED QC REVIEW. You must fix: Frame 1 loses the red coat.'
const latestCritique = 'A PREVIOUS TAKE FAILED QC REVIEW. You must fix: Frame 3 hides the hands. Resubmit.'

function retryHarness(targetKind: 'take' | 'clip-still', attempt = 1) {
  const row: ClipQcResult = {
    id: 'result', lineageId, targetKind, clipSlotId: 'slot', takeId: targetKind === 'take' ? 'take' : null,
    storyboardClipId: 'board-clip', setupId: null, candidateRevisionId: 'candidate',
    frameRevisionIds: [], attempt, status: 'failed', judgementId: null,
    critique: attempt ? latestCritique : initialCritique, regenJobId: null, errorMessage: null,
    createdAt: '2026-09-05T00:00:00Z', updatedAt: '2026-09-05T00:00:00Z'
  }
  const document = structuredClone(originalDocument)
  const clip = { id: 'board-clip', appliedSlotId: 'slot', imagePromptDocument: document, dialogue: null }
  const currentStill = { image_asset_revision_id: 'candidate' }
  const snapshot = {
    project: { id: 'project', name: 'Project', defaultSettings: {}, promptDocument: { version: 1, nodes: [] } },
    clipSlots: [{ id: 'slot', name: 'Doorway', sceneId: 'scene', activeVideoTakeId: 'take', defaultSettings: {}, promptDocument: document }],
    scenes: [], acts: [], referenceBindings: []
  }
  const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() }
  const llm = new StoryboardLlm({ adapter: {} as never, logger: logger as never })
  const reply = (output: string) => ({ output, usage: { inputTokens: 20, outputTokens: 30 }, truncated: false })
  const submitAndWait = vi.spyOn(llm, 'submitAndWait').mockResolvedValue(reply(JSON.stringify({ prompt: rewrittenText })))
  const submit = vi.fn<(request: SubmitGenerationRequest) => { id: string }>(() => ({ id: 'video-job' }))
  const generateImages = vi.fn(() => [{ id: 'still-job' }])
  const service = new ClipQcService({
    llm, logger,
    session: { getSnapshot: () => snapshot },
    entities: { list: (_projectId: string, kind: string) => kind === 'character' ? [{
      entity: { id: characterId, name: 'Rob', type: 'character', description: '', defaultViewId: 'default-view' },
      views: [
        { id: 'default-view', label: 'Front', activeRevisionId: 'front-portrait', metadata: {} },
        { id: sideViewId, label: 'Side', activeRevisionId: 'side-portrait', metadata: {} }
      ]
    }] : [] },
    storyboard: { getDraft: () => ({ acts: [{ scenes: [{ clips: [clip] }] }] }), generateImages },
    catalog: {
      listFamilies: () => [{ id: 'family', key: 'test-family', enabled: true, endpoints: [{ endpointId: 'endpoint', status: 'active' }] }],
      resolveEndpointForRequest: () => ({ endpointId: 'endpoint', capability: 'reference-to-video' }),
      getEndpointMapping: () => ({ controls: [
        { control: 'prompt', path: 'prompt', schemaType: 'string' },
        { control: 'referenceImages', path: 'images', schemaType: 'array' }
      ] })
    },
    voices: { listCharacterVoiceSamples: async () => [] },
    generation: { submit }
  } as never)
  service['get'] = vi.fn(() => row)
  service['update'] = vi.fn((_projectId, _id, patch) => { Object.assign(row, patch) })
  service['submittedRegens'] = vi.fn(() => attempt)
  service['ensureIdle'] = vi.fn()
  service['isStamped'] = vi.fn(() => false)
  service['clip'] = vi.fn(() => currentStill as never)
  vi.spyOn(service, 'getPreferences').mockReturnValue({ autoRegen: true, autoJudgeStills: true, autoJudgeVideos: true, maxRegens: 2 })
  vi.spyOn(service, 'listResults').mockReturnValue([
    row,
    { ...row, id: 'unrelated', lineageId: 'different-lineage', attempt: 0, critique: 'Unrelated green sky.' },
    ...(attempt ? [{ ...row, id: 'initial', attempt: 0, critique: initialCritique }] : [])
  ])
  const context: Parameters<ClipQcService['regenerate']>[2] = { provenance: {}, familyId: 'family' }
  const regenerate = () => service['regenerate']('project', row.id, context)
  return { service, row, document, currentStill, snapshot, context, regenerate, llm, submitAndWait, reply, logger, submit, generateImages }
}

describe('late clip QC prompt rewrites', () => {
  afterEach(() => vi.restoreAllMocks())

  it.each(['take', 'clip-still'] as const)('keeps retry 1 on the critique-addendum path for %s', async (kind) => {
    const h = retryHarness(kind, 0)
    await h.regenerate()
    expect(h.submitAndWait).not.toHaveBeenCalled()
    if (kind === 'take') {
      expect(h.submit.mock.calls[0]![0].providerInput['prompt']).toContain(initialCritique)
    } else {
      expect(h.generateImages).toHaveBeenCalledWith('project', ['board-clip'], 'family', {
        promptAddendum: initialCritique,
        extraProvenance: { clipQc: { lineageId, attempt: 1 } }
      })
    }
    expect(h.row.status).toBe('regenerating')
    expect(h.logger.warn).not.toHaveBeenCalled()
  })

  it('rewrites retry 2 using all lineage critiques and preserves video entity/view references', async () => {
    const built = vi.spyOn(requestBuilder, 'buildGenerationRequest')
    const h = retryHarness('take')
    await h.regenerate()
    expect(h.submitAndWait).toHaveBeenCalledTimes(1)
    const [model, system, input] = h.submitAndWait.mock.calls[0]!
    expect(model).toBeTruthy()
    expect(system).toContain('video generation prompt')
    expect(JSON.parse(input)).toEqual({
      originalPrompt: '@Rob stands beside the door, wearing a red coat.',
      critiques: [{ attempt: 0, critique: initialCritique }, { attempt: 1, critique: latestCritique }]
    })
    const document = built.mock.calls[0]![0].userDocument!
    expect(document.nodes.filter((node) => node.type === 'mention')).toEqual([originalDocument.nodes[0]])
    expect(document.nodes).toContainEqual({ type: 'text', text: rewrittenText.slice(4) })
    const request = h.submit.mock.calls[0]![0]
    expect(request.providerInput['prompt']).not.toContain('FAILED QC REVIEW')
    expect(request.providerInput['prompt']).toContain('both hands visible')
    expect(request.uploads.map(({ revisionId }) => revisionId)).toEqual(['side-portrait'])
    expect(request.provenance.normalizedSettings['clipQc']).toEqual({ lineageId, attempt: 2, rewrittenPrompt: true })
    expect(h.context.rewrittenPrompt).toBe(rewrittenText)
    expect(h.logger.info).toHaveBeenCalledWith('Clip QC prompt rewritten', expect.objectContaining({ rewrittenPrompt: rewrittenText }))
    expect(h.document).toEqual(originalDocument)
  })

  it('passes the rewritten still document as an override without an addendum', async () => {
    const h = retryHarness('clip-still')
    await h.regenerate()
    expect(h.submitAndWait.mock.calls[0]![1]).toContain('image generation prompt')
    expect(h.generateImages).toHaveBeenCalledWith('project', ['board-clip'], 'family', {
      promptDocumentOverride: { version: 1, nodes: [originalDocument.nodes[0], { type: 'text', text: rewrittenText.slice(4) }] },
      extraProvenance: { clipQc: { lineageId, attempt: 2, rewrittenPrompt: true } }
    })
    expect(h.document).toEqual(originalDocument)
    expect(h.context.rewrittenPrompt).toBe(rewrittenText)
    expect(h.row.regenJobId).toBe('still-job')
  })

  it.each([
    ['dropped mention', JSON.stringify({ prompt: 'A man holds both hands beside the open door.' }), 1],
    ['invalid JSON', 'not JSON', 2],
    ['empty prompt', JSON.stringify({ prompt: '   ' }), 2]
  ] as const)('warns and still submits the addendum when the rewrite has %s', async (_reason, output, calls) => {
    const h = retryHarness('take')
    h.submitAndWait.mockResolvedValue(h.reply(output))
    await h.regenerate()
    expect(h.submitAndWait).toHaveBeenCalledTimes(calls)
    expect(h.submit).toHaveBeenCalledTimes(1)
    expect(h.submit.mock.calls[0]![0].providerInput['prompt']).toContain(latestCritique)
    expect(h.submit.mock.calls[0]![0].provenance.normalizedSettings['clipQc']).toEqual({ lineageId, attempt: 2 })
    expect(h.logger.warn).toHaveBeenCalledWith('Clip QC requires attention', expect.objectContaining({
      reason: expect.stringContaining('Prompt rewrite failed; falling back to the critique addendum:')
    }))
    expect(h.row.status).toBe('regenerating')
    expect(h.row.errorMessage).toContain('Prompt rewrite failed')
  })

  it.each(['take', 'clip-still'] as const)('warns and submits %s retry when the LLM throws', async (kind) => {
    const h = retryHarness(kind)
    h.submitAndWait.mockRejectedValue(new Error('Provider unavailable'))
    await h.regenerate()
    expect(h.logger.warn).toHaveBeenCalledWith('Clip QC requires attention', expect.objectContaining({
      reason: 'Prompt rewrite failed; falling back to the critique addendum: Provider unavailable'
    }))
    if (kind === 'take') expect(h.submit.mock.calls[0]![0].providerInput['prompt']).toContain(latestCritique)
    else expect(h.generateImages).toHaveBeenCalledWith('project', ['board-clip'], 'family', {
      promptAddendum: latestCritique, extraProvenance: { clipQc: { lineageId, attempt: 2 } }
    })
    expect(h.row.status).toBe('regenerating')
  })

  it('does not submit when a newer still is selected while the rewrite is pending', async () => {
    const h = retryHarness('clip-still')
    h.submitAndWait.mockImplementation(async () => {
      h.currentStill.image_asset_revision_id = 'manual-choice'
      return h.reply(JSON.stringify({ prompt: rewrittenText }))
    })
    await expect(h.regenerate()).rejects.toThrow('Active still changed while preparing QC retry')
    expect(h.generateImages).not.toHaveBeenCalled()
    expect(h.submit).not.toHaveBeenCalled()
    expect(h.currentStill.image_asset_revision_id).toBe('manual-choice')
  })
})
