// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { AppServices } from '../../src/main/services/bootstrap'
import { repairNarrations } from '../../tools/production/repair-narrations'
import { PRODUCTION_NARRATION_FAMILY } from '../../tools/production/voices'
const pid = '11111111-1111-4111-8111-111111111111',
  act = '22222222-2222-4222-8222-222222222222',
  job = '33333333-3333-4333-8333-333333333333',
  rev = '44444444-4444-4444-8444-444444444444'
const digest = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
let root: string,
  manifest: string,
  app: AppServices,
  rows: Array<{
    id: string
    project_id: string
    state: string
    error_message: string | null
    result_asset_id: string
    endpoint_id: string
    model_family_id: string
    created_at: string
    provenance_json: string
  }>,
  ops: Array<{
    id?: string
    kind: string
    targetId: string
    status?: string
    input: { campaignId: string; originalSession?: { narration: string; transcript: unknown[] } }
  }>,
  session: { transcript: Array<{ role: string; content: string }>; narration: string },
  prefs: { narrationFamilyId: string; narrator: string },
  foreign: boolean
const hooks = { report: vi.fn(), waitForJobs: vi.fn(async () => {}) }
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'repair-narration-'))
  manifest = join(root, 'review.json')
  writeFileSync(join(root, 'prior.wav'), 'unchanged old audio')
  writeFileSync(
    manifest,
    JSON.stringify({
      projectId: pid,
      items: [
        {
          actId: act,
          priorJobId: job,
          priorRevisionId: rev,
          originalTextSha256: digest('Original narration.'),
          correctedText: 'Corrected narration.'
        }
      ]
    })
  )
  session = {
    transcript: [{ role: 'assistant', content: 'Original transcript' }],
    narration: 'Original narration.'
  }
  prefs = { narrationFamilyId: PRODUCTION_NARRATION_FAMILY, narrator: 'preset:Rachel' }
  foreign = false
  ops = []
  rows = [
    {
      id: job,
      project_id: pid,
      state: 'succeeded',
      error_message: null,
      result_asset_id: 'asset',
      endpoint_id: 'fal-ai/elevenlabs/tts/eleven-v3',
      model_family_id: PRODUCTION_NARRATION_FAMILY,
      created_at: '2026-01-01',
      provenance_json: JSON.stringify({
        effectivePrompt: 'Original narration.',
        normalizedSettings: { voiceoverActId: act, presetVoice: 'Rachel' }
      })
    }
  ]
  app = {
    budget: { context: () => ({ campaignId: 'campaign' }) },
    projectSession: {
      getOpenProjectContext: () => ({
        projectPath: root,
        db: {
          transaction: (fn: () => unknown) => fn(),
          prepare: (sql: string) => ({
            all: () => (sql.includes('generation_jobs') ? rows : []),
            get: () => (foreign ? undefined : { id: act })
          })
        }
      })
    },
    voiceover: {
      getSpeechPreferences: () => prefs,
      getNarrationSession: () => session,
      saveNarrationSession: vi.fn((_p, _a, transcript, narration) => {
        session = { transcript, narration }
      }),
      prepareJob: vi.fn(async (input: { text: string }) => ({
        projectId: pid,
        ownerType: 'free',
        ownerId: null,
        mediaKind: 'audio',
        capability: 'text-to-speech',
        displayName: 'Act — voiceover',
        attachToSlot: false,
        familyId: PRODUCTION_NARRATION_FAMILY,
        endpointId: 'fal-ai/elevenlabs/tts/eleven-v3',
        uploads: [],
        providerInput: { voice: 'Rachel', text: input.text },
        provenance: {
          effectivePrompt: input.text,
          promptLayers: [],
          referenceRevisionIds: [],
          normalizedSettings: { voiceoverActId: act, presetVoice: 'Rachel' }
        }
      }))
    },
    media: {
      listAssets: () => [
        {
          asset: { id: 'asset', projectId: pid, kind: 'audio', activeRevisionId: rev },
          revisions: [{ id: rev, assetId: 'asset', durationSeconds: 10, mimeType: 'audio/wav' }]
        }
      ],
      getRevisionFile: () => ({ absolutePath: join(root, 'prior.wav') })
    },
    operations: {
      list: () => ops,
      start: vi.fn((_p, input) => {
        ops.push({ ...input, id: 'operation' })
        return { id: 'operation' }
      }),
      update: vi.fn()
    },
    generation: {
      submitBatch: vi.fn((requests: Array<{ provenance: unknown }>) =>
        requests.map((r) => {
          rows.push({ ...rows[0]!, id: 'accepted', provenance_json: JSON.stringify(r.provenance) })
          return { ...r, id: 'accepted' }
        })
      )
    }
  } as unknown as AppServices
  hooks.report.mockClear()
  hooks.waitForJobs.mockClear()
})
afterEach(() => rmSync(root, { recursive: true, force: true }))
const run = (execute = true, hash?: string) =>
  repairNarrations(
    app,
    pid,
    { execute, reviewManifest: manifest, approvedSha256: hash ?? digest(readFileSync(manifest)) },
    hooks
  )
