import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { runMigrations } from '@main/db/migrations'
import { projectMigrations } from '@main/db/project'
import { CampaignStore } from '@main/services/campaign/store'
import { CampaignService, type CampaignServiceDeps } from '@main/services/campaign/service'
import { conceptSchema } from '@shared/campaign/domain'
import { headsOf, historyOf } from '@shared/campaign/concept-versions'

describe('concept chat revisions', () => {
  let root: string
  let db: Database
  let store: CampaignStore
  let service: CampaignService
  let campaignId: string
  let response: unknown
  let startMasterRun: ReturnType<typeof vi.fn>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'campaign-concept-chat-'))
    db = openDatabase(join(root, 'project.sqlite'))
    runMigrations(db, projectMigrations)
    store = new CampaignStore(db)
    campaignId = store.createCampaign({ projectId: 'project', name: 'Test' }).id
    store.setStage(campaignId, 'concepts')
    const first = conceptSchema.parse({ id: 'v1', title: 'Triangle', hook: 'A fast hook', message: 'Create',
      compositionIdea: 'Three benefit triangle', headline: 'First headline', createdAt: '2026-09-29T12:00:00.000Z' })
    store.addConcepts(campaignId, [first])
    store.selectConcept(first.id)
    response = { kind: 'revise', conceptId: first.id, changes: { headline: 'Better headline' },
      note: 'Changed the headline', reply: 'Changed the headline to Better headline.' }
    const registry = new Map<string, unknown>()
    const deps = {
      session: { getOpenProjectContext: () => ({ db, projectPath: root }) },
      media: { listAssets: () => [] },
      generation: { registerCompletionHandler: () => undefined },
      llm: { submitJsonWithRetry: async (_model: string, _system: string, _user: string,
        parse: (raw: string) => { success: boolean; data?: unknown; error?: string }) => {
        const result = parse(JSON.stringify(response))
        if (!result.success) throw new Error(result.error)
        return { data: result.data }
      } },
      settings: { get: (key: string) => registry.get(key), set: (key: string, value: unknown) => { registry.set(key, value) } },
      emit: () => undefined,
      logger: { warn: () => undefined }
    } as unknown as CampaignServiceDeps
    service = new CampaignService(deps)
    startMasterRun = vi.fn(async () => ['still'])
    const pipeline = (service as unknown as { pipeline: object }).pipeline as Record<string, unknown>
    pipeline.activeRunFor = () => null
    pipeline.startMasterRun = startMasterRun
  })

  afterEach(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('writes v2 from Concepts chat, displays it as head, undoes into v3, and pins v2 for production', async () => {
    const state = await service.sendMessage('project', 'Make the headline better', [])
    const v2 = headsOf(state.concepts)[0]!
    expect(v2).toMatchObject({ version: 2, lineageId: 'v1', revisionOf: 'v1',
      headline: 'Better headline', changedFields: ['headline'], status: 'selected' })
    expect(state.concepts.find((c) => c.id === 'v1')?.status).toBe('rejected')
    expect(historyOf(v2, state.concepts).map((c) => c.id)).toEqual([v2.id, 'v1'])
    expect(state.messages.at(-1)?.meta).toMatchObject({ kind: 'concept-revision', conceptId: v2.id, version: 2 })
    await service.produceMasters('project', v2.id)
    expect(startMasterRun).toHaveBeenCalledWith('project', expect.objectContaining({ id: v2.id, headline: 'Better headline' }))
  })

  it('undoes concept chat as a new immutable version', async () => {
    await service.sendMessage('project', 'Make the headline better', [])
    const state = await service.sendMessage('project', 'undo', [])
    const head = headsOf(state.concepts)[0]!
    expect(head).toMatchObject({ version: 3, headline: 'First headline', status: 'selected' })
    expect(head.revisionNote).toBe('Undid: Changed the headline')
    expect(historyOf(head, state.concepts)).toHaveLength(3)
  })

  it('hand-edits a concept into a new immutable version marked as a hand edit', () => {
    const state = service.editConcept('project', 'v1', { headline: 'First headline without a dash' })
    const head = headsOf(state.concepts)[0]!
    expect(head).toMatchObject({ version: 2, revisionOf: 'v1', lineageId: 'v1', headline: 'First headline without a dash',
      changedFields: ['headline'], status: 'selected', revisionSource: 'hand', revisionNote: 'Edited by hand' })
    expect(head.title).toBe('Triangle')
    expect(state.concepts.find((c) => c.id === 'v1')).toMatchObject({ status: 'rejected', headline: 'First headline' })
  })

  it('writes nothing for a no-op hand edit', () => {
    const state = service.editConcept('project', 'v1', { headline: 'First headline', hook: 'A fast hook' })
    expect(state.concepts).toHaveLength(1)
    expect(state.concepts[0]!.version ?? 1).toBe(1)
  })

  it('rejects hand edits to a superseded concept', () => {
    service.editConcept('project', 'v1', { headline: 'Second' })
    expect(() => service.editConcept('project', 'v1', { headline: 'Third' })).toThrow(/newer version/)
    expect(headsOf(store.listConcepts(campaignId))[0]!.headline).toBe('Second')
  })

  it('edits beats and marks chat and undo versions with their source', async () => {
    const edited = service.editConcept('project', 'v1', { beats: ['Prompt.', 'Render.'] })
    expect(headsOf(edited.concepts)[0]).toMatchObject({ beats: ['Prompt.', 'Render.'], changedFields: ['beats'] })
    response = { ...(response as object), conceptId: headsOf(edited.concepts)[0]!.id }
    const chat = await service.sendMessage('project', 'Make the headline better', [])
    expect(headsOf(chat.concepts)[0]).toMatchObject({ version: 3, revisionSource: 'chat', headline: 'Better headline' })
    const undone = await service.sendMessage('project', 'undo', [])
    expect(headsOf(undone.concepts)[0]).toMatchObject({ version: 4, revisionSource: 'undo', headline: 'First headline' })
  })

  it('rejects an empty headline', () => {
    expect(() => service.editConcept('project', 'v1', { headline: '   ' })).toThrow()
    expect(store.listConcepts(campaignId)).toHaveLength(1)
  })

  it('writes no concept for a question intent', async () => {
    response = { kind: 'question', reply: 'Which concept do you mean?' }
    const state = await service.sendMessage('project', 'Could you change it?', [])
    expect(state.concepts).toHaveLength(1)
    expect(state.messages.at(-1)?.meta.kind).toBe('question')
  })
})
