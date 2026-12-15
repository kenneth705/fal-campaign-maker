import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase, type Database } from '@main/db/driver'
import { runMigrations } from '@main/db/migrations'
import { projectMigrations } from '@main/db/project'
import { CampaignStore } from '@main/services/campaign/store'
import { CampaignService, type CampaignServiceDeps } from '@main/services/campaign/service'
import { rebaseDesign } from '@main/services/campaign/design-assemble'
import { compositionSchema, COMPOSITION_SCHEMA } from '@shared/campaign/composition'
import { DESIGN_FIXTURE } from '@shared/campaign/fixtures/design-fixture'
import { campaignDesignSchema, resolveVariant, type CampaignDesign } from '@shared/campaign/design'
import { conceptSchema } from '@shared/campaign/domain'
import { customPreset, type Deliverable } from '@shared/campaign'

const now = '2026-10-01T12:00:00.000Z'

/** Stage C1: chat corrections on design masters apply at once; regenerated media lands by itself. */
describe('chat corrections on HyperFrames design masters', () => {
  let root: string
  let db: Database
  let store: CampaignStore
  let campaignId: string
  let service: CampaignService
  let responses: unknown[]
  let prompts: string[]
  let submits: Array<{ jobId: string; purpose: string; endpointId: string; providerInput: Record<string, unknown>; target: Record<string, unknown> }>
  const jobStates = new Map<string, string>()
  let media: Array<{ asset: { id: string; kind: string; displayName?: string }; activeRevision: { id: string; width: number; height: number; durationSeconds: number | null; hasAudio?: boolean } }>
  const run = 'run1'
  const stillDoc = `master-still-${run}`
  const motionDoc = `master-motion-${run}`

  const addMedia = (id: string, kind: 'image' | 'video' | 'audio', width: number, height: number, durationSeconds: number | null = null, hasAudio?: boolean) => {
    db.prepare(`INSERT INTO assets (id, project_id, kind, display_name, origin, created_at, updated_at) VALUES (?, 'project', ?, ?, 'generated', ?, ?)`).run(id, kind, id, now, now)
    media.push({ asset: { id, kind, displayName: id }, activeRevision: { id: `${id}-r1`, width, height, durationSeconds, ...(hasAudio !== undefined ? { hasAudio } : {}) } })
  }

  const master = (kind: 'static' | 'video', documentId: string, design: CampaignDesign): void => {
    const { width, height } = design.base
    const d: Deliverable = {
      id: `${documentId}-d`, campaignId, documentId, label: kind === 'static' ? 'Master still' : 'Motion master',
      platform: 'Master', placement: kind === 'static' ? 'Still master' : 'Motion master', presetId: null,
      rules: customPreset({ platform: 'Master', placement: 'Master', kind, width, height }),
      kind, width, height, ratioClass: kind === 'static' ? 'square' : 'tall', duration: kind === 'video' ? design.duration : 0,
      creativeVersion: 'A', isMaster: true, sort: kind === 'static' ? -2 : -1
    }
    store.addDeliverable(d, compositionSchema.parse({
      schema: COMPOSITION_SCHEMA, id: documentId, deliverableId: d.id, layoutFamily: 'design',
      output: { kind, width, height, fps: 30, duration: d.duration }, background: design.background.color, layers: [], design
    }))
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'campaign-design-chat-'))
    db = openDatabase(join(root, 'project.sqlite'))
    runMigrations(db, projectMigrations)
    db.prepare(`INSERT INTO project_meta (id, name, slug, schema_version, prompt_document, default_settings, assembly_timeline_id, created_at, updated_at)
      VALUES ('project', 'Test', 'test', 44, '', '{}', 'timeline', ?, ?)`).run(now, now)
    store = new CampaignStore(db)
    campaignId = store.createCampaign({ projectId: 'project', name: 'Chat' }).id
    const concept = conceptSchema.parse({ id: 'c1', title: 'Triangle', hook: 'Hook', message: 'm', compositionIdea: 'idea', headline: 'H', createdAt: now })
    store.addConcepts(campaignId, [concept])
    store.selectConcept('c1')
    media = []
    submits = []
    jobStates.clear()
    prompts = []
    responses = []
    const still = rebaseDesign(DESIGN_FIXTURE, 'square')
    const tallBase = rebaseDesign(DESIGN_FIXTURE, 'tall')
    // Motion master: the plate moves (H3 footage in the plate slot).
    const motion = campaignDesignSchema.parse({
      ...tallBase,
      layers: tallBase.layers.map((l) => (l.id === 'plate' ? { ...l, kind: 'video', role: 'footage', src: { revisionId: 'rev-h3-tall', slot: 'plate-tall' } } : l))
    })
    master('static', stillDoc, still)
    master('video', motionDoc, motion)
    store.setStage(campaignId, 'masters')
    const registry = new Map<string, unknown>()
    const noop = () => undefined
    service = new CampaignService({
      session: { getOpenProjectContext: () => ({ db, projectPath: root }), openProjectId: () => 'project' },
      media: { listAssets: () => media },
      generation: { registerCompletionHandler: noop, get: (_p: string, id: string) => ({ state: jobStates.get(id) ?? 'pending' }) },
      llm: {
        submitJsonWithRetry: async (_model: string, _system: string, user: string, parse: (raw: string) => { success: boolean; data?: unknown; error?: string }) => {
          prompts.push(user)
          const next = responses.shift()
          const result = parse(JSON.stringify(next))
          if (!result.success) throw new Error(result.error)
          return { data: result.data }
        }
      },
      library: { listAssets: () => [], listFonts: () => [] },
      settings: { get: (key: string) => registry.get(key), set: (key: string, value: unknown) => { registry.set(key, value) } },
      emit: noop,
      logger: { info: noop, warn: noop, error: noop, debug: noop },
      model: 'test-model'
    } as unknown as CampaignServiceDeps)
    const pipeline = Reflect.get(service, 'pipeline') as object
    Reflect.set(pipeline, 'submit', (_p: string, opts: Omit<(typeof submits)[number], 'jobId'>) => {
      const jobId = `job-${submits.length + 1}`
      db.prepare(`INSERT INTO generation_jobs (id, project_id, owner_type, owner_id, state, model_family_id, endpoint_id, endpoint_schema_fingerprint, provider_input, created_at, updated_at)
        VALUES (?, 'project', 'campaign', ?, 'pending', 'image', ?, 'fp', '{}', ?, ?)`).run(jobId, campaignId, opts.endpointId, now, now)
      store.linkJob({ jobId, campaignId, purpose: opts.purpose, target: opts.target })
      submits.push({ jobId, ...opts })
      return jobId
    })
  })

  afterEach(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  const doc = (id: string) => store.getDocument(id)
  const visibleIn = (id: string, layerId: string) =>
    (['square', 'tall', 'landscape'] as const).map((f) => resolveVariant(doc(id).doc.design!, f).layers.find((l) => l.id === layerId)?.visible)
  const complete = async (jobId: string, assetId: string) => {
    const pipeline = Reflect.get(service, 'pipeline') as { onJobComplete: (e: unknown) => Promise<void> }
    jobStates.set(jobId, 'succeeded')
    await pipeline.onJobComplete({ projectId: 'project', jobId, state: 'succeeded', resultAssetId: assetId })
  }

  it('"I don\'t want the logo there" hides the logo on both masters at once, in one undoable change set', async () => {
    responses.push({ kind: 'edit', ops: [{ op: 'setVisible', layerId: 'logo', visible: false }], reply: 'Removed the logo from both masters.' })
    const state = await service.sendMessage('project', "I don't want the logo there", [])
    expect(prompts[0]).toContain(`DOCUMENT ${stillDoc}`)
    expect(prompts[0]).toContain(`DOCUMENT ${motionDoc}`)
    expect(doc(stillDoc).revision).toBe(2)
    expect(doc(motionDoc).revision).toBe(2)
    expect(visibleIn(stillDoc, 'logo')).toEqual([false, false, false])
    expect(visibleIn(motionDoc, 'logo')).toEqual([false, false, false])
    const last = state.messages.at(-1)!
    expect(last.text).toBe('Removed the logo from both masters.')
    expect(last.meta).toMatchObject({ kind: 'edit' })

    await service.sendMessage('project', 'undo', [])
    expect(visibleIn(stillDoc, 'logo')).toEqual([true, true, true])
    expect(visibleIn(motionDoc, 'logo')).toEqual([true, true, true])
  })

  it('family-specific moves, motion-only timing and a bad op retried with the error', async () => {
    responses.push(
      { kind: 'edit', ops: [{ op: 'setStyle', layerId: 'headline', style: { fontFamily: 'Comic Sans' } }], reply: 'x' },
      {
        kind: 'edit',
        ops: [
          { op: 'setBox', layerId: 'cta', box: { x: 56, y: 5 }, family: 'square' },
          { op: 'setBox', layerId: 'cta', box: { x: 53, y: 4 }, family: 'tall' },
          { op: 'setTiming', layerId: 'cta', start: 1, end: 7 }
        ],
        reply: 'Moved the button to the top right.'
      }
    )
    await service.sendMessage('project', 'move the button to the top right', [])
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('could not be applied')
    const cta = (id: string, f: 'square' | 'tall') => resolveVariant(doc(id).doc.design!, f).layers.find((l) => l.id === 'cta')!
    expect(cta(stillDoc, 'square').box).toMatchObject({ x: 56, y: 5 })
    expect(cta(stillDoc, 'tall').box).toMatchObject({ x: 53, y: 4 })
    expect(cta(motionDoc, 'tall').box).toMatchObject({ x: 53, y: 4 })
    expect(doc(motionDoc).doc.design!.layers.find((l) => l.id === 'cta')!.box).toMatchObject({ x: 53, y: 4 })
    expect(cta(motionDoc, 'tall').motion).toMatchObject({ start: 1, end: 7 })
  })

  it('"a new background" submits plates per family, swaps them in when they land, re-animates the motion plate, idempotently', async () => {
    responses.push({ kind: 'edit', ops: [], media: [{ role: 'background', prompt: 'A rainy neon street at night, reflections on wet asphalt', edit: false }], reply: 'Making a rainy neon street.' })
    const state = await service.sendMessage('project', 'give me a new background, a rainy neon street', [])
    expect(state.messages.at(-1)!.text).toMatch(/Making a rainy neon street. \(2 generation jobs started/)
    const plates = submits.filter((s) => s.purpose.startsWith('regen:bg:'))
    expect(plates.map((p) => p.purpose).sort()).toEqual(['regen:bg:square', 'regen:bg:tall'])
    const sq = plates.find((p) => p.purpose === 'regen:bg:square')!
    expect(String(sq.providerInput['prompt'])).toContain('rainy neon street')
    expect(String(sq.providerInput['prompt'])).toContain('keep these regions calm')
    expect(sq.providerInput['aspect_ratio']).toBe('1:1')

    addMedia('new-sq', 'image', 2048, 2048)
    await complete(sq.jobId, 'new-sq')
    const plate = () => doc(stillDoc).doc.design!.layers.find((l) => l.id === 'plate')!
    expect(plate().src!.revisionId).toBe('new-sq-r1')
    expect(doc(stillDoc).revision).toBe(2)
    expect(doc(motionDoc).revision).toBe(1)
    // Duplicate completion: no second revision.
    await complete(sq.jobId, 'new-sq')
    expect(doc(stillDoc).revision).toBe(2)

    const tall = plates.find((p) => p.purpose === 'regen:bg:tall')!
    addMedia('new-tall', 'image', 1536, 2752)
    await complete(tall.jobId, 'new-tall')
    const reanimate = submits.filter((s) => s.purpose === 'regen:footage:tall')
    expect(reanimate).toHaveLength(1)
    await complete(tall.jobId, 'new-tall')
    expect(submits.filter((s) => s.purpose === 'regen:footage:tall')).toHaveLength(1)
    expect(doc(motionDoc).revision).toBe(1)

    addMedia('new-h3', 'video', 1080, 1920, 10)
    await complete(reanimate[0]!.jobId, 'new-h3')
    expect(doc(motionDoc).doc.design!.layers.find((l) => l.id === 'plate')!.src!.revisionId).toBe('new-h3-r1')
    expect(doc(motionDoc).revision).toBe(2)
    await complete(reanimate[0]!.jobId, 'new-h3')
    expect(doc(motionDoc).revision).toBe(2)

    // ONE completion note for the whole request (2 plates + the H3 re-animation), posted once.
    const done = store.listMessages(campaignId).filter((m) => /^The new background is in/.test(m.text))
    expect(done).toHaveLength(1)
    expect(done[0]!.text).toContain('re-animated')
    expect(store.listMessages(campaignId).filter((m) => /plate is in|footage is in/.test(m.text))).toHaveLength(0)
    await complete(reanimate[0]!.jobId, 'new-h3')
    expect(store.listMessages(campaignId).filter((m) => /^The new background is in/.test(m.text))).toHaveLength(1)
    // Provenance: the plate brief now describes the new scene.
    const brief = doc(stillDoc).doc.design!.plateBriefs.find((p) => p.family === 'square')
    if (brief) expect(brief.prompt).toContain('rainy neon street')

    // Undo (from that one note) restores the whole request: still plate and moving plate.
    service.undo('project', done[0]!.meta.changeSetId)
    expect(doc(motionDoc).doc.design!.layers.find((l) => l.id === 'plate')!.src!.revisionId).toBe('rev-h3-tall')
    expect(plate().src!.revisionId).not.toBe('new-sq-r1')
  })

  it('"make the stills video" animates every still clip with H3 Max image-to-video and swaps them in as ONE change set', async () => {
    addMedia('still-a', 'image', 1600, 1000)
    addMedia('still-b', 'image', 1600, 1000)
    const clip = (id: string, rev: string, start: number, end: number, z: number) => ({ op: 'addLayer', layer: { id, role: 'footage', kind: 'image', z, box: { x: 0, y: 0, w: 100, h: 100 }, src: { revisionId: rev }, motion: { start, end } } })
    store.applyChangeSet({ id: 'seed-clips', campaignId, request: 'seed', scope: { kind: 'selection', deliverableIds: [`${motionDoc}-d`] }, targetIds: [`${motionDoc}-d`],
      ops: [{ op: 'design', lenient: true, documentIds: [motionDoc], ops: [clip('clip-a', 'still-a-r1', 0, 1.2, 1), clip('clip-b', 'still-b-r1', 1.2, 2.1, 2), clip('clip-a2', 'still-a-r1', 2.1, 3, 3)] }] } as never, { respectPins: false })
    const before = doc(motionDoc).revision
    // The chat model splits the request into one footage entry per still: still ONE batch, ONE status line.
    responses.push({ kind: 'edit', ops: [], media: [{ role: 'footage', prompt: 'car drives through the corner' }, { role: 'footage', prompt: 'wheels turning' }], reply: 'Animating your stills.' })
    await service.sendMessage('project', 'I want those clips of the car as videos not stills', [])
    const clips = submits.filter((s) => s.purpose.startsWith('regen:clip:'))
    expect(clips.map((c) => c.purpose).sort()).toEqual(['regen:clip:still-a-r1', 'regen:clip:still-b-r1'])
    for (const c of clips) {
      expect(c.endpointId).toBe('minimax/h3-max/image-to-video')
      expect(c.providerInput).toMatchObject({ duration: 5, resolution: '1080P', prompt_expansion_mode: 'balanced' })
      expect(String(c.providerInput['prompt'])).toMatch(/Keep the subject exactly as in the image/)
    }
    expect(store.listMessages(campaignId).filter((m) => /job could be started|generation job/.test(m.text))).toHaveLength(1)
    const results = new Map<string, string>()
    const pipeline = Reflect.get(service, 'pipeline') as { onJobComplete: (e: unknown) => Promise<void> }
    const deps = Reflect.get(pipeline, 'deps') as { generation: { get: (p: string, id: string) => unknown } }
    deps.generation.get = (_p: string, id: string) => ({ state: jobStates.get(id) ?? 'pending', resultAssetId: results.get(id) ?? null })
    addMedia('h3-a', 'video', 1920, 1080, 5)
    addMedia('h3-b', 'video', 1920, 1080, 5)
    results.set(clips[0]!.jobId, clips[0]!.purpose.endsWith('still-a-r1') ? 'h3-a' : 'h3-b')
    await complete(clips[0]!.jobId, results.get(clips[0]!.jobId)!)
    expect(doc(motionDoc).revision).toBe(before) // waits for the whole batch
    results.set(clips[1]!.jobId, clips[1]!.purpose.endsWith('still-a-r1') ? 'h3-a' : 'h3-b')
    await complete(clips[1]!.jobId, results.get(clips[1]!.jobId)!)
    await complete(clips[1]!.jobId, results.get(clips[1]!.jobId)!)
    expect(doc(motionDoc).revision).toBe(before + 1)
    const layers = doc(motionDoc).doc.design!.layers
    for (const [id, rev] of [['clip-a', 'h3-a-r1'], ['clip-b', 'h3-b-r1'], ['clip-a2', 'h3-a-r1']] as const) {
      const l = layers.find((x) => x.id === id)!
      expect(l.kind).toBe('video')
      expect(l.src!.revisionId).toBe(rev)
    }
    expect(layers.find((x) => x.id === 'clip-b')!.motion).toMatchObject({ start: 1.2, end: 2.1 }) // cut length kept: hard cuts
    expect(doc(stillDoc).revision).toBe(1)
    expect(store.listMessages(campaignId).filter((m) => /^The H3 Max clips are in/.test(m.text))).toHaveLength(1)
  })

  it('"no text on screen until the CTA" is persisted in the brief (captions off) so redesigns honour it — also when said in an earlier turn', async () => {
    store.appendMessage(campaignId, { role: 'user', text: 'also no text on screen until the cta with just the mustang logo and Ride the Mustang', meta: {} })
    responses.push({ kind: 'chat', reply: 'ok' })
    await service.sendMessage('project', 'what h3 max endpoint are you using', [])
    const brief = store.getCampaign('project')!.brief
    expect(brief.sound.captions).toBe(false)
    expect(brief.artDirection).toMatch(/No on-screen text in the video until the end card/)
    expect(prompts.at(-1)).toMatch(/No on-screen text in the video until the end card/)
  })

  it('saying "no text on screen until the cta" hides every pre-end-card text layer on the motion master at once (one change set), still untouched', async () => {
    responses.push({ kind: 'chat', reply: 'Done.' })
    await service.sendMessage('project', 'no text on screen until the cta with just the mustang logo and Ride the Mustang', [])
    const design = doc(motionDoc).doc.design!
    const ctaStart = Math.min(...design.layers.filter((l) => l.role === 'cta').map((l) => l.motion?.start ?? 0))
    const early = design.layers.filter((l) => l.kind === 'text' && l.visible && (l.role === 'caption' || (l.role !== 'cta' && (l.motion?.start ?? 0) < ctaStart - 0.05)))
    expect(early.map((l) => l.id)).toEqual([])
    expect(doc(motionDoc).revision).toBe(2)
    expect(doc(stillDoc).revision).toBe(1)
    expect(store.listMessages(campaignId).some((m) => /^No text before the end card/.test(m.text))).toBe(true)
    expect(store.getCampaign('project')!.brief.sound.captions).toBe(false)
  })

  it('a footage request with nothing to animate posts ONE honest reason', async () => {
    const pipeline = Reflect.get(service, 'pipeline') as object
    Reflect.set(pipeline, 'latestAsset', () => undefined)
    responses.push({ kind: 'edit', ops: [], media: [{ role: 'footage', prompt: 'a' }, { role: 'footage', prompt: 'b' }, { role: 'footage', prompt: 'c' }], reply: 'Queued the clips.' })
    await service.sendMessage('project', 'generate the videos', [])
    const notes = store.listMessages(campaignId).filter((m) => /job could be started/.test(m.text))
    expect(notes).toHaveLength(1)
    expect(notes[0]!.text).toMatch(/could be started: the motion master has no still image clips/)
    expect(notes[0]!.text).not.toMatch(/Queued/)
  })

  it('new music replaces the motion master track on completion', async () => {
    responses.push({ kind: 'edit', ops: [], media: [{ role: 'music', prompt: 'Driving synthwave, 110 bpm' }], reply: 'New music coming.' })
    await service.sendMessage('project', 'different music, more synthwave', [])
    const job = submits.find((s) => s.purpose === 'regen:music')!
    expect(job.target['targets']).toEqual([`${motionDoc}-d`])
    addMedia('new-music', 'audio', 0, 0, 9)
    await complete(job.jobId, 'new-music')
    expect(doc(motionDoc).doc.design!.audio.find((a) => a.role === 'music')!.revisionId).toBe('new-music-r1')
    expect(doc(stillDoc).revision).toBe(1)
  })

  it('a redesign request starts a new master run with the direction, without asking', async () => {
    const calls: unknown[][] = []
    const pipeline = Reflect.get(service, 'pipeline') as Record<string, unknown>
    pipeline['activeRunFor'] = () => null
    pipeline['startMasterRun'] = async (...args: unknown[]) => {
      calls.push(args)
      return ['design']
    }
    responses.push({ kind: 'redesign', direction: 'Type-led poster, huge headline, no photo', reply: 'Trying a completely different layout.' })
    const state = await service.sendMessage('project', 'try a completely different layout', [])
    expect(state.messages.some((m) => /Designing a new master now/.test(m.text))).toBe(true)
    await new Promise((r) => setTimeout(r, 20))
    expect(calls[0]![2]).toEqual({ direction: 'Type-led poster, huge headline, no photo' })
    expect((calls[0]![1] as { id: string }).id).toBe('c1')
  })

  it('an unselected edit leaves an approved master alone and says so; naming it edits it', async () => {
    store.approve({ campaignId, subject: 'master-still', subjectId: stillDoc, revision: 1 })
    responses.push({ kind: 'edit', ops: [{ op: 'setVisible', layerId: 'logo', visible: false }], reply: 'Removed the logo.' })
    const state = await service.sendMessage('project', 'lose the logo', [])
    expect(doc(stillDoc).revision).toBe(1)
    expect(doc(motionDoc).revision).toBe(2)
    expect(state.messages.at(-1)!.text).toMatch(/Left Master still alone \(approved/)
    expect(prompts[0]).toContain(`${stillDoc} — Master still — APPROVED`)
    responses.push({ kind: 'edit', apply: 'still', ops: [{ op: 'setVisible', layerId: 'logo', visible: false }], reply: 'Removed the logo from the still.' })
    await service.sendMessage('project', 'lose the logo on the approved still too', [])
    expect(doc(stillDoc).revision).toBe(2)
  })

  it('"redesign the motion one based on the still" redesigns only the motion master, seeded with the still design', async () => {
    const calls: unknown[][] = []
    const pipeline = Reflect.get(service, 'pipeline') as Record<string, unknown>
    pipeline['activeRunFor'] = () => null
    pipeline['startMasterRun'] = async (...args: unknown[]) => {
      calls.push(args)
      return ['design']
    }
    responses.push({ kind: 'redesign', direction: 'Motion version of the cleaned-up still', apply: 'all', basis: 'still', reply: 'Redesigning the motion master from your still.' })
    const state = await service.sendMessage('project', 'can we redesign the motion one based on the still ad I cleaned up', [])
    expect(state.messages.some((m) => /replaces Motion master automatically/.test(m.text) && /Left alone: Master still/.test(m.text))).toBe(true)
    await new Promise((r) => setTimeout(r, 20))
    const opts = calls[0]![2] as { direction: string; only: string }
    expect(opts.only).toBe('motion')
    expect(opts.direction).toContain('BASIS')
    expect(opts.direction).toContain(`DOCUMENT ${stillDoc}`)
  })

  it('a redesign never replaces an approved master that was not named', async () => {
    store.approve({ campaignId, subject: 'master-still', subjectId: stillDoc, revision: 1 })
    store.approve({ campaignId, subject: 'master-motion', subjectId: motionDoc, revision: 1 })
    const calls: unknown[][] = []
    const pipeline = Reflect.get(service, 'pipeline') as Record<string, unknown>
    pipeline['activeRunFor'] = () => null
    pipeline['startMasterRun'] = async (...args: unknown[]) => {
      calls.push(args)
      return ['design']
    }
    responses.push({ kind: 'redesign', direction: 'new layout', reply: 'Trying a new layout.' })
    const state = await service.sendMessage('project', 'try a completely different layout', [])
    await new Promise((r) => setTimeout(r, 20))
    expect(calls).toHaveLength(0)
    expect(state.messages.at(-1)!.text).toMatch(/Nothing was redesigned/)
  })

  it('a supplied green-screen clip on the character becomes a keyed, muted video on the motion master only', async () => {
    addMedia('poppers-green', 'video', 1080, 1440, 6)
    const pipeline = Reflect.get(service, 'pipeline') as Record<string, unknown>
    const deps = Reflect.get(pipeline, 'deps') as Record<string, unknown>
    const keyed: string[] = []
    deps['performanceMedia'] = {
      probeAlpha: async () => 'opaque',
      keyClip: async (input: string) => {
        keyed.push(input)
        return { videoPath: join(root, 'k.webm'), audioPath: null, keyColor: '#00FF00', crop: { w: 2, h: 2, x: 0, y: 0 }, width: 696, height: 882, durationSec: 6, transparentShare: 0.6, touchesEdges: [] }
      }
    }
    const svcMedia = Reflect.get(deps, 'media') as Record<string, unknown>
    svcMedia['getRevisionFile'] = () => ({ absolutePath: join(root, 'green.mp4') })
    svcMedia['ingestGenerated'] = async () => {
      addMedia('poppers-keyed', 'video', 696, 882, 6)
      return { asset: { id: 'poppers-keyed' }, revision: { id: 'poppers-keyed-r1' } }
    }
    responses.push({ kind: 'edit', apply: 'all', ops: [{ op: 'replaceSrc', layerId: 'character', revisionId: 'poppers-green-r1' }], reply: 'Swapped Poppers for the clip.' })
    const state = await service.sendMessage('project', 'use #poppers-green as Poppers', [])
    expect(keyed).toHaveLength(1)
    const motionChar = doc(motionDoc).doc.design!.layers.find((l) => l.id === 'character')!
    expect([motionChar.kind, motionChar.src?.revisionId, motionChar.fit]).toEqual(['video', 'poppers-keyed-r1', 'contain'])
    expect(doc(stillDoc).doc.design!.layers.find((l) => l.id === 'character')!.kind).toBe('image')
    expect(doc(stillDoc).revision).toBe(1)
    expect(state.messages.at(-1)!.text).toMatch(/green screen of .* was keyed out/)
  })

  describe('a talking clip on the character uses its own voice as the VO', () => {
    const setup = (opts: { transcribe: 'ok' | 'fail' }) => {
      const pipeline = Reflect.get(service, 'pipeline') as Record<string, unknown>
      const deps = Reflect.get(pipeline, 'deps') as Record<string, unknown>
      const extracted: string[] = []
      deps['performanceMedia'] = {
        probeAlpha: async () => 'opaque',
        keyClip: async () => ({ videoPath: join(root, 'k.webm'), audioPath: null, keyColor: '#00FF00', crop: { w: 2, h: 2, x: 0, y: 0 }, width: 696, height: 882, durationSec: 6, transparentShare: 0.6, touchesEdges: [] }),
        extractAudio: async (input: string) => {
          extracted.push(input)
          return { audioPath: join(root, 'voice.wav'), durationSec: 5.2 }
        }
      }
      const svcMedia = Reflect.get(deps, 'media') as Record<string, unknown>
      svcMedia['getRevisionFile'] = (_p: string, rev: string) => ({ absolutePath: join(root, `${rev}.media`) })
      let n = 0
      svcMedia['ingestGenerated'] = async (_p: string, path: string) => {
        const id = path.endsWith('.wav') ? 'poppers-voice' : `poppers-keyed-${++n}`
        addMedia(id, path.endsWith('.wav') ? 'audio' : 'video', 696, 882, path.endsWith('.wav') ? 5.2 : 6, false)
        return { asset: { id }, revision: { id: `${id}-r1` } }
      }
      Reflect.set(pipeline, 'transcribe', async () => {
        if (opts.transcribe === 'fail') throw new Error('Scribe is down')
        return [
          { text: 'Hi,', start: 0.1, end: 0.4 },
          { text: "I'm", start: 0.45, end: 0.7 },
          { text: 'Poppers.', start: 0.75, end: 1.3 }
        ]
      })
      // The motion master gets a caption layer to re-time.
      const head = store.getDocument(motionDoc)
      service.applyDesignOps('project', {
        changeSetId: 'add-caption', documentId: motionDoc, expectedRevision: head.revision, request: 'Added caption',
        ops: [{ op: 'addLayer', layer: { id: 'caption-1', role: 'caption', kind: 'text', z: 9, box: { x: 10, y: 80, w: 80, h: 8 }, text: 'old caption', motion: { start: 1, end: 3 } } }]
      })
      return { extracted }
    }

    const place = async (revisionId: string) => {
      const prepared = await service.prepareDesignOps('project', motionDoc, [{ op: 'replaceSrc', layerId: 'character', revisionId }])
      const head = store.getDocument(motionDoc)
      service.applyDesignOps('project', { changeSetId: 'place', documentId: motionDoc, expectedRevision: head.revision, request: 'Replaced Character', ops: prepared.ops })
      return prepared
    }

    it('extracts the clip audio untouched as the VO from the layer start, re-times captions, ONE undoable change set', async () => {
      addMedia('poppers-green', 'video', 1080, 1440, 6, true)
      const { extracted } = setup({ transcribe: 'ok' })
      const before = store.getDocument(motionDoc).doc.design!
      const prepared = await place('poppers-green-r1')
      expect(extracted).toEqual([join(root, 'poppers-green-r1.media')])
      expect(prepared.note).toMatch(/Using poppers-green's own voice as the voiceover so the lips match \(undo restores the previous VO\)/)
      const d = store.getDocument(motionDoc).doc.design!
      const ch = d.layers.find((l) => l.id === 'character')!
      expect([ch.kind, ch.src?.revisionId]).toEqual(['video', 'poppers-keyed-1-r1'])
      const vo = d.audio.find((a) => a.role === 'vo')!
      expect({ rev: vo.revisionId, start: vo.start, trimIn: vo.trimIn, duration: vo.duration }).toEqual({ rev: 'poppers-voice-r1', start: before.layers.find((l) => l.id === 'character')!.motion!.start, trimIn: 0, duration: 5.2 })
      const caps = d.layers.filter((l) => l.role === 'caption').map((l) => [l.text, l.motion?.start])
      expect(caps[0]![0]).toBe("Hi, I'm Poppers.")
      expect(caps[0]![1]).toBeCloseTo(0.4 + 0.1, 2)
      const cs = store.listChangeSets(campaignId).filter((c) => c.id === 'place')
      expect(cs).toHaveLength(1)
      service.undo('project', 'place')
      const undone = store.getDocument(motionDoc).doc.design!
      expect(undone.audio.find((a) => a.role === 'vo')!.revisionId).toBe(before.audio.find((a) => a.role === 'vo')!.revisionId)
      expect(undone.layers.find((l) => l.id === 'character')!.kind).toBe('image')
    })

    it('hides the captions and says so when the speech cannot be transcribed', async () => {
      addMedia('poppers-green', 'video', 1080, 1440, 6, true)
      setup({ transcribe: 'fail' })
      const prepared = await place('poppers-green-r1')
      expect(prepared.note).toMatch(/Captions are hidden: .*Scribe is down/)
      const d = store.getDocument(motionDoc).doc.design!
      expect(d.layers.find((l) => l.id === 'caption-1')!.visible).toBe(false)
      expect(d.audio.find((a) => a.role === 'vo')!.revisionId).toBe('poppers-voice-r1')
    })

    it('a silent keyed WebM takes its voice from the same-named imported MP4', async () => {
      addMedia('poppers-talk', 'video', 696, 882, 6, false)
      addMedia('poppers-talk-src', 'video', 1080, 1440, 6, true)
      const assets = (service as unknown as { context: (p: string) => { assets: { upsert: (r: unknown) => void } } }).context('project').assets
      for (const [assetId, name] of [['poppers-talk', 'poppers-talk.webm'], ['poppers-talk-src', 'poppers-talk.mp4']]) {
        assets.upsert({ assetId, campaignId, role: 'character', slot: null, name, source: 'import', libraryAssetId: null, libraryRevisionId: null, jobId: null })
      }
      const pipeline = Reflect.get(service, 'pipeline') as Record<string, unknown>
      const { extracted } = setup({ transcribe: 'ok' })
      ;(Reflect.get(pipeline, 'deps') as { performanceMedia: Record<string, unknown> }).performanceMedia['probeAlpha'] = async () => 'alpha-webm'
      await place('poppers-talk-r1')
      expect(extracted).toEqual([join(root, 'poppers-talk-src-r1.media')])
      expect(store.getDocument(motionDoc).doc.design!.audio.find((a) => a.role === 'vo')!.revisionId).toBe('poppers-voice-r1')
    })

    it('a silent clip leaves the VO alone', async () => {
      addMedia('poppers-mute', 'video', 1080, 1440, 6, false)
      const { extracted } = setup({ transcribe: 'ok' })
      const before = store.getDocument(motionDoc).doc.design!.audio
      await place('poppers-mute-r1')
      expect(extracted).toEqual([])
      expect(store.getDocument(motionDoc).doc.design!.audio).toEqual(before)
    })
  })
})
