import { describe, expect, it, vi } from 'vitest'
import type { EntityWithViews } from '@shared/domain/entities'
import { buildSheetPrompt, countWords } from './character-sheet-prompts'
import { CHARACTER_SHEET_EXTRACTION_SYSTEM_PROMPT, CharacterSheetService } from './character-sheet'

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('CharacterSheetService project FIFO', () => {
  it('serializes one project in request order while different projects interleave', async () => {
    const service = new CharacterSheetService({} as never)
    const enqueue = (
      service as unknown as {
        enqueueProjectBuild: <T>(projectId: string, task: () => Promise<T>) => Promise<T>
      }
    ).enqueueProjectBuild.bind(service)
    const firstGate = deferred()
    const otherGate = deferred()
    const starts: string[] = []

    const first = enqueue('project-a', async () => {
      starts.push('a1')
      await firstGate.promise
      return 'a1'
    })
    const second = enqueue('project-a', async () => {
      starts.push('a2')
      return 'a2'
    })
    const other = enqueue('project-b', async () => {
      starts.push('b1')
      await otherGate.promise
      return 'b1'
    })

    await Promise.resolve()
    expect(starts).toEqual(['a1', 'b1'])
    firstGate.resolve()
    await first
    await Promise.resolve()
    expect(starts).toEqual(['a1', 'b1', 'a2'])
    otherGate.resolve()
    await expect(Promise.all([second, other])).resolves.toEqual(['a2', 'b1'])
  })
})

const PROJECT_ID = '00000000-0000-4000-8000-000000000001'
const REVISION_ID = '00000000-0000-4000-8000-000000000099'

