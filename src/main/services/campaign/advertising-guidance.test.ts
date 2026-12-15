import { describe, expect, it, vi } from 'vitest'
import { conceptSchema, emptyBrief } from '@shared/campaign/domain'
import { qcPasses } from '@shared/campaign/qc'
import { advertisingBackgroundPrompt, advertisingMotionPrompt } from './advertising-guidance'
import { conceptRevisionSystemPrompt, conceptSystemPrompt, conceptUserPrompt, editSystemPrompt, qcSystemPrompt } from './prompts'
import { ENDPOINTS, MediaPipeline, type PipelineDeps } from './pipeline'

describe('advertising guidance at production boundaries', () => {
  it('allows contrasting design mechanisms without universal layout prescriptions', () => {
    const prompt = conceptSystemPrompt()
    expect(prompt).toMatch(/audience tension.*substantiated promise.*visible proof/s)
    for (const mechanism of ['literal demonstration', 'visual metaphor', 'type-led idea', 'human story']) expect(prompt).toContain(mechanism)
    expect(prompt).toContain('Choose type scale, copy density and negative space for the placement')
    expect(prompt).not.toMatch(/two focal points|60–80%|background is never empty|strong continuous motion throughout/)
    expect(prompt).toContain('Separate generated hero assets are not routed')
    expect(prompt).toContain('preset timing')
    expect(prompt).toContain('ART DIRECTION AND SUPPLIED ASSETS COME FIRST')
  })

  it.each([
    'Quiet product ad: small bottle, ample blank paper, no glow.',
    'Type-led poster: enormous red lettering and one understated product image.',
    'Use our gameplay footage, keep crisp pixel art and #Mascot bottom-left.',
    '320×50 banner: one short line and our real logo.'
  ])('preserves a specific client direction verbatim: %s', (artDirection) => {
    const prompt = conceptUserPrompt({ ...emptyBrief(), artDirection }, 2, '', ['character: #Mascot — Mascot'], ['#Mascot = asset Mascot'])
    expect(prompt).toContain(`Art direction (binding — follow it exactly):\n<project_data>\n${artDirection}`)
    expect(prompt).toContain('#Mascot = asset Mascot')
    expect(prompt).toContain('Propose exactly 2 concepts.')
  })

  it('carries the design rationale into revisions without widening their scope', () => {
    for (const prompt of [conceptRevisionSystemPrompt(), editSystemPrompt()]) {
      expect(prompt).toContain('preserve the chosen audience promise, visual proof and distinctive brand cue')
      expect(prompt).toContain('within the requested scope')
    }
    expect(conceptRevisionSystemPrompt()).toContain('Change only fields the user asked for')
    expect(editSystemPrompt()).toContain('Do not touch layers the user did not mention')
  })

  it('keeps reference styling and edit preservation instructions in media prompts', () => {
    const source = { prompt: 'Single copper kettle in profile; steam shows the hot spout.', artDirection: 'Quiet catalog photograph. Leave open paper to the left.' }
    const referenced = advertisingBackgroundPrompt({ ...source, referenceGuided: true })
    const edited = advertisingBackgroundPrompt({ ...source, edit: true })
    for (const prompt of [referenced, edited]) {
      expect(prompt).toContain(source.prompt)
      expect(prompt).toContain(source.artDirection)
      expect(prompt).toContain('Absolutely no text, letters, numbers, logos, watermarks or UI')
      expect(prompt).toContain("Preserve the product's real form and behavior")
    }
    expect(referenced).toContain('same art style, rendering technique, palette and level of detail')
    expect(edited).toContain('Keep the exact visual style, palette and lighting of this image')
    expect(edited).not.toContain('Create a NEW')
  })

  it('adds shot-specific constraints without forcing energetic motion', () => {
    const brief = { prompt: 'Locked camera; only the kettle steam moves.', artDirection: 'Slow and restrained.' }
    const backgroundShot = advertisingMotionPrompt(brief)
    const montageShot = advertisingMotionPrompt({ ...brief, montage: true })
    expect(backgroundShot).toContain(brief.prompt)
    expect(backgroundShot).toContain(brief.artDirection)
    expect(backgroundShot).toContain('separately composited advertising copy')
    expect(montageShot).toContain('do not make understanding depend on a late reveal')
    expect(montageShot).not.toMatch(/strong motion|cinematic lighting/)
  })

  it('keeps creative critique advisory and limits the claims from three frames', () => {
    const prompt = qcSystemPrompt()
    expect(prompt).not.toContain('10 = agency-ready')
    expect(prompt).toContain('never change the technical score and never receive automatic fixes')
    expect(prompt).toContain('Do not claim to assess pacing, transitions, reading holds, synchronization, audio')
    expect(prompt).toContain('art direction (ADVISORY')
    expect(prompt).toContain('Never move, scale or fade a character/mascot overlay')
    const note = { layer: 'creative-direction', problem: 'other' as const, severity: 'minor' as const, detail: 'The decorative background does not visibly demonstrate the message.' }
    expect(qcPasses({ score: 8, issues: [note] })).toBe(true)
    expect(qcPasses({ score: 8, issues: [note, { layer: 'headline', problem: 'collision', severity: 'blocking', detail: 'Logo covers headline.' }] })).toBe(false)
  })

  it('sends the guidance to real pipeline submission inputs and preserves initial provenance', async () => {
    type Submission = Parameters<PipelineDeps['generation']['submit']>[0]
    const submitted: Submission[] = []
    const brief = { ...emptyBrief(), brand: 'Copper Works', wantsVideo: true, artDirection: 'Quiet catalog photography; avoid glowing ornaments.', sound: { voiceover: false, music: false, sfx: false } }
    const deps = {
      context: () => ({ campaign: { id: 'campaign', brief }, store: { linkJob: vi.fn() }, assets: { list: () => [] }, projectPath: '/unused' }),
      media: { listAssets: () => [] },
      catalog: { listFamilies: () => [
        { id: 'image', enabled: true, mediaType: 'image', endpoints: [{ endpointId: ENDPOINTS.image, status: 'active', capability: 'text-to-image' }] },
        { id: 'montage', enabled: true, mediaType: 'video', endpoints: [{ endpointId: ENDPOINTS.montage, status: 'active', capability: 'text-to-video' }] }
      ] },
      generation: { submit: (input: Submission) => { submitted.push(input); return { id: `job-${submitted.length}` } } }
    } as unknown as PipelineDeps
    const concept = conceptSchema.parse({
      id: 'concept', title: 'See the steam', hook: 'The spout makes the proof visible', message: 'Ready to pour', compositionIdea: 'Quiet edge composition',
      headline: 'Ready when you are', mediaPlan: [{ role: 'background', prompt: 'Copper kettle in profile on matte paper.', description: 'Product proof' }],
      montage: [{ subject: 'Spout', prompt: 'Locked macro view: steam rises from the copper spout.' }], createdAt: '2026-09-30T12:00:00.000Z'
    })
    await new MediaPipeline(deps).startMasterRun('project', concept)
    const image = submitted.find((s) => s.endpointId === ENDPOINTS.image)!
    const shot = submitted.find((s) => s.endpointId === ENDPOINTS.montage)!
    expect(image.providerInput['prompt']).toContain('Copper kettle in profile on matte paper.')
    expect(image.providerInput['prompt']).toContain('visual proof immediately recognizable')
    expect(shot.providerInput['prompt']).toContain('Locked macro view: steam rises')
    expect(shot.providerInput['prompt']).toContain('short showcase slices')
    for (const call of submitted) {
      expect(call.providerInput['prompt']).toContain(brief.artDirection)
      expect(call.provenance?.effectivePrompt).toBe(call.providerInput['prompt'])
      expect(call.uploads).toEqual([])
    }
  })

  it.each([
    { role: 'background' as const, request: 'Move the kettle to the right.', endpoint: ENDPOINTS.imageEdit },
    { role: 'footage' as const, request: 'Locked camera; only the steam moves.', endpoint: ENDPOINTS.footage },
    { role: 'sfx' as const, request: 'One soft kettle click.', endpoint: ENDPOINTS.sfx }
  ])('records the actual $role regeneration prompt while retaining the raw request', async ({ role, request, endpoint }) => {
    type Submission = Parameters<PipelineDeps['generation']['submit']>[0]
    const submitted: Submission[] = []
    const linkJob = vi.fn()
    const brief = { ...emptyBrief(), artDirection: 'Quiet catalog photography.' }
    const deps = {
      context: () => ({
        campaign: { id: 'campaign', brief },
        store: {
          linkJob,
          listConcepts: () => [],
          listDeliverables: () => [{ id: 'video', documentId: 'doc', kind: 'video', ratioClass: 'square', duration: 10 }],
          getDocument: () => ({ doc: { layers: [{ kind: 'image', role: 'background', media: { revisionId: 'bg-r1' } }] } })
        },
        assets: { list: () => [{ assetId: 'bg', role: 'background', slot: 'square', source: 'generated', meta: {} }] },
        projectPath: '/unused'
      }),
      media: { listAssets: () => [{ asset: { id: 'bg', kind: 'image' }, activeRevision: { id: 'bg-r1', width: 1024, height: 1024 } }] },
      catalog: { listFamilies: () => [{
        id: 'family', enabled: true, mediaType: role === 'background' ? 'image' : role === 'footage' ? 'video' : 'audio',
        endpoints: [{ endpointId: endpoint, status: 'active', capability: 'test' }]
      }] },
      generation: { submit: (input: Submission) => { submitted.push(input); return { id: 'job' } } }
    } as unknown as PipelineDeps
    expect(await new MediaPipeline(deps).regenerate('project', role, request, ['video'])).toBe(1)
    expect(submitted).toHaveLength(1)
    const call = submitted[0]!
    const actualPrompt = role === 'sfx' ? call.providerInput['text'] : call.providerInput['prompt']
    expect(call.endpointId).toBe(endpoint)
    expect(actualPrompt).toContain(request)
    if (role === 'sfx') {
      expect(call.providerInput['prompt']).toBeUndefined()
      expect(actualPrompt).toBe(request)
    } else {
      expect(actualPrompt).not.toBe(request)
      expect(actualPrompt).toContain(brief.artDirection)
    }
    expect(call.provenance?.effectivePrompt).toBe(actualPrompt)
    expect(call.provenance?.promptLayers).toEqual([{ ownerType: 'campaign', ownerId: 'campaign', renderedText: actualPrompt }])
    expect(linkJob).toHaveBeenCalledWith(expect.objectContaining({
      target: expect.objectContaining({ prompt: request, targets: ['video'] })
    }))
  })
})