it('preserves original text/transcript/audio and prepares exact stock speech before durable queue admission', async () => {
  await run()
  expect(app.voiceover.prepareJob).toHaveBeenCalledWith({
    projectId: pid,
    actId: act,
    text: 'Corrected narration.',
    familyId: PRODUCTION_NARRATION_FAMILY,
    presetVoice: 'Rachel'
  })
  expect(ops[0]!.input.originalSession!.narration).toBe('Original narration.')
  expect(ops[0]!.input.originalSession!.transcript).toEqual(session.transcript)
  expect(session.narration).toBe('Corrected narration.')
  expect(readFileSync(join(root, 'prior.wav'), 'utf8')).toBe('unchanged old audio')
  expect(app.operations.update).toHaveBeenCalledWith(pid, 'operation', { jobIds: ['accepted'] })
  expect(hooks.waitForJobs).toHaveBeenCalledWith(['accepted'])
})
it('dry preflight neither changes session nor queues', async () => {
  await run(false)
  expect(app.voiceover.saveNarrationSession).not.toHaveBeenCalled()
  expect(app.generation.submitBatch).not.toHaveBeenCalled()
})
it('rejects exact manifest and original-text hash drift', async () => {
  await expect(run(true, '0'.repeat(64))).rejects.toThrow('manifest SHA')
  session.narration += ' drift'
  await expect(run()).rejects.toThrow('text hash')
  expect(app.generation.submitBatch).not.toHaveBeenCalled()
})
it('rejects foreign act', async () => {
  foreign = true
  await expect(run()).rejects.toThrow('Foreign or missing')
  expect(app.operations.start).not.toHaveBeenCalled()
})
it.each(['running', 'failed'])('blocks active or uncertain newer job %s', async (state) => {
  rows.unshift({
    ...rows[0],
    id: 'newer',
    state,
    error_message: state === 'failed' ? 'Submission outcome unknown: network' : null
  })
  await expect(run()).rejects.toThrow('Active or uncertain')
  expect(app.generation.submitBatch).not.toHaveBeenCalled()
})
it('rejects newer successful take and wrong saved voice', async () => {
  rows.unshift({ ...rows[0], id: 'newer' })
  await expect(run()).rejects.toThrow('stale')
  rows.shift()
  prefs.narrator = 'preset:Other'
  await expect(run()).rejects.toThrow('Current narration voice')
})
it('refuses replay even when previous operation failed', async () => {
  ops.push({
    kind: 'production-narration-repair',
    targetId: act,
    input: { campaignId: 'campaign' },
    status: 'failed'
  })
  await expect(run()).rejects.toThrow('already has')
  expect(app.generation.submitBatch).not.toHaveBeenCalled()
})
it('rechecks state after async request preparation', async () => {
  vi.mocked(app.voiceover.prepareJob).mockImplementationOnce(async () => {
    session.narration = 'Concurrent edit'
    return {} as never
  })
  await expect(run()).rejects.toThrow()
  expect(app.operations.start).not.toHaveBeenCalled()
})

it('retains accepted job association after ambiguous admission failure', async () => {
  vi.mocked(app.generation.submitBatch).mockImplementationOnce(() => {
    rows.push({
      ...rows[0],
      id: 'partially-accepted',
      state: 'failed',
      error_message: 'Submission outcome unknown: disconnect'
    })
    rows.push({ ...rows[0]!, id: 'also-accepted', state: 'queued', error_message: null })
    throw new Error('Queue interrupted after admission')
  })
  await expect(run()).rejects.toThrow('Queue interrupted')
  expect(app.operations.update).toHaveBeenCalledWith(
    pid,
    'operation',
    expect.objectContaining({ status: 'failed', jobIds: ['partially-accepted', 'also-accepted'] })
  )
  expect(ops[0]!.input.originalSession!.narration).toBe('Original narration.')
  expect(session.narration).toBe('Corrected narration.')
  rows = [rows[0]!]
  session.narration = 'Original narration.'
  await expect(run()).rejects.toThrow('already has a narration repair')
})
it('rejects provider voice drift and uploads before any mutation', async () => {
  const prepare = vi.mocked(app.voiceover.prepareJob)
  const request = await app.voiceover.prepareJob({
    projectId: pid,
    actId: act,
    text: 'Corrected narration.',
    familyId: PRODUCTION_NARRATION_FAMILY,
    presetVoice: 'Rachel'
  })
  prepare.mockResolvedValueOnce({
    ...request,
    providerInput: { ...request.providerInput, voice: 'Other' }
  })
  await expect(run()).rejects.toThrow('Prepared request differs')
  expect(app.operations.start).not.toHaveBeenCalled()
})

it('rejects empty prior audio files', async () => {
  writeFileSync(join(root, 'prior.wav'), '')
  await expect(run()).rejects.toThrow('Narration file')
  expect(app.operations.start).not.toHaveBeenCalled()
})

it('accepts the captured production Rachel request shape with only fixture IDs/text anonymized', async () => {
  // Captured from falmm-ssv2-narration.log; retains actual provider fields and provenance.
  const captured = JSON.parse(
    readFileSync(new URL('../fixtures/production-narration-request.json', import.meta.url), 'utf8')
  )
  vi.mocked(app.voiceover.prepareJob).mockResolvedValueOnce(captured)
  await run(false)
  expect(captured.providerInput).toEqual({ text: 'Corrected narration.', voice: 'Rachel' })
  expect(app.generation.submitBatch).not.toHaveBeenCalled()
})