function character(
  index: number,
  options: {
    description?: string
    portrait?: boolean
    sheet?: 'none' | 'empty' | 'built'
  } = {}
): EntityWithViews {
  const entityId = `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
  const portraitId = `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`
  const sheetId = `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`
  const now = '2026-09-02T12:00:00.000Z'
  const view = (id: string, label: string, activeRevisionId: string | null) => ({
    id,
    entityId,
    label,
    metadata: {},
    activeRevisionId,
    orderKey: id,
    createdAt: now,
    updatedAt: now
  })
  const sheet = options.sheet ?? 'none'
  return {
    entity: {
      id: entityId,
      projectId: PROJECT_ID,
      type: 'character',
      name: `Character ${index}`,
      description: options.description ?? 'A precise character description',
      color: null,
      defaultViewId: portraitId,
      createdAt: now,
      updatedAt: now
    },
    views: [
      view(portraitId, 'Front', options.portrait === false ? null : REVISION_ID),
      ...(sheet === 'none'
        ? []
        : [view(sheetId, 'Character sheet', sheet === 'built' ? REVISION_ID : null)])
    ]
  }
}

describe('CharacterSheetService durable build ownership', () => {
  it('freezes the portrait before queued work, rejects duplicates, and drains through completion', async () => {
    const entry = character(1)
    const gate = deferred()
    const operations = { start: vi.fn(() => ({ id: 'operation-1' })), update: vi.fn() }
    const service = new CharacterSheetService({
      entities: { list: () => [entry] },
      operations
    } as never)
    const result = {
      revisionId: 'sheet-revision',
      judgementScore: 8,
      judgeOutcome: 'judged-pass',
      attemptCount: 1
    }
    const build = vi
      .spyOn(
        service as never as {
          buildSheetNow: (projectId: string, input: unknown) => Promise<unknown>
        },
        'buildSheetNow'
      )
      .mockImplementation(async () => {
        await gate.promise
        return result
      })
    const first = service.buildSheet(PROJECT_ID, { entityId: entry.entity.id })
    entry.views[0]!.activeRevisionId = 'different-current-portrait'
    await expect(service.buildSheet(PROJECT_ID, { entityId: entry.entity.id })).rejects.toThrow(
      /already queued or running/
    )
    let drained = false
    const draining = service.drainProject(PROJECT_ID).then(() => {
      drained = true
    })
    await Promise.resolve()
    expect(drained).toBe(false)
    expect(build).toHaveBeenCalledWith(
      PROJECT_ID,
      expect.objectContaining({ portraitRevisionId: REVISION_ID })
    )
    gate.resolve()
    await first
    await draining
    expect(drained).toBe(true)
    expect(operations.start).toHaveBeenCalledTimes(1)
    expect(operations.update).toHaveBeenLastCalledWith(PROJECT_ID, 'operation-1', {
      status: 'completed',
      result
    })
    expect(service.isBuildActive(PROJECT_ID, entry.entity.id)).toBe(false)
  })
})

describe('CharacterSheetService missing-sheet listing', () => {
  it('lists buildable missing sheets and reports every skipped precondition', () => {
    const entries = [
      character(1),
      character(2, { sheet: 'empty' }),
      character(3, { sheet: 'built' }),
      character(4, { portrait: false }),
      character(5, { description: '   ' })
    ]
    const service = new CharacterSheetService({
      entities: { list: () => entries }
    } as never)

    expect(service.listMissingSheets(PROJECT_ID)).toEqual({
      candidates: [
        { entityId: entries[0]!.entity.id, name: 'Character 1' },
        { entityId: entries[1]!.entity.id, name: 'Character 2' }
      ],
      skipped: [
        {
          entityId: entries[3]!.entity.id,
          name: 'Character 4',
          reasons: ['no-portrait']
        },
        {
          entityId: entries[4]!.entity.id,
          name: 'Character 5',
          reasons: ['no-description']
        }
      ]
    })
  })
})

describe('CharacterSheetService prompt extraction', () => {
  const extract = (
    service: CharacterSheetService,
    entityId: string,
    description: string
  ): Promise<{ identity: string; wardrobe: string; promptFallback: boolean }> =>
    (
      service as unknown as {
        extractPromptSlots: (
          projectId: string,
          id: string,
          value: string
        ) => Promise<{ identity: string; wardrobe: string; promptFallback: boolean }>
      }
    ).extractPromptSlots(PROJECT_ID, entityId, description)

  it('uses calibrated extracted slots in the assembled prompt and caches by entity and hash', async () => {
    const identity =
      'feminine-presenting woman, mid-30s, athletic build, deep brown skin, black hair, shoulder-length tight curls, oval face, four-centimetre scar on the left jaw below the ear'
    const wardrobe =
      'pressed rust cotton blouse, charcoal wool trousers, scuffed black leather ankle boots, worn condition'
    let requestIndex = 0
    const submit = vi.fn(async (endpointId: string, input: Record<string, unknown>) => {
      void endpointId
      void input
      requestIndex += 1
      return { requestId: `request-${requestIndex}` }
    })
    const service = new CharacterSheetService({
      adapter: {
        submit,
        status: vi.fn(async () => ({ phase: 'completed' as const })),
        result: vi.fn(async () => ({ output: JSON.stringify({ identity, wardrobe }) }))
      },
      logger: { warn: vi.fn() }
    } as never)

    const first = await extract(service, 'entity-a', 'Description one')
    const cached = await extract(service, 'entity-a', 'Description one')
    await extract(service, 'entity-a', 'Description two')
    const built = buildSheetPrompt({
      ...first,
      sheetType: 'production',
      stylePreset: 'editorial'
    })

    expect(first).toEqual({ identity, wardrobe, promptFallback: false })
    expect(cached).toEqual(first)
    expect(submit).toHaveBeenCalledTimes(2)
    expect(submit.mock.calls[0]?.[0]).toBe('openrouter/router')
    expect(submit.mock.calls[0]?.[1]).toMatchObject({
      system_prompt: CHARACTER_SHEET_EXTRACTION_SYSTEM_PROMPT,
      temperature: 0.2
    })
    expect(built.prompt).toContain(identity)
    expect(built.prompt).toContain(wardrobe)
  })

  it('falls back loudly to raw identity and exposes the fallback flag', async () => {
    const warn = vi.fn()
    const service = new CharacterSheetService({
      adapter: { submit: vi.fn().mockRejectedValue(new Error('router unavailable')) },
      logger: { warn }
    } as never)

    const extracted = await extract(service, 'entity-a', '  Raw character description.  ')

    expect(extracted).toEqual({
      identity: 'Raw character description.',
      wardrobe: '',
      promptFallback: true
    })
    expect(warn).toHaveBeenCalledWith(
      'Character sheet prompt extraction failed; using raw description',
      expect.objectContaining({ entityId: 'entity-a', promptFallback: true })
    )
  })
})

describe('CharacterSheetService judged attempt routing', () => {
  const ENTITY_ID = '00000000-0000-4000-8000-000000000010'
  const PORTRAIT_REVISION_ID = '00000000-0000-4000-8000-000000000011'
  const SHEET_VIEW_ID = '00000000-0000-4000-8000-000000000012'
  const IDENTITY =
    'feminine-presenting woman, mid-30s, athletic build, deep brown skin, black hair, shoulder-length tight curls, oval face, four-centimetre scar on the left jaw below the ear'
  const WARDROBE =
    'pressed rust cotton blouse, charcoal wool trousers, scuffed black leather ankle boots, worn condition'
  const PORTRAIT_URL = 'https://example.test/portrait.png'

  it.each([
    ['production', '16:9'],
    ['turnaround', '16:9'],
    ['turnaround-expressions', '3:4']
  ] as const)(
    'routes %s retries through nano-banana-pro/edit with %s framing and reports the winner',
    async (sheetType, aspectRatio) => {
      const submissions: Array<{ endpoint: string; input: Record<string, unknown> }> = []
      const provenance: Array<Record<string, unknown>> = []
      let generatedRevision = 100
      const adapter = {
        uploadFile: vi.fn(async () => PORTRAIT_URL),
        submit: vi.fn(async (endpoint: string, input: Record<string, unknown>) => {
          submissions.push({ endpoint, input })
          return { requestId: `request-${submissions.length}` }
        }),
        status: vi.fn(async () => ({ phase: 'completed' as const })),
        result: vi.fn(async (endpoint: string, requestId: string) =>
          endpoint === 'fal-ai/ideogram/character'
            ? { images: [{ url: `https://example.test/${requestId}.png` }] }
            : requestId === 'request-3'
              ? { image: { url: `https://example.test/${requestId}.png` } }
              : { data: { images: [{ url: `https://example.test/${requestId}.png` }] } }
        ),
        cancel: vi.fn(async () => undefined),
        download: vi.fn(async () => undefined)
      }
      const media = {
        getRevisionFile: vi.fn(() => ({
          absolutePath: '/tmp/portrait.png',
          mimeType: 'image/png',
          byteSize: 1
        })),
        ingestGenerated: vi.fn(
          async (
            _projectId: string,
            _sourcePath: string,
            _displayName: string,
            attemptMetadata: Record<string, unknown>
          ) => {
            provenance.push(attemptMetadata)
            generatedRevision += 1
            return {
              revision: {
                id: `00000000-0000-4000-8000-${String(generatedRevision).padStart(12, '0')}`
              }
            }
          }
        )
      }
      const characterEntry = character(10)
      characterEntry.entity.id = ENTITY_ID
      characterEntry.entity.defaultViewId = '10000000-0000-4000-8000-000000000010'
      characterEntry.views[0]!.id = characterEntry.entity.defaultViewId
      characterEntry.views[0]!.entityId = ENTITY_ID
      characterEntry.views[0]!.activeRevisionId = PORTRAIT_REVISION_ID

      const service = new CharacterSheetService({
        session: {
          getOpenProjectContext: () => ({
            projectPath: '/tmp/falmm-character-sheet-routing',
            db: {
              prepare: () => ({ get: () => ({ id: SHEET_VIEW_ID }) })
            }
          })
        },
        entities: {
          list: () => [characterEntry],
          adoptViewImageFromMedia: async (
            _projectId: string,
            _viewId: string,
            revisionId: string
          ) => ({ revision: { id: revisionId } }),
          setViewActiveRevision: vi.fn(),
          addView: vi.fn()
        },
        media,
        adapter,
        judgedRunner: {
          runJudged: async (params: {
            brief: string
            generateAttempt: (
              attemptIndex: number,
              retryAddendum: string | null
            ) => Promise<{ jobId: string; revisionId: string }>
          }) => {
            expect(params.brief).toContain('Exact production layout and presentation contract:')
            expect(params.brief).toContain('sole visual authority')
            expect(params.brief).not.toContain(IDENTITY)
            expect(params.brief).not.toContain(WARDROBE)
            expect(params.brief).not.toContain(characterEntry.entity.description)
            expect(params.brief).toContain('thin')
            const first = await params.generateAttempt(0, null)
            const second = await params.generateAttempt(1, 'make a proper multi-panel turnaround')
            const third = await params.generateAttempt(2, 'preserve the panel grid')
            return {
              attempts: [
                { attemptIndex: 0, ...first, judgement: { score: 2 } },
                { attemptIndex: 1, ...second, judgement: { score: 4 } },
                { attemptIndex: 2, ...third, judgement: { score: 9 } }
              ],
              outcome: 'judged-pass' as const,
              finalRevisionId: third.revisionId
            }
          }
        },
        identityQc: { detectFacesWithEmbeddings: vi.fn(async () => []) },
        llm: {
          submitJsonWithRetry: async () => ({ data: { identity: IDENTITY, wardrobe: WARDROBE } })
        },
        logger: { warn: vi.fn() },
        emit: vi.fn()
      } as never)

      const result = await service.buildSheet(PROJECT_ID, {
        entityId: ENTITY_ID,
        sheetType,
        stylePreset: 'editorial',
        portraitRevisionId: PORTRAIT_REVISION_ID
      })

      expect(submissions).toHaveLength(3)
      expect(submissions[0]).toEqual({
        endpoint: 'fal-ai/ideogram/character',
        input: expect.objectContaining({
          negative_prompt: expect.any(String),
          reference_image_urls: [PORTRAIT_URL],
          style: 'AUTO',
          expand_prompt: false
        })
      })
      expect(submissions[0]!.input).not.toHaveProperty('system_prompt')
      const assembledPrompt = submissions[0]!.input['prompt']
      expect(assembledPrompt).toContain(
        'approved portrait overrides conflicting written face, hair, age, proportions and wardrobe'
      )
      expect(countWords(String(assembledPrompt))).toBeLessThanOrEqual(280)

      for (const submission of submissions.slice(1)) {
        expect(submission.endpoint).toBe('fal-ai/nano-banana-pro/edit')
        expect(submission.input).toMatchObject({
          image_urls: [PORTRAIT_URL],
          system_prompt: expect.stringContaining(
            'Avoid: snapshot lighting, muddy shadows, cluttered background, motion blur'
          ),
          aspect_ratio: aspectRatio,
          resolution: '4K',
          output_format: 'png',
          num_images: 1,
          seed: expect.any(Number)
        })
        expect(submission.input['system_prompt']).toContain('approved visual source of truth')
        expect(submission.input['prompt']).toContain(
          'approved portrait overrides conflicting written face, hair, age, proportions and wardrobe'
        )
        expect(submission.input).not.toHaveProperty('negative_prompt')
        expect(submission.input['prompt']).toEqual(
          expect.stringMatching(`^${escapeRegExp(String(assembledPrompt))}\\n\\nRETRY CRITIQUE:`)
        )
        expect(submission.input['prompt']).toContain('RETRY CRITIQUE:')
        expect(submission.input['prompt']).not.toContain(
          'Avoid: snapshot lighting, muddy shadows, cluttered background, motion blur'
        )
      }
      expect(provenance.map((entry) => entry['endpoint'])).toEqual([
        'fal-ai/ideogram/character',
        'fal-ai/nano-banana-pro/edit',
        'fal-ai/nano-banana-pro/edit'
      ])
      expect(provenance.map((entry) => entry['seed'])).toEqual(
        submissions.map(({ input }) => input['seed'])
      )
      expect(result.endpoint).toBe('fal-ai/nano-banana-pro/edit')
      expect(result.seed).toBe(submissions[2]!.input['seed'])
      expect(result.revisionId).toBe('00000000-0000-4000-8000-000000000103')
    }
  )
})

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

describe('approved portrait prompt precedence', () => {
  it('keeps all six slots and the cap while adding precedence only for anchored portraits', () => {
    const input = {
      identity:
        'woman, adult, slim, brown skin, black hair, short curls, oval face, left cheek scar; ' +
        'identity detail '.repeat(180),
      wardrobe: 'worn blue cotton shirt, beige canvas trousers, brown leather boots',
      sheetType: 'production' as const,
      stylePreset: 'stylized-3d' as const
    }
    const description = buildSheetPrompt(input)
    const anchored = buildSheetPrompt({ ...input, portraitAnchored: true })
    expect(description.prompt).not.toContain('approved portrait overrides')
    expect(anchored.slots.views).toContain('approved portrait overrides')
    expect(countWords(anchored.prompt)).toBeLessThanOrEqual(280)
    expect(anchored.cutIdentity).not.toBe('')
    expect(anchored.slots.layout).toBe(description.slots.layout)
    expect(anchored.slots.wardrobe).toBe(description.slots.wardrobe)
    expect(anchored.slots.style).toBe(description.slots.style)
    expect(anchored.negative).toBe(description.negative)
    const slots = [
      anchored.slots.layout,
      anchored.slots.identity,
      anchored.slots.wardrobe,
      anchored.slots.views,
      anchored.slots.style,
      anchored.slots.light
    ]
    expect(anchored.prompt).toBe(slots.join('. '))
  })
})
